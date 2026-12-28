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
