#!/usr/bin/env bash
# One benchmark run against the LOCAL stack (Postgres + Redis on this machine, API with embedded
# workers on BENCH_API_PORT, default 8000). It WIPES the job tables and selected Redis DB.
# Set TEST_DATABASE_URL and TEST_REDIS_URL to override the local DATABASE_URL and REDIS_URL.
#
#   bench/run.sh rate  <workers> <req_per_sec> <duration>     e.g. bench/run.sh rate 4 300 20s
#   bench/run.sh burst <workers> <total_jobs>                 e.g. bench/run.sh burst 8 2000
#
# Needs: k6, psql, python with the project installed. Prints one JSON line.
set -euo pipefail
MODE=$1; WORKERS=$2; A=$3; B=${4:-20s}
if [[ ! $MODE =~ ^(burst|rate)$ || ! $WORKERS =~ ^[1-9][0-9]*$ || ! $A =~ ^[1-9][0-9]*$ ]]; then
  echo "Usage: bench/run.sh burst|rate workers jobs_or_rate [duration]" >&2
  exit 2
fi
export DATABASE_URL=${TEST_DATABASE_URL:-${DATABASE_URL:-}} REDIS_URL=${TEST_REDIS_URL:-${REDIS_URL:-}}
: "${DATABASE_URL:?set DATABASE_URL}" "${REDIS_URL:?set REDIS_URL}"
PY=${PY:-python}
cd "$(dirname "$0")/.."

# Neither an inherited BASE nor an occupied port should send the load to a different API.
export BENCH_API_PORT=${BENCH_API_PORT:-8000}
export BASE="http://127.0.0.1:$BENCH_API_PORT"
export EMBEDDED_WORKERS=true WORKER_COUNT=$WORKERS PLANNER=fixed GEMINI_API_KEY=""
export LIVE_DEMO=false LOAD_GENERATOR=false AUTO_MIGRATE=false
unset PGHOSTADDR PGSERVICE
"$PY" - <<'PYEOF'
import os, shutil, socket
from app.scratch import check_local

for name in ("DATABASE_URL", "REDIS_URL"):
    check_local(os.environ[name])
for binary in ("psql", "curl", "k6"):
    if not shutil.which(binary):
        raise SystemExit(f"{binary} is required before resetting the benchmark databases")
port = os.environ["BENCH_API_PORT"]
if not port.isdecimal() or not 1 <= int(port) <= 65535:
    raise SystemExit("invalid BENCH_API_PORT")
with socket.socket() as sock:
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", int(port)))
from app.config import settings  # validate the API profile before touching either database
import redis
redis.from_url(os.environ["REDIS_URL"]).flushdb()
PYEOF
psql -X "$DATABASE_URL" -qc "TRUNCATE goals, tasks, jobs, job_outputs, outbox, events CASCADE"

OUT=$(mktemp)
"$PY" -m uvicorn app.main:app --host 127.0.0.1 --port "$BENCH_API_PORT" --log-level warning &
API=$!
stop_benchmark_api() {
  kill "$API" 2>/dev/null || true
  wait "$API" 2>/dev/null || true
  rm -f "$OUT"
}
trap stop_benchmark_api EXIT
for _ in $(seq 60); do
  kill -0 "$API" || exit 1
  curl -sf "$BASE/healthz" >/dev/null && break
  sleep 0.5
done
curl -fsS "$BASE/healthz" >/dev/null

if [ "$MODE" = burst ]; then
  MODE=burst TOTAL=$A OUT=$OUT k6 run -q bench/jobs.js >/dev/null
else
  MODE=rate RATE=$A DURATION=$B OUT=$OUT k6 run -q bench/jobs.js >/dev/null
fi

# Wait for the workers to drain the queue.
for _ in $(seq 600); do
  left=$(psql -X "$DATABASE_URL" -Atc "SELECT count(*) FROM jobs WHERE status NOT IN ('succeeded','dead')")
  [ "$left" = 0 ] && break; sleep 0.5
done

if [ "$left" != 0 ]; then
  echo "$left jobs still pending after five minutes" >&2
  exit 1
fi
ENGINE=$(psql -X "$DATABASE_URL" -At -F, -c "
  SELECT count(*) FILTER (WHERE status='succeeded'), count(*) FILTER (WHERE status='dead'),
         round(extract(epoch FROM max(completed_at)-min(created_at))::numeric,2),
         round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at-created_at))*1000)::numeric,0),
         round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at-created_at))*1000)::numeric,0),
         round((percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM completed_at-created_at))*1000)::numeric,0),
         (SELECT count(*) FROM job_outputs), (SELECT count(*) FROM jobs),
         (SELECT count(*) FROM events WHERE type='job.succeeded')
  FROM jobs")
"$PY" - "$MODE" "$WORKERS" "$ENGINE" "$OUT" <<'PYEOF'
import json, sys
mode, workers, engine, out = sys.argv[1:5]
ok, dead, secs, p50, p95, p99, outputs, jobs, succ_events = engine.split(",")
api = json.load(open(out))
secs = float(secs)
print(json.dumps({
  "mode": mode, "workers": int(workers), "jobs": int(jobs), "succeeded": int(ok), "dead": int(dead),
  "api": {k: api[k] for k in ("req_per_sec", "p50_ms", "p95_ms", "p99_ms", "failed_rate", "dropped_iterations")},
  "first_create_to_last_done_s": secs, "engine_jobs_per_sec": round(int(ok) / secs, 1) if secs else None,
  "e2e_ms": {"p50": int(p50), "p95": int(p95), "p99": int(p99)},
  "one_output_per_job": int(outputs) == int(jobs), "one_success_event_per_job": int(succ_events) == int(ok),
}))
PYEOF
