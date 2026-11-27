# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Translation of country-defined names to English, used to
# classify effects and match hazards. LibreTranslate only (a server the
# operator runs, so country data never goes to a third party). Order:
# memory, the etl.translations cache (each text is translated once, ever),
# then LibreTranslate. Without the server or the language pair the original
# text is used for the rest of the run (and not cached, so a later run
# retries it); 429 / 5xx answers are retried.

import logging
import time

import httpx

from dix_etl import store
from dix_etl.config import settings

log = logging.getLogger("dix_etl")


class Translator:
    def __init__(self, region_lang: str | None):
        self.region_lang = region_lang
        self.memory: dict[tuple, str] = {}
        self.enabled = True
        self._libre_langs: dict | None = None

    def libre_languages(self) -> dict:
        """source language -> target languages of the LibreTranslate server ({} when it is not available)."""
        if self._libre_langs is None:
            try:
                r = httpx.get(settings.libretranslate_url.rstrip("/") + "/languages", timeout=10)
                r.raise_for_status()
                self._libre_langs = {lang["code"]: lang.get("targets", []) for lang in r.json()}
            except Exception as e:  # noqa: BLE001 - any failure means "not available"
                log.info("LibreTranslate not available at %s (%s)", settings.libretranslate_url, e)
                self._libre_langs = {}
        return self._libre_langs

    def _libre(self, text: str, dest: str, src: str) -> tuple[str | None, bool]:
        body = {"q": text, "source": src, "target": dest, "format": "text"}
        if settings.libretranslate_api_key:
            body["api_key"] = settings.libretranslate_api_key
        try:
            r = httpx.post(settings.libretranslate_url.rstrip("/") + "/translate", json=body, timeout=60)
        except httpx.HTTPError as e:
            log.warning("LibreTranslate error: %s", e)
            return None, True
        if r.status_code == 200:
            return r.json()["translatedText"], False
        log.warning("LibreTranslate error %s: %s", r.status_code, r.text[:200])
        # 429 / 5xx are temporary; a bad key or language pair won't be fixed by retrying
        return None, r.status_code == 429 or r.status_code >= 500

    def to_english(self, text: str, src: str | None = None, retries: int = 4) -> str:
        dest = "en"
        src = src or self.region_lang or "auto"
        key = (text, src, dest)
        if key in self.memory:
            return self.memory[key]
        cached = store.cached_translation(text, src, dest)
        if cached is not None:
            self.memory[key] = cached
            return cached
        if not self.enabled:
            return text
        langs = self.libre_languages()
        if not langs or (src != "auto" and dest not in langs.get(src, [])):
            if langs:
                log.warning("LibreTranslate has no '%s' -> '%s' translation", src, dest)
            log.warning("No translation available: original texts are used for the rest of the run")
            self.enabled = False
            return text
        for attempt in range(retries):
            result, retry = self._libre(text, dest, src)
            if result is not None:
                self.memory[key] = result
                store.cache_translation(text, src, dest, result, "libretranslate")
                return result
            if not retry or attempt == retries - 1:
                break
            time.sleep(2 ** (attempt + 1))
        log.warning("LibreTranslate not available, using original texts for the rest of the run")
        self.enabled = False
        return text
