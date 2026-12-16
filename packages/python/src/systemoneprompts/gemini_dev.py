"""Development cache for Gemini Decisions."""

import hashlib
from pathlib import Path

from .cache import CacheMode
from .decisions_dev import CachedConstruction, create_cached_decisions_client
from .gemini_decisions import GeminiDecisionsClient, gemini_base_url


def gemini_cache_dir(
    *,
    dir: str | None = None,
    base_url: str | None = None,
    cwd: str | None = None,
) -> str:
    root = Path(dir) if dir is not None else Path(cwd or Path.cwd()) / ".systemoneprompts"
    origin = hashlib.sha256(gemini_base_url(base_url).encode("utf-8")).hexdigest()
    return str(root / "providers" / "gemini-decisions" / "v1" / origin / "cache")


def create_cached_gemini_decisions_client(
    *, client: GeminiDecisionsClient, dir: str | None = None, mode: CacheMode = "read-write"
) -> CachedConstruction:
    return create_cached_decisions_client(
        client=client, dir=gemini_cache_dir(dir=dir, base_url=client.base_url), mode=mode
    )
