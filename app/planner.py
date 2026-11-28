"""Goal planner: turns a prompt into a validated task DAG.

Two implementations behind one interface: GeminiPlanner (real, capped) and MockPlanner
(deterministic; used in tests, CI, with no API key, and when the daily cap is hit).
Gemini output is never trusted: it is parsed with Pydantic, checked for unknown dependencies and
cycles, retried once if invalid, and replaced by a generic fallback plan if it is still invalid.
"""

import json
import logging
from dataclasses import dataclass
from typing import Protocol

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from app.budget import DailyCap
from app.providers.mock_llm import ProviderError

log = logging.getLogger("planner")

PLAN_ATTEMPTS = 2  # first try plus one retry


class PlanTask(BaseModel):
    # No defaults on required core fields so Gemini's response_schema constrains them;
    # role defaults safely to "Builder" for legacy fixtures or blank model outputs.
    id: str
    name: str
    description: str
    depends_on: list[str]
    needs_approval: bool
    role: str = "Builder"

    @field_validator("role", mode="before")
    @classmethod
    def _clean_role(cls, value: object) -> str:
        if not isinstance(value, str):
            return "Builder"
        cleaned = " ".join(value.strip().split())
        return cleaned[:24] if cleaned else "Builder"


class PlanModel(BaseModel):
    tasks: list[PlanTask] = Field(min_length=3, max_length=12)  # also tells Gemini the bounds

    @model_validator(mode="after")
    def _valid_dag(self) -> "PlanModel":
        tasks = self.tasks
        ids = [t.id for t in tasks]
        if any(not t.id.strip() or not t.name.strip() for t in tasks):
            raise ValueError("task id and name must not be empty")
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate task ids")
        known = set(ids)
        for t in tasks:
            unknown = [d for d in t.depends_on if d not in known]
            if unknown:
                raise ValueError(f"task {t.id} depends on unknown ids {unknown}")
            if t.id in t.depends_on:
                raise ValueError(f"task {t.id} depends on itself")
        if not any(not t.depends_on for t in tasks):
            raise ValueError("at least one task must have no dependencies")
        _reject_cycles(tasks)
        return self


def _reject_cycles(tasks: list[PlanTask]) -> None:
    """Kahn's algorithm: repeatedly remove tasks whose dependencies are all removed.
    Anything left over sits on, or behind, a cycle."""
    remaining = {t.id: set(t.depends_on) for t in tasks}
    while True:
        ready = [i for i, deps in remaining.items() if not deps]
        if not ready:
            break
        for i in ready:
            del remaining[i]
        for deps in remaining.values():
            deps.difference_update(ready)
    if remaining:
        raise ValueError(f"dependency cycle among tasks {sorted(remaining)}")


@dataclass
class PlanResult:
    plan: PlanModel
    source: str  # "gemini" | "mock" | "fallback"


class CapExceeded(Exception):
    """The daily Gemini cap is used up; the caller should use the mock planner."""


class Planner(Protocol):
    async def plan(self, prompt: str) -> PlanResult: ...


def fallback_plan(prompt: str) -> PlanModel:
    """Rich 6-task parallel fallback plan used when LLM output stays invalid."""
    topic = prompt[:160]
    return PlanModel(
        tasks=[
            PlanTask(
                id="t1",
                name="Research goals",
                description=f"Gather key requirements and context for: {topic}",
                depends_on=[],
                needs_approval=False,
                role="Researcher",
            ),
            PlanTask(
                id="t2",
                name="Analyze constraints",
                description=f"Identify risks, audiences, and constraints for: {topic}",
                depends_on=[],
                needs_approval=False,
                role="Analyst",
            ),
            PlanTask(
                id="t3",
                name="Design blueprint",
                description="Outline the architecture and concrete deliverables.",
                depends_on=["t1", "t2"],
                needs_approval=False,
                role="Architect",
            ),
            PlanTask(
                id="t4",
                name="Draft core work",
                description="Build the primary deliverable from the blueprint.",
                depends_on=["t3"],
                needs_approval=False,
                role="Builder",
            ),
            PlanTask(
                id="t5",
                name="Refine presentation",
                description="Polish layout, visuals, and clarity alongside the build.",
                depends_on=["t3"],
                needs_approval=False,
                role="Designer",
            ),
            PlanTask(
                id="t6",
                name="Review and launch",
                description="Verify completeness and approve the final delivery.",
                depends_on=["t4", "t5"],
                needs_approval=True,
                role="Reviewer",
            ),
        ]
    )


class MockPlanner:
    """Deterministic diamond-shaped plan with an approval gate at the end, so every feature of
    the pipeline (parallel tasks, ordering, approval) is exercised without any API."""

    async def plan(self, prompt: str) -> PlanResult:
        topic = prompt[:80]
        plan = PlanModel(
            tasks=[
                PlanTask(
                    id="t1",
                    name="Research",
                    description=f"Research: {topic}",
                    depends_on=[],
                    needs_approval=False,
                    role="Researcher",
                ),
                PlanTask(
                    id="t2",
                    name="Outline",
                    description=f"Outline the approach for: {topic}",
                    depends_on=["t1"],
                    needs_approval=False,
                    role="Architect",
                ),
                PlanTask(
                    id="t3",
                    name="Draft",
                    description=f"Write a draft for: {topic}",
                    depends_on=["t1"],
                    needs_approval=False,
                    role="Builder",
                ),
                PlanTask(
                    id="t4",
                    name="Review and publish",
                    description="Combine outline and draft into the final result.",
                    depends_on=["t2", "t3"],
                    needs_approval=True,
                    role="Reviewer",
                ),
            ]
        )
        return PlanResult(plan, "mock")


SYSTEM_PROMPT = (
    "You are an expert project planner orchestrating a multi-agent crew. Break the user's goal "
    "into 6 to 10 concrete, parallelizable tasks organized across 3 to 4 thematic stages "
    "(e.g. discovery, architecture/design, parallel build, verification/launch). Give each task: "
    "a short unique id (t1, t2, ...), a concise title in name, a one-sentence description, "
    "a short human-readable role without any numbers (such as Researcher, Architect, Builder, "
    "Designer, Tester, Reviewer, Ops, Analyst, or Scout), the ids of tasks it depends_on "
    "(only valid ids in the plan; start with 2 or 3 independent root tasks where natural so "
    "multiple agents work in parallel; never create cycles), and needs_approval=true ONLY on "
    "the single final sign-off or launch step (false on every other task)."
)


class GeminiPlanner:
    """Real planner. `client` is a google-genai Client (or a test double with the same shape)."""

    def __init__(self, client, model: str, cap: DailyCap):
        self.client, self.model, self.cap = client, model, cap

    async def plan(self, prompt: str) -> PlanResult:
        from google.genai import errors, types

        config = types.GenerateContentConfig(
            system_instruction=SYSTEM_PROMPT,
            response_mime_type="application/json",
            response_schema=PlanModel,
        )
        for attempt in range(1, PLAN_ATTEMPTS + 1):
            if not await self.cap.acquire():
                raise CapExceeded()
            try:
                response = await self.client.aio.models.generate_content(
                    model=self.model, contents=f"Goal: {prompt}", config=config
                )
            except errors.APIError as e:
                # Surface as a ProviderError so the job's normal retry rules apply (429/5xx retry).
                raise ProviderError(int(e.code or 500), f"gemini: {e.message}") from e
            try:
                return PlanResult(PlanModel.model_validate_json(response.text or ""), "gemini")
            except (ValidationError, ValueError, json.JSONDecodeError) as e:
                log.warning("planner attempt %d returned an invalid plan: %s", attempt, e)
        return PlanResult(fallback_plan(prompt), "fallback")


def build_gemini_planner(redis, api_key: str, model: str, daily_cap: int) -> GeminiPlanner | None:
    """None when there is no API key: the system then runs on the mock planner only."""
    if not api_key:
        return None
    from google import genai

    return GeminiPlanner(genai.Client(api_key=api_key), model, DailyCap(redis, daily_cap))


# ---- fixed planner (PLANNER=fixed) -------------------------------------------------------------
# One template per recorded preset (the same ids as web/public/traces/). Nothing here calls an LLM
# and the plan does not depend on any free text, so the public demo is the same every time.


def _t(
    id: str,
    name: str,
    description: str,
    deps: list[str],
    approval: bool = False,
    role: str = "Builder",
) -> PlanTask:
    return PlanTask(
        id=id,
        name=name,
        description=description,
        depends_on=deps,
        needs_approval=approval,
        role=role,
    )


@dataclass(frozen=True)
class Preset:
    id: str
    name: str
    goal: str  # the goal text stored for this preset
    tasks: tuple[PlanTask, ...]


PRESETS: dict[str, Preset] = {
    p.id: p
    for p in (
        Preset(
            "happy-path",
            "Happy path",
            "Plan a trip to Montreal",
            (
                _t("t1", "Research", "Research: Plan a trip to Montreal", [], role="Researcher"),
                _t("t2", "Outline", "Outline the approach for: Plan a trip to Montreal", ["t1"], role="Architect"),
                _t("t3", "Draft", "Write a draft for: Plan a trip to Montreal", ["t1"], role="Builder"),
                _t(
                    "t4",
                    "Review and publish",
                    "Combine outline and draft into the final result.",
                    ["t2", "t3"],
                    True,
                    role="Reviewer",
                ),
            ),
        ),
        Preset(
            "retries",
            "Retries with backoff",
            "Compare 3 laptops",
            (
                _t("t1", "Gather options", "List the three laptops to compare.", [], role="Scout"),
                _t("t2", "Compare prices", "Collect current prices for each laptop.", ["t1"], role="Analyst"),
                _t("t3", "Compare features", "Collect specs and reviews for each laptop.", ["t1"], role="Researcher"),
                _t("t4", "Score", "Score each laptop on price and features.", ["t2", "t3"], role="Builder"),
                _t("t5", "Recommend", "Write the recommendation.", ["t4"], True, role="Reviewer"),
            ),
        ),
        Preset(
            "chaos-recovery",
            "Chaos recovery",
            "Write a launch checklist",
            (
                _t("t1", "Collect requirements", "List core launch deliverables.", [], role="Researcher"),
                _t("t2", "Audit readiness", "Check operational readiness across services.", [], role="Scout"),
                _t("t3", "Draft runbook", "Write the step-by-step rollout checklist.", ["t1"], role="Architect"),
                _t("t4", "Review risks", "List failure modes and mitigations.", ["t1", "t2"], role="Analyst"),
                _t("t5", "Verify backups", "Test failover and lease recovery paths.", ["t2"], role="Tester"),
                _t("t6", "Prepare announce", "Draft release notes and status banner.", ["t3", "t4"], role="Designer"),
                _t("t7", "Assign on-call", "Assign owners to every launch window.", ["t3", "t5"], role="Ops"),
                _t("t8", "Publish", "Publish the final launch checklist.", ["t6", "t7"], True, role="Reviewer"),
            ),
        ),
        Preset(
            "dlq-replay-approval",
            "DLQ, approval and replay",
            "Draft and publish a newsletter",
            (
                _t("t1", "Collect news", "Gather this month's news items.", [], role="Scout"),
                _t("t2", "Write", "Write the newsletter text.", ["t1"], role="Builder"),
                _t("t3", "Proofread", "Fix mistakes and tighten the text.", ["t2"], role="Designer"),
                _t("t4", "Publish", "Send the newsletter.", ["t3"], True, role="Reviewer"),
            ),
        ),
    )
}
PRESET_IDS = tuple(PRESETS)


def preset_list() -> list[dict[str, str]]:
    return [{"preset": p.id, "name": p.name} for p in PRESETS.values()]


def fixed_plan(preset: str) -> PlanModel:
    """The task graph for a preset id. Raises KeyError for an unknown id."""
    return PlanModel(tasks=list(PRESETS[preset].tasks))


async def make_plan(
    prompt: str, gemini: Planner | None, mode: str = "gemini", preset: str | None = None
) -> PlanResult:
    """Pick the planner. "fixed": a preset template, never an LLM (a job without a valid preset,
    for example one queued before the switch, gets the deterministic mock plan). "gemini": Gemini
    when configured and under the daily cap, otherwise the mock."""
    if mode == "fixed":
        if preset in PRESETS:
            return PlanResult(fixed_plan(preset), "fixed")
        return await MockPlanner().plan(prompt)
    if gemini is not None:
        try:
            return await gemini.plan(prompt)
        except CapExceeded:
            log.warning("daily Gemini cap reached; using the mock planner")
    return await MockPlanner().plan(prompt)
