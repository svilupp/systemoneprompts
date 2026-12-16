"""Development cache for Cloudflare Decisions."""

import hashlib
import os
from pathlib import Path

from .cache import CacheMode
from .cloudflare_decisions import CloudflareDecisionsClient
from .cloudflare_decisions_codec import _incompatible, _normalize_base_url
from .decisions_dev import CachedConstruction, create_cached_decisions_client


def cloudflare_cache_dir(
    *,
    dir: str | None = None,
    base_url: str | None = None,
    account_id: str | None = None,
    cwd: str | None = None,
) -> str:
    """`dir` is a root; append provider, adapter version, base URL hash, and cache."""
    account = (account_id or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or "").strip()
    if base_url is None and not account:
        _incompatible(
            "missing-account", "CLOUDFLARE_ACCOUNT_ID is required to resolve the cache scope"
        )
    root = Path(dir) if dir is not None else Path(cwd or Path.cwd()) / ".systemoneprompts"
    origin = hashlib.sha256(_normalize_base_url(base_url, account).encode("utf-8")).hexdigest()
    return str(root / "providers" / "cloudflare-decisions" / "v1" / origin / "cache")


def create_cached_cloudflare_decisions_client(
    *, client: CloudflareDecisionsClient, dir: str | None = None, mode: CacheMode = "read-write"
) -> CachedConstruction:
    return create_cached_decisions_client(
        client=client, dir=cloudflare_cache_dir(dir=dir, base_url=client.base_url), mode=mode
    )


__all__ = ["create_cached_cloudflare_decisions_client", "cloudflare_cache_dir"]
