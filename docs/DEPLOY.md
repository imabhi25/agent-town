# Deploying Agent Town on free tiers

```
Browser ──▶ Vercel (static React app, web/)
   │            └─ /traces/*.json: the recorded presets (work with no backend)
   └──▶ Render free web service (Docker): ONE process = API + dispatcher + event publisher + workers
                    ├──▶ Neon free Postgres   (jobs, outbox, events)
                    └──▶ Upstash free Redis   (streams, delayed set, heartbeats, limits)
```

Cost: nothing. No paid service is used, and none is required. Free tiers change, so check each
provider's current limits before you rely on them (the ones this project designs around are noted
below).

## Why one process
A free host gives you one service. `LIVE_DEMO=true` therefore runs the workers inside the API
process (`EMBEDDED_WORKERS`), which is also what lets the chaos buttons kill and start a worker. It
is also why the Dockerfile runs exactly one uvicorn worker: more than one process would each start
their own workers and the chaos controls would only reach one of them.

## Environment variables

Set these on **Render** (dashboard, or `render.yaml` + Blueprint). Secrets are `sync: false` in
`render.yaml`, so Render asks for them and they are never in git.

Manage `PLANNER`, the model IDs and the two daily caps on the **API service**.
[Render preserves omitted keys](https://render.com/docs/blueprint-spec#setting-environment-variables)
on Blueprint sync. Existing services keep their settings, including old model IDs.
Fresh deployments use the defaults below and start with fixed presets.

| Variable | Value | Secret? | Why |
|---|---|---|---|
| `LIVE_DEMO` | `true` | no | Six embedded workers, a 45-second lease, daily caps, up to 100 jobs per flood and sleep when idle |
| `AUTO_MIGRATE` | `true` | no | Neon starts empty; the app applies `migrations/*.sql` at startup |
| `TRUST_FORWARDED_FOR` | `true` | no | Render's proxy sets `X-Forwarded-For`; without it every visitor shares one per-IP limit |
| `PLANNER` | `fixed` | no | Choose `fixed` for a live preset picker or `gemini` for custom prompts. Presets and the guided demo always use mock workers. |
| `DATABASE_URL` | Neon **direct** string ending `?sslmode=require` | **yes** | See "Neon" |
| `REDIS_URL` | Upstash `rediss://default:PASSWORD@HOST:6379` | **yes** | `rediss` = TLS |
| `CORS_ORIGINS` | `https://YOUR-SITE.vercel.app` (no trailing slash) | no | Allowed browser origins for the API and WebSocket. The demo has no user authentication. |
| `GEMINI_API_KEY` | leave empty with `PLANNER=fixed` | **yes** | Not needed (and ignored) when `PLANNER=fixed`. With `PLANNER=gemini`: empty = mock planner only. Server-side only, never in the web app |
| `GEMINI_DAILY_CAP` | `50` | no | Hard daily cap on real Gemini calls; over it, the mock planner runs |
| `GEMINI_MODEL` | `gemini-3.1-flash-lite` | no | Primary model for planning and tasks. |
| `GEMINI_FALLBACK_MODEL` | empty | no | Optional second model on the same Gemini API project. |
| `LIVE_GOALS_DAILY_CAP` | `30` | no | Live goals per UTC day across everyone; over it the API answers 429 |

On **Vercel** (Project Settings, Environment Variables, build time):

| Variable | Value |
|---|---|
| `VITE_API_URL` | `https://YOUR-SERVICE.onrender.com` (no trailing slash) |

That value is public (it ends up in the JavaScript), which is fine: it is a URL, not a secret.

The backend refuses to start with `LIVE_DEMO=true` if `CORS_ORIGINS` is empty, `*`, not `https://`,
points at localhost, has a trailing slash, or if `TRUST_FORWARDED_FOR` is off. A bad deploy fails
in the logs instead of running open.

## Steps (in this order)

1. **Neon**: create a project. Copy the **direct** connection string (the host WITHOUT `-pooler`),
   make sure it ends with `?sslmode=require`.
2. **Upstash**: create a Redis database (any region near Render). Copy the `rediss://` URL from
   the dashboard (Redis connect tab, "TLS").
3. **Render**: New, Blueprint, connect the GitHub repo (it reads `render.yaml`), or New, Web Service,
   Docker, free plan, health check path `/healthz`. Fill in the variables above (leave
   `CORS_ORIGINS` as a placeholder for now). Deploy. Note the service URL.
4. **Vercel**: Import the repo, set **Root Directory** to `web`, add `VITE_API_URL` = the Render
   URL, deploy. Note the site URL.
5. **Render again**: set `CORS_ORIGINS` to the Vercel URL, save (Render redeploys).
6. **Check** (below).

## Check it works
```bash
curl https://YOUR-SERVICE.onrender.com/healthz
# {"status":"ok","live":true,"sleeping":false}   (the first call may take ~1 minute: cold start)
curl https://YOUR-SERVICE.onrender.com/config
# Check the planner, presets, lease_seconds, flood_max and embedded_workers.

curl -s -o /dev/null -w "%{http_code}\n" -X OPTIONS https://YOUR-SERVICE.onrender.com/goals \
  -H "Origin: https://evil.example" -H "Access-Control-Request-Method: POST"
# 400: another site is refused
```
Open the Vercel site. The town plays a recording while the backend wakes. Wait for **Live stream**.
With the default planner, select **Happy path** and click **Run preset**. With the Gemini planner,
enter a sample goal. Approve the final task in **Blueprint** and open **Task results**. For a recovery
test, choose **Run Chaos Demo** and wait for a replacement worker to reclaim the interrupted task.
The live lease is 45 seconds and workers check for expired claims every 30 seconds.

All visitors share the goal list, task outputs, approvals and worker controls. Keep this deployment
for demonstrations using sample data. The browser stores the most recent submitted goal ID in
session storage. On a reload or reconnect, the tab includes the ID in the optional
`goal_id` query parameter on `/ws` and `/state`. Its snapshot can include one additional
goal and its tasks, even after newer goals fill the shared list. This does not grant privacy.

### Verify Gemini

Submit a short fictional goal in **Live** mode. A preset always uses demo workers.
Look for **Gemini planned this goal** and open **Task results** after approval. A successful
end-to-end Gemini run has a **Gemini** label on every output. **Copy result** copies the
original answer, including any formatting. Expand the other tasks to see the supporting work.

In `GET /goals/{id}`, check `plan_source` and each `result.tasks[].output.source` separately.
The planner and workers share the daily cap. The goal, the live `goal.planned` event and
the reconnect snapshot include a `fallback_reason` when the planner uses a demo plan.
Older goals can lack this information. The service never sends the raw provider message.

To move an existing service off a primary returning repeated 503s, set
`GEMINI_MODEL=gemini-3.1-flash-lite` and choose a distinct optional backup such as
`GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite`. Save both values together and deploy.
Identical model IDs disable failover. Leave the backup empty to use just one model.
Check [pricing](https://ai.google.dev/gemini-api/docs/pricing) and
[model availability](https://ai.google.dev/gemini-api/docs/deprecations) for your project.

Verify with a **new** custom goal. A primary-only run has `plan_source: "gemini"` and
`used_backup: false` on the goal, plus `source: "gemini"` and `used_backup: false` on
every task output. Existing results describe the routing at the time they ran.

With a backup configured, the first model gets half the worker timeout. For a timeout,
HTTP 408 or 5xx, the other model can use the remaining time. Every call needs its own
daily budget reservation. The planner has at most two attempts total. HTTP 429 and
authentication errors never trigger a switch. Explicit provider refusals also stop after
the first response, including refusals delivered in an HTTP 200 response.

After a temporary primary failure and a valid backup plan, that planner process starts
new goals on the backup for five minutes. Ordinary backup successes do not extend the
window. The next goal after the window starts on the primary. This uses no background
model calls. The preference for an existing goal is stored with its plan, so its tasks
start on the same model even after a restart or approval. If the backup then becomes
unavailable, a task can try the primary. Check `used_backup` for the plan and each output.

| Reason | What to check |
|---|---|
| `not_configured`, `disabled` | Check the worker's server-side `GEMINI_API_KEY` and `PLANNER`. |
| `daily_cap` | Agent Town resets its budget at midnight UTC. This can also appear on an individual task output. |
| `rate_limited` | Check the Google project's quota and rate limits. |
| `timeout`, `high_demand`, `unavailable` | Check service logs and model availability before submitting another goal. |
| `invalid_plan` | The planner could not validate a task graph from the response. |

## What the free tiers do to the demo
- **Render free** spins the service down after about 15 minutes without traffic and takes from
  about 30 seconds to a couple of minutes to start again. Two things cover that:
  - GitHub schedules `.github/workflows/keep-alive.yml` every 10 minutes starting at minute 3.
    Runs can be delayed or skipped. The check retries failed responses for up to three minutes,
    including temporary 502s and HTML loading pages. It checks for `status: ok` and `live: true`.
    Idle workers can report `sleeping: true` while healthy. `/healthz` touches neither Postgres nor
    Redis and the sleep gate still stops all polling after 5 idle minutes, so this costs no Neon or
    Upstash budget. One always-on free service is about 744 of Render's 750 free instance-hours a
    month: if you add another free Render service, turn the workflow off (Actions, Disable workflow).
    GitHub pauses scheduled workflows after 60 days without repository activity; re-enable it in the
    Actions tab. Set the repository variable `KEEP_ALIVE_URL` if the backend URL changes.
  - The browser lets each health request run for up to 45 seconds. It waits 5 seconds between
    failed requests for the first 3 minutes and 15 seconds thereafter. The recording keeps
    playing until the first live snapshot arrives. A 15-second socket timeout or a dropped
    connection starts another health check after 15 seconds. Choosing a recording, pausing
    or changing playback speed keeps the visitor on that recording until they select **Live**.
- **Neon free** can suspend after work drains. After `IDLE_SLEEP_SECONDS` (300 by default),
  workers may sleep once no jobs or unpublished entries remain. A pending approval can wait
  through sleep. Approving or rejecting the task wakes the dispatcher and event publisher.
- **Upstash free** has a monthly command limit (500K is what the code assumes, `REDIS_MONTHLY_LIMIT`).
  Quiet polling (workers block for 5 seconds, 10s heartbeats) plus a guard that turns live mode off
  at 90% keep the demo inside it. `/healthz` reports `live:false` when the guard has closed live mode;
  the site then stays on recordings. The budget resets at the start of each UTC month.
- **Gemini** is capped per day (`GEMINI_DAILY_CAP`) and falls back to the mock planner. The chaos
  flood button only ever creates mock jobs.

## Neon: direct or pooled?
Use the **direct** host. Neon's `-pooler` host is PgBouncer in transaction mode, which cannot keep
prepared statements, and asyncpg uses them ("prepared statement does not exist"). We open at most
10 connections, so we do not need a pooler. If you must use the pooled host, the app notices
`-pooler` in the name and sets `statement_cache_size=0` itself (`app/db.py`); for another pooler,
set `DB_POOLER=true`.

## Migrations
`AUTO_MIGRATE=true` applies `migrations/*.sql` once each at startup (`app/migrate.py`, history in
`schema_migrations`, one transaction per file, under an advisory lock). To run them from your
laptop instead:
```bash
DATABASE_URL='postgresql://USER:PASSWORD@HOST/DB?sslmode=require' python -m app.migrate
```
It refuses a database that already has tables but no history (it will not guess which files ran).

## Secrets and rotation
- Nothing secret is committed: `python scripts/secret_scan.py` runs in CI and fails on API keys,
  private keys, tokens, a tracked `.env`, or a database/Redis URL with a real password. It only
  reads the current files, not git history: if a secret was ever committed, rotate it.
- The Gemini key lives only in Render's environment. The browser never sees it.
- To rotate: change the value in Neon/Upstash/Google, then update it in Render.

## Pinned dependencies
`requirements.lock` pins every package version the image installs. A newer `redis-py` once changed
a default timeout and broke the workers in the live profile, found only by booting a clean
environment, so deploys use the tested versions. To update them:
```bash
python3.12 -m venv /tmp/v && /tmp/v/bin/pip install -r <(python -c "import tomllib;print('\n'.join(tomllib.load(open('pyproject.toml','rb'))['project']['dependencies']))") \
  && /tmp/v/bin/pip freeze > requirements.lock
```
then run the tests and boot the app before committing.

## Troubleshooting
| Symptom | Likely cause |
|---|---|
| Site says "Live Backend Offline" for minutes | Render cold start or crash: check the Render logs. A startup error from the config check names the variable. Also check the keep-alive workflow is enabled and green in the Actions tab |
| Browser console: CORS error | `CORS_ORIGINS` does not match the site's exact origin (scheme, no trailing slash) |
| WebSocket closes immediately | Same origin problem (the WebSocket origin is checked against `CORS_ORIGINS`) |
| `prepared statement ... does not exist` | `DATABASE_URL` is the pooled host and something bypassed `app/db.py` |
| `SSL` / `connection refused` to Postgres | Missing `?sslmode=require` |
| 429 on goals | The live daily cap or per-IP limit was reached. Recorded presets remain available. |
| `/healthz` says `live:false` | The Redis command-budget guard closed live mode for the month |

## Deployment checks
Local Docker tests cover startup, migrations, the configured CORS policy and the approval flow
through idle sleep. Verify the actual Vercel origin, hosted database TLS, proxy headers and
provider limits after deployment. Check the Render logs for startup errors.
