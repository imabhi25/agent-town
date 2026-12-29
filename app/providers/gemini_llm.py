"""Worker-side provider that can use real Gemini for goal tasks, capped per day.

Only jobs of type "task" ask for the real model (`real=True`); mock jobs (floods, chaos, tests)
never do, and neither does any call that sets a mock mode or latency. Over the daily cap, or with
no API key, it answers with the mock, so the demo keeps working without quota.
"""

import asyncio
from dataclasses import dataclass
from typing import TYPE_CHECKING

from app.budget import DailyCap
from app.providers.mock_llm import MockLLM, ProviderError
from app.retry import temporary_failure

if TYPE_CHECKING:
    from google.genai import errors


@dataclass(frozen=True)
class BackupModel:
    model: str
    first_timeout: float


_DECLINED = {
    "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "MODEL_ARMOR",
    "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION",
}


def gemini_error(error: "errors.APIError") -> ProviderError:
    """Errors reach the shared event stream. Never include the provider's response body."""
    status = int(error.code or 500)
    if "high demand" in str(error.message).lower():
        return ProviderError(status, "Gemini reported high demand")
    return ProviderError(status, f"Gemini request failed (HTTP {status})")


async def generate_text(client, model: str, contents: str, *, config=None, timeout=None):
    """One already-budgeted call. The worker still enforces its overall deadline."""
    from google.genai import errors

    try:
        async with asyncio.timeout(timeout):
            response = await client.aio.models.generate_content(
                model=model, contents=contents, config=config
            )
            # Explicit refusals can arrive as HTTP 200 without text. They are final,
            # not a transport fault or an invitation to try another model.
            feedback = getattr(response, "prompt_feedback", None)
            blocked = getattr(feedback, "block_reason", None)
            candidates = getattr(response, "candidates", None) or []
            if blocked not in (None, "BLOCKED_REASON_UNSPECIFIED") or any(
                c.finish_reason in _DECLINED for c in candidates
            ):
                raise ProviderError(400, "Gemini declined the request")
            return response.text
    except ProviderError:
        raise
    except errors.APIError as e:
        raise gemini_error(e) from e
    except TimeoutError as e:
        raise ProviderError(504, "Gemini call timed out") from e
    except Exception as e:
        # SDK transports vary. Keep the raw message private and let cancellation propagate.
        raise ProviderError(503, f"Gemini call failed ({type(e).__name__})") from e


class RoutingProvider:
    routes_real = True  # the worker passes real=True for task jobs when this is set

    def __init__(
        self, mock: MockLLM, client, model: str, cap: DailyCap, backup: BackupModel | None = None
    ):
        self.mock, self.client, self.model, self.cap = mock, client, model, cap
        self.backup = backup

    async def complete(
        self,
        prompt: str,
        *,
        mode=None,
        latency=None,
        real: bool = False,
        prefer_backup: bool = False,
        on_progress=None,
        fence=None,
    ) -> dict:
        # Gemini gives no partial progress, so a real call reports none: its building goes from
        # scaffold straight to built. The mock fallback reports progress like any mock call.
        # `fence` is not sent to Gemini: generating text has no side effect to protect
        # (app/fencing.py).
        requested = real and mode is None and latency is None
        # If the backup planned this goal, its tasks go straight there, including after an
        # approval or restart. Never send an arbitrary model name from a job to the SDK.
        models = [self.model]
        if self.backup:
            models.append(self.backup.model)
            if prefer_backup:
                # Approval may have taken hours. The primary may now be the healthy one.
                models.reverse()
        for index, model in enumerate(models):
            if not requested or not await self.cap.acquire():
                break
            alternate = self.backup if index == 0 else None
            try:
                text = await generate_text(
                    self.client,
                    model,
                    prompt,
                    timeout=alternate.first_timeout if alternate else None,
                )
                if not isinstance(text, str) or not text.strip() or "\x00" in text:
                    raise ProviderError(502, "Gemini returned no usable text")
            except ProviderError as e:
                if alternate and temporary_failure(e):
                    continue
                raise
            return {"text": text, "source": "gemini", "used_backup": model != self.model}
        output = await self.mock.complete(
            prompt, mode=mode, latency=latency, on_progress=on_progress, fence=fence
        )
        if requested:
            return {**output, "source": "mock", "fallback_reason": "daily_cap"}
        return output


def build_provider(
    redis, api_key: str, model: str, daily_cap: int, backup: BackupModel | None = None
):
    """The mock alone without a key; otherwise the capped router."""
    mock = MockLLM()
    if not api_key:
        return mock
    from google import genai

    return RoutingProvider(
        mock, genai.Client(api_key=api_key), model, DailyCap(redis, daily_cap), backup
    )
