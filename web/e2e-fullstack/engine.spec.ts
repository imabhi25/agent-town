import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Full stack, nothing mocked between the browser and Postgres: the page is the built app, the API is
// the real FastAPI process with embedded workers (scripts/e2e_backend.py). The browser drives the
// UI; the test reads the backend's own answers (GET /goals/{id}, GET /state) to check the outcome,
// so a test passes only if the engine really did the work, not just if the map looked right.

const API = `http://127.0.0.1:${process.env.E2E_API_PORT ?? "8000"}`;

interface Worker { id: string; job_id: string | null }
interface State {
  workers: Worker[];
  queue: Record<string, number>;
  events: { type: string; payload: Record<string, string> }[];
}
interface Goal { status: string; plan_source: string; tasks: { status: string; needs_approval: boolean }[] }

const state = async (request: APIRequestContext): Promise<State> => (await request.get(`${API}/state`)).json();
const goal = async (request: APIRequestContext, id: string): Promise<Goal> => (await request.get(`${API}/goals/${id}`)).json();
const summary = (page: Page) => page.getByTestId("summary");

/** Open the page and wait until it has switched from the recorded trace to the live backend. */
async function openLive(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("pill")).toHaveText("Live");
  await expect(page.getByTestId("mode")).toHaveText("Live stream");
}

/** Type a goal and press Plan it, the way a visitor does. Returns the goal id the API created. */
async function planGoal(page: Page, prompt: string): Promise<string> {
  const created = page.waitForResponse((r) => r.url().endsWith("/goals") && r.request().method() === "POST");
  await page.getByRole("textbox").fill(prompt);
  await page.getByRole("button", { name: "Plan it" }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  return (await res.json()).id;
}

async function approveFromTheMap(page: Page) {
  const cards = page.getByRole("region", { name: "Approvals needed" });
  await expect(cards).toBeVisible({ timeout: 45_000 });
  await expect(summary(page)).toContainText("awaiting approval");
  await cards.getByRole("button", { name: "Approve" }).first().click();
}

async function expectGoalSucceeded(request: APIRequestContext, id: string) {
  await expect.poll(async () => (await goal(request, id)).status, { timeout: 45_000 }).toBe("succeeded");
  const g = await goal(request, id);
  expect(g.plan_source).toBe("mock"); // offline: no key, so the mock planner planned it
  expect(g.tasks.length).toBeGreaterThan(0);
  expect(g.tasks.every((t) => t.status === "succeeded")).toBe(true);
}

test("a typed goal is planned, runs on the workers, waits for approval, and finishes", async ({ page, request }) => {
  await openLive(page);
  await expect(summary(page)).toContainText("3 workers");

  const id = await planGoal(page, "Plan a weekend in Lisbon");
  // the planner job and the first tasks run: workers turn busy on the map
  await expect(summary(page)).toContainText(/[1-9] busy/);
  await expect(page.locator(".goal-card")).toContainText("Gemini isn’t configured");
  await expect(page.getByRole("region", { name: "Approvals needed" })).toBeVisible({ timeout: 45_000 });
  // Another visitor submits while this tab waits for a human decision.
  const other = await request.post(`${API}/goals`, { data: { preset: "happy-path" } });
  expect(other.status()).toBe(201);
  const otherId = (await other.json()).id;
  await page.reload();
  await expect(page.getByTestId("mode")).toHaveText("Live stream");
  await expect(page.locator(".goal-card")).toContainText("Plan a weekend in Lisbon");
  await expect(page.locator(".goal-card")).toContainText("Gemini isn’t configured");
  await expect(page.getByTestId("pipeline")).toContainText("needs approval");
  await page.getByTestId("pipeline").getByRole("button", { name: "Approve" }).click();

  await expectGoalSucceeded(request, id);
  await page.getByText("Task results", { exact: true }).click();
  await expect(page.locator(".task-results strong")).toHaveCount(4);
  await expect(page.locator(".task-results .result-source")).toHaveText(["Demo", "Demo", "Demo", "Demo"]);
  await expect(page.locator(".final-result")).toContainText("Review and publish");
  await expect(page.getByRole("button", { name: "Copy result" })).toBeVisible();
  await expect(page.locator(".result-step[open]")).toHaveCount(0);
  await page.locator(".result-step summary").first().click();
  await expect(page.locator(".result-step[open] p")).toContainText("[mock] result for");
  await expect(page.locator(".task-results")).toContainText("[mock] result for");
  const otherCard = page.locator(".approvals .card").filter({ hasText: otherId.slice(0, 8) });
  await expect(otherCard).toBeVisible({ timeout: 45_000 });
  expect((await goal(request, otherId)).status).toBe("running");
  await otherCard.getByRole("button", { name: "Approve" }).click();
  await expect.poll(async () => (await goal(request, otherId)).status, { timeout: 45_000 }).toBe("succeeded");
  await expect(page.getByRole("region", { name: "Approvals needed" })).toHaveCount(0);
  await expect(summary(page)).toContainText("0 queued");
  await expect(summary(page)).toContainText("0 dead");
  await page.screenshot({ path: "test-results/fullstack/goal-done.png" });
});

test("the guided demo stops only its own job, recovers it and restores the crew", async ({ page, request }) => {
  await openLive(page);
  const before = (await state(request)).workers;
  const created = page.waitForResponse((r) => r.url().endsWith("/goals") && r.request().method() === "POST");
  const killed = page.waitForResponse((r) => r.url().endsWith("/chaos/kill") && r.request().method() === "POST");
  await page.getByTestId("run-chaos-demo").click();
  const res = await created;
  expect(res.status()).toBe(201);
  expect(res.request().postDataJSON()).toEqual({ preset: "chaos-recovery" });
  const id = (await res.json()).id;
  const stop = await killed;
  expect(stop.status()).toBe(200);
  const { worker_id: worker, expected_job_id: job } = stop.request().postDataJSON();
  expect(before.map((w) => w.id)).toContain(worker);
  expect(job).toBeTruthy();
  await expect(page.getByTestId("recovery-timer")).toBeVisible();
  const banner = page.getByTestId("chaos-demo-banner");
  await expect(banner).toContainText("Human approval gate reached", { timeout: 45_000 });
  const after = await state(request);
  expect(after.workers).toHaveLength(before.length);
  expect(after.workers.some((w) => w.id === worker)).toBe(false);
  expect(after.events.some((e) => e.type === "task.queued" && e.payload.goal_id === id && e.payload.job_id === job)).toBe(true);
  const recovery = after.events.find((e) => e.type === "job.recovered" && e.payload.job_id === job);
  expect(recovery?.payload.previous_worker).toBe(worker);
  expect(after.workers.map((w) => w.id)).toContain(recovery?.payload.new_worker);
  await expect(page.getByTestId("pipeline").locator(".spotlight")).toContainText("Guided Demo");
  await approveFromTheMap(page);
  await expect(banner).toContainText("Demo complete");
  const result = await goal(request, id);
  expect(result.plan_source).toBe("fixed");
  expect(result.status).toBe("succeeded");
  expect(result.tasks).toHaveLength(5);
  expect(result.tasks.every((t) => t.status === "succeeded")).toBe(true);
  await expect(summary(page)).toContainText("3 workers");
});

test("a worker killed mid-job: its job is reclaimed by another worker and the goal still finishes", async ({ page, request }) => {
  await openLive(page);
  const id = await planGoal(page, "Plan a trip to Montreal");

  // Find a worker that is really inside a task (a task runs 2 s; the planner job is quick), so
  // require the same job on the same worker on two reads 300 ms apart.
  let victim = "";
  let jobId = "";
  await expect
    .poll(async () => {
      const a = await state(request);
      await page.waitForTimeout(300);
      const b = await state(request);
      const w = b.workers.find((x) => x.job_id && a.workers.some((y) => y.id === x.id && y.job_id === x.job_id));
      if (w) [victim, jobId] = [w.id, w.job_id!];
      return victim;
    }, { timeout: 30_000 })
    .not.toBe("");

  // Kill it from the chaos panel inside Chaos & DLQ tab: a crash, so its Redis message stays unacknowledged.
  await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
  await page.locator('section[aria-labelledby="chaos-h"] select').selectOption(victim);
  await page.getByRole("button", { name: "Kill worker" }).click();
  await expect(summary(page)).toContainText("2 workers");

  // After the lease (2.5 s here), recovery hands the same job to a surviving worker (XAUTOCLAIM).
  await expect
    .poll(async () => (await state(request)).workers.some((w) => w.id !== victim && w.job_id === jobId), {
      timeout: 20_000,
      intervals: [100],
    })
    .toBe(true);

  await approveFromTheMap(page);
  await expectGoalSucceeded(request, id);
  expect((await state(request)).queue.dead ?? 0).toBe(0);

  // Put the town back to three workers with the Start button.
  await page.locator('section[aria-labelledby="chaos-h"] select').selectOption("");
  await page.getByRole("button", { name: "Start worker" }).click();
  await expect(summary(page)).toContainText("3 workers");
});

test("a flood of mock jobs is queued, drained by the workers, and none are lost", async ({ page, request }) => {
  await openLive(page);
  const before = (await state(request)).queue.succeeded ?? 0;
  const count = 12;

  await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
  const flood = page.locator('section[aria-labelledby="chaos-h"] input[type="number"]');
  await flood.fill(String(count));
  await page.getByRole("button", { name: `Flood ${count} mock jobs` }).click();

  await expect
    .poll(async () => (await state(request)).queue.succeeded ?? 0, { timeout: 45_000 })
    .toBe(before + count);
  const q = (await state(request)).queue;
  expect([q.queued ?? 0, q.running ?? 0, q.retrying ?? 0, q.dead ?? 0]).toEqual([0, 0, 0, 0]);
  await expect(summary(page)).toContainText("0 queued");
});
