"""Regression: counting pending messages right after Redis loses its data (CI run 46209136785).

The chaos campaign's drain phase called XPENDING right after a wipe, before any worker had hit
NOGROUP and recreated the consumer group, and crashed with NOGROUP.
"""

import pytest
from redis.exceptions import ResponseError

from app.chaos import pending_messages
from app.dispatcher import STREAM
from app.worker import GROUP, ensure_group


async def test_no_group_after_a_wipe_counts_as_nothing_pending(redis):
    await ensure_group(redis)
    await redis.xadd(STREAM, {"job_id": "j1"})
    await redis.xreadgroup(GROUP, "w1", {STREAM: ">"}, count=1)
    assert await pending_messages(redis) == 1

    await redis.flushall()  # the wipe: stream, group and its pending list are gone
    with pytest.raises(ResponseError, match="NOGROUP"):
        await redis.xpending(STREAM, GROUP)  # what the campaign used to call
    assert await pending_messages(redis) == 0


async def test_stream_recreated_by_xadd_but_no_group_yet(redis):
    # After a wipe the dispatcher can XADD (recreating the stream) before a worker recreates
    # the group: still NOGROUP, still nothing pending.
    await redis.flushall()
    await redis.xadd(STREAM, {"job_id": "j1"})
    assert await pending_messages(redis) == 0

    await ensure_group(redis)  # a worker recreates it from id 0, so the entry is delivered
    await redis.xreadgroup(GROUP, "w1", {STREAM: ">"}, count=1)
    assert await pending_messages(redis) == 1


async def test_other_redis_errors_are_not_swallowed(redis):
    await redis.flushall()
    await redis.set(STREAM, "not a stream")
    with pytest.raises(ResponseError, match="WRONGTYPE"):
        await pending_messages(redis)
    await redis.delete(STREAM)
