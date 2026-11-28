import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// Recorded presets (served from web/public/traces) and the switch to live.
const summary = (page: Page) => page.getByTestId("summary");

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

  test("plays a recorded preset with no backend and hides the live controls", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("wake-note")).toContainText("Waking the live server");
    await expect(page.getByTestId("mode")).toHaveText("Recorded replay");
    // the first preset starts by itself: workers show up from the trace snapshot
    await expect(summary(page)).toContainText("3 workers");
    await expect(page.getByRole("button", { name: "Watch worker recovery" })).toBeVisible();
    await page.getByText("More scenarios").click();
    for (const name of ["Happy path", "Retries with backoff", "DLQ, approval and replay"]) {
      await expect(page.getByRole("button", { name })).toBeVisible();
    }
    // speed up and wait for the end of the trace
    await page.getByRole("button", { name: "4x" }).click();
    await expect(summary(page)).toContainText("5 done", { timeout: 15_000 });
    await expect(page.getByRole("group", { name: "Playback" }).getByRole("button", { name: "Replay" })).toBeVisible();

    // the free-text box is hidden until /config reports planner=gemini; live-only controls are
    // hidden, with an explanation of the wait
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Kill worker" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Live", exact: true })).toBeDisabled();
    await expect(page.getByTestId("wake-note")).toBeVisible();
    await page.screenshot({ path: "test-results/recorded-happy-path.png" });
  });

  test("the DLQ preset shows a dead job, then the replay succeeds", async ({ page }) => {
    test.setTimeout(120_000); // ~1,000 software-rendered frames are simulated on a slow runner
    // The page clock is frozen and driven by the test, so "5.5 seconds of trace" is exact, not a
    // race against a slow machine.
    await page.clock.install({ time: new Date("2026-06-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-06-01T00:00:01Z"));
    await page.goto("/");
    await page.getByText("More scenarios").click();
    await page.getByRole("button", { name: "DLQ, approval and replay" }).click();
    await expect(page.getByText("0/51 events")).toBeVisible(); // loaded, waiting for the clock
    await page.clock.runFor(11000); // the doomed job reaches the DLQ at 10.65s
    await expect(summary(page)).toContainText("1 dead");
    await expect(summary(page)).toContainText("1 awaiting approval");
    // the approval card and the Replay button are there but cannot be clicked on a recording
    await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();
    await expect(page.getByRole("list").getByRole("button", { name: "Replay" })).toBeDisabled();
    await page.clock.runFor(6700); // approved at 13.2s, replayed at 14.2s, succeeded at 17.2s
    await expect(summary(page)).toContainText("0 dead");
    await expect(summary(page)).not.toContainText("awaiting approval");
    await expect(page.getByRole("group", { name: "Playback" }).getByRole("button", { name: "Replay" })).toBeVisible();
  });

  test("the featured replay tracks one job through recovery and resets on restart", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-06-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-06-01T00:00:01Z"));
    await page.goto("/");
    await page.getByRole("button", { name: "Watch worker recovery" }).click();
    const timeline = page.getByRole("list", { name: "Recovery milestones" });
    await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
    await expect(timeline.locator('[data-reached="true"]')).toHaveCount(0);
    const current = timeline.locator('[aria-current="step"]');
    await page.clock.runFor(650);
    await expect(current).toContainText("Worker stopped");
    await expect(current).toContainText("worker-2");
    await expect(page.getByText("14c8d8b6")).toBeVisible();
    await page.clock.runFor(1700);
    await expect(current).toContainText("Job reclaimed");
    await expect(current).toContainText("worker-4");
    await page.clock.runFor(1150);
    await expect(current).toContainText("Result saved");
    await expect(timeline.locator('[data-reached="true"]')).toHaveCount(3);

    await page.getByRole("button", { name: "Restart recovery" }).click();
    await expect(timeline.locator('[data-reached="true"]')).toHaveCount(0);
    await expect(page.getByText("14c8d8b6")).toHaveCount(0);
  });

  test("pause stops the clock, restart starts over", async ({ page }) => {
    await page.goto("/");
    const progress = page.getByText(/\d+\/\d+ events/);
    await expect(progress).not.toHaveText(/^0\//);
    await page.getByRole("button", { name: "Pause" }).click();
    const frozen = await progress.textContent();
    await page.waitForTimeout(800);
    expect(await progress.textContent()).toBe(frozen);
    await page.getByRole("button", { name: "Restart" }).click();
    await expect(progress).toHaveText(/^\d+\/40 events/);
  });

  test("reports the live server as unavailable after 3 minutes without an answer", async ({ page }) => {
    await page.clock.install();
    await page.goto("/");
    await expect(page.getByTestId("wake-note")).toContainText("Waking the live server");
    await expect(page.getByTestId("wake-note")).toContainText("Waking the live server (");
    // Each ping is a real (failed) request, so advance the page clock 5s at a time until the
    // 3 minute wake window has passed.
    await expect
      .poll(
        async () => {
          await page.clock.fastForward(5_000);
          return page.getByTestId("wake-note").textContent();
        },
        { intervals: [100], timeout: 25_000 },
      )
      .toContain("Still trying every 15 seconds");
    await expect(summary(page)).toContainText("workers"); // the recording is still there
  });

  test("a preset can be chosen with the keyboard", async ({ page }) => {
    await page.goto("/");
    await page.getByText("More scenarios").press("Enter");
    await page.getByRole("button", { name: "Retries with backoff" }).press("Enter");
    await expect(page.getByRole("button", { name: "Retries with backoff" })).toHaveAttribute("aria-pressed", "true");
  });

  test("mobile: no horizontal scroll with the preset bar", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/");
    await expect(summary(page)).toContainText("workers");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const action = await page.getByRole("button", { name: "Watch worker recovery" }).boundingBox();
    const map = await page.getByTestId("map").boundingBox();
    expect(action!.y + action!.height).toBeLessThan(map!.y);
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
    // The host is "asleep": /healthz hangs for a moment, then answers.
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
    await expect(page.getByTestId("wake-note")).toContainText("Waking the live server");
    await expect(summary(page)).toContainText("3 workers"); // the recording, while waiting
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live");
    // only the live snapshot's two workers: nothing from the recording is left
    await expect(summary(page)).toContainText("2 workers");
    await expect(summary(page)).toContainText("0 done");
    // live controls are on now
    await expect(page.getByRole("textbox")).toBeEnabled();
    await expect(page.getByRole("button", { name: "Kill worker" })).toBeEnabled();

    live.send({ type: "events", events: [{ id: 9001, stream_id: "9001-0", type: "job.started", payload: { worker: "live-1", job_id: "j" }, ts: new Date().toISOString() }] });
    await expect(summary(page)).toContainText("(1 busy)");

    // the visitor goes back to a recording: the live events are gone
    await page.getByRole("button", { name: "Recorded", exact: true }).click();
    await expect(page.getByTestId("mode")).toHaveText("Recorded replay");
    await expect(summary(page)).toContainText("3 workers");
    await expect(page.getByRole("textbox")).toHaveCount(0);
    await page.screenshot({ path: "test-results/live-then-recorded.png" });
  });

  test("planner=fixed: the free-text box is hidden, the presets stay", async ({ page }) => {
    const live = await wake(page, { planner: "fixed" });
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live");
    await page.waitForTimeout(500); // /config has been asked by now
    await page.getByText("More scenarios").click();
    await expect(page.getByRole("button", { name: "Happy path" })).toBeVisible();
    await expect(page.getByLabel("Your own goal")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Plan it" })).toHaveCount(0);
  });

  test("a typed prompt is sent; a 429 shows a friendly message", async ({ page }) => {
    const live = await wake(page, { goals: 429 });
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live");
    await page.getByRole("textbox", { name: "Your own goal" }).pressSequentially("Plan a weekend in Lisbon");
    await page.getByRole("button", { name: "Plan it" }).click();
    await expect(page.getByTestId("notice")).toContainText("Daily live-goal cap reached.");
    await expect(page.getByTestId("notice")).toContainText("Pick a preset");
    expect(live.posts).toEqual(['{"prompt":"Plan a weekend in Lisbon"}']);
  });

  test("falls back to a recording when the live socket drops", async ({ page }) => {
    const live = await wake(page);
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live");
    live.close();
    await expect(page.getByTestId("notice")).toContainText("live backend disconnected");
    await expect(page.getByTestId("mode")).toHaveText("Recorded replay");
    await expect(summary(page)).toContainText("3 workers");
  });

  test("choosing a preset before the backend answers keeps the recording", async ({ page }) => {
    await wake(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Watch worker recovery" }).click();
    await expect(page.getByTestId("mode")).toHaveText("Recorded replay");
    await expect(page.getByRole("button", { name: "Live", exact: true })).toBeEnabled();
  });
});
