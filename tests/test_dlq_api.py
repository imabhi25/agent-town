"""POST /dlq/{id}/replay and the dead_jobs list in the snapshot."""

from uuid import uuid4

from helpers import _make_job

from app.hub import build_snapshot
from app.main import app


async def _kill_job(pool, job_id: str) -> None:
    await pool.execute(
        "UPDATE jobs SET status = 'dead', updated_at = now() WHERE id = $1::uuid", job_id
    )


async def test_replay_requeues_a_dead_job(client, pool, redis):
    app.state.redis = redis
    job_id = await _make_job(client, "dead-1")
    await _kill_job(pool, job_id)
    r = await client.post(f"/dlq/{job_id}/replay")
    assert r.status_code == 200 and r.json() == {"id": job_id, "status": "queued"}
    assert await pool.fetchval("SELECT status FROM jobs WHERE id = $1::uuid", job_id) == "queued"
    events = await pool.fetch("SELECT type FROM events WHERE type = 'job.replayed'")
    assert len(events) == 1


async def test_replay_refuses_jobs_that_are_not_dead(client, pool, redis):
    app.state.redis = redis
    job_id = await _make_job(client, "alive-1")
    assert (await client.post(f"/dlq/{job_id}/replay")).status_code == 409
    assert (await client.post(f"/dlq/{uuid4()}/replay")).status_code == 409
    assert (await client.post("/dlq/not-a-uuid/replay")).status_code == 422


async def test_snapshot_lists_dead_jobs_and_replay_removes_them(client, pool, redis):
    app.state.redis = redis
    dead, alive = await _make_job(client, "dead-2"), await _make_job(client, "alive-2")
    await _kill_job(pool, dead)
    snap = await build_snapshot(pool, redis, worker_ids=[])
    assert [d["job_id"] for d in snap["dead_jobs"]] == [dead]
    assert alive not in [d["job_id"] for d in snap["dead_jobs"]]
    await client.post(f"/dlq/{dead}/replay")
    assert (await build_snapshot(pool, redis, worker_ids=[]))["dead_jobs"] == []


async def test_replay_is_successful_even_if_redis_cleanup_fails(client, pool, redis, monkeypatch):
    from redis.exceptions import ConnectionError

    async def offline(*args, **kwargs):
        raise ConnectionError("Redis went offline after commit")

    app.state.redis = redis
    job_id = await _make_job(client, "retry-despite-redis")
    await _kill_job(pool, job_id)
    monkeypatch.setattr(redis, "xrange", offline)
    assert (await client.post(f"/dlq/{job_id}/replay")).status_code == 200
    assert await pool.fetchval("SELECT status FROM jobs") == "queued"
    assert await pool.fetchval("SELECT count(*) FROM events WHERE type='job.replayed'") == 1


async def test_sibling_failures_require_both_replays_and_preserve_approval(client, pool, redis):
    from app import goals
    from app.planner import MockPlanner

    app.state.redis = redis
    async with pool.acquire() as conn, conn.transaction():
        goal_id = await goals.create_goal(conn, "parallel")
        await goals.store_plan(conn, goal_id, (await MockPlanner().plan("parallel")).plan, "mock")
        root = await conn.fetchval("SELECT id FROM tasks WHERE key='t1'")
        await goals.complete_task(conn, root, {"text": "keep me"})
        siblings = await conn.fetch(
            "SELECT j.id, j.task_id FROM jobs j JOIN tasks t ON j.task_id=t.id "
            "WHERE t.key IN ('t2', 't3')"
        )
        for job in siblings:
            await conn.execute("UPDATE jobs SET status='dead' WHERE id=$1", job["id"])
            await goals.job_died(conn, "task", {}, job["task_id"], "offline")

    for index, job in enumerate(siblings):
        assert (await client.post(f"/dlq/{job['id']}/replay")).status_code == 200
        assert await pool.fetchval("SELECT status FROM goals") == (
            "failed" if not index else "running"
        )
        async with pool.acquire() as conn, conn.transaction():
            await goals.complete_task(conn, job["task_id"], {"text": "done"})
    assert await pool.fetchval("SELECT status FROM tasks WHERE key='t4'") == "awaiting_approval"
    assert await pool.fetchval("SELECT output->>'text' FROM tasks WHERE key='t1'") == "keep me"


async def test_replay_does_not_undo_a_rejection_while_another_task_was_running(client, pool, redis):
    from app import goals
    from app.planner import MockPlanner

    app.state.redis = redis
    async with pool.acquire() as conn, conn.transaction():
        goal_id = await goals.create_goal(conn, "decline")
        plan = (await MockPlanner().plan("decline")).plan
        plan.tasks[-1].depends_on = []
        await goals.store_plan(conn, goal_id, plan, "mock")
        approval = await conn.fetchval("SELECT id FROM tasks WHERE key='t4'")
        await goals.reject_task(conn, approval)
        job = await conn.fetchrow(
            "UPDATE jobs SET status='dead' WHERE type='task' RETURNING id, task_id"
        )
        await goals.job_died(conn, "task", {}, job["task_id"], "offline")
    assert (await client.post(f"/dlq/{job['id']}/replay")).status_code == 409
    assert await pool.fetchval("SELECT status FROM jobs WHERE type='task'") == "dead"
    assert await pool.fetchval("SELECT error FROM goals") == "task rejected"
