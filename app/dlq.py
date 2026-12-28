"""Dead-letter queue operations."""

import logging
from uuid import UUID

import asyncpg
from redis.asyncio import Redis
from redis.exceptions import RedisError

from app.events import add_event
from app.goals import resume_goal
from app.retry import DLQ_STREAM

log = logging.getLogger("dlq")


async def replay_dlq(pool: asyncpg.Pool, redis: Redis, job_id: UUID | str) -> bool:
    """Give a dead job a fresh retry budget and put it back in the queue.

    Returns False if the job is not dead or its goal cannot be resumed. The reset, outbox row and
    job.replayed event commit together; the dispatcher then publishes the outbox row to the
    stream. Going through the outbox (not a direct XADD) means a crash right after the commit
    cannot lose the job.
    """
    job_id = UUID(str(job_id))
    async with pool.acquire() as conn, conn.transaction():
        job = await conn.fetchrow(
            """
            SELECT type, task_id, payload->>'goal_id' AS goal_id
            FROM jobs WHERE id = $1 AND status = 'dead' FOR UPDATE
            """,
            job_id,
        )
        if job is None:
            return False
        event = {"job_id": str(job_id)}
        if job["type"] in ("planner", "task"):
            if not job["goal_id"] or not await resume_goal(
                conn, UUID(job["goal_id"]), job["task_id"], job["type"]
            ):
                return False
            event["goal_id"] = job["goal_id"]
            if job["task_id"]:
                event["task_id"] = str(job["task_id"])
        await conn.execute(
            """
            UPDATE jobs
            SET status = 'queued', attempts = 0, locked_by = NULL, lock_token = NULL,
                started_at = NULL, completed_at = NULL, updated_at = now()
            WHERE id = $1 AND status = 'dead'
            """,
            job_id,
        )
        await conn.execute("INSERT INTO outbox (job_id) VALUES ($1)", job_id)
        await add_event(conn, "job.replayed", event)

    # Tidy the DLQ view. Best effort: the job's status in Postgres is already authoritative.
    try:
        for entry_id, fields in await redis.xrange(DLQ_STREAM):
            if fields.get("job_id") == str(job_id):
                await redis.xdel(DLQ_STREAM, entry_id)
    except RedisError:
        log.warning("job %s replayed, but Redis DLQ cleanup failed", job_id, exc_info=True)
    return True
