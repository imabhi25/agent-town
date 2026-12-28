"""The launcher for the full-stack Playwright tests (scripts/e2e_backend.py)."""

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app.config import Settings
from app.scratch import disposable_url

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
        "postgresql://owner@ep-cool-1234-pooler.us-east-2.aws.neon.tech/neondb",
        "rediss://fancy-cat-1234.upstash.io:6379",
        "postgresql://localhost/db?host=db.example.com",
    ],
)
def test_refuses_to_wipe_a_hosted_database(url):
    with pytest.raises(SystemExit, match="refusing to reset"):
        e2e_backend.check_local(url)


@pytest.mark.parametrize("name", ["DATABASE_URL", "REDIS_URL"])
def test_destructive_tools_require_an_explicit_test_target_for_remote_services(name, monkeypatch):
    monkeypatch.delenv(f"TEST_{name}", raising=False)
    remote = "postgresql://user@db.example.com/production"
    with pytest.raises(SystemExit, match=f"TEST_{name}") as exc:
        disposable_url(name, remote)
    assert remote not in str(exc.value)
    local = "postgresql://localhost/agent_town"
    assert disposable_url(name, local) == local
    monkeypatch.setenv(f"TEST_{name}", "postgresql://dev-db.example.com/disposable")
    assert disposable_url(name, remote).endswith("/disposable")


def test_e2e_settings_are_valid():
    """The short recovery timings must still pass the heartbeat-shorter-than-lease check."""
    env = {k.lower(): v for k, v in e2e_backend.E2E_ENV.items()}
    s = Settings(**env)
    assert s.planner == "gemini" and s.gemini_api_key == ""
    assert s.embedded_workers
    assert s.heartbeat_ttl < s.lease_seconds


@pytest.mark.parametrize("remote", ["DATABASE_URL", "REDIS_URL"])
def test_k6_preflights_both_databases_before_resetting_either(remote):
    env = {
        "PATH": os.environ["PATH"],
        "PY": sys.executable,
        "DATABASE_URL": "postgresql://127.0.0.1:1/scratch",
        "REDIS_URL": "redis://127.0.0.1:1/0",
    }
    env[remote] = "postgresql://private@host.invalid/demo"
    result = subprocess.run(
        ["bash", "bench/run.sh", "burst", "2", "10"],
        cwd=ROOT, env=env, capture_output=True, text=True, timeout=10, check=False,
    )
    assert result.returncode != 0
    assert "refusing to reset" in result.stderr and "private" not in result.stderr


def test_launcher_cannot_inherit_a_live_provider_or_worker_profile(monkeypatch):
    import os

    import uvicorn

    for key in e2e_backend.E2E_ENV:
        monkeypatch.setenv(key, "inherited")
    monkeypatch.setenv("E2E_API_PORT", "58382")

    async def check_profile():
        assert os.environ["GEMINI_API_KEY"] == ""
        assert not Settings().live_demo and Settings().planner == "gemini"

    calls = []
    monkeypatch.setattr(e2e_backend, "reset", check_profile)
    monkeypatch.setattr(uvicorn, "run", lambda app, **kwargs: calls.append(kwargs))
    e2e_backend.main()
    assert calls[0]["port"] == 58382
