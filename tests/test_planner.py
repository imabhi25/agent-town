"""Planner tests. Gemini is replaced by a fake client: no network, no API key, no quota."""

import json
from types import SimpleNamespace

import pytest
from google.genai import errors
from pydantic import ValidationError

from app.budget import DailyCap
from app.planner import (
    GeminiPlanner,
    LivePlanSchema,
    MockPlanner,
    PlanModel,
    build_gemini_planner,
    fallback_plan,
    make_plan,
)
from app.providers.mock_llm import ProviderError


def task(id_: str, deps: list[str] | None = None, approval: bool = False) -> dict:
    return {
        "id": id_,
        "name": f"Task {id_}",
        "description": "does something",
        "depends_on": deps or [],
        "needs_approval": approval,
    }


def plan_json(*tasks: dict) -> str:
    return json.dumps({"tasks": list(tasks)})


VALID = plan_json(task("a"), task("b", ["a"]), task("c", ["a", "b"], approval=True))


class FakeClient:
    """Mimics client.aio.models.generate_content; replies are consumed in order."""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls: list[dict] = []
        self.aio = SimpleNamespace(models=SimpleNamespace(generate_content=self._generate))

    async def _generate(self, **kwargs):
        self.calls.append(kwargs)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return SimpleNamespace(text=reply)


@pytest.fixture
def cap(redis):
    return DailyCap(redis, limit=50, today=lambda: "2026-01-01")


# --- validation (pure) -------------------------------------------------------------------------


def test_valid_plan_is_accepted():
    plan = PlanModel.model_validate_json(VALID)
    assert [t.id for t in plan.tasks] == ["a", "b", "c"]
    assert plan.tasks[2].needs_approval


@pytest.mark.parametrize("count", [0, 2, 11])
def test_task_count_must_be_3_to_10(count):
    tasks = [task(f"t{i}") for i in range(count)]
    with pytest.raises(ValidationError):
        PlanModel.model_validate({"tasks": tasks})


def test_unknown_dependency_rejected():
    with pytest.raises(ValidationError, match="unknown ids"):
        PlanModel.model_validate({"tasks": [task("a"), task("b", ["a"]), task("c", ["zzz"])]})


async def test_null_characters_in_generated_text_trigger_validation_retry(cap):
    bad = json.loads(VALID)
    bad["tasks"][0]["description"] = "bad\x00description"
    client = FakeClient(json.dumps(bad), VALID)
    result = await GeminiPlanner(client, "m", cap).plan("goal")
    assert result.source == "gemini" and len(client.calls) == 2


@pytest.mark.parametrize("reply", [OSError("connection lost"), "", "bad\x00output", {"data": 1}])
async def test_failed_task_transport_or_missing_output_uses_the_retry_budget(cap, reply):
    from app.providers.gemini_llm import RoutingProvider
    from app.providers.mock_llm import MockLLM
    from app.retry import is_retryable

    provider = RoutingProvider(MockLLM(), FakeClient(reply), "m", cap)
    with pytest.raises(ProviderError) as exc:
        await provider.complete("goal", real=True)
    assert is_retryable(exc.value)
    assert "connection lost" not in str(exc.value)


async def test_provider_messages_stay_out_of_public_errors_and_plan_logs(cap, caplog):
    from app.providers.gemini_llm import RoutingProvider
    from app.providers.mock_llm import MockLLM

    err = errors.APIError(503, {"error": {"message": "high demand, private context"}})
    provider = RoutingProvider(MockLLM(), FakeClient(err), "m", cap)
    with pytest.raises(ProviderError) as exc:
        await provider.complete("goal", real=True)
    assert exc.value.status == 503 and "private context" not in str(exc.value)
    planner = GeminiPlanner(FakeClient(err), "m", cap)
    assert (await make_plan("goal", planner, "gemini")).source == "mock"
    await GeminiPlanner(FakeClient("private context", VALID), "m", cap).plan("goal")
    assert "private context" not in caplog.text


def test_cycle_rejected():
    tasks = [task("a"), task("b", ["a", "c"]), task("c", ["b"])]
    with pytest.raises(ValidationError, match="cycle"):
        PlanModel.model_validate({"tasks": tasks})


def test_self_dependency_rejected():
    with pytest.raises(ValidationError, match="itself"):
        PlanModel.model_validate({"tasks": [task("a"), task("b"), task("c", ["c"])]})


def test_plan_without_root_rejected():
    tasks = [task("a", ["b"]), task("b", ["c"]), task("c", ["a"])]
    with pytest.raises(ValidationError, match="no dependencies"):
        PlanModel.model_validate({"tasks": tasks})


def test_duplicate_ids_rejected():
    with pytest.raises(ValidationError, match="duplicate"):
        PlanModel.model_validate({"tasks": [task("a"), task("a"), task("b")]})


def test_fallback_and_mock_plans_are_valid():
    PlanModel.model_validate(fallback_plan("x").model_dump())
    assert len(fallback_plan("x").tasks) == 3


async def test_mock_planner_is_deterministic():
    a = await MockPlanner().plan("write a post")
    b = await MockPlanner().plan("write a post")
    assert a.source == "mock" and a.plan == b.plan
    assert any(t.needs_approval for t in a.plan.tasks)  # exercises the approval gate


# --- Gemini planner (fake client, real Redis for the cap) --------------------------------------


async def test_gemini_valid_plan(cap):
    client = FakeClient(VALID)
    result = await GeminiPlanner(client, "m", cap).plan("goal")
    assert result.source == "gemini" and len(result.plan.tasks) == 3
    (call,) = client.calls
    # The request asks for JSON constrained by the Pydantic schema.
    assert call["config"].response_mime_type == "application/json"
    assert call["config"].response_schema is LivePlanSchema


async def test_review_waits_for_every_branch_even_if_model_lists_it_first(cap):
    raw = plan_json(task("review", ["a"], True), task("a"), task("b", ["a"]), task("c"))
    result = await GeminiPlanner(FakeClient(raw), "m", cap).plan("goal")
    assert result.source == "gemini"
    review, *_ = result.plan.tasks
    assert review.depends_on == ["a", "b", "c"]
    assert [t.id for t in result.plan.tasks if t.needs_approval] == ["review"]


async def test_an_unambiguous_last_task_still_requires_approval(cap):
    raw = plan_json(task("begin"), task("another"), task("end", ["begin", "another"]))
    result = await GeminiPlanner(FakeClient(raw), "m", cap).plan("goal")
    assert result.source == "gemini"
    assert [t.id for t in result.plan.tasks if t.needs_approval] == ["end"]


async def test_never_drop_requested_gates_to_repair_an_ambiguous_plan(cap):
    raw = plan_json(task("a", approval=True), task("b", ["a"]), task("c", ["b"], True))
    client = FakeClient(raw, raw)
    result = await GeminiPlanner(client, "m", cap).plan("goal")
    assert result.source == "fallback" and len(client.calls) == 2
    assert result.plan.tasks[-1].needs_approval


async def test_invalid_json_retries_once_then_succeeds(cap):
    client = FakeClient("not json {", VALID)
    result = await GeminiPlanner(client, "m", cap).plan("goal")
    assert result.source == "gemini"
    assert len(client.calls) == 2


async def test_invalid_twice_falls_back_after_exactly_two_calls(cap):
    client = FakeClient("not json", plan_json(task("a"), task("b", ["a"]), task("c", ["c"])))
    result = await GeminiPlanner(client, "m", cap).plan("goal")
    assert result.source == "fallback"
    assert len(result.plan.tasks) == 3
    assert len(client.calls) == 2  # retry once, not forever


async def test_cycle_and_unknown_dep_from_gemini_are_treated_as_invalid(cap):
    cyc = plan_json(task("a", ["b"]), task("b", ["a"]), task("c"))
    unknown = plan_json(task("a"), task("b", ["nope"]), task("c"))
    for bad in (cyc, unknown):
        client = FakeClient(bad, VALID)
        result = await GeminiPlanner(client, "m", cap).plan("goal")
        assert result.source == "gemini" and len(client.calls) == 2  # rejected, then retried


async def test_api_error_becomes_retryable_provider_error(cap):
    from app.retry import is_retryable

    err = errors.APIError(429, {"error": {"message": "quota", "status": "RESOURCE_EXHAUSTED"}})
    with pytest.raises(ProviderError) as exc:
        await GeminiPlanner(FakeClient(err), "m", cap).plan("goal")
    assert exc.value.status == 429 and is_retryable(exc.value)


# --- daily cap and key handling ----------------------------------------------------------------


async def test_cap_switches_to_mock(redis):
    cap = DailyCap(redis, limit=2, today=lambda: "2026-01-01")
    client = FakeClient(VALID, VALID, VALID)
    gemini = GeminiPlanner(client, "m", cap)
    sources = [(await make_plan("goal", gemini)).source for _ in range(3)]
    assert sources == ["gemini", "gemini", "mock"]
    assert len(client.calls) == 2  # the third call never reached Gemini


async def test_retry_counts_against_the_cap(redis):
    cap = DailyCap(redis, limit=1, today=lambda: "2026-01-01")
    client = FakeClient("bad json", VALID)
    result = await make_plan("goal", GeminiPlanner(client, "m", cap))
    assert result.source == "mock" and len(client.calls) == 1  # no budget left for the retry
    assert result.fallback_reason == "daily_cap"


async def test_cap_resets_on_a_new_day(redis):
    day = ["2026-01-01"]
    cap = DailyCap(redis, limit=1, today=lambda: day[0])
    assert await cap.acquire() and not await cap.acquire()
    day[0] = "2026-01-02"
    assert await cap.acquire()
    await redis.delete("gemini:calls:2026-01-01", "gemini:calls:2026-01-02")


async def test_concurrent_callers_never_exceed_the_cap(redis):
    import asyncio

    cap = DailyCap(redis, limit=10, today=lambda: "2026-01-03")
    results = await asyncio.gather(*(cap.acquire() for _ in range(50)))
    assert sum(results) == 10
    await redis.delete("gemini:calls:2026-01-03")


async def test_no_api_key_uses_mock(redis):
    assert build_gemini_planner(redis, "", "m", 50) is None  # no client is even created
    result = await make_plan("goal", None)
    assert result.source == "mock"


# --- Model defaults and request formats --------------------------------------------------------


def rich_task(id_, deps=None, approval=False, role="Builder", group="Build") -> dict:
    return {**task(id_, deps, approval), "role": role, "group": group}


RICH = plan_json(
    rich_task("t1", role="Researcher", group="Research"),
    rich_task("t2", role="Analyst", group="Research"),
    rich_task("t3", ["t1"], role="Architect", group="Design"),
    rich_task("t4", ["t1"], role="Designer", group="Design"),
    rich_task("t5", ["t3"]),
    rich_task("t6", ["t3", "t4"]),
    rich_task("t7", ["t5", "t6"], role="Tester", group="Launch"),
    rich_task("t8", ["t2", "t7"], approval=True, role="Reviewer", group="Launch"),
)


def test_flash_lite_default_and_explicit_gemma_override(monkeypatch):
    from app.config import Settings

    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    assert Settings(_env_file=None).gemini_model == "gemini-3.1-flash-lite"
    monkeypatch.setenv("GEMINI_MODEL", "gemma-4-26b-a4b-it")
    assert Settings(_env_file=None).gemini_model == "gemma-4-26b-a4b-it"


async def test_gemma_request_is_json_mode_with_schema_and_no_thinking_config(cap):
    client = FakeClient(RICH)
    result = await GeminiPlanner(client, "gemma-4-26b-a4b-it", cap).plan("launch an app")
    assert result.source == "gemini" and len(result.plan.tasks) == 8
    (call,) = client.calls
    config = call["config"]
    assert call["model"] == "gemma-4-26b-a4b-it"
    assert config.response_mime_type == "application/json"
    assert config.response_schema is LivePlanSchema
    assert config.thinking_config is None  # Gemma 4 rejects thinking fields
    # Gemma gets the instructions inside the prompt rather than as a system instruction.
    assert config.system_instruction is None
    assert "6 to 10" in call["contents"] and call["contents"].endswith("Goal: launch an app")


async def test_gemini_models_keep_the_system_instruction(cap):
    client = FakeClient(VALID)
    await GeminiPlanner(client, "gemini-2.5-flash", cap).plan("goal")
    (call,) = client.calls
    assert "6 to 10" in call["config"].system_instruction and call["contents"] == "Goal: goal"


async def test_roles_and_groups_are_kept_and_cleaned(cap):
    messy = json.loads(RICH)
    messy["tasks"][0]["role"] = "  lead researcher!! "
    messy["tasks"][1]["role"] = "   "
    messy["tasks"][2]["role"] = None
    result = await GeminiPlanner(FakeClient(json.dumps(messy)), "gemma-4", cap).plan("g")
    roles = [t.role for t in result.plan.tasks]
    assert roles[:3] == ["Lead Researcher", None, None]
    assert roles[-1] == "Reviewer" and result.plan.tasks[-1].group == "Launch"
    assert result.plan.tasks[-1].needs_approval


async def test_fenced_json_reply_is_accepted(cap):
    client = FakeClient(f"Here is the plan:\n```json\n{RICH}\n```")
    result = await GeminiPlanner(client, "gemma-4-26b-a4b-it", cap).plan("g")
    assert result.source == "gemini" and len(client.calls) == 1


async def test_rejected_json_mode_retries_once_as_plain_text(cap):
    err = errors.APIError(
        400,
        {
            "error": {
                "message": "JSON mode is not enabled for this model",
                "status": "INVALID_ARGUMENT",
            }
        },
    )
    client = FakeClient(err, RICH)
    result = await GeminiPlanner(client, "gemma-4-26b-a4b-it", cap).plan("g")
    assert result.source == "gemini" and len(client.calls) == 2
    second = client.calls[1]["config"]
    assert second.response_mime_type is None and second.response_schema is None
    assert "Reply with JSON only" in client.calls[1]["contents"]


async def test_other_400s_are_not_retried(cap):
    err = errors.APIError(400, {"error": {"message": "bad goal", "status": "INVALID_ARGUMENT"}})
    client = FakeClient(err)
    with pytest.raises(ProviderError) as exc:
        await GeminiPlanner(client, "gemma-4-26b-a4b-it", cap).plan("g")
    assert exc.value.status == 400 and len(client.calls) == 1


def test_live_schema_asks_for_6_to_10_but_plans_of_3_to_10_are_kept():
    tasks = [task(f"t{i}") for i in range(10)]
    assert len(LivePlanSchema.model_validate({"tasks": tasks}).tasks) == 10
    with pytest.raises(ValidationError):
        LivePlanSchema.model_validate({"tasks": tasks[:5]})
    assert len(PlanModel.model_validate({"tasks": tasks[:5]}).tasks) == 5


def test_presets_and_mock_have_no_labels():
    from app.planner import PRESET_IDS, fixed_plan

    for preset in PRESET_IDS:
        assert all(t.role is None and t.group is None for t in fixed_plan(preset).tasks)
