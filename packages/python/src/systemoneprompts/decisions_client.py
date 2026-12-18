"""Transport shared by the map-based Decisions clients."""

from __future__ import annotations

import asyncio
import copy
import inspect
import math
from abc import ABC, abstractmethod
from collections.abc import Mapping
from typing import Any

import httpx2

from .client import _is_retryable_connection, _retry_after_seconds
from .decisions_codec import DecisionsError, _cascade_response_issue
from .json_values import _reject_json_constant, canonical_json


class DecisionsClient(ABC):
    error: type[DecisionsError]
    request_id_header: str
    _check_cascade_response = False

    @staticmethod
    @abstractmethod
    def _encode(state: Any, questions: Any, model: str) -> tuple[dict[str, Any], list[str]]: ...

    @staticmethod
    @abstractmethod
    def _decode(
        raw: Any, questions: Any, ids: list[str], model: str, request_id: str | None
    ) -> dict[str, Any]: ...

    @abstractmethod
    def _url(self, model: str) -> str: ...

    @abstractmethod
    def _auth(self) -> dict[str, str]: ...

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        model: str,
        timeout: Any,
        http_client: Any,
        transport: Any,
        headers: Mapping[str, str] | None,
        max_retries: int,
    ):
        self.api_key = api_key
        self.base_url = base_url
        self.default_model = model
        self.timeout = 10.0 if timeout is None else timeout
        if isinstance(self.timeout, (int, float)) and (
            type(self.timeout) is bool or not math.isfinite(self.timeout) or self.timeout <= 0
        ):
            self.error.incompatible(f"{self.error.provider}-options", "timeout must be positive")
        if type(max_retries) is not int or max_retries < 0:
            self.error.incompatible(
                f"{self.error.provider}-options", "max_retries must be a nonnegative integer"
            )
        self.max_retries = max_retries
        if getattr(transport, "systemoneprompts_cache", False):
            self.error.incompatible(
                f"{self.error.provider}-cache-transport",
                "Use the provider cached client factory with a raw network transport",
            )
        if transport is not None and http_client is not None:
            self.error.incompatible(
                f"{self.error.provider}-options", "transport cannot be combined with http_client"
            )
        if transport is not None:
            # The HTTP client owns this proxy, while the supplied transport stays caller-owned.
            inner = transport

            class BorrowedTransport(httpx2.BaseTransport):
                def handle_request(self, request: Any) -> Any:
                    return inner.handle_request(request)

                def close(self) -> None:
                    pass

            transport = BorrowedTransport()
        self.default_headers = dict(headers or {})
        self._owns_client = http_client is None
        self._http: Any = (
            http_client
            if http_client is not None
            else httpx2.Client(timeout=self.timeout, transport=transport)
        )
        self._async = inspect.iscoroutinefunction(self._http.request)

    def close(self) -> None:
        if self._owns_client:
            closer = getattr(self._http, "close", None)
            if callable(closer):
                closer()

    async def system_one(
        self,
        *,
        state: Any,
        questions: Mapping[str, Any],
        assets: Mapping[str, Any] | None = None,
        model: str | None = None,
        timeout: Any = None,
        headers: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        if assets is not None:
            self.error.incompatible("images-compatibility", "images require native TypeSafe")
        snapshot = copy.deepcopy(questions)
        payload, ids = self._encode(state, snapshot, self.default_model if model is None else model)
        content = canonical_json(payload).encode("utf-8")
        merged = {
            k: v
            for k, v in {**self.default_headers, **dict(headers or {})}.items()
            if k.lower() not in ("authorization", "x-goog-api-key", "content-type", "accept")
        }
        merged.update(
            {
                **self._auth(),
                "Content-Type": "application/json",
                "Accept": "application/json",
            }
        )
        actual_timeout = self.timeout if timeout is None else timeout
        if isinstance(actual_timeout, (int, float)) and (
            type(actual_timeout) is bool or not math.isfinite(actual_timeout) or actual_timeout <= 0
        ):
            self.error.incompatible(f"{self.error.provider}-options", "timeout must be positive")
        for attempt in range(self.max_retries + 1):
            retry_after = None
            try:
                kwargs: dict[str, Any] = {
                    "content": content,
                    "headers": merged,
                    "timeout": actual_timeout,
                }
                if self._async:
                    response = await self._http.request(
                        "POST", self._url(payload["model"]), **kwargs
                    )
                else:
                    response = await asyncio.to_thread(
                        self._http.request,
                        "POST",
                        self._url(payload["model"]),
                        **kwargs,
                    )
            except Exception as error:
                kind = (
                    "timeout"
                    if isinstance(error, TimeoutError) or "timeout" in type(error).__name__.lower()
                    else "transport"
                )
                if attempt >= self.max_retries or not _is_retryable_connection(error):
                    raise self.error(
                        f"Decisions connection failed: {error}", kind=kind, body=error
                    ) from error
            else:
                request_id = response.headers.get(self.request_id_header) or response.headers.get(
                    "x-request-id"
                )
                try:
                    raw = (
                        response.json(parse_constant=_reject_json_constant)
                        if self._check_cascade_response else response.json()
                    )
                except Exception:
                    raw = response.text
                status = response.status_code
                if 200 <= status < 300:
                    if isinstance(raw, dict) and raw.get("success") is False:
                        status = 400
                    else:
                        result = self._decode(raw, snapshot, ids, payload["model"], request_id)
                        if self._check_cascade_response and _cascade_response_issue(raw, self.error.provider):
                            raise self.error(
                                "Invalid Decisions response", kind="response", body=raw, request_id=request_id,
                            )
                        return result
                retry_after = _retry_after_seconds(response.headers)
                if (
                    attempt >= self.max_retries
                    or status not in (408, 429)
                    and not 500 <= status < 600
                ):
                    raise self.error(
                        f"{self.error.provider} Decisions HTTP {status}",
                        kind="http",
                        status=status,
                        body=raw,
                        request_id=request_id,
                        retry_after=retry_after,
                    )
            await asyncio.sleep(min(0.5 * 2**attempt, 5) if retry_after is None else retry_after)
        raise AssertionError("unreachable")
