import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const summary = (page: Page) => page.getByTestId("summary");
const pill = (page: Page) => page.getByTestId("pill");

const liveSnapshot = {
  type: "snapshot",
  goals: [],
  tasks: [],
  workers: [{ id: "live-1", job_id: null }, { id: "live-2", job_id: null }],
  queue: { depth: 0, queued: 0, retrying: 0, running: 0, succeeded: 0, dead: 0 },
  stats: {},
  dead_jobs: [],
  events: [],
  last_event_id: "0-0",
};

test.describe("backend unreachable", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/healthz", (r) => r.abort("connectionrefused"));
    await page.routeWebSocket(/\/ws$/, (ws) => ws.close());
  });

  test("works with no backend: defaults to Chaos recovery and explains disabled controls", async ({ page }) => {
    await page.goto("/");
    await expect(pill(page)).toHaveText(/Waking \(\d+s\)/);
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await expect(page.getByRole("button", { name: "Chaos recovery" })).toHaveAttribute("aria-pressed", "true");
    await expect(summary(page)).toContainText("workers");

    for (const name of ["Happy path", "Retries with backoff", "Chaos recovery", "DLQ, approval and replay"]) {
      await expect(page.getByRole("button", { name })).toBeVisible();
    }

    await page.getByRole("button", { name: "Happy path" }).click();
    await page.getByRole("button", { name: "4x" }).click();
    await expect(summary(page)).toContainText("5 done", { timeout: 15_000 });
    await expect(page.getByRole("group", { name: "Playback" }).getByRole("button", { name: "Replay" })).toBeVisible();
    await expect(page.getByTestId("event-stream")).toContainText("Goal finished");

    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Live", exact: true })).toBeDisabled();

    await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
    await expect(page.getByRole("button", { name: "Kill worker" })).toBeDisabled();
    await expect(page.getByText(/live backend is waking up/).first()).toBeVisible();
    await page.screenshot({ path: "test-results/recorded-happy-path.png" });
  });

  test("the DLQ preset shows a dead job, then the replay succeeds", async ({ page }) => {
    test.setTimeout(120_000);
    await page.clock.install({ time: new Date("2026-06-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-06-01T00:00:01Z"));
    await page.goto("/");
    await page.getByRole("button", { name: "DLQ, approval and replay" }).click();
    await expect(page.getByText("0/51")).toBeVisible();
    await page.clock.runFor(11000);
    await expect(summary(page)).toContainText("1 dead");
    await expect(summary(page)).toContainText("1 awaiting approval");
    await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();

    await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
    await expect(page.getByRole("list").getByRole("button", { name: "Replay" })).toBeDisabled();
    await page.clock.runFor(6700);
    await expect(summary(page)).toContainText("0 dead");
    await expect(summary(page)).not.toContainText("awaiting approval");
    await page.getByRole("tab", { name: "Demo" }).click();
    await expect(page.getByRole("group", { name: "Playback" }).getByRole("button", { name: "Replay" })).toBeVisible();
  });

  test("pause stops the clock, restart starts over", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Happy path" }).click();
    const progress = page.getByText(/^\d+\/40$/);
    await expect(progress).not.toHaveText(/^0\//);
    await page.getByRole("button", { name: "Pause" }).click();
    const frozen = await progress.textContent();
    await page.waitForTimeout(800);
    expect(await progress.textContent()).toBe(frozen);
    await page.getByRole("button", { name: "Restart" }).click();
    await expect(progress).toHaveText(/^\d+\/40$/);
  });

  test("goes to 'Offline' after 3 minutes without an answer", async ({ page }) => {
    await page.clock.install();
    await page.goto("/");
    await expect(pill(page)).toHaveText(/Waking \(\d+s\)/);
    await expect
      .poll(
        async () => {
          await page.clock.fastForward(5_000);
          return pill(page).textContent();
        },
        { intervals: [100], timeout: 25_000 },
      )
      .toBe("Offline");
    await expect(summary(page)).toContainText("workers");
  });

  test("a preset can be chosen with the keyboard", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Retries with backoff" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Retries with backoff" })).toHaveAttribute("aria-pressed", "true");
  });

  test("mobile (390x844): no horizontal scroll with the preset bar", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await expect(summary(page)).toContainText("workers");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({ path: "test-results/recorded-mobile.png", fullPage: true });
  });
});

test.describe("backend wakes up", () => {
  async function wake(page: Page, opts: { goals?: number; planner?: string } = {}) {
    let ws!: WebSocketRoute;
    const connected = new Promise<void>((resolve) => {
      void page.routeWebSocket(/\/ws$/, (route) => {
        ws = route;
        route.send(JSON.stringify(liveSnapshot));
        resolve();
      });
    });
    await page.route("**/healthz", async (r) => {
      await new Promise((x) => setTimeout(x, 1200));
      await r.fulfill({ json: { status: "ok", live: true, sleeping: false } });
    });
    const posts: string[] = [];
    await page.route("**/config", (r) => r.fulfill({ json: { planner: opts.planner ?? "gemini", presets: [] } }));
    await page.route("**/goals", async (r) => {
      posts.push(r.request().postData() ?? "");
      if (opts.goals === 429) return r.fulfill({ status: 429, json: { detail: "Daily live-goal cap reached." } });
      await r.fulfill({ status: 201, json: { id: "g1", status: "planning" } });
    });
    return { connected, send: (m: unknown) => ws.send(JSON.stringify(m)), close: () => ws.close(), posts };
  }

  test("flips from a recording to the live backend and clears the recorded events", async ({ page }) => {
    const live = await wake(page);
    await page.goto("/");
    await expect(pill(page)).toHaveText(/Waking \(\d+s\)/);
    await expect(summary(page)).toContainText("workers");
    await expect(pill(page)).toHaveText("Live");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    await expect(summary(page)).toContainText("2 workers");
    await expect(summary(page)).toContainText("0 done");
    await expect(page.getByRole("textbox")).toBeEnabled();

    live.send({ type: "events", events: [{ id: 9001, stream_id: "9001-0", type: "job.started", payload: { worker: "live-1", job_id: "j" }, ts: new Date().toISOString() }] });
    await expect(summary(page)).toContainText("(1 busy)");

    await page.getByRole("button", { name: "Recorded", exact: true }).click();
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await expect(page.getByRole("textbox")).toBeDisabled();
    await page.screenshot({ path: "test-results/live-then-recorded.png" });
  });

  test("planner=fixed: the free-text box is hidden, the presets stay", async ({ page }) => {
    const live = await wake(page, { planner: "fixed" });
    await page.goto("/");
    await live.connected;
    await expect(pill(page)).toHaveText("Live");
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Happy path" })).toBeVisible();
    await expect(page.getByLabel("Your own goal")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Plan it" })).toHaveCount(0);
  });

  test("a typed prompt is sent; a 429 shows a friendly message", async ({ page }) => {
    const live = await wake(page, { goals: 429 });
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    await page.getByRole("textbox").fill("Plan a weekend in Lisbon");
    await page.getByRole("button", { name: "Plan it" }).click();
    await expect(page.getByTestId("notice")).toContainText("Daily live-goal cap reached.");
    await expect(page.getByTestId("notice")).toContainText("Pick a preset");
    expect(live.posts).toEqual(['{"prompt":"Plan a weekend in Lisbon"}']);
  });

  test("falls back to a recording when the live socket drops", async ({ page }) => {
    const live = await wake(page);
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    live.close();
    await expect(page.getByTestId("notice")).toContainText("live backend disconnected");
    await expect(pill(page)).toHaveText("Offline");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
  });

  test("choosing a preset before the backend answers keeps the recording", async ({ page }) => {
    await wake(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Happy path" }).click();
    await expect(pill(page)).toHaveText("Live");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await expect(page.getByRole("button", { name: "Live", exact: true })).toBeEnabled();
  });
});
