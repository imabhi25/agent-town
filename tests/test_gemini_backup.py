"""Exercise the optional second Gemini model offline, with real budgets and job routing."""

import asyncio
import json
from contextlib import asynccontextmanager

import httpx
import pytest
from google import genai
from google.genai import errors, types
from helpers import CountingMock, _acked, _wait_for
from test_planner import VALID, FakeClient

from app.budget import DailyCap
from app.config import Settings, settings
from app.dispatcher import publish_pending
from app.hub import build_snapshot
from app.planner import GeminiPlanner, make_plan
from app.providers.gemini_llm import BackupModel, RoutingProvider
from app.providers.mock_llm import ProviderError
from app.worker import WorkerPool, build_worker_pool

BACKUP = BackupModel("gemini-backup", 0.2)


def outage(code=503):
    return errors.APIError(code, {"error": {"message": "private provider response"}})


@pytest.mark.parametrize("planning", [True, False])
@pytest.mark.parametrize("blocked_prompt", [True, False])
async def test_provider_declines_never_trigger_another_model(redis, planning, blocked_prompt):
    client = FakeClient()

    async def blocked(**kwargs):
        client.calls.append(kwargs)
        if blocked_prompt:
            return types.GenerateContentResponse(
                prompt_feedback={"block_reason": "SAFETY", "block_reason_message": "private"}
            )
        return types.GenerateContentResponse(candidates=[{"finish_reason": "SAFETY"}])

    client.aio.models.generate_content = blocked
    cap = DailyCap(redis, 3)
    with pytest.raises(ProviderError) as error:
        if planning:
            await make_plan("goal", GeminiPlanner(client, "primary", cap, BACKUP))
        else:
            provider = RoutingProvider(CountingMock(), client, "primary", cap, BACKUP)
            await provider.complete("task", real=True)
    assert error.value.status == 400 and "private" not in str(error.value)
    assert len(client.calls) == 1


@asynccontextmanager
async def offline_sdk(respond):
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as session:
        options = types.HttpOptions(base_url="http://127.0.0.1:1", httpx_async_client=session)
        client = genai.Client(api_key="offline", http_options=options)
        try:
            yield client
        finally:
            await client.aio.aclose()
            client.close()


@pytest.mark.parametrize("outage_on_primary", [False, True])
async def test_flash_lite_plan_and_task_routing(redis, monkeypatch, outage_on_primary):
    """Use the real SDK serializer and count every call, including a simulated 503."""
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    primary = Settings(_env_file=None).gemini_model
    backup = BackupModel("gemini-3.5-flash-lite", 2)
    calls = []

    def respond(request):
        body = json.loads(request.content)
        calls.append(request.url.path.split("/")[-1])
        if outage_on_primary and len(calls) == 1:
            return httpx.Response(503, json={"error": {"code": 503, "message": "unavailable"}})
        planning = "responseSchema" in body.get("generationConfig", {})
        assert bool(body.get("systemInstruction")) == planning
        part = {"text": VALID if planning else "final answer"}
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [part]}}]})

    async with offline_sdk(respond) as client:
        cap = DailyCap(redis, 3 if outage_on_primary else 2)
        plan = await GeminiPlanner(client, primary, cap, backup).plan("book swap")
        provider = RoutingProvider(CountingMock(), client, primary, cap, backup)
        output = await provider.complete("review", real=True, prefer_backup=plan.used_backup)
    assert plan.source == "gemini" and plan.used_backup is outage_on_primary
    assert output == {"source": "gemini", "used_backup": outage_on_primary, "text": "final answer"}
    first = "gemini-3.1-flash-lite:generateContent"
    second = "gemini-3.5-flash-lite:generateContent"
    assert calls == ([first, second, second] if outage_on_primary else [first, first])
    assert not await cap.acquire()


async def test_sdk_rebuilds_the_schema_request_for_the_backup(redis):
    """Serialize the actual SDK requests on a local transport with no network or real key."""
    requests = []

    def respond(request):
        requests.append((request.url.path, json.loads(request.content)))
        if len(requests) == 1:
            return httpx.Response(503, json={"error": {"code": 503, "message": "high demand"}})
        answer = {"role": "model", "parts": [{"text": VALID}]}
        return httpx.Response(
            200, json={"candidates": [{"content": answer, "finishReason": "STOP"}]}
        )

    async with offline_sdk(respond) as client:
        planner = GeminiPlanner(
            client, "gemma-primary", DailyCap(redis, 2), BackupModel("gemini-3.1-flash-lite", 2)
        )
        result = await planner.plan("book swap")
    assert result.source == "gemini" and result.used_backup
    (first_path, first), (second_path, second) = requests
    assert (
        first_path.endswith("/gemma-primary:generateContent") and "systemInstruction" not in first
    )
    assert (
        second_path.endswith("/gemini-3.1-flash-lite:generateContent")
        and second["systemInstruction"]
    )
    assert (
        first["generationConfig"]["responseSchema"] == second["generationConfig"]["responseSchema"]
    )


async def test_backup_plan_survives_worker_restart_and_approval(client, pool, redis, caplog):
    fake = FakeClient(outage(), VALID, "research", "draft", "review")
    cap = DailyCap(redis, 5)
    planner = GeminiPlanner(fake, "gemma-primary", cap, BACKUP)
    provider = RoutingProvider(CountingMock(), fake, "gemma-primary", cap, BACKUP)
    goal_id = (await client.post("/goals", json={"prompt": "book swap"})).json()["id"]

    async def run_next_job():
        # Start a new pool each time so no worker can remember a model choice in memory.
        workers = WorkerPool(pool, redis, provider, size=1, block_ms=50, planner=planner)
        await workers.start()
        try:
            job_id = await pool.fetchval("SELECT job_id FROM outbox WHERE published_at IS NULL")
            assert await publish_pending(pool, redis) == 1
            await _wait_for(
                lambda: pool.fetchval("SELECT status = 'succeeded' FROM jobs WHERE id=$1", job_id)
            )
            await _wait_for(lambda: _acked(redis))
        finally:
            await workers.stop()

    await run_next_job()
    assert [call["model"] for call in fake.calls] == ["gemma-primary", BACKUP.model]
    assert fake.calls[0]["config"].system_instruction is None
    assert fake.calls[1]["config"].system_instruction
    snapshot = await build_snapshot(pool, redis)
    event = json.loads(await pool.fetchval("SELECT payload FROM events WHERE type='goal.planned'"))
    assert snapshot["goals"][0]["used_backup"] is event["used_backup"] is True
    assert "private provider response" not in caplog.text
    await run_next_job()
    await run_next_job()
    goal = (await client.get(f"/goals/{goal_id}")).json()
    pending = [t["id"] for t in goal["tasks"] if t["status"] == "awaiting_approval"]
    assert len(pending) == 1
    assert (await client.post(f"/tasks/{pending[0]}/approve")).status_code == 200
    await run_next_job()
    goal = (await client.get(f"/goals/{goal_id}")).json()
    assert goal["status"] == "succeeded"
    assert goal["plan_source"] == "gemini" and goal["used_backup"]
    assert goal["fallback_reason"] is None
    outputs = [t["output"] for t in goal["result"]["tasks"]]
    assert [o["text"] for o in outputs] == ["research", "draft", "review"]
    assert all(o["source"] == "gemini" and o["used_backup"] for o in outputs)
    assert [c["model"] for c in fake.calls] == ["gemma-primary"] + [BACKUP.model] * 4
    assert "only your assigned task" in fake.calls[2]["contents"]
    assert "research" in fake.calls[3]["contents"]
    assert "final answer" in fake.calls[4]["contents"]
    assert "draft" in fake.calls[4]["contents"]


async def test_planner_temporarily_prefers_a_working_backup_then_checks_primary(redis, monkeypatch):
    now = 1000
    monkeypatch.setattr("app.planner.monotonic", lambda: now)
    fake = FakeClient(outage(), VALID, VALID, VALID)
    planner = GeminiPlanner(fake, "primary", DailyCap(redis, 4), BACKUP)
    assert (await planner.plan("first")).used_backup
    now += 299
    assert (await planner.plan("second")).used_backup
    now += 2
    assert not (await planner.plan("third")).used_backup
    assert [c["model"] for c in fake.calls] == ["primary", BACKUP.model, BACKUP.model, "primary"]
    assert (await make_plan("over budget", planner)).fallback_reason == "daily_cap"


async def test_backup_problem_during_cooldown_can_restore_primary_immediately(redis):
    fake = FakeClient(outage(), VALID, outage(), VALID, VALID)
    planner = GeminiPlanner(fake, "primary", DailyCap(redis, 5), BACKUP)
    assert (await planner.plan("one")).used_backup
    assert not (await planner.plan("two")).used_backup
    assert not (await planner.plan("three")).used_backup
    assert [c["model"] for c in fake.calls] == [
        "primary", BACKUP.model, BACKUP.model, "primary", "primary",
    ]


@pytest.mark.parametrize("prefer_backup", [True, False])
@pytest.mark.parametrize("reply", [outage(), "", "bad\x00data", None])
async def test_a_temporary_task_failure_can_switch_in_either_direction(redis, prefer_backup, reply):
    fake = FakeClient(reply, "working result")
    provider = RoutingProvider(CountingMock(), fake, "primary", DailyCap(redis, 2), BACKUP)
    result = await provider.complete("task", real=True, prefer_backup=prefer_backup)
    models = [BACKUP.model, "primary"] if prefer_backup else ["primary", BACKUP.model]
    assert [c["model"] for c in fake.calls] == models
    assert result == {"text": "working result", "source": "gemini", "used_backup": not prefer_backup}


@pytest.mark.parametrize("code", [400, 401, 403, 404, 429])
async def test_a_preferred_backup_cannot_bypass_a_permanent_error_or_rate_limit(redis, code):
    fake = FakeClient(outage(code), "unexpected")
    provider = RoutingProvider(CountingMock(), fake, "primary", DailyCap(redis, 2), BACKUP)
    with pytest.raises(ProviderError) as error:
        await provider.complete("task", real=True, prefer_backup=True)
    assert error.value.status == code
    assert [c["model"] for c in fake.calls] == [BACKUP.model]


@pytest.mark.parametrize("code", [400, 401, 403, 404, 429])
async def test_never_switch_on_credentials_input_or_rate_limits(redis, code):
    fake = FakeClient(outage(code), outage(code))
    cap = DailyCap(redis, 10)
    planner = GeminiPlanner(fake, "primary", cap, BACKUP)
    provider = RoutingProvider(CountingMock(), fake, "primary", cap, BACKUP)
    with pytest.raises(ProviderError) as error:
        await planner.plan("goal")
    assert error.value.status == code
    with pytest.raises(ProviderError) as error:
        await provider.complete("task", real=True)
    assert error.value.status == code
    assert [c["model"] for c in fake.calls] == ["primary", "primary"]


@pytest.mark.parametrize("planning", [True, False])
async def test_backup_requires_its_own_budget_reservation(redis, planning):
    fake = FakeClient(outage(), VALID)
    cap = DailyCap(redis, 1)
    if planning:
        result = await make_plan("goal", GeminiPlanner(fake, "primary", cap, BACKUP))
        assert result.source == "mock" and result.fallback_reason == "daily_cap"
    else:
        provider = RoutingProvider(CountingMock(), fake, "primary", cap, BACKUP)
        answer = await provider.complete("p", real=True)
        assert answer["source"] == "mock" and answer["fallback_reason"] == "daily_cap"
    assert len(fake.calls) == 1


async def test_second_outage_stops_after_two_calls_and_does_not_change_future_goals(redis):
    fake = FakeClient(outage(), outage(), VALID)
    planner = GeminiPlanner(fake, "primary", DailyCap(redis, 3), BACKUP)
    result = await make_plan("first", planner)
    assert result.source == "mock" and result.fallback_reason == "unavailable"
    following = await make_plan("second", planner)
    assert following.source == "gemini" and not following.used_backup
    assert [c["model"] for c in fake.calls] == ["primary", BACKUP.model, "primary"]


async def test_a_task_can_switch_independently_and_demo_work_never_calls_a_model(redis):
    fake = FakeClient(outage(), "one", "two")
    cap = DailyCap(redis, 3)
    provider = RoutingProvider(CountingMock(), fake, "primary", cap, BACKUP)
    for kwargs in (
        {"real": False},
        {"real": True, "latency": 0},
        {"real": True, "mode": "success"},
    ):
        result = await provider.complete("demo", prefer_backup=True, **kwargs)
        assert result["source"] == "mock"
    assert not fake.calls
    answer = await provider.complete("first", real=True)
    assert answer["used_backup"] and answer["text"] == "one"
    following = await provider.complete("second", real=True)
    assert not following["used_backup"] and following["text"] == "two"
    assert [c["model"] for c in fake.calls] == ["primary", BACKUP.model, "primary"]


async def test_slow_primary_reserves_time_for_the_backup(redis):
    fake = FakeClient(VALID, "answer")
    generate = fake.aio.models.generate_content

    async def hang_on_primary(**kwargs):
        if kwargs["model"] == "primary":
            await asyncio.sleep(10)
        return await generate(**kwargs)

    fake.aio.models.generate_content = hang_on_primary
    cap = DailyCap(redis, 4)
    backup = BackupModel("secondary", 0.02)
    planner = GeminiPlanner(fake, "primary", cap, backup)
    result = await make_plan("goal", planner, timeout=1)
    assert result.source == "gemini" and result.used_backup
    provider = RoutingProvider(CountingMock(), fake, "primary", cap, backup)
    answer = await asyncio.wait_for(provider.complete("task", real=True), timeout=1)
    assert answer == {"text": "answer", "source": "gemini", "used_backup": True}


@pytest.mark.parametrize("name", ["", "  ", "primary", "models/primary", "secondary"])
async def test_backup_is_optional_and_must_be_distinct(monkeypatch, name, pool, redis):
    fake = FakeClient()
    monkeypatch.setattr("google.genai.Client", lambda **kwargs: fake)
    monkeypatch.setattr(settings, "gemini_api_key", "offline")
    monkeypatch.setattr(settings, "gemini_model", "primary")
    monkeypatch.setattr(settings, "gemini_fallback_model", name)
    workers = build_worker_pool(pool, redis)
    expected = (
        BackupModel("secondary", settings.provider_timeout / 2) if name == "secondary" else None
    )
    assert workers.provider.backup == workers.extras.planner.backup == expected
