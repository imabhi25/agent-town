// Record a real local run for docs/demo.gif. Use disposable local Postgres and Redis.
// In separate terminals, from the project root (the first command empties the test databases):
//   python scripts/e2e_backend.py
//   cd web && VITE_API_URL=http://127.0.0.1:8000 npm run dev -- --port 4174 --strictPort
//   cd web && DEMO_WEB_PORT=4174 node scripts/record-demo.mjs /tmp/agent-town-demo
// Set E2E_API_PORT for both the API and recorder if using another API port. Match VITE_API_URL.
// Set CHROMIUM_PATH if Playwright's Chromium is unavailable. Render the frames from web/ with:
//   ffmpeg -f concat -i /tmp/agent-town-demo/frames.txt -vf "setpts=PTS/1.2,fps=10,scale=960:-1:\
//     flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];\
//     [b][p]paletteuse=dither=none:diff_mode=rectangle" ../docs/demo.gif
//
// Only the numbered captions are added by the recorder. The page and workers run normally.
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const out = process.argv[2] ?? "demo-recording";
const apiPort = Number(process.env.E2E_API_PORT ?? 8000);
const webPort = Number(process.env.DEMO_WEB_PORT ?? 5173);
const api = `http://127.0.0.1:${apiPort}`;
const web = `http://localhost:${webPort}`;
const viewport = { width: 1280, height: 800 };

async function read(path) {
  const res = await fetch(api + path, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`${path} failed (${res.status})`);
  return res.json();
}

async function waitForState(description, find) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const result = find(await read("/state"));
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function startRecording(page) {
  mkdirSync(`${out}/frames`, { recursive: true });
  const frames = [];
  const cdp = await page.context().newCDPSession(page);
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const file = `frames/${String(frames.length).padStart(5, "0")}.png`;
    writeFileSync(`${out}/${file}`, Buffer.from(data, "base64"));
    frames.push({ file, t: metadata.timestamp });
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", {
    format: "png", maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1,
  });
  return async () => {
    await cdp.send("Page.stopScreencast");
    if (!frames.length) throw new Error("No frames recorded");
    const list = ["ffconcat version 1.0"];
    frames.forEach((frame, i) => {
      const next = frames[i + 1]?.t ?? frame.t + 0.1;
      list.push(`file ${frame.file}`, `duration ${Math.max(0.01, next - frame.t).toFixed(3)}`);
    });
    list.push(`file ${frames.at(-1).file}`);
    writeFileSync(`${out}/frames.txt`, list.join("\n") + "\n");
    console.log(`${frames.length} frames in ${out}/frames.txt`);
  };
}

async function record(page) {
  // Never post a goal or a chaos action to a hosted API from a local build.
  await page.route("**/*", (route) => {
    const { hostname, port } = new URL(route.request().url());
    if (!["localhost", "127.0.0.1"].includes(hostname) || ![apiPort, webPort].includes(Number(port))) {
      return route.abort();
    }
    return route.continue();
  });
  const caption = async (message) => {
    console.log(message);
    await page.evaluate((text) => {
      let el = document.getElementById("demo-cap");
      if (!el) {
        el = document.createElement("div");
        el.id = "demo-cap";
        el.style.cssText = [
          "position:fixed", "left:50%", "top:70px", "transform:translateX(-50%)", "z-index:9999",
          "background:#27233f", "color:white", "font:600 18px system-ui,sans-serif", "padding:9px 18px",
          "border-radius:12px", "box-shadow:0 4px 16px #20184022", "pointer-events:none",
        ].join(";");
        document.body.appendChild(el);
      }
      el.textContent = text;
    }, message);
  };
  await page.goto(`${web}/?view=3d`);
  await page.getByTestId("mode").filter({ hasText: "Live stream" }).waitFor();
  await page.waitForFunction(() => window.__town3d?.frames > 3);
  const goalBox = page.getByRole("textbox", { name: "Custom goal" });
  await goalBox.waitFor();
  const initial = await read("/state");
  if (initial.goals.length || initial.queue.depth || initial.queue.running || initial.workers.length < 2) {
    throw new Error("Use a fresh local stack with at least two workers");
  }

  const stop = await startRecording(page);
  await caption("1. Start with a goal");
  await goalBox.fill("Plan a weekend in Lisbon");
  await delay(1_200);
  const created = page.waitForResponse((r) => r.url().endsWith("/goals") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Plan it" }).click();
  const response = await created;
  if (response.status() !== 201) throw new Error(`Goal creation failed (${response.status()})`);
  const { id } = await response.json();
  await caption("2. Workers pick up tasks from Redis");
  await page.getByRole("tab", { name: /Chaos & DLQ/ }).click();
  const task = await waitForState("parallel tasks", (s) => {
    const busy = s.tasks.filter((t) => t.goal_id === id && t.job_status === "running" && t.worker);
    return busy.length >= 2 && busy[0];
  });
  // The local two-second task is short. Avoid waiting for two stable animation
  // frames on a software-rendered WebGL canvas, and verify the stop on the API.
  await page.getByRole("combobox", { name: "Worker" }).selectOption(task.worker, { force: true });
  await page.getByRole("button", { name: "Kill worker" }).click({ force: true });
  await waitForState("worker stop", (s) => {
    if (s.workers.some((w) => w.id === task.worker)) return false;
    const stopped = s.tasks.find((t) => t.job_id === task.job_id);
    if (stopped?.job_status !== "running" || stopped.worker !== task.worker) {
      throw new Error("Missed the running task. Start the local stack again with longer task timings.");
    }
    return true;
  });
  await caption("3. A worker stops mid-task");
  await waitForState("another worker to reclaim the job", (s) => s.events.some((e) =>
    e.type === "job.recovered" && e.payload.job_id === task.job_id &&
    e.payload.previous_worker === task.worker && e.payload.new_worker !== task.worker));
  await caption("4. Another worker reclaims the task");
  await delay(1_350);

  await page.getByRole("button", { name: "Start worker" }).click();
  await waitForState("a replacement worker", (s) => s.workers.length === initial.workers.length);
  await caption("5. A new worker restores the crew");
  await delay(1_100);
  await page.getByRole("tab", { name: "Demo" }).click();
  const pipeline = page.getByTestId("pipeline");
  const approve = pipeline.getByRole("button", { name: "Approve" });
  await approve.waitFor();
  await caption("6. The last task waits for approval");
  await delay(1_300);
  await approve.click();
  await caption("7. Approval starts the last task");
  await pipeline.getByText(/Town built/).waitFor();
  const goal = await read(`/goals/${id}`);
  if (goal.status !== "succeeded" || !goal.tasks.length || goal.result?.tasks?.length !== goal.tasks.length) {
    throw new Error("The completed tasks did not all produce outputs");
  }
  await caption(`${goal.tasks.length} tasks complete · One result stored per task`);
  await delay(2_200);
  await stop();
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  await record(await browser.newPage({ viewport }));
} finally {
  await browser.close();
}
