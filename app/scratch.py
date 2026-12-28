"""Database selection for destructive test and measurement commands only."""

import os
from urllib.parse import parse_qsl, urlparse


def check_local(url: str) -> None:
    """Reject hosted services and DSNs that override the hostname in the query."""
    parsed = urlparse(url)
    if parsed.hostname not in {"localhost", "127.0.0.1", "::1"} or any(
        key.lower() in {"host", "hostaddr"} for key, _ in parse_qsl(parsed.query)
    ):
        raise SystemExit("refusing to reset a non-local database")


def disposable_url(name: str, configured: str) -> str:
    """A hosted development database must be named explicitly as a test target.

    Never print the configured URL or its credentials. Keep the compose defaults
    for local development and CI.
    """
    explicit = os.environ.get(f"TEST_{name}")
    if explicit:
        return explicit
    try:
        check_local(configured)
    except SystemExit as exc:
        raise SystemExit(f"{exc}. Set TEST_{name} to a disposable database.") from None
    return configured


async def has_engine_data(pool, redis=None) -> bool:
    """A run can clear more than jobs. Check every independent table and shared stream."""
    # Tasks, outbox and outputs all reference a goal or job.
    if await pool.fetchval(
        "SELECT EXISTS(SELECT FROM jobs) OR EXISTS(SELECT FROM goals) OR EXISTS(SELECT FROM events)"
    ):
        return True
    if redis is None:  # process campaigns use a private Redis
        return False
    from app.dispatcher import STREAM
    from app.event_publisher import EVENTS_STREAM
    from app.retry import DELAYED_KEY, DLQ_STREAM

    if await redis.exists(STREAM, EVENTS_STREAM, DLQ_STREAM, DELAYED_KEY):
        return True
    return await anext(redis.scan_iter(match="worker:hb:*"), None) is not None
