# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Translated catalogue names (migration 017): a per-language id -> name
# lookup, cached for a few minutes, that services use to answer ?lang=xx with the stored
# name as the fallback. English (or no lang) is the stored name itself.

import re
import threading
import time
from collections.abc import Callable

from dix_common.db import fetch_all

DEFAULT_LANG = "en"
CACHE_SECONDS = 300
_LANG_RE = re.compile(r"^[a-z]{2,3}(-[A-Za-z0-9]+)?$")


def normalize_lang(lang: str | None) -> str | None:
    """'es', 'ES', 'es-CO' -> the language to look up; None for English, missing or malformed."""
    if not lang:
        return None
    lang = lang.strip()
    lang = lang[:2].lower() + lang[2:] if len(lang) > 2 else lang.lower()
    if not _LANG_RE.match(lang) or lang.split("-")[0] == DEFAULT_LANG:
        return None
    return lang


class Names:
    """id -> translated name for one catalogue. `sql` selects (id, name) with one %s for the language."""

    def __init__(self, sql: str):
        self.sql = sql
        self._cache: dict[str, tuple[float, dict[str, str]]] = {}
        self._lock = threading.Lock()

    def get(self, lang: str | None) -> dict[str, str]:
        lang = normalize_lang(lang)
        if not lang:
            return {}
        now = time.monotonic()
        with self._lock:
            hit = self._cache.get(lang)
            if hit and now - hit[0] < CACHE_SECONDS:
                return hit[1]
        names = self._load(lang)
        if not names and "-" in lang:  # es-CO falls back to es
            names = self._load(lang.split("-")[0])
        with self._lock:
            self._cache[lang] = (now, names)
        return names

    def _load(self, lang: str) -> dict[str, str]:
        return {r["id"]: r["name"] for r in fetch_all(self.sql, (lang,))}

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()


def apply(rows, names: dict[str, str], id_key: str, name_key: str):
    """Replaces row[name_key] with the translation of row[id_key], in a list of dicts (in place)."""
    if names:
        for r in rows:
            n = names.get(r.get(id_key))
            if n:
                r[name_key] = n
    return rows


def walk(obj, fn: Callable[[dict], None]):
    """Calls fn on every dict inside a response (lists, nested dicts); returns obj."""
    if isinstance(obj, dict):
        fn(obj)
        for v in obj.values():
            if isinstance(v, (list, dict)):
                walk(v, fn)
    elif isinstance(obj, list):
        for v in obj:
            walk(v, fn)
    return obj
