"""Start a clean local backend for the full-stack Playwright tests (web/e2e-fullstack/).

    python scripts/e2e_backend.py            # port 8000; Playwright starts it for you

It empties the job tables and the Redis database, then runs the real API with embedded workers,
the mock planner (PLANNER=gemini with no key) and short crash-recovery timings, so a killed worker's
job is reclaimed in about 3 seconds instead of 15. Nothing is mocked between the browser and
Postgres: the page talks to this API over HTTP and the WebSocket, exactly like production.

It refuses to wipe anything that is not on localhost, so pointing DATABASE_URL at Neon by mistake
cannot delete the live demo's data.
"""

import asyncio
import os
import sys
from urllib.parse import urlparse

# The settings are read when app.config is imported, so main() sets these before importing the
# app. setdefault: a caller can still override any of them from the environment.
E2E_ENV = {
    "PLANNER": "gemini",  # accepts typed goals ...
    "GEMINI_API_KEY": "",  # ... and with no key the mock planner plans them: offline, no quota
    "EMBEDDED_WORKERS": "true",  # the chaos panel kills and starts workers inside the API
    "WORKER_COUNT": "3",
    "MOCK_MIN_LATENCY": "1.5",  # a task runs long enough for the test to kill its worker
    "MOCK_MAX_LATENCY": "2.0",
    "TASK_BUILD_SECONDS": "0",  # skip the cosmetic "building" delay where the backend has one
    "HEARTBEAT_INTERVAL": "0.5",
    "HEARTBEAT_TTL": "1.5",
    "LEASE_SECONDS": "2.5",
    "RECOVERY_INTERVAL": "0.5",
    "GOAL_RATE_CAPACITY": "100",  # every test posts from 127.0.0.1; do not rate-limit ourselves
    "CORS_ORIGINS": "http://localhost:4174",  # the vite preview server in playwright.fullstack
}

TABLES = "TRUNCATE goals, tasks, jobs, job_outputs, outbox, events CASCADE"
LOCAL = {"localhost", "127.0.0.1", "::1"}


def check_local(url: str) -> None:
    """Exit unless the URL points at this machine."""
    host = urlparse(url).hostname
    if host not in LOCAL:
        sys.exit(f"e2e_backend: refusing to reset {host!r}; it only wipes a localhost database")


async def reset() -> None:
    from redis.asyncio import from_url

    from app.config import settings
    from app.db import create_pool

    check_local(settings.database_url)
    check_local(settings.redis_url)
    pool = await create_pool()
    try:
        await pool.execute(TABLES)
    finally:
        await pool.close()
    redis = from_url(settings.redis_url)
    try:
        await redis.flushdb()  # streams, consumer groups, heartbeats, budgets: a fresh start
    finally:
        await redis.aclose()


def main() -> None:
    for key, value in E2E_ENV.items():
        os.environ.setdefault(key, value)
    import uvicorn

    asyncio.run(reset())
    uvicorn.run(
        "app.main:app",
        host="127.0.0.1",
        port=int(os.environ.get("E2E_API_PORT", "8000")),
        log_level="warning",
    )


if __name__ == "__main__":
    main()
