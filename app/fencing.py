"""Fencing tokens: keeping a worker that lost its job from acting on it.

A lease (XAUTOCLAIM after `lease` seconds, once the heartbeat is gone) is a guess that the old
holder is dead. The guess can be wrong: a long GC pause, a frozen VM or a network partition can
stop a worker's heartbeat while the worker itself is still running. Another worker then takes the
job, and when the first one wakes up it carries on as if nothing happened.

The fix (Kleppmann, "How to do distributed locking"): every claim gets a number that only goes
up, `jobs.fence`. The worker keeps the number it was given and every write it makes afterwards
carries it. Postgres refuses a write whose number is no longer the current one, and so can any
external service that remembers the highest number it has seen. See DECISIONS.md.

For a call to an external tool with side effects (a webhook, a payment, an email) the worker
sends two headers, built by `Fence.headers()`:
- `Idempotency-Key: <job id>`: the SAME for every attempt of the job, so a retry or a takeover of a
  call that already went through is recognised as a repeat and not done twice.
- `X-Fencing-Token: <fence>`: lets the service refuse a call from an attempt that has been
  superseded (a lower number than one it already accepted).
LLM calls in this project have no side effects, so they are not sent these headers.
`FencedLedger` is a reference implementation of the receiving side, used by the tests and by the
mock provider.
"""

from dataclasses import dataclass, field
from uuid import UUID


@dataclass(frozen=True)
class Fence:
    job_id: UUID
    token: int

    def headers(self) -> dict[str, str]:
        return {"Idempotency-Key": str(self.job_id), "X-Fencing-Token": str(self.token)}


class StaleFenceError(Exception):
    """The call came from an attempt that has been superseded by a newer one."""


@dataclass
class FencedLedger:
    """What a fence-aware external service does with the two headers.

    - A token lower than the highest seen for that key is refused (StaleFenceError).
    - A key that was already applied returns the stored result and does nothing again.
    - Otherwise the effect is applied once and its result stored.
    In memory only: a real service keeps this in its own database.
    """

    highest: dict[str, int] = field(default_factory=dict)
    results: dict[str, dict] = field(default_factory=dict)
    applied: list[tuple[str, int]] = field(default_factory=list)  # (key, token) per real effect

    def call(self, headers: dict[str, str], result: dict) -> dict:
        key, token = headers["Idempotency-Key"], int(headers["X-Fencing-Token"])
        if token < self.highest.get(key, 0):
            raise StaleFenceError(f"fencing token {token} < {self.highest[key]} for {key}")
        self.highest[key] = token
        if key in self.results:
            return self.results[key]  # a repeat: same answer, no second effect
        self.applied.append((key, token))
        self.results[key] = result
        return result
