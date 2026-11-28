"""Startup reconcile: Redis may lose data (free tiers evict or reset, a flush, a restore), but
Postgres is the source of truth. Any job that Postgres says is still in flight (queued, running,
retrying) but that is on neither the jobs stream nor the delayed set is put back through the
outbox, so the dispatcher publishes it again. Re-publishing a job that was in fact fine is safe
(completion is idempotent), so this errs on the side of re-enqueueing.

It also refills an empty events stream with the most recent events so new clients still get a
snapshot with history.

Noticing the loss while running (the chaos campaign showed startup alone is not enough: a wipe
while workers run lost a third of the jobs, because nothing restarted to reconcile). A marker key
in Redis says "a reconcile finished after the last data loss":

  1. SET marker "pending:<token>"      (before looking at Redis)
  2. read Redis, re-enqueue what is missing, commit
  3. marker: "pending:<token>" -> "ok", only if it still holds our token (compare-and-set)

A wipe deletes the marker, so workers (which check it every recovery interval) see it is not
"ok" and reconcile. A wipe at any point during 1-3 deletes our token, so step 3 does nothing and
the next check reconciles again. A reconciler killed before step 3 leaves "pending", which also
triggers a new reconcile. So "ok" is only ever set by a reconcile that read Redis after the most
recent loss. A pg advisory lock makes concurrent reconciles take turns, so the second sees the
first's outbox rows and does not add more.
"""

import logging
import uuid

import asyncpg
from redis.asyncio import Redis

from app.dispatcher import STREAM
from app.event_publisher import EVENTS_STREAM
from app.events import add_event
from app.retry import DELAYED_KEY

log = logging.getLogger("reconcile")

REPUBLISH_EVENTS = 200
MARKER = "reconcile:ok"
_LOCK = 7_301_975  # pg_advisory_xact_lock key: one reconcile at a time
# Step 3 above: set "ok" only if the marker still holds this run's token.
_FINISH = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('SET', KEYS[1], 'ok') and 1
end
return 0
"""


async def _job_ids_in_redis(redis: Redis) -> set[str]:
    present: set[str] = set(await redis.zrange(DELAYED_KEY, 0, -1))
    start = "-"
    while True:
        entries = await redis.xrange(STREAM, min=start, max="+", count=1000)
        if not entries:
            break
        present.update(f["job_id"] for _, f in entries if "job_id" in f)
        if len(entries) < 1000:
            break
        start = "(" + entries[-1][0]
    return present


async def reconcile(pool: asyncpg.Pool, redis: Redis) -> dict:
    """Returns {"jobs": n re-enqueued, "events": n marked for republish}."""
    token = f"pending:{uuid.uuid4().hex}"
    await redis.set(MARKER, token)  # step 1: BEFORE reading Redis
    requeued = 0
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock($1)", _LOCK)
        in_flight = await conn.fetch(
            "SELECT id FROM jobs WHERE status IN ('queued', 'running', 'retrying')"
        )
        if in_flight:
            present = await _job_ids_in_redis(redis)
            waiting = {
                str(r["job_id"])
                for r in await conn.fetch("SELECT job_id FROM outbox WHERE published_at IS NULL")
            }
            for r in in_flight:
                job_id = str(r["id"])
                if job_id in present or job_id in waiting:
                    continue
                await conn.execute("INSERT INTO outbox (job_id) VALUES ($1)", r["id"])
                await add_event(conn, "job.reconciled", {"job_id": job_id})
                requeued += 1

    republished = 0
    if await redis.xlen(EVENTS_STREAM) == 0:
        republished = int(
            (
                await pool.execute(
                    """
                    UPDATE events SET published_at = NULL
                    WHERE id IN (SELECT id FROM events ORDER BY id DESC LIMIT $1)
                    """,
                    REPUBLISH_EVENTS,
                )
            ).split()[-1]
        )
    if requeued or republished:
        log.warning("reconcile: re-enqueued %d jobs, republishing %d events", requeued, republished)
    await redis.eval(_FINISH, 1, MARKER, token)  # step 3: committed above, now mark it done
    return {"jobs": requeued, "events": republished}


async def reconcile_if_needed(pool: asyncpg.Pool, redis: Redis) -> dict | None:
    """Reconcile unless the marker says one already ran since Redis last lost data. One GET in
    the normal case. Workers call this every recovery interval."""
    if await redis.get(MARKER) == "ok":
        return None
    log.warning("reconcile marker missing: Redis may have lost data; reconciling")
    return await reconcile(pool, redis)
