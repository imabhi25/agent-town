"""Reconcile while running: the marker that tells workers Redis lost its data (app/reconcile.py)."""

import asyncio

from helpers import CountingMock, _make_job, _wait_for

import app.reconcile as rec
from app.dispatcher import publish_pending
from app.reconcile import MARKER, reconcile, reconcile_if_needed
from app.recovery import RecoveryConfig
from app.worker import WorkerPool


async def test_marker_is_ok_after_reconcile_and_skips_the_next_one(client, pool, redis):
    assert await redis.get(MARKER) is None  # fresh Redis: never reconciled
    await reconcile(pool, redis)
    assert await redis.get(MARKER) == "ok"
    assert await reconcile_if_needed(pool, redis) is None  # one GET, nothing else


async def test_a_flush_removes_the_marker_so_the_lost_job_is_requeued(client, pool, redis):
    job_id = await _make_job(client, "k")
    await publish_pending(pool, redis)
    await reconcile(pool, redis)
    assert await reconcile_if_needed(pool, redis) is None

    await redis.flushall()  # Redis loses the job's message and the marker
    assert (await reconcile_if_needed(pool, redis))["jobs"] == 1
    assert (
        await pool.fetchval(
            "SELECT count(*) FROM outbox WHERE job_id = $1::uuid AND published_at IS NULL", job_id
        )
        == 1
    )
    assert await reconcile_if_needed(pool, redis) is None


async def test_a_flush_during_reconcile_leaves_the_marker_unset(client, pool, redis, monkeypatch):
    """Redis is wiped AFTER reconcile has read it: what it read is stale, so it must not mark
    itself done. The next check reconciles again and finds the job."""
    await _make_job(client, "k")
    await publish_pending(pool, redis)
    real = rec._job_ids_in_redis

    async def read_then_wipe(r):
        present = await real(r)  # sees the job in the stream...
        await r.flushall()  # ...which is then lost
        return present

    monkeypatch.setattr(rec, "_job_ids_in_redis", read_then_wipe)
    assert (await reconcile(pool, redis))["jobs"] == 0
    assert await redis.get(MARKER) is None  # compare-and-set found its token gone
    monkeypatch.setattr(rec, "_job_ids_in_redis", real)
    assert (await reconcile_if_needed(pool, redis))["jobs"] == 1


async def test_a_reconciler_that_dies_before_finishing_leaves_pending(
    client, pool, redis, monkeypatch
):
    async def crash(r):
        raise RuntimeError("killed mid-reconcile")

    monkeypatch.setattr(rec, "_job_ids_in_redis", crash)
    await _make_job(client, "k")
    try:
        await reconcile(pool, redis)
    except RuntimeError:
        pass
    assert (await redis.get(MARKER)).startswith("pending:")  # not "ok": the next check redoes it


FAST = RecoveryConfig(lease=0.6, interval=0.1, heartbeat_interval=0.05, heartbeat_ttl=0.4)


async def test_running_workers_recover_jobs_after_redis_loses_everything(client, pool, redis):
    """No process restarts: the running workers notice the missing marker on their own."""
    workers = WorkerPool(pool, redis, CountingMock(), size=2, block_ms=50, recovery=FAST)
    await workers.start()
    try:
        await _wait_for(lambda: redis.get(MARKER))  # the first recovery pass reconciled
        # Jobs the dispatcher already published, whose messages are then lost with Redis:
        # mark the outbox rows published without the XADD, then wipe.
        ids = [await _make_job(client, f"k{i}") for i in range(5)]
        await pool.execute("UPDATE outbox SET published_at = now()")
        await redis.flushall()

        async def dispatch_until_done() -> None:
            while await pool.fetchval(
                "SELECT count(*) FROM jobs WHERE id = ANY($1::uuid[]) AND status <> 'succeeded'",
                ids,
            ):
                await publish_pending(pool, redis)
                await asyncio.sleep(0.05)

        await asyncio.wait_for(dispatch_until_done(), timeout=6)
        assert await pool.fetchval("SELECT count(*) FROM events WHERE type = 'job.reconciled'") == 5
    finally:
        await workers.stop()
