"""POST /goals -> planner job -> stored tasks, against real Postgres and Redis."""

import asyncio
import json

import pytest
from google.genai import errors
from helpers import CountingMock, _acked, _wait_for
from test_planner import RICH, VALID, FakeClient

from app.budget import DailyCap
from app.dispatcher import STREAM, publish_pending
from app.hub import build_snapshot
from app.planner import GeminiPlanner
from app.providers.gemini_llm import RoutingProvider
from app.retry import DLQ_STREAM
from app.worker import WorkerPool


async def _plan_goal(client, pool, redis, planner=None) -> str:
    r = await client.post("/goals", json={"prompt": "launch a newsletter"})
    assert r.status_code == 201 and r.json()["status"] == "planning"
    goal_id = r.json()["id"]
    assert await publish_pending(pool, redis) == 1
    workers = WorkerPool(pool, redis, CountingMock(), size=2, block_ms=100, planner=planner)
    await workers.start()
    try:
        await _wait_for(
            lambda: pool.fetchval("SELECT status <> 'planning' FROM goals WHERE id = $1", goal_id)
        )
        await _wait_for(lambda: _acked(redis))
    finally:
        await workers.stop()
    return goal_id


async def test_post_goal_queues_a_planner_job(client, pool):
    r = await client.post("/goals", json={"prompt": "launch a newsletter"})
    goal_id = r.json()["id"]
    job = await pool.fetchrow("SELECT type, payload, status FROM jobs")
    assert job["type"] == "planner" and job["status"] == "queued"
    assert goal_id in job["payload"]
    assert await pool.fetchval("SELECT count(*) FROM outbox") == 1  # same transaction as the goal
    assert await pool.fetchval("SELECT count(*) FROM events WHERE type = 'goal.created'") == 1


async def test_no_key_plan_is_stored_with_mock_source(client, pool, redis):
    goal_id = await _plan_goal(client, pool, redis, planner=None)
    goal = (await client.get(f"/goals/{goal_id}")).json()
    # After planning the goal starts: root tasks are queued (no dispatcher runs in this test).
    assert goal["status"] == "running" and goal["plan_source"] == "mock"
    assert goal["fallback_reason"] == "not_configured"
    assert [t["key"] for t in goal["tasks"]] == ["t1", "t2", "t3", "t4"]
    by_key = {t["key"]: t for t in goal["tasks"]}
    # Planner ids were translated to real task UUIDs.
    assert by_key["t4"]["depends_on"] == [by_key["t2"]["id"], by_key["t3"]["id"]]
    assert by_key["t1"]["depends_on"] == []
    assert by_key["t4"]["needs_approval"]
    assert by_key["t1"]["status"] == "queued" and by_key["t2"]["status"] == "pending"

    types = [r["type"] for r in await pool.fetch("SELECT type FROM events ORDER BY id")]
    assert types.count("goal.planned") == 1 and types.count("task.created") == 4
    assert types.index("goal.created") < types.index("goal.planned")


async def test_valid_gemini_plan_is_stored(client, pool, redis):
    gemini = GeminiPlanner(FakeClient(VALID), "m", DailyCap(redis, 50, lambda: "2026-02-01"))
    goal_id = await _plan_goal(client, pool, redis, planner=gemini)
    goal = (await client.get(f"/goals/{goal_id}")).json()
    assert goal["plan_source"] == "gemini" and len(goal["tasks"]) == 3
    assert goal["fallback_reason"] is None
    await redis.delete("gemini:calls:2026-02-01")


@pytest.mark.parametrize(
    ("failure", "reason"),
    [
        (408, "timeout"), (429, "rate_limited"), (503, "unavailable"),
        (599, "unavailable"), ("timeout", "timeout"), ("busy", "high_demand"),
    ],
)
async def test_gemini_outage_runs_demo_plan_without_retry_or_dlq(client, pool, redis, failure, reason):
    fake = FakeClient()
    if failure == "timeout":

        async def hang(**kwargs):
            fake.calls.append(kwargs)
            await asyncio.sleep(30)

        fake.aio.models.generate_content = hang
    else:
        message = "High demand" if failure == "busy" else "Unavailable"
        fake.replies.append(errors.APIError(
            503 if failure == "busy" else failure, {"error": {"message": f"{message}: private data"}}
        ))

    cap = DailyCap(redis, 50)
    planner = GeminiPlanner(fake, "m", cap)
    provider = RoutingProvider(CountingMock(), fake, "m", cap)
    response = await client.post("/goals", json={"prompt": "launch a newsletter"})
    goal_id = response.json()["id"]
    await publish_pending(pool, redis)
    workers = WorkerPool(
        pool, redis, provider, size=1, block_ms=50, planner=planner, provider_timeout=0.25
    )
    await workers.start()
    try:
        await _wait_for(lambda: pool.fetchval("SELECT status <> 'planning' FROM goals"))
        assert await pool.fetchval("SELECT plan_source FROM goals") == "mock"
        goal = (await client.get(f"/goals/{goal_id}")).json()
        snapshot = await build_snapshot(pool, redis)
        event = json.loads(await pool.fetchval("SELECT payload FROM events WHERE type='goal.planned'"))
        for record in [goal, snapshot["goals"][0], event]:
            assert record["fallback_reason"] == reason
            assert "private data" not in json.dumps(record)
        assert await pool.fetchval("SELECT count(*) FROM tasks") == 4
        assert await publish_pending(pool, redis) == 1
        await _wait_for(
            lambda: pool.fetchval("SELECT status = 'succeeded' FROM tasks WHERE key='t1'")
        )
        assert len(fake.calls) == 1
        assert await pool.fetchval("SELECT max(attempts) FROM jobs") == 1
        assert not await redis.xlen(DLQ_STREAM)
    finally:
        await workers.stop()


async def test_gemma_roles_and_groups_reach_the_task_events(client, pool, redis):
    gemini = GeminiPlanner(FakeClient(RICH), "gemma-4-26b-a4b-it", DailyCap(redis, 50))
    goal_id = await _plan_goal(client, pool, redis, planner=gemini)
    goal = (await client.get(f"/goals/{goal_id}")).json()
    assert goal["plan_source"] == "gemini" and len(goal["tasks"]) == 8
    rows = await pool.fetch("SELECT payload FROM events WHERE type = 'task.created' ORDER BY id")
    created = {p["key"]: p for p in (json.loads(r["payload"]) for r in rows)}
    assert created["t1"]["role"] == "Researcher" and created["t1"]["group"] == "Research"
    assert created["t8"]["role"] == "Reviewer" and created["t8"]["needs_approval"]
    restored = (await build_snapshot(pool, redis))["tasks"]
    assert [(t["key"], t["role"], t["group"]) for t in restored] == [
        (t["key"], t.get("role"), t.get("group")) for t in created.values()
    ]
    # Both root tasks start at once: the plan is parallel, not a chain.
    assert sum(t["status"] == "queued" for t in goal["tasks"]) == 2


async def test_invalid_gemini_output_stores_the_fallback_plan(client, pool, redis):
    client_double = FakeClient("garbage", "still garbage")
    gemini = GeminiPlanner(client_double, "m", DailyCap(redis, 50, lambda: "2026-02-02"))
    goal_id = await _plan_goal(client, pool, redis, planner=gemini)
    goal = (await client.get(f"/goals/{goal_id}")).json()
    assert goal["plan_source"] == "fallback" and len(goal["tasks"]) == 3
    assert goal["fallback_reason"] == "invalid_plan"
    assert len(client_double.calls) == 2
    await redis.delete("gemini:calls:2026-02-02")


async def test_redelivered_planner_job_stores_tasks_once(client, pool, redis):
    goal_id = await _plan_goal(client, pool, redis)
    # Deliver the same planner job again, as a dispatcher republish or crash redelivery would.
    await redis.xadd(STREAM, (await redis.xrange(STREAM))[0][1])
    workers = WorkerPool(pool, redis, CountingMock(), size=1, block_ms=100)
    await workers.start()
    try:
        await _wait_for(lambda: _acked(redis))
    finally:
        await workers.stop()
    assert await pool.fetchval("SELECT count(*) FROM tasks WHERE goal_id = $1", goal_id) == 4
    assert await pool.fetchval("SELECT count(*) FROM events WHERE type = 'goal.planned'") == 1
    assert await pool.fetchval("SELECT count(*) FROM job_outputs") == 1
