"""Goal planner: turns a prompt into a validated task DAG.

Two implementations behind one interface: GeminiPlanner (real, capped) and MockPlanner
(deterministic; used in tests, CI, with no API key, and when the daily cap is hit).
Gemini output is never trusted: it is parsed with Pydantic, checked for unknown dependencies and
cycles, retried once if invalid, and replaced by a generic fallback plan if it is still invalid.
"""

import asyncio
import json
import logging
import re
from dataclasses import dataclass
from typing import Protocol

from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from app.budget import DailyCap
from app.providers.mock_llm import ProviderError

log = logging.getLogger("planner")

PLAN_ATTEMPTS = 2  # first try plus one retry
MAX_ROLE_LENGTH = 24
MAX_GROUP_LENGTH = 40


def _clean_label(value: str | None, limit: int) -> str | None:
    """A short display label ("researcher " -> "Researcher"); empty or junk becomes None."""
    if value is None:
        return None
    words = re.sub(r"[^A-Za-z0-9 &/-]+", " ", value).split()
    label = " ".join(w if w.isupper() else w[:1].upper() + w[1:] for w in words)[:limit].strip()
    return label or None


class PlanTask(BaseModel):
    # The first five have no defaults on purpose: the response_schema marks them required.
    id: str
    name: str
    description: str
    depends_on: list[str]
    needs_approval: bool
    # Optional labels from the live planner: who does it (Researcher, Builder, ...) and which
    # thematic group it belongs to. Presets and the mock leave them empty.
    role: str | None = None
    group: str | None = None

    @field_validator("role")
    @classmethod
    def _clean_role(cls, v: str | None) -> str | None:
        return _clean_label(v, MAX_ROLE_LENGTH)

    @field_validator("group")
    @classmethod
    def _clean_group(cls, v: str | None) -> str | None:
        return _clean_label(v, MAX_GROUP_LENGTH)


class PlanModel(BaseModel):
    # What any stored plan must satisfy. Presets have 4-5 tasks and the mock 4; the live planner
    # is asked for 6-10 (LivePlanSchema), but a valid shorter plan beats the generic fallback.
    tasks: list[PlanTask] = Field(min_length=3, max_length=10)

    @model_validator(mode="after")
    def _valid_dag(self) -> "PlanModel":
        tasks = self.tasks
        ids = [t.id for t in tasks]
        if any(not t.id.strip() or not t.name.strip() for t in tasks):
            raise ValueError("task id and name must not be empty")
        if any("\x00" in field for t in tasks for field in (t.id, t.name, t.description)):
            raise ValueError("task text cannot contain null characters")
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


class LivePlanSchema(PlanModel):
    """The response_schema sent to the model: the same shape, with the 6-10 task target the prompt
    asks for. The reply is validated against PlanModel, so a valid 5-task plan is still kept."""

    tasks: list[PlanTask] = Field(min_length=6, max_length=10)


@dataclass
class PlanResult:
    plan: PlanModel
    source: str  # "fixed" | "gemini" | "mock" | "fallback"


class CapExceeded(Exception):
    """The daily Gemini cap is used up; the caller should use the mock planner."""


class Planner(Protocol):
    async def plan(self, prompt: str) -> PlanResult: ...


def fallback_plan(prompt: str) -> PlanModel:
    """Generic 3-step plan used when Gemini output stays invalid."""
    return PlanModel(
        tasks=[
            PlanTask(
                id="t1",
                name="Research",
                description=f"Gather the key facts needed for: {prompt[:200]}",
                depends_on=[],
                needs_approval=False,
            ),
            PlanTask(
                id="t2",
                name="Draft",
                description="Write a first version using the research.",
                depends_on=["t1"],
                needs_approval=False,
            ),
            PlanTask(
                id="t3",
                name="Review",
                description="Check the draft and produce the final result.",
                depends_on=["t2"],
                needs_approval=False,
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
                ),
                PlanTask(
                    id="t2",
                    name="Outline",
                    description=f"Outline the approach for: {topic}",
                    depends_on=["t1"],
                    needs_approval=False,
                ),
                PlanTask(
                    id="t3",
                    name="Draft",
                    description=f"Write a draft for: {topic}",
                    depends_on=["t1"],
                    needs_approval=False,
                ),
                PlanTask(
                    id="t4",
                    name="Review and publish",
                    description="Combine outline and draft into the final result.",
                    depends_on=["t2", "t3"],
                    needs_approval=True,
                ),
            ]
        )
        return PlanResult(plan, "mock")


SYSTEM_PROMPT = (
    "You are the planner for a team of AI agents that work in parallel. Break the user's goal "
    "into 6 to 10 concrete tasks that form a dependency graph, organised in 3 or 4 thematic "
    "groups (for example Research, Design, Build, Launch).\n"
    "Rules:\n"
    "- Give each task a short unique id (t1, t2, ...), a name of at most 5 words, a "
    "one-sentence description, and the ids of the tasks it depends on.\n"
    "- Make work parallel: several tasks should have no dependencies, and tasks in the same "
    "group should usually not depend on each other. Add a dependency only when a task really "
    "needs another task's result. At most 6 tasks may run side by side at any point.\n"
    "- Dependencies may only name other tasks in the plan; at least one task has no "
    "dependencies; no cycles.\n"
    "- Set group to the task's thematic group name (1 to 3 words).\n"
    "- Set role to one clean job title for who does it, such as Researcher, Architect, Builder, "
    "Designer, Writer, Analyst, Tester, Reviewer or Ops. One or two words, no punctuation.\n"
    "- End with exactly one final approval gate: a last task (role Reviewer) that depends on "
    "the tasks that finish the work and has needs_approval=true. Every other task has "
    "needs_approval=false.\n"
    "Reply with JSON only."
)


def _json_text(text: str) -> str:
    """The JSON object in a reply. Structured output is plain JSON, but a model that ignores the
    MIME type may wrap it in a ```json fence or add a sentence around it."""
    start, end = text.find("{"), text.rfind("}")
    return text[start : end + 1] if 0 <= start < end else text


# A 400 whose message names one of these means the model rejected the request's *shape* (not the
# goal): ask again without structured output and rely on the prompt + validation instead.
_UNSUPPORTED_CONFIG_HINTS = (
    "json mode",
    "response_schema",
    "response schema",
    "mime",
    "instruction",
)


def _unsupported_config(e: Exception) -> bool:
    message = str(getattr(e, "message", "") or e).lower()
    return getattr(e, "code", None) == 400 and any(h in message for h in _UNSUPPORTED_CONFIG_HINTS)


class GeminiPlanner:
    """Real planner (Gemma 4 by default, any Gemini API model via GEMINI_MODEL). `client` is a
    google-genai Client (or a test double with the same shape).

    Requests use JSON mode with the Pydantic response_schema and no thinking config (Gemma 4
    rejects thinking fields). Gemma models get the instructions inside the prompt, since the
    Gemini API has not always accepted a system instruction for them."""

    def __init__(self, client, model: str, cap: DailyCap):
        self.client, self.model, self.cap = client, model, cap

    def _request(self, prompt: str, structured: bool) -> tuple[str, object]:
        from google.genai import types

        goal = f"Goal: {prompt}"
        inline = self.model.startswith("gemma") or not structured
        contents = f"{SYSTEM_PROMPT}\n\n{goal}" if inline else goal
        config = types.GenerateContentConfig(
            system_instruction=None if inline else SYSTEM_PROMPT,
            response_mime_type="application/json" if structured else None,
            response_schema=LivePlanSchema if structured else None,
        )
        return contents, config

    async def plan(self, prompt: str) -> PlanResult:
        from google.genai import errors

        from app.providers.gemini_llm import gemini_error

        structured = True
        for attempt in range(1, PLAN_ATTEMPTS + 1):
            if not await self.cap.acquire():
                raise CapExceeded()
            contents, config = self._request(prompt, structured)
            try:
                response = await self.client.aio.models.generate_content(
                    model=self.model, contents=contents, config=config
                )
                text = response.text
            except errors.APIError as e:
                if structured and _unsupported_config(e):
                    log.warning("%s rejected structured output, retrying as text", self.model)
                    structured = False
                    continue
                raise gemini_error(e) from e
            except Exception as e:
                # SDK transports vary by version. Limit this guard to the external call
                # so cancellation, budget errors and plan validation stay separate.
                raise ProviderError(503, f"Gemini call failed ({type(e).__name__})") from e
            try:
                plan = PlanModel.model_validate_json(_json_text(text if isinstance(text, str) else ""))
                return PlanResult(plan, "gemini")
            except (ValidationError, ValueError, json.JSONDecodeError) as e:
                log.warning("planner attempt %d returned an invalid plan (%s)", attempt, type(e).__name__)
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


def _t(id: str, name: str, description: str, deps: list[str], approval: bool = False) -> PlanTask:
    return PlanTask(
        id=id, name=name, description=description, depends_on=deps, needs_approval=approval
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
                _t("t1", "Research", "Research: Plan a trip to Montreal", []),
                _t("t2", "Outline", "Outline the approach for: Plan a trip to Montreal", ["t1"]),
                _t("t3", "Draft", "Write a draft for: Plan a trip to Montreal", ["t1"]),
                _t(
                    "t4",
                    "Review and publish",
                    "Combine outline and draft into the final result.",
                    ["t2", "t3"],
                    True,
                ),
            ),
        ),
        Preset(
            "retries",
            "Retries with backoff",
            "Compare 3 laptops",
            (
                _t("t1", "Gather options", "List the three laptops to compare.", []),
                _t("t2", "Compare prices", "Collect current prices for each laptop.", ["t1"]),
                _t("t3", "Compare features", "Collect specs and reviews for each laptop.", ["t1"]),
                _t("t4", "Score", "Score each laptop on price and features.", ["t2", "t3"]),
                _t("t5", "Recommend", "Write the recommendation.", ["t4"], True),
            ),
        ),
        Preset(
            "chaos-recovery",
            "Chaos recovery",
            "Write a launch checklist",
            (
                _t("t1", "Collect requirements", "List what the launch needs.", []),
                _t("t2", "Draft checklist", "Write the checklist items.", ["t1"]),
                _t("t3", "Review risks", "List what could go wrong.", ["t1"]),
                _t("t4", "Assign owners", "Give each item an owner.", ["t1"]),
                _t("t5", "Publish", "Publish the final checklist.", ["t2", "t3", "t4"], True),
            ),
        ),
        Preset(
            "dlq-replay-approval",
            "DLQ, approval and replay",
            "Draft and publish a newsletter",
            (
                _t("t1", "Collect news", "Gather this month's news items.", []),
                _t("t2", "Write", "Write the newsletter text.", ["t1"]),
                _t("t3", "Proofread", "Fix mistakes and tighten the text.", ["t2"]),
                _t("t4", "Publish", "Send the newsletter.", ["t3"], True),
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
    prompt: str,
    gemini: Planner | None,
    mode: str = "gemini",
    preset: str | None = None,
    *,
    timeout: float | None = None,
) -> PlanResult:
    """Presets always use their built-in graph, including the guided crash demo on a Gemini
    deployment. Free text uses Gemini when available and under the cap, otherwise the mock."""
    if preset in PRESETS:
        return PlanResult(fixed_plan(preset), "fixed")
    if mode == "fixed":
        return await MockPlanner().plan(prompt)
    if gemini is not None:
        try:
            return await asyncio.wait_for(gemini.plan(prompt), timeout=timeout)
        except CapExceeded:
            log.warning("daily Gemini cap reached; using the mock planner")
        except TimeoutError:
            log.warning("Gemini timed out; using the mock planner")
        except ProviderError as e:
            outage = e.status in (408, 429) or 500 <= e.status < 600
            if not outage and "high demand" not in str(e).lower():
                raise
            log.warning("Gemini unavailable (%s); using the mock planner", e.status)
    return await MockPlanner().plan(prompt)
