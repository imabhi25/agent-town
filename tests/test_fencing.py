"""Fencing tokens: a worker that stalled and lost its job must not act on it when it wakes up.

The scenario in every test below: worker A claims a job and stalls in the provider call (think of
a long GC pause or a frozen VM). Its heartbeat stops, so after the lease worker B takes the job
over with XAUTOCLAIM. Then A wakes up and carries on. Without fencing, A's late writes land on a
job that now belongs to B. See app/fencing.py and DECISIONS.md "Fencing tokens".
"""

import asyncio

import pytest
from helpers import _events, _make_job, _pending

from app.dispatcher import STREAM, publish_pending
from app.dlq import replay_dlq
from app.fencing import Fence, FencedLedger, StaleFenceError
from app.providers.mock_llm import MockLLM, ProviderError
from app.recovery import beat, heartbeat_key
from app.retry import DELAYED_KEY, DLQ_STREAM, RetryPolicy
from app.worker import GROUP, _bury, _claim, _complete, ensure_group, handle_message

NO_WAIT = RetryPolicy(base=0.01, cap=0.01)


class Stalls(MockLLM):
    """Waits until `wake` is set (the stall), then answers: with `error` if given, else a normal
    mock result (through the tool, if there is one)."""

    def __init__(self, error: Exception | None = None, tool: FencedLedger | None = None):
        super().__init__(min_latency=0, max_latency=0, tool=tool)
        self.started, self.wake, self.error = asyncio.Event(), asyncio.Event(), error

    async def complete(self, prompt, **kwargs):
        self.started.set()
        await self.wake.wait()
        if self.error is not None:
            raise self.error
        return await super().complete(prompt, **kwargs)


class Stalled:
    """Drive the scenario: A holds the job and stalls, its heartbeat lapses, B takes over."""

    def __init__(self, pool, redis, job_id: str):
        self.pool, self.redis, self.job_id = pool, redis, job_id
        self.a_task: asyncio.Task | None = None
        self.b_task: asyncio.Task | None = None

    async def a_claims_and_stalls(self, provider: Stalls) -> None:
        await ensure_group(self.redis)
        await publish_pending(self.pool, self.redis)
        [(_stream, [(msg_id, fields)])] = await self.redis.xreadgroup(
            GROUP, "worker-a", {STREAM: ">"}, count=1
        )
        self.msg_id, self.fields = msg_id, fields
        await beat(self.redis, "worker-a", 30, "token-a")
        self.a_task = asyncio.create_task(self._run("worker-a", provider, "token-a"))
        await asyncio.wait_for(provider.started.wait(), 5)

    async def heartbeat_lapses_and_b_takes_over(self, provider: MockLLM) -> None:
        await self.redis.delete(heartbeat_key("worker-a"))  # A is alive but silent
        # XAUTOCLAIM with a zero lease: the message moves to B under the same id.
        _next, claimed, _deleted = await self.redis.xautoclaim(
            STREAM, GROUP, "worker-b", min_idle_time=0, start_id="0-0"
        )
        assert [m for m, _ in claimed] == [self.msg_id]
        await beat(self.redis, "worker-b", 30, "token-b")
        self.b_task = asyncio.create_task(self._run("worker-b", provider, "token-b"))

    def _run(self, worker: str, provider, token: str):
        return handle_message(
            self.pool,
            self.redis,
            provider,
            worker,
            self.msg_id,
            self.fields,
            policy=NO_WAIT,
            provider_timeout=10,
            lock_token=token,
        )

    async def job(self):
        return await self.pool.fetchrow(
            "SELECT status, locked_by, attempts, fence FROM jobs WHERE id = $1::uuid", self.job_id
        )

    async def outputs(self) -> int:
        return await self.pool.fetchval(
            "SELECT count(*) FROM job_outputs WHERE job_id = $1::uuid", self.job_id
        )

    async def succeeded_by(self) -> list[str]:
        rows = await self.pool.fetch(
            "SELECT payload->>'worker' AS w FROM events "
            "WHERE type = 'job.succeeded' AND payload->>'job_id' = $1",
            self.job_id,
        )
        return [r["w"] for r in rows]


async def test_late_error_from_a_stalled_worker_does_not_bury_the_job(client, pool, redis):
    """Without fencing, A's late 400 marks the job dead (and fails its goal, and adds a DLQ
    entry) while B is running it; B's success then matches nothing and the work is thrown away."""
    s = Stalled(pool, redis, await _make_job(client, "fence-bury"))
    a = Stalls(error=ProviderError(400, "bad request"))
    await s.a_claims_and_stalls(a)
    b = Stalls()
    await s.heartbeat_lapses_and_b_takes_over(b)
    await asyncio.wait_for(b.started.wait(), 5)
    assert (await s.job())["fence"] == 2  # B's claim

    a.wake.set()  # A wakes up and fails
    await s.a_task
    job = await s.job()
    assert (job["status"], job["locked_by"]) == ("running", "worker-b")
    assert await redis.xlen(DLQ_STREAM) == 0
    assert "job.fenced" in await _events(pool, s.job_id)
    # A must not XACK: B is working from the same message, and if B crashed now the pending
    # entry is what lets a third worker reclaim the job.
    assert await _pending(redis) == 1

    b.wake.set()
    await s.b_task
    assert (await s.job())["status"] == "succeeded"
    assert await s.succeeded_by() == ["worker-b"]
    assert await _pending(redis) == 0


async def test_late_retry_from_a_stalled_worker_does_not_requeue_a_running_job(
    client, pool, redis
):
    """Without fencing, A's late 500 sets the job to 'retrying' and puts it in the delayed set,
    so the mover would start a THIRD run while B is still running it."""
    s = Stalled(pool, redis, await _make_job(client, "fence-retry"))
    a = Stalls(error=ProviderError(500, "server error"))
    await s.a_claims_and_stalls(a)
    b = Stalls()
    await s.heartbeat_lapses_and_b_takes_over(b)
    await asyncio.wait_for(b.started.wait(), 5)

    a.wake.set()
    await s.a_task
    assert (await s.job())["status"] == "running"
    assert await redis.zcard(DELAYED_KEY) == 0

    b.wake.set()
    await s.b_task
    assert (await s.job())["status"] == "succeeded"


async def test_stalled_worker_that_wakes_first_does_not_win_the_commit(client, pool, redis):
    """A wakes before B finishes. Without fencing A's result is stored and B's is dropped, and the
    job counts as done by a worker that no longer held it. With fencing, B's attempt wins."""
    s = Stalled(pool, redis, await _make_job(client, "fence-commit"))
    a = Stalls()
    await s.a_claims_and_stalls(a)
    b = Stalls()
    await s.heartbeat_lapses_and_b_takes_over(b)
    await asyncio.wait_for(b.started.wait(), 5)

    a.wake.set()
    await s.a_task
    assert await s.outputs() == 0
    assert await _pending(redis) == 1

    b.wake.set()
    await s.b_task
    assert await s.outputs() == 1
    assert await s.succeeded_by() == ["worker-b"]
    assert await _pending(redis) == 0


async def test_stalled_worker_that_wakes_after_the_job_finished_acks_and_writes_nothing(
    client, pool, redis
):
    s = Stalled(pool, redis, await _make_job(client, "fence-late"))
    a = Stalls()
    await s.a_claims_and_stalls(a)
    b = Stalls()
    b.wake.set()
    await s.heartbeat_lapses_and_b_takes_over(b)
    await s.b_task
    assert await s.succeeded_by() == ["worker-b"]

    a.wake.set()
    await s.a_task
    assert await s.outputs() == 1
    assert await s.succeeded_by() == ["worker-b"]
    assert "job.fenced" not in await _events(pool, s.job_id)  # finished, not fenced
    assert await _pending(redis) == 0


async def test_tool_refuses_the_stalled_attempt(client, pool, redis):
    """A stalls BEFORE its tool call. B's call goes through with fence 2; A's late call with
    fence 1 is refused by the service (409), and that refusal writes nothing either."""
    ledger = FencedLedger()
    s = Stalled(pool, redis, await _make_job(client, "fence-tool-stale"))
    a = Stalls(tool=ledger)
    await s.a_claims_and_stalls(a)
    b = Stalls(tool=ledger)
    b.wake.set()
    await s.heartbeat_lapses_and_b_takes_over(b)
    await s.b_task

    a.wake.set()
    await s.a_task
    assert ledger.applied == [(s.job_id, 2)]
    assert (await s.job())["status"] == "succeeded"
    assert await redis.xlen(DLQ_STREAM) == 0


async def test_tool_call_is_not_repeated_by_the_attempt_that_takes_over(client, pool, redis):
    """The "charged twice" case: A's tool call went through, then A stalled before its commit.
    B runs the job again and repeats the call with the same Idempotency-Key, so the service
    returns the first result and does nothing a second time."""
    ledger = FencedLedger()

    class CallsThenStalls(MockLLM):
        def __init__(self):
            super().__init__(min_latency=0, max_latency=0, tool=ledger)
            self.started, self.wake = asyncio.Event(), asyncio.Event()

        async def complete(self, prompt, **kwargs):
            result = await super().complete(prompt, **kwargs)  # the effect happens here
            self.started.set()
            await self.wake.wait()  # ...and the commit is late
            return result

    s = Stalled(pool, redis, await _make_job(client, "fence-tool-dup"))
    a = CallsThenStalls()
    await s.a_claims_and_stalls(a)
    b = MockLLM(min_latency=0, max_latency=0, tool=ledger)
    await s.heartbeat_lapses_and_b_takes_over(b)
    await s.b_task

    a.wake.set()
    await s.a_task
    assert ledger.applied == [(s.job_id, 1)]  # one real effect, from A's call
    assert ledger.highest[s.job_id] == 2
    assert await s.outputs() == 1
    assert await s.succeeded_by() == ["worker-b"]


async def test_dlq_replay_does_not_reuse_an_old_fence(client, pool, redis):
    """attempts goes back to 0 on a DLQ replay, so it cannot be the fencing token: the replayed
    job's first claim would get attempt 1 again, the same number a stalled worker from before the
    replay may still hold. The fence keeps counting."""
    job_id = await _make_job(client, "fence-replay")
    outcome, first = await _claim(pool, redis, job_id, "worker-a", "token-a")
    assert outcome == "claimed" and first["fence"] == 1
    assert await _bury(pool, redis, job_id, "worker-a", 1, 1, "bad request", "non_retryable")
    assert await replay_dlq(pool, redis, job_id)
    # The fence has not advanced yet, but the old attempt is no longer running.
    assert not await _complete(pool, job_id, "worker-a", {"text": "stale"}, first["fence"])

    outcome, again = await _claim(pool, redis, job_id, "worker-b", "token-b")
    assert (again["attempts"], again["fence"]) == (1, 2)
    # A worker still holding the pre-replay attempt cannot complete the replayed job.
    assert not await _complete(pool, job_id, "worker-a", {"text": "stale"}, first["fence"])
    assert await _complete(pool, job_id, "worker-b", {"text": "ok"}, again["fence"])


def test_fence_headers():
    fence = Fence(job_id="7c0b", token=3)
    assert fence.headers() == {"Idempotency-Key": "7c0b", "X-Fencing-Token": "3"}


def test_ledger_applies_once_and_refuses_older_tokens():
    ledger = FencedLedger()
    assert ledger.call({"Idempotency-Key": "j", "X-Fencing-Token": "2"}, {"n": 1}) == {"n": 1}
    # A repeat with the same or a newer token returns the first result and does nothing again.
    assert ledger.call({"Idempotency-Key": "j", "X-Fencing-Token": "2"}, {"n": 2}) == {"n": 1}
    assert ledger.call({"Idempotency-Key": "j", "X-Fencing-Token": "3"}, {"n": 3}) == {"n": 1}
    with pytest.raises(StaleFenceError):
        ledger.call({"Idempotency-Key": "j", "X-Fencing-Token": "1"}, {"n": 4})
    assert ledger.applied == [("j", 2)]
