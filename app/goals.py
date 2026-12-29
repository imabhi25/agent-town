"""Goal and task persistence. Every state change writes its event in the same transaction."""

import json
from uuid import UUID, uuid4

import asyncpg

from app.events import add_event
from app.planner import FallbackReason, PlanModel

# An indexed lookup of the winning planner output. Keep the API, snapshot and task
# routing in sync, including older jobs that predate the optional provider fields.
GOALS_WITH_PLAN = """
    SELECT g.*, o.output->>'fallback_reason' AS fallback_reason,
           o.output->>'used_backup' = 'true' AS used_backup
    FROM goals g
    LEFT JOIN jobs p ON p.idempotency_key = 'planner:' || g.id::text
    LEFT JOIN job_outputs o ON o.job_id = p.id
"""


def planner_idempotency_key(goal_id: UUID) -> str:
    return f"planner:{goal_id}"


async def create_goal(conn: asyncpg.Connection, prompt: str, preset: str | None = None) -> UUID:
    """Goal + its planner job + outbox row + goal.created, all in the caller's transaction."""
    goal_id = await conn.fetchval("INSERT INTO goals (prompt) VALUES ($1) RETURNING id", prompt)
    job_id = await conn.fetchval(
        """
        INSERT INTO jobs (type, payload, idempotency_key, max_attempts)
        VALUES ('planner', $1::jsonb, $2, 3) RETURNING id
        """,
        json.dumps(
            {"goal_id": str(goal_id), "prompt": prompt, **({"preset": preset} if preset else {})}
        ),
        planner_idempotency_key(goal_id),
    )
    await conn.execute("INSERT INTO outbox (job_id) VALUES ($1)", job_id)
    await add_event(conn, "goal.created", {"goal_id": str(goal_id), "job_id": str(job_id)})
    return goal_id


async def store_plan(
    conn: asyncpg.Connection,
    goal_id: UUID,
    plan: PlanModel,
    source: str,
    *,
    fallback_reason: FallbackReason | None = None,
    used_backup: bool = False,
) -> bool:
    """Store the tasks of a validated plan. Runs inside the planner job's completion transaction.

    Idempotent: only a goal still in 'planning' is planned, so a redelivered planner job (which
    never reaches here anyway, see _complete) could not store the tasks twice.
    Returns False if the goal was not in 'planning' (nothing is written then).
    """
    updated = await conn.fetchval(
        """
        UPDATE goals SET status = 'planned', plan_source = $2, planned_at = now()
        WHERE id = $1 AND status = 'planning' RETURNING id
        """,
        goal_id,
        source,
    )
    if updated is None:
        return False

    # The planner's ids ("t1") become real UUIDs; depends_on is translated to match.
    ids = {t.id: uuid4() for t in plan.tasks}
    await add_event(
        conn,
        "goal.planned",
        {
            "goal_id": str(goal_id),
            "source": source,
            "fallback_reason": fallback_reason,
            "used_backup": used_backup,
            "task_count": len(plan.tasks),
        },
    )
    for t in plan.tasks:
        depends_on = [ids[d] for d in t.depends_on]
        await conn.execute(
            """
            INSERT INTO tasks (id, goal_id, key, name, description, depends_on, needs_approval)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            """,
            ids[t.id],
            goal_id,
            t.id,
            t.name,
            t.description,
            depends_on,
            t.needs_approval,
        )
        await add_event(
            conn,
            "task.created",
            {
                "goal_id": str(goal_id),
                "task_id": str(ids[t.id]),
                "key": t.id,
                "name": t.name,
                "depends_on": [str(d) for d in depends_on],
                "needs_approval": t.needs_approval,
                # Live planner labels, only when present (presets and recorded traces have none).
                **({"role": t.role} if t.role else {}),
                **({"group": t.group} if t.group else {}),
            },
        )
    await advance_goal(conn, goal_id)  # start the tasks that have no dependencies
    return True


# --- running a goal (step 2) --------------------------------------------------------------------
#
# Task statuses: pending -> (awaiting_approval ->) queued -> succeeded | failed
#                pending/awaiting_approval -> rejected | cancelled
# Goal statuses: planning -> planned -> running -> succeeded | failed
#
# Every function here runs inside the caller's transaction and writes its events there. Functions
# that decide what to enqueue take the goal row lock first (FOR UPDATE), so two sibling tasks
# finishing at the same moment take turns and each dependent is enqueued exactly once.


def task_idempotency_key(task_id: UUID) -> str:
    return f"task:{task_id}"


def build_task_prompt(
    goal_prompt: str, task: asyncpg.Record, deps: list[asyncpg.Record], *, gemini: bool = False
) -> str:
    """The text sent to the provider: the goal, this task, and the outputs of its dependencies."""
    lines = [f"Goal: {goal_prompt}", f"Task: {task['name']}. {task['description']}"]
    if deps:
        lines.append("Results of the tasks this one depends on:")
        for d in deps:
            output = json.loads(d["output"]) if d["output"] else {}
            lines.append(f"- {d['name']}: {output.get('text', '')}")
    if gemini:
        # A bare goal caused each intermediate worker to repeat the entire deliverable.
        lines.append(
            "Use prior results as reference material. Never claim external actions were taken."
        )
        if task["needs_approval"]:
            lines.append(
                "Review and combine the contributions into one self-contained final answer. "
                "Follow the user's requested format and length. Return the finished work directly."
            )
        else:
            lines.append(
                "Complete only your assigned task. Return its specific contribution for the next "
                "worker in concise plain text. Leave the full deliverable to the final reviewer."
            )
    return "\n".join(lines)


async def _lock_goal(conn: asyncpg.Connection, goal_id: UUID) -> asyncpg.Record | None:
    return await conn.fetchrow("SELECT status, prompt FROM goals WHERE id = $1 FOR UPDATE", goal_id)


async def enqueue_task(conn: asyncpg.Connection, goal_id: UUID, task_id: UUID) -> bool:
    """Create the task's job (+ outbox row) and mark the task queued. Caller holds the goal lock.

    Returns False if the task was no longer waiting to be queued. The unique idempotency key on
    the job is a second guard: a task can never get two jobs.
    """
    goal = await conn.fetchrow(
        f"SELECT prompt, plan_source, used_backup FROM ({GOALS_WITH_PLAN}) g WHERE id = $1",
        goal_id,
    )
    task = await conn.fetchrow(
        "SELECT id, name, description, depends_on, status, needs_approval FROM tasks WHERE id = $1",
        task_id,
    )
    if task is None or task["status"] not in ("pending", "awaiting_approval"):
        return False
    deps = await conn.fetch(
        "SELECT name, output FROM tasks WHERE id = ANY($1::uuid[]) ORDER BY key", task["depends_on"]
    )
    payload = {
        "goal_id": str(goal_id),
        "task_id": str(task_id),
        "prompt": build_task_prompt(
            goal["prompt"], task, deps, gemini=goal["plan_source"] == "gemini"
        ),
    }
    # Presets and fallback plans are wholly offline, even on a Gemini deployment.
    if goal["plan_source"] in ("fixed", "mock", "fallback"):
        payload["demo_plan"] = True
    elif goal["used_backup"]:
        payload["prefer_backup"] = True
    job_id = await conn.fetchval(
        """
        INSERT INTO jobs (task_id, type, payload, idempotency_key)
        VALUES ($1, 'task', $2::jsonb, $3)
        ON CONFLICT (idempotency_key) DO NOTHING RETURNING id
        """,
        task_id,
        json.dumps(payload),
        task_idempotency_key(task_id),
    )
    if job_id is None:
        return False
    await conn.execute("INSERT INTO outbox (job_id) VALUES ($1)", job_id)
    await conn.execute("UPDATE tasks SET status = 'queued' WHERE id = $1", task_id)
    await add_event(
        conn,
        "task.queued",
        {"goal_id": str(goal_id), "task_id": str(task_id), "job_id": str(job_id)},
    )
    return True


async def advance_goal(conn: asyncpg.Connection, goal_id: UUID) -> None:
    """Start every pending task whose dependencies have all succeeded; finish the goal when every
    task has. Safe to call any number of times: it only acts on tasks still 'pending'."""
    goal = await _lock_goal(conn, goal_id)
    if goal is None or goal["status"] not in ("planned", "running"):
        return
    tasks = await conn.fetch(
        """
        SELECT id, key, name, depends_on, needs_approval, status, output
        FROM tasks WHERE goal_id = $1 ORDER BY key
        """,
        goal_id,
    )
    by_id = {t["id"]: t for t in tasks}

    if all(t["status"] == "succeeded" for t in tasks):
        result = {
            "tasks": [{"key": t["key"], "name": t["name"], "output": json.loads(t["output"])}
                      for t in tasks]
        }  # fmt: skip
        await conn.execute(
            "UPDATE goals SET status = 'succeeded', result = $2::jsonb WHERE id = $1",
            goal_id,
            json.dumps(result),
        )
        await add_event(conn, "goal.succeeded", {"goal_id": str(goal_id)})
        return

    if goal["status"] == "planned":
        await conn.execute("UPDATE goals SET status = 'running' WHERE id = $1", goal_id)
        await add_event(conn, "goal.started", {"goal_id": str(goal_id)})

    for t in tasks:
        if t["status"] != "pending":
            continue
        if any(by_id[d]["status"] != "succeeded" for d in t["depends_on"]):
            continue
        if t["needs_approval"]:
            await conn.execute(
                "UPDATE tasks SET status = 'awaiting_approval' WHERE id = $1", t["id"]
            )
            await add_event(
                conn,
                "task.awaiting_approval",
                {"goal_id": str(goal_id), "task_id": str(t["id"]), "name": t["name"]},
            )
        else:
            await enqueue_task(conn, goal_id, t["id"])


async def complete_task(conn: asyncpg.Connection, task_id: UUID, output: dict) -> None:
    """Called from the task job's completion transaction (only for the winning delivery)."""
    goal_id = await conn.fetchval(
        """
        UPDATE tasks SET status = 'succeeded', output = $2::jsonb
        WHERE id = $1 AND status = 'queued' RETURNING goal_id
        """,
        task_id,
        json.dumps(output),
    )
    if goal_id is None:
        return  # already completed: a redelivery must not enqueue dependents again
    await add_event(conn, "task.succeeded", {"goal_id": str(goal_id), "task_id": str(task_id)})
    await advance_goal(conn, goal_id)


async def fail_goal(conn: asyncpg.Connection, goal_id: UUID, reason: str) -> None:
    """Fail the goal and cancel everything that has not started."""
    goal = await _lock_goal(conn, goal_id)
    if goal is None or goal["status"] in ("succeeded", "failed"):
        return
    await conn.execute(
        "UPDATE goals SET status = 'failed', error = $2 WHERE id = $1", goal_id, reason
    )
    await add_event(conn, "goal.failed", {"goal_id": str(goal_id), "reason": reason})
    cancelled = await conn.fetch(
        """
        UPDATE tasks SET status = 'cancelled'
        WHERE goal_id = $1 AND status IN ('pending', 'awaiting_approval') RETURNING id
        """,
        goal_id,
    )
    for t in cancelled:
        await add_event(conn, "task.cancelled", {"goal_id": str(goal_id), "task_id": str(t["id"])})


async def job_died(
    conn: asyncpg.Connection, job_type: str, payload: dict, task_id: UUID | None, error: str
) -> None:
    """A job went to the DLQ. A dead task or planner job means the goal cannot finish."""
    if job_type == "task" and task_id is not None:
        goal_id = await conn.fetchval(
            "UPDATE tasks SET status = 'failed' WHERE id = $1 AND status = 'queued' "
            "RETURNING goal_id",
            task_id,
        )
        if goal_id is not None:
            await add_event(conn, "task.failed", {"goal_id": str(goal_id), "task_id": str(task_id)})
            await fail_goal(conn, goal_id, f"task failed: {error}")
    elif job_type == "planner":
        await fail_goal(conn, UUID(payload["goal_id"]), f"planning failed: {error}")


async def resume_goal(
    conn: asyncpg.Connection, goal_id: UUID, task_id: UUID | None, job_type: str
) -> bool:
    """Reopen a failed goal inside the replay transaction. Never undo a human rejection.

    The original job is reused. Successful siblings keep their outputs. If several jobs died,
    each needs an explicit replay and the graph resumes only after the last one is requeued.
    """
    goal = await _lock_goal(conn, goal_id)
    if goal is None or goal["status"] != "failed":
        return False
    if await conn.fetchval(
        "SELECT EXISTS (SELECT FROM tasks WHERE goal_id = $1 AND status = 'rejected')", goal_id
    ):
        return False

    if job_type == "planner":
        if await conn.fetchval("SELECT EXISTS (SELECT FROM tasks WHERE goal_id = $1)", goal_id):
            return False
        status = "planning"
    else:
        restored = await conn.fetchval(
            """
            UPDATE tasks SET status = 'queued'
            WHERE id = $1 AND goal_id = $2 AND status = 'failed' RETURNING id
            """,
            task_id,
            goal_id,
        )
        if restored is None:
            return False
        if await conn.fetchval(
            "SELECT EXISTS (SELECT FROM tasks WHERE goal_id = $1 AND status = 'failed')", goal_id
        ):
            return True
        status = "running"
        # Only tasks that had not started were cancelled. Check dependencies and approval
        # gates again instead of directly scheduling any of those tasks.
        await conn.execute(
            "UPDATE tasks SET status = 'pending' WHERE goal_id = $1 AND status = 'cancelled'",
            goal_id,
        )

    await conn.execute("UPDATE goals SET status = $2, error = NULL WHERE id = $1", goal_id, status)
    await add_event(conn, "goal.resumed", {"goal_id": str(goal_id), "status": status})
    if status == "running":
        await advance_goal(conn, goal_id)
    return True


class NotAwaitingApproval(Exception):
    pass


async def approve_task(conn: asyncpg.Connection, task_id: UUID) -> None:
    goal_id = await conn.fetchval("SELECT goal_id FROM tasks WHERE id = $1", task_id)
    if goal_id is None:
        raise LookupError("task not found")
    await _lock_goal(conn, goal_id)
    status = await conn.fetchval("SELECT status FROM tasks WHERE id = $1", task_id)
    if status != "awaiting_approval":
        raise NotAwaitingApproval(status)
    await add_event(conn, "task.approved", {"goal_id": str(goal_id), "task_id": str(task_id)})
    await enqueue_task(conn, goal_id, task_id)


async def reject_task(conn: asyncpg.Connection, task_id: UUID) -> None:
    goal_id = await conn.fetchval("SELECT goal_id FROM tasks WHERE id = $1", task_id)
    if goal_id is None:
        raise LookupError("task not found")
    await _lock_goal(conn, goal_id)
    updated = await conn.fetchval(
        "UPDATE tasks SET status = 'rejected' WHERE id = $1 AND status = 'awaiting_approval' "
        "RETURNING id",
        task_id,
    )
    if updated is None:
        raise NotAwaitingApproval(
            await conn.fetchval("SELECT status FROM tasks WHERE id = $1", task_id)
        )
    await add_event(conn, "task.rejected", {"goal_id": str(goal_id), "task_id": str(task_id)})
    await fail_goal(conn, goal_id, "task rejected")
