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
  async function wake(page: Page, opts: { goals?: number; planner?: string; goalId?: string } = {}) {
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
      await r.fulfill({ status: 201, json: { id: opts.goalId ?? "g1", status: "planning" } });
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
    await expect(page.getByLabel("Custom goal")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Plan it" })).toHaveCount(0);
    await page.getByLabel("Live preset", { exact: true }).selectOption("happy-path");
    await page.getByRole("button", { name: "Run preset" }).click();
    await expect.poll(() => live.posts).toEqual(['{"preset":"happy-path"}']);
    await expect(page.locator(".goal-card")).toContainText("Happy path");
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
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
    await expect(page.getByRole("textbox")).toHaveValue("Plan a weekend in Lisbon");
    await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
    await page.getByRole("tab", { name: "Demo" }).click();
    await expect(page.getByRole("textbox")).toHaveValue("Plan a weekend in Lisbon");
    await page.getByRole("button", { name: "Dismiss notice" }).click();
    await expect(page.getByTestId("notice")).toHaveCount(0);
    await expect(page.locator(".goal-card")).not.toContainText("Planning");
    await expect(page.getByRole("complementary", { name: "Blueprint" })).toContainText("Idle");
    expect(live.posts).toEqual(['{"prompt":"Plan a weekend in Lisbon"}']);
  });

  test("a new goal replaces the old Blueprint until its own demo plan arrives", async ({ page }) => {
    const live = await wake(page);
    await page.goto("/");
    await live.connected;
    let id = 0;
    const send = (type: string, payload: Record<string, unknown>) => live.send({
      type: "events", events: [{ id: ++id, stream_id: `${id}-0`, ts: new Date().toISOString(), type, payload }],
    });
    const card = page.locator(".goal-card");
    const blueprint = page.getByRole("complementary", { name: "Blueprint" });
    send("task.created", { goal_id: "old", task_id: "old-task", name: "Old task" });
    await expect(blueprint).toContainText("Old task");
    await page.getByRole("button", { name: "Plan a hackathon" }).click();
    await expect(card).toContainText("Plan a hackathon");
    await expect(card).toContainText("Planning");
    await expect(blueprint).toContainText("Planning");
    await expect(blueprint).not.toContainText("Old task");
    send("task.created", { goal_id: "other", task_id: "other-task", name: "Other task" });
    send("goal.planned", { goal_id: "other", source: "mock", fallback_reason: "timeout" });
    send("goal.planned", { goal_id: "g1", source: "mock", fallback_reason: "high_demand" });
    send("task.created", { goal_id: "g1", task_id: "new-task", name: "Book venue" });
    await expect(blueprint).toContainText("Book venue");
    await expect(blueprint).toContainText("Demo planner");
    await expect(card).toContainText("Gemini reported high demand");
    await expect(card).not.toContainText("timed out");
    await expect(blueprint).not.toContainText("Other task");
    await expect(card).not.toContainText("Planning");
    await expect(card).toContainText("Plan a hackathon");
    await page.getByRole("button", { name: "Recorded", exact: true }).click();
    await expect(card).not.toContainText("Plan a hackathon");
    await expect(card).not.toContainText("Gemini reported high demand");
    await expect(blueprint).not.toContainText("Demo planner");
  });

  test("live controls fit the sidebar and the phone viewport", async ({ page }) => {
    const live = await wake(page);
    await page.goto("/");
    await live.connected;
    await page.getByRole("textbox").fill("x".repeat(500));
    await page.getByRole("button", { name: "Plan it" }).click();
    await expect(page.locator(".goal-card")).toContainText("Planning");
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByRole("heading", { name: "Agent Town" })).toBeInViewport();
      await expect(page.getByRole("button", { name: "Plan it" })).toBeInViewport({ ratio: 1 });
      expect(await page.locator(".tab-body").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  });

  test("falls back to a recording when the live socket drops", async ({ page }) => {
    await page.clock.install();
    const live = await wake(page);
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    await page.getByRole("textbox").fill("keep the unfinished draft");
    live.close();
    await expect(page.getByTestId("notice")).toContainText("live backend disconnected");
    await expect(pill(page)).toHaveText("Offline");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await page.clock.fastForward(15_000);
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    await expect(page.getByRole("textbox")).toHaveValue("keep the unfinished draft");
    await expect(page.getByTestId("notice")).toHaveCount(0);
    expect(live.posts).toEqual([]);
  });

  test("a missing first snapshot does not interrupt the replay or require a reload", async ({ page }) => {
    await page.clock.install();
    await page.route("**/healthz", (r) => r.fulfill({ json: { status: "ok", live: true } }));
    await page.route("**/config", (r) => r.fulfill({ json: { planner: "gemini", presets: [] } }));
    let connections = 0;
    await page.routeWebSocket(/\/ws$/, (socket) => {
      if (++connections > 1) socket.send(JSON.stringify(liveSnapshot));
    });
    await page.goto("/");
    await expect(pill(page)).toHaveText("Connecting…");
    await expect(summary(page)).toContainText("workers");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await page.clock.fastForward(15_000);
    await expect(pill(page)).toHaveText("Offline");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await page.clock.fastForward(15_000);
    await expect(page.getByTestId("mode")).toHaveText("Live stream");
    await expect(page.getByRole("textbox")).toBeEnabled();
    expect(connections).toBe(2);
  });

  test("choosing a preset before the backend answers keeps the recording", async ({ page }) => {
    await wake(page);
    await page.goto("/");
    await page.getByRole("button", { name: "Happy path" }).click();
    await expect(pill(page)).toHaveText("Live");
    await expect(page.getByTestId("mode")).toHaveText("Trace replay");
    await expect(page.getByRole("button", { name: "Live", exact: true })).toBeEnabled();
  });

  test("live mode shows prompt box + 3 example chips at top and renders 6+ workers / 8+ tasks without numbered labels", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const live = await wake(page, { goalId: "g8" });
    await page.goto("/");
    await live.connected;
    await expect(page.getByTestId("mode")).toHaveText("Live stream");

    // Prompt input + 3 example chips are right at the top of the left panel.
    for (const ex of ["Launch a coffee brand", "Build a realtime chat app", "Plan a hackathon"]) {
      await expect(page.getByRole("button", { name: ex })).toBeVisible();
    }
    await page.getByRole("button", { name: "Launch a coffee brand" }).click();
    await expect.poll(() => live.posts.length).toBe(1);
    expect(live.posts[0]).toBe('{"prompt":"Launch a coffee brand"}');

    // Stream an 8-task, 6-worker Gemma 4 goal across thematic groups.
    const ts = new Date().toISOString();
    let seq = 9100;
    const mk = (type: string, payload: Record<string, unknown>) => ({
      id: ++seq,
      stream_id: `${seq}-0`,
      type,
      payload,
      ts,
    });
    live.send({
      type: "events",
      events: [
        mk("goal.started", { goal_id: "g8" }),
        mk("task.created", { goal_id: "g8", task_id: "t1", key: "t1", name: "Brand research", role: "Researcher", group: "Research", depends_on: [], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t2", key: "t2", name: "Roast sourcing", role: "Scout", group: "Research", depends_on: [], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t3", key: "t3", name: "Menu architecture", role: "Architect", group: "Brand", depends_on: ["t1"], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t4", key: "t4", name: "Cup packaging", role: "Designer", group: "Brand", depends_on: ["t1", "t2"], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t5", key: "t5", name: "Barista playbook", role: "Builder", group: "Operations", depends_on: ["t3"], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t6", key: "t6", name: "Margin model", role: "Ops", group: "Operations", depends_on: ["t2"], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t7", key: "t7", name: "Tasting QA", role: "Tester", group: "Launch", depends_on: ["t5", "t6"], needs_approval: false }),
        mk("task.created", { goal_id: "g8", task_id: "t8", key: "t8", name: "Launch signage", role: "Reviewer", group: "Launch", depends_on: ["t7"], needs_approval: true }),
        mk("task.queued", { goal_id: "g8", task_id: "t1", job_id: "j1" }),
        mk("task.queued", { goal_id: "g8", task_id: "t2", job_id: "j2" }),
        mk("task.queued", { goal_id: "g8", task_id: "t3", job_id: "j3" }),
        mk("task.queued", { goal_id: "g8", task_id: "t4", job_id: "j4" }),
        mk("task.queued", { goal_id: "g8", task_id: "t5", job_id: "j5" }),
        mk("task.queued", { goal_id: "g8", task_id: "t6", job_id: "j6" }),
        mk("job.started", { job_id: "j1", worker: "worker-1" }),
        mk("job.started", { job_id: "j2", worker: "worker-2" }),
        mk("job.started", { job_id: "j3", worker: "worker-3" }),
        mk("job.started", { job_id: "j4", worker: "worker-4" }),
        mk("job.started", { job_id: "j5", worker: "worker-5" }),
        mk("job.started", { job_id: "j6", worker: "worker-6" }),
        mk("job.progress", { job_id: "j1", worker: "worker-1", percent: 50 }),
        mk("job.progress", { job_id: "j2", worker: "worker-2", percent: 50 }),
        mk("job.progress", { job_id: "j4", worker: "worker-4", percent: 50 }),
      ],
    });

    const pipe = page.getByTestId("pipeline");
    await expect(pipe).toContainText("Brand research");
    await expect(pipe).toContainText("Launch signage");
    await expect(pipe).toContainText("Research");
    await expect(pipe).toContainText("Brand");
    await expect(pipe).toContainText("Operations");
    await expect(pipe).toContainText("Launch");
    await expect(pipe).not.toContainText("Worker 1");
    await expect(pipe).not.toContainText("Stage 1");
    await expect(summary(page)).toContainText("6 busy");
    await page.waitForTimeout(1800);
    await page.screenshot({ path: "test-results/lively-6workers-8tasks.png" });
  });
});
