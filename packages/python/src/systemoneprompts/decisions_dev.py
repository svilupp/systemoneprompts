"""Development-only factories; reuse the canonical per-question System One cache."""

from __future__ import annotations

import asyncio
import copy
import math
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from functools import partial
from typing import Any, TypedDict

from .cache import CacheMode, CachingFetch, FetchResponse, create_caching_fetch
from .decisions_client import DecisionsClient
from .decisions_codec import valid_answer, validate_result
from .json_values import js_json_dumps, parse_json


class CachedDecisionsClient:
    def __init__(self, network: DecisionsClient, cache: CachingFetch) -> None:
        self._network = network
        self._cache = cache
        # Cache workers may wait on the async client's normal executor. A separate
        # pool prevents many concurrent cache misses from exhausting that executor.
        self._executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="decisions-cache")

    async def system_one(
        self,
        *,
        state: Any,
        questions: Any,
        assets: Any = None,
        model: str | None = None,
        timeout: Any = None,
        headers: Any = None,
    ) -> dict[str, Any]:
        if isinstance(timeout, (int, float)) and (
            type(timeout) is bool or not math.isfinite(timeout) or timeout <= 0
        ):
            self._network.error.incompatible(
                f"{self._network.error.provider}-options", "timeout must be positive"
            )
        if assets is not None:
            self._network.error.incompatible(
                "images-compatibility", "images require native TypeSafe"
            )
        payload, _ = self._network._encode(
            state, questions, self._network.default_model if model is None else model
        )
        actual_model = payload["model"]
        snapshot = copy.deepcopy({"state": state, "questions": questions, "model": actual_model})
        cancelled = threading.Event()
        pending: list[Future[Any]] = []
        loop = asyncio.get_running_loop()
        options = {
            "method": "POST",
            "body": js_json_dumps(snapshot),
            "_loop": loop,
            "_call_options": {"timeout": timeout, "headers": headers},
            "_cancelled": cancelled,
            "_pending": pending,
        }
        try:
            response = await loop.run_in_executor(
                self._executor,
                partial(self._cache, "https://systemoneprompts.invalid/v1/systemone", options),
            )
        except asyncio.CancelledError:
            cancelled.set()
            for future in pending:
                future.cancel()
            raise
        return validate_result(response.json(), snapshot["questions"], self._network.error)

    def close(self) -> None:
        """Release factory-owned cache workers; the supplied network client stays caller-owned."""
        self._executor.shutdown(wait=False, cancel_futures=True)


class CachedConstruction(TypedDict):
    client: CachedDecisionsClient
    cache: CachingFetch


def create_cached_decisions_client(
    *, client: DecisionsClient, dir: str, mode: CacheMode = "read-write"
) -> CachedConstruction:
    if mode not in ("read-write", "read-only", "refresh"):
        client.error.incompatible(f"{client.error.provider}-cache-mode", "Unknown cache mode")

    def adapter(_url: str, init: Any = None) -> FetchResponse:
        request = parse_json(init["body"])
        if init["_cancelled"].is_set():
            raise asyncio.CancelledError()
        future = asyncio.run_coroutine_threadsafe(
            client.system_one(**request, **init["_call_options"]), init["_loop"]
        )
        init["_pending"].append(future)
        if init["_cancelled"].is_set():
            future.cancel()
        result = future.result()
        return FetchResponse(status=200, body=js_json_dumps(result).encode("utf-8"))

    caching = create_caching_fetch(
        dir=dir,
        mode=mode,
        fetch=adapter,
        validate_entry=lambda q, a: valid_answer(q, a, client.error),
    )
    return {"client": CachedDecisionsClient(client, caching), "cache": caching}
