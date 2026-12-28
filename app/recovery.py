"""Crash recovery building blocks: worker heartbeats and stale-message claiming.

Two different clocks are in play, and heartbeat_ttl must stay SHORTER than lease:
- heartbeat: a worker refreshes a Redis key (with a TTL) every heartbeat_interval. The key
  existing means "this worker process is alive". It is a separate task per worker, so it keeps
  beating while the worker is busy awaiting a slow provider call.
- lease: a stream message that has been pending longer than `lease` seconds is a candidate for
  XAUTOCLAIM. Whether the job is really abandoned is decided by the heartbeat, not the lease.
"""

import asyncio
import contextlib
import logging
from dataclasses import dataclass, field

from redis.asyncio import Redis

from app.config import settings

log = logging.getLogger("recovery")


def heartbeat_key(worker_id: str) -> str:
    return f"worker:hb:{worker_id}"


async def beat(redis: Redis, worker_id: str, ttl: float, token: str = "1") -> None:
    """Refresh the heartbeat. Its value is the worker's lock token (one per worker START), so a
    reader can tell "this incarnation is alive" from "some process with this name is alive"."""
    await redis.set(heartbeat_key(worker_id), token, px=int(ttl * 1000))


async def is_alive(redis: Redis, worker_id: str) -> bool:
    return bool(await redis.exists(heartbeat_key(worker_id)))


async def heartbeat_token(redis: Redis, worker_id: str) -> str | None:
    """The lock token in the worker's heartbeat, or None if the heartbeat has expired."""
    return await redis.get(heartbeat_key(worker_id))


async def heartbeat_loop(
    redis: Redis,
    worker_id: str,
    stop: asyncio.Event,
    interval: float,
    ttl: float,
    gate=None,
    token: str = "1",
) -> None:
    while not stop.is_set():
        if gate is not None:
            await gate.wait_awake(stop)  # a sleeping worker does not beat; it beats on waking
            if stop.is_set():
                break
        try:
            await beat(redis, worker_id, ttl, token)
        except Exception:
            log.exception("%s: heartbeat failed; retrying", worker_id)
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=interval)


@dataclass
class RecoveryConfig:
    lease: float = field(default_factory=lambda: settings.lease_seconds)
    interval: float = field(default_factory=lambda: settings.recovery_interval)
    heartbeat_interval: float = field(default_factory=lambda: settings.heartbeat_interval)
    heartbeat_ttl: float = field(default_factory=lambda: settings.heartbeat_ttl)


async def claim_stale(
    redis: Redis,
    stream: str,
    group: str,
    consumer: str,
    lease: float,
    count: int = 10,
    *,
    start_id: str = "0-0",
) -> tuple[str, list[tuple[str, dict]]]:
    """Return the next XAUTOCLAIM cursor and the messages idle longer than `lease`.

    Redis scans at most 10 * COUNT entries even if it returns no messages. A nonzero
    cursor must be used on the next sweep or fresh entries can hide later orphans.
    """
    result = await redis.xautoclaim(
        stream, group, consumer, min_idle_time=int(lease * 1000), start_id=start_id, count=count
    )
    return result[0], [(msg_id, fields) for msg_id, fields in result[1] if fields]
