import asyncio
import json
from contextlib import asynccontextmanager
from uuid import UUID

import asyncpg
from fastapi import FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from app import goals
from app.chaos_api import router as chaos_router
from app.config import production_problems, settings
from app.db import create_pool
from app.dispatcher import run_dispatcher
from app.dlq import replay_dlq
from app.event_publisher import run_event_publisher
from app.events import add_event
from app.hub import EventHub, build_snapshot
from app.jobs import MockFieldRejected
from app.jobs import create_job as insert_job
from app.loadgen import run_load_generator
from app.migrate import migrate
from app.planner import PRESET_IDS, PRESETS, preset_list
from app.protection import GoalGuard
from app.reconcile import reconcile
from app.redis_budget import CommandBudget, CountingRedis
from app.sleep import SleepGate, run_sleeper
from app.stats import compute_stats
from app.worker import build_worker_pool


@asynccontextmanager
async def lifespan(app: FastAPI):
    if settings.live_demo:
        problems = production_problems(settings)
        if problems:  # a bad deploy must fail loudly, not run half-open
            raise RuntimeError("Unsafe live-demo configuration:\n- " + "\n- ".join(problems))
    # Workers, dispatcher, publisher and API requests share it: room for every worker at once.
    app.state.pool = await create_pool(min_size=1, max_size=max(10, settings.worker_count + 4))
    if settings.auto_migrate:
        await migrate(app.state.pool)
    app.state.redis = CountingRedis.from_url(settings.redis_url, decode_responses=True)
    redis, pool = app.state.redis, app.state.pool

    budget = CommandBudget(redis, settings.redis_monthly_limit, settings.redis_budget_guard_ratio)
    if settings.live_demo:
        await budget.flush()
    gate = SleepGate(enabled=settings.live_demo, idle_seconds=settings.idle_sleep_seconds)
    app.state.gate = gate
    app.state.guard = GoalGuard(
        redis,
        budget if settings.live_demo else None,
        gate,
        daily_cap=settings.live_goals_daily_cap if settings.live_demo else 0,
    )
    # Redis may have lost data while we were down: put back what Postgres still knows is pending.
    await reconcile(pool, redis)

    stop = asyncio.Event()
    poll = 0.5 if settings.live_demo else 0.2
    background = [
        asyncio.create_task(run_dispatcher(pool, redis, stop, poll, gate)),
        asyncio.create_task(run_event_publisher(pool, redis, stop, poll / 4, gate)),
    ]
    if settings.live_demo:
        background.extend(
            [
                asyncio.create_task(budget.run(stop)),
                asyncio.create_task(run_sleeper(gate, stop, pool=pool)),
            ]
        )
    if settings.load_generator and not settings.live_demo:
        background.append(
            asyncio.create_task(run_load_generator(pool, stop, settings.load_interval))
        )
    app.state.hub = EventHub(
        redis,
        block_ms=settings.worker_block_ms,
        idle_mode=settings.live_demo,
    )
    await app.state.hub.init()
    hub_task = asyncio.create_task(app.state.hub.run(stop))
    workers = None
    if settings.embedded_workers:
        workers = build_worker_pool(pool, redis, gate)
        app.state.workers = workers
        await workers.start()
    try:
        yield
    finally:
        stop.set()
        hub_task.cancel()  # may be blocked in XREAD
        if workers is not None:
            await workers.stop()
        await asyncio.gather(*background, hub_task, return_exceptions=True)
        await redis.aclose()
        await pool.close()


app = FastAPI(title="Agent Town", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in settings.cors_origins.split(",") if o.strip()],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "Idempotency-Key"],
)
app.include_router(chaos_router)


class GoalIn(BaseModel):
    prompt: str | None = Field(default=None, min_length=1, max_length=500)
    preset: str | None = None  # a preset id (see GET /config); required when PLANNER=fixed


class JobIn(BaseModel):
    type: str = Field(min_length=1)
    payload: dict = Field(default_factory=dict)
    max_attempts: int = Field(default=5, ge=1, le=10)


def _origin_allowed(origin: str | None) -> bool:
    """CORS does not apply to WebSockets: any web page can open one. In the live demo only our own
    site may (a browser always sends Origin). No Origin header means a non-browser client (curl,
    tests), which is allowed: the Origin check protects against other SITES, not against scripts."""
    if not settings.live_demo or origin is None:
        return True
    allowed = [o.strip() for o in settings.cors_origins.split(",") if o.strip()]
    return origin in allowed


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.get("/healthz")
async def healthz(request: Request):
    """Liveness for hosting and for the frontend's wake-up poll. Deliberately touches neither
    Postgres nor Redis (a free host may be cold, and this must answer fast and cost nothing).
    `live` says whether live mode is open (false when the Redis command budget is nearly used)."""
    guard = getattr(request.app.state, "guard", None)
    gate = getattr(request.app.state, "gate", None)
    return {
        "status": "ok",
        "live": True if guard is None else guard.live_available,
        "sleeping": bool(gate and gate.sleeping),
    }


@app.get("/stats")
async def get_stats(request: Request):
    state = request.app.state
    return await compute_stats(state.pool, state.redis, worker_ids=_embedded_ids(state))


def _embedded_ids(state) -> list[str] | None:
    # Embedded workers are known even while their heartbeat keys sleep or a crash's key
    # has not yet expired. Separate worker processes still use heartbeat discovery.
    workers = getattr(state, "workers", None)
    return sorted(workers.tasks) if workers is not None else None


async def _snapshot(state, up_to: str = "+", goal_id: UUID | None = None) -> dict:
    snapshot = await build_snapshot(
        state.pool, state.redis, up_to=up_to, worker_ids=_embedded_ids(state), goal_id=goal_id
    )
    workers = getattr(state, "workers", None)
    if workers is not None:
        mock = getattr(workers.provider, "mock", workers.provider)
        snapshot["failure_rate"] = mock.failure_rate
    return snapshot


@app.get("/state")
async def get_state(request: Request, goal_id: UUID | None = None):
    """The same snapshot a WebSocket client receives on connect."""
    return await _snapshot(request.app.state, goal_id=goal_id)


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket, goal_id: UUID | None = None):
    """Snapshot first, then batched live events (see app/hub.py)."""
    if not _origin_allowed(websocket.headers.get("origin")):
        await websocket.close(code=1008)  # policy violation: not our site
        return
    await websocket.accept()
    state = websocket.app.state
    await state.hub.ensure_active()
    client = state.hub.register(websocket.send_json, websocket.close)
    try:
        snapshot = await _snapshot(state, up_to=client.join_id, goal_id=goal_id)
        await websocket.send_json(snapshot)
        client.start()
        while True:  # we only listen for the disconnect; clients send nothing
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        await state.hub.unregister(client)


@app.get("/config")
async def public_config():
    """What the page needs to know to decide which controls to show. Nothing secret."""
    return {
        "planner": settings.planner,
        "presets": preset_list(),
        "lease_seconds": settings.lease_seconds,
        "flood_max": settings.flood_max,
        "embedded_workers": settings.embedded_workers,
    }


def _planner_input(body: GoalIn) -> tuple[str, str | None]:
    """(goal text, preset id) for a request, or a 400 that says what is allowed."""
    if body.preset is not None and body.preset not in PRESETS:
        raise HTTPException(status_code=400, detail=_bad_input("Unknown preset."))
    if body.preset is not None:
        return PRESETS[body.preset].goal, body.preset
    if settings.planner == "fixed":
        raise HTTPException(
            status_code=400,
            detail=_bad_input("Free-text goals are switched off in this demo (fixed planner)."),
        )
    if not body.prompt or not body.prompt.strip():
        raise HTTPException(status_code=400, detail=_bad_input("Send a prompt."))
    if "\x00" in body.prompt:
        raise HTTPException(status_code=400, detail=_bad_input("Invalid prompt."))
    return body.prompt.strip(), None


def _bad_input(message: str) -> str:
    return f"{message} Pick one of the presets: {', '.join(PRESET_IDS)}."


@app.post("/goals", status_code=201)
async def create_goal(body: GoalIn, request: Request):
    """Create a goal and queue its planner job (type 'planner') in one transaction.

    A worker plans it later; the tasks appear with goal.planned / task.created events.
    """
    text, preset = _planner_input(body)  # a bad request costs no rate-limit token
    guard = getattr(request.app.state, "guard", None)
    if guard is not None:
        denial = await guard.check(request)
        if denial is not None:
            status, message, headers = denial
            raise HTTPException(status_code=status, detail=message, headers=headers)
    pool: asyncpg.Pool = request.app.state.pool
    async with pool.acquire() as conn, conn.transaction():
        goal_id = await goals.create_goal(conn, text, preset)
    return {"id": str(goal_id), "status": "planning"}


@app.post("/dlq/{job_id}/replay")
async def replay_dead_job(job_id: UUID, request: Request):
    """Give a dead job a fresh retry budget and queue it again (see app/dlq.py)."""
    guard = getattr(request.app.state, "guard", None)
    if guard is not None:  # public in the demo, so it shares the chaos per-IP limit
        denial = await guard.check_chaos(request)
        if denial is not None:
            status, message, headers = denial
            raise HTTPException(status_code=status, detail=message, headers=headers)
    if not await replay_dlq(request.app.state.pool, request.app.state.redis, job_id):
        raise HTTPException(
            status_code=409, detail="Job is no longer dead or its goal cannot be resumed."
        )
    return {"id": str(job_id), "status": "queued"}


@app.post("/tasks/{task_id}/approve")
async def approve_task(task_id: UUID, request: Request):
    return await _decide(request, task_id, goals.approve_task, "approved")


@app.post("/tasks/{task_id}/reject")
async def reject_task(task_id: UUID, request: Request):
    return await _decide(request, task_id, goals.reject_task, "rejected")


async def _decide(request: Request, task_id: UUID, action, result: str):
    pool: asyncpg.Pool = request.app.state.pool
    try:
        async with pool.acquire() as conn, conn.transaction():
            await action(conn, task_id)
    except LookupError:
        raise HTTPException(status_code=404, detail="task not found") from None
    except goals.NotAwaitingApproval as e:
        raise HTTPException(status_code=409, detail=f"task is {e}, not awaiting approval") from None
    # An approval can arrive hours after the live demo went to sleep. Wake the dispatcher
    # and publisher after commit for both outcomes, without spending another goal token.
    gate = getattr(request.app.state, "gate", None)
    if gate is not None:
        gate.touch()
    return {"id": str(task_id), "status": result}


@app.get("/goals/{goal_id}")
async def get_goal(goal_id: UUID, request: Request):
    pool: asyncpg.Pool = request.app.state.pool
    goal = await pool.fetchrow(
        f"SELECT * FROM ({goals.GOALS_WITH_PLAN}) g WHERE id = $1", goal_id
    )
    if goal is None:
        raise HTTPException(status_code=404, detail="goal not found")
    tasks = await pool.fetch(
        """
        SELECT id, key, name, description, depends_on, needs_approval, status
        FROM tasks WHERE goal_id = $1 ORDER BY key
        """,
        goal_id,
    )
    return {
        "id": str(goal["id"]),
        "prompt": goal["prompt"],
        "status": goal["status"],
        "plan_source": goal["plan_source"],
        "fallback_reason": goal["fallback_reason"],
        "used_backup": goal["used_backup"],
        "result": json.loads(goal["result"]) if goal["result"] else None,
        "error": goal["error"],
        "tasks": [
            {**dict(t), "id": str(t["id"]), "depends_on": [str(d) for d in t["depends_on"]]}
            for t in tasks
        ],
    }


@app.post("/jobs", status_code=201)
async def create_job(
    body: JobIn,
    request: Request,
    idempotency_key: str | None = Header(default=None),
):
    """Create a job and its outbox row in ONE transaction.

    A repeated Idempotency-Key returns the original job instead of creating a duplicate.
    """
    if not idempotency_key or not idempotency_key.strip():
        raise HTTPException(status_code=400, detail="Idempotency-Key header required")
    if body.type in {"planner", "task"} or idempotency_key.startswith(("planner:", "task:")):
        raise HTTPException(status_code=400, detail="Reserved for goal jobs. Use POST /goals.")
    if not isinstance(body.payload.get("prompt", ""), str):
        raise HTTPException(status_code=400, detail="prompt must be text")
    if "\x00" in body.type:
        raise HTTPException(status_code=400, detail="Invalid job type")
    guard = getattr(request.app.state, "guard", None)
    if settings.live_demo and guard is not None:
        denial = await guard.check_chaos(request)
        if denial is not None:
            status, message, headers = denial
            raise HTTPException(status_code=status, detail=message, headers=headers)

    pool: asyncpg.Pool = request.app.state.pool
    try:
        async with pool.acquire() as conn, conn.transaction():
            created, existing = await insert_job(
                conn, body.type, body.payload, idempotency_key, body.max_attempts
            )
            if created is not None:  # the map counts queue depth from events
                await add_event(conn, "job.created", {"job_id": str(created["id"])})
    except MockFieldRejected as e:
        raise HTTPException(status_code=400, detail=str(e)) from None
    except (asyncpg.UntranslatableCharacterError, asyncpg.InvalidTextRepresentationError):
        raise HTTPException(status_code=400, detail="Invalid JSON job data") from None
    if created is None:
        return {"id": str(existing["id"]), "status": existing["status"], "duplicate": True}
    if guard is not None:
        guard.touch()
    return {"id": str(created["id"]), "status": "queued", "duplicate": False}
