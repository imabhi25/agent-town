"""The launcher for the full-stack Playwright tests (scripts/e2e_backend.py)."""

import importlib.util
from pathlib import Path

import pytest

from app.config import Settings

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("e2e_backend", ROOT / "scripts" / "e2e_backend.py")
e2e_backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e_backend)


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://agent:agent@localhost:5432/agent_town",
        "postgresql://agent:agent@127.0.0.1/agent_town",
        "redis://localhost:6379/0",
    ],
)
def test_local_urls_may_be_reset(url):
    e2e_backend.check_local(url)  # does not exit


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u:p@ep-cool-1234-pooler.us-east-2.aws.neon.tech/neondb",
        "rediss://default:p@fancy-cat-1234.upstash.io:6379",
    ],
)
def test_refuses_to_wipe_a_hosted_database(url):
    with pytest.raises(SystemExit, match="refusing to reset"):
        e2e_backend.check_local(url)


def test_e2e_settings_are_valid():
    """The short recovery timings must still pass the heartbeat-shorter-than-lease check."""
    env = {k.lower(): v for k, v in e2e_backend.E2E_ENV.items()}
    s = Settings(**env)
    assert s.planner == "gemini" and s.gemini_api_key == ""
    assert s.embedded_workers
    assert s.heartbeat_ttl < s.lease_seconds
