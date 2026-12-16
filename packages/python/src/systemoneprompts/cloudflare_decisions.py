"""Cloudflare Decisions REST adapter for the existing System One contract."""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import Any

from .cloudflare_decisions_codec import (
    CloudflareDecisionsError,
    _decode,
    _encode,
    _incompatible,
    _model,
    _normalize_base_url,
)
from .decisions_client import DecisionsClient


class CloudflareDecisionsClient(DecisionsClient):
    error = CloudflareDecisionsError
    request_id_header = "cf-ray"
    _encode = staticmethod(_encode)
    _decode = staticmethod(_decode)

    def _url(self, model: str) -> str:
        return self.base_url + "/@cf/cloudflare/" + model

    def _auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"}

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        account_id: str | None = None,
        model: str | None = None,
        timeout: Any = None,
        http_client: Any = None,
        transport: Any = None,
        headers: Mapping[str, str] | None = None,
        max_retries: int = 2,
        environ: Mapping[str, str | None] | None = None,
    ):
        source = os.environ if environ is None else environ
        default_model = _model("clef" if model is None else model)
        key = (api_key or source.get("CLOUDFLARE_API_TOKEN") or "").strip()
        if not key and http_client is None and transport is None:
            _incompatible(
                "missing-credentials",
                "CLOUDFLARE_API_TOKEN is not set. Pass api_key or export CLOUDFLARE_API_TOKEN.",
            )
        self.account_id = (account_id or source.get("CLOUDFLARE_ACCOUNT_ID") or "").strip()
        if not self.account_id:
            _incompatible(
                "missing-account",
                "CLOUDFLARE_ACCOUNT_ID is not set. Pass account_id or export CLOUDFLARE_ACCOUNT_ID.",
            )
        super().__init__(
            api_key=key,
            base_url=_normalize_base_url(base_url, self.account_id),
            model=default_model,
            timeout=timeout,
            http_client=http_client,
            transport=transport,
            headers=headers,
            max_retries=max_retries,
        )


__all__ = ["CloudflareDecisionsClient", "CloudflareDecisionsError"]
