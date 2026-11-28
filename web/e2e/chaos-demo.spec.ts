import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

let seq = 100;
const ev = (type: string, payload: Record<string, unknown> = {}) => {
  seq++;
  return { id: seq, stream_id: `${seq}-0`, type, payload, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString() };
};

const liveSnapshot = {
  type: "snapshot",
  goals: [],
  tasks: [],
  workers: [{ id: "worker-1", job_id: null }, { id: "worker-2", job_id: null }],
  queue: { depth: 0, queued: 0, retrying: 0, running: 0, succeeded: 0, dead: 0 },
  stats: {},
  dead_jobs: [],
  events: [],
  last_event_id: "0-0",
};

async function setupLiveBackend(page: Page) {
  let ws!: WebSocketRoute;
  const posts: { url: string; body: unknown }[] = [];
  const connected = new Promise<void>((resolve) => {
    void page.routeWebSocket(/\/ws$/, (route) => {
      ws = route;
      route.send(JSON.stringify(liveSnapshot));
      resolve();
    });
  });
  await page.route("**/healthz", (r) => r.fulfill({ json: { status: "ok", live: true, sleeping: false } }));
  await page.route("**/config", (r) => r.fulfill({ json: { planner: "fixed", presets: [] } }));
  await page.route("**/goals", async (r) => {
    posts.push({ url: "/goals", body: r.request().postDataJSON() });
    await r.fulfill({ status: 201, json: { id: "g-chaos", status: "planning" } });
  });
  await page.route(/\/(chaos|tasks)\//, async (r) => {
    posts.push({ url: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
    await r.fulfill({ json: { ok: true } });
  });
  return {
    connected,
    posts,
    send: (...events: ReturnType<typeof ev>[]) => ws.send(JSON.stringify({ type: "events", events })),
  };
}

test("recorded mode disables Run Chaos Demo while waking and prompts when connected", async ({ page }) => {
  await page.route("**/healthz", (r) => r.abort("connectionrefused"));
  await page.routeWebSocket(/\/ws$/, (ws) => ws.close());
  await page.goto("/");
  const btn = page.getByTestId("run-chaos-demo");
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveAttribute("title", /recorded-replay mode/i);
});

test("prompts to switch to live when user is on a recorded preset and backend is connected", async ({ page }) => {
  const server = await setupLiveBackend(page);
  await page.goto("/");
  await server.connected;
  await page.getByRole("button", { name: "Recorded", exact: true }).click();
  await expect(page.getByTestId("mode")).toHaveText("Showing: recorded trace");

  const btn = page.getByTestId("run-chaos-demo");
  await expect(btn).toBeEnabled();
  await btn.click();

  const banner = page.getByTestId("chaos-demo-banner");
  await expect(banner).toContainText(/recorded replay/i);
  await banner.getByRole("button", { name: /Switch to Live/i }).click();
  await expect(page.getByTestId("mode")).toHaveText("Showing: live");
  await expect.poll(() => server.posts.map((p) => p.url)).toContain("/goals");
});

test("runs the full 1-click Guided Chaos Demo in live mode (desktop and mobile)", async ({ page }) => {
  const server = await setupLiveBackend(page);
  await page.goto("/");
  await server.connected;
  await expect(page.getByTestId("mode")).toHaveText("Showing: live");

  await page.getByTestId("run-chaos-demo").click();
  await expect.poll(() => server.posts.find((p) => p.url === "/goals")?.body).toEqual({ preset: "chaos-recovery" });

  const banner = page.getByTestId("chaos-demo-banner");
  await expect(banner).toContainText(/waiting for a worker/i);

  // Worker picks up a task -> UI triggers /chaos/kill mid-job
  server.send(
    ev("goal.created", { goal_id: "g-chaos" }),
    ev("task.created", { goal_id: "g-chaos", task_id: "t1", name: "Collect requirements" }),
    ev("task.created", { goal_id: "g-chaos", task_id: "t5", name: "Publish", needs_approval: true }),
    ev("task.queued", { goal_id: "g-chaos", task_id: "t1", job_id: "j1" }),
    ev("job.started", { job_id: "j1", worker: "worker-1" }),
  );
  await expect.poll(() => server.posts.map((p) => p.url)).toContain("/chaos/kill");
  await expect(page.getByTestId("recovery-timer")).toContainText("XAUTOCLAIM lease");
  await expect(banner).toContainText("worker-1");

  // Reclaim via XAUTOCLAIM, then reach human approval gate
  server.send(
    ev("worker.killed", { worker: "worker-1" }),
    ev("job.recovered", { job_id: "j1", previous_worker: "worker-1", new_worker: "worker-2" }),
    ev("job.started", { job_id: "j1", worker: "worker-2" }),
    ev("job.succeeded", { job_id: "j1", worker: "worker-2" }),
    ev("task.succeeded", { goal_id: "g-chaos", task_id: "t1" }),
    ev("task.awaiting_approval", { goal_id: "g-chaos", task_id: "t5", name: "Publish" }),
  );
  await expect(banner).toContainText(/Human approval gate reached/i);
  const approvals = page.getByRole("region", { name: "Approvals needed" });
  await expect(approvals).toHaveClass(/spotlight/);
  await expect(approvals).toContainText("Guided Demo");

  // Verify no horizontal overflow on a mobile viewport while banner + spotlight approval are visible
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await approvals.getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => server.posts.map((p) => p.url)).toContain("/tasks/t5/approve");

  server.send(
    ev("task.approved", { goal_id: "g-chaos", task_id: "t5" }),
    ev("task.succeeded", { goal_id: "g-chaos", task_id: "t5" }),
    ev("goal.succeeded", { goal_id: "g-chaos" }),
  );
  await expect(banner).toContainText(/Demo complete/i);
  await banner.getByRole("button", { name: "Reset" }).click();
  await expect(banner).toHaveCount(0);
});
