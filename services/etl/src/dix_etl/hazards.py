# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: HIPs matching. A datacard's hazard is found from its event
# label, event name and cause in the HIPs join_rules ("=LABEL",
# "<REG>=LABEL", "?event>cause"), global or the region's own rules only (the
# region's own win); a card no rule matches gets the Societal type. The
# DesInventar hazards list teaches new rules ("<REG>=<code>"): the hazard
# name, translated to English (LibreTranslate), is looked up in the HIP names
# and keywords, and the best scored HIP wins (never just the first hit);
# codes found only in descriptions are left for a person to map.
# Reclassification re-matches a region's records after rules change.

import logging
import re
from collections import Counter, defaultdict
from functools import lru_cache

from dix_etl import dix
from dix_etl.translate import Translator

log = logging.getLogger("dix_etl")

SOCIETAL_CODE = "SO"  # HIPs type for hazards no rule or description identifies
STOPWORDS = {"the", "and", "for", "with", "from", "other", "others", "due", "into", "its", "are", "not", "any"}


@lru_cache(maxsize=4096)
def _like_rx(pattern: str, ci: bool) -> re.Pattern:
    """SQL LIKE (% and _, backslash escapes) as an anchored regex."""
    out, i = [], 0
    while i < len(pattern):
        ch = pattern[i]
        if ch == "\\" and i + 1 < len(pattern):
            out.append(re.escape(pattern[i + 1]))
            i += 2
            continue
        out.append(".*" if ch == "%" else "." if ch == "_" else re.escape(ch))
        i += 1
    return re.compile(f"^{''.join(out)}$", re.DOTALL | (re.IGNORECASE if ci else 0))


def like(value: str | None, pattern: str, ci: bool = False) -> bool:
    return value is not None and _like_rx(pattern, ci).match(value) is not None


def ilike(value: str | None, pattern: str) -> bool:
    return like(value, pattern, ci=True)


def lit(text: str) -> str:
    """Text taken literally inside a LIKE pattern (a source code with % or _ is not a wildcard)."""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def words(text: str) -> list[str]:
    return [w for w in re.findall(r"[a-z0-9]+", text.lower()) if len(w) >= 3 and w not in STOPWORDS]


class Hips:
    """The current HIPs catalogue as matched by DIX_ETL (refreshed after rules are added)."""

    def __init__(self):
        self.reload()

    def reload(self):
        self.rows = dix.hips_rules()
        self.by_id = {h["id"]: h for h in self.rows}

    @property
    def societal(self) -> str | None:
        """The Societal HIPs type (level 1, code SO)."""
        return next((h["id"] for h in self.rows if h["level"] == 1 and
                     (h.get("code") == SOCIETAL_CODE or (h.get("name") or "").lower() == "societal")), None)

    def match(self, region_id: str, label: str, event: str, cause: str | None) -> str | None:
        """
        HIP id of a datacard, or None. Only global ("=X") and own-region
        ("<REG>=X") rules count; matches are ranked: an exact own-region rule,
        an exact global rule, a rule that starts with the label, then one that
        starts with the event name; ties go to the first HIP in catalogue order
        (level, code). A cause rule ("?event>cause", only for a non-blank
        cause) classifies a card no event rule matches, and refines one that
        an event rule put at a more general HIP of the same type (an epidemic
        whose cause names the disease). Among cause rules the most specific
        HIP wins. An empty label and event match nothing.
        """
        label = (label or "").upper().strip()
        eve = (event or "").replace("'", "").strip()
        cau = (cause or "").replace("'", "").strip()
        own_region = {f"{region_id}={label}", f"{region_id}={eve}"} - {f"{region_id}="}
        own_global = {f"={label}", f"={eve}"} - {"="}
        contains = [p for x in (label, eve) if x for p in (f"={lit(x)}%", f"{region_id}={lit(x)}%")]
        cause_rule = f"?{lit(eve)}>%{lit(cau)}%" if eve and cau else None
        best, best_rank, by_cause = None, 9, None
        for h in self.rows:
            tokens = [t.strip() for t in (h["join_rules"] or "").split("|")]
            mine = [t for t in tokens if t.startswith(("=", f"{region_id}="))]
            if cause_rule and any(like(t, cause_rule) for t in tokens) and \
                    (by_cause is None or h["level"] > self.by_id[by_cause]["level"]):
                by_cause = h["id"]
            if any(t in own_region for t in mine):
                rank = 0
            elif any(t in own_global for t in mine):
                rank = 1
            elif label and any(t.startswith((f"={label}", f"{region_id}={label}")) for t in mine):
                rank = 2
            elif any(like(t, f"%{p}") for t in mine for p in contains):
                rank = 3
            else:
                continue
            if rank < best_rank:
                best, best_rank = h["id"], rank
        if best is None or (by_cause and self.refines(by_cause, best)):
            return by_cause or best
        return best

    def refines(self, specific: str, general: str) -> bool:
        """`specific` is a deeper HIP of the same type (level 1) as `general`."""
        a, b = self.ancestors(specific), self.ancestors(general)
        return bool(a.get(1)) and a.get(1) == b.get(1) and max(a) > max(b)

    def has_rule(self, region_id: str, label: str) -> bool:
        """An exact rule for this source code exists (global, the region's own, or ?code>cause)."""
        exact = {f"={label}", f"{region_id}={label}"}
        return any(t.strip() in exact or t.strip().startswith(f"?{label}>")
                   for h in self.rows for t in (h["join_rules"] or "").split("|"))

    def ancestors(self, hip_id: str) -> dict[int, dict]:
        """level -> HIP for the hazard and its parents (type 1, cluster 2, specific hazard 3)."""
        out, h = {}, self.by_id.get(hip_id)
        while h:
            out[h["level"]] = h
            h = self.by_id.get(h["parent_id"])
        return out


def best_hip(rows: list[dict], text: str, min_score: int = 60) -> dict | None:
    """
    The HIP an (English) hazard name means, scored: the name itself (100),
    the name inside the HIP name (80) or the HIP name inside it (70), a
    keyword (60), the whole name in the description (40) or all its words
    there (30). Ties: the more specific HIP name, the earlier mention in
    the description, the deeper level, then the id - never row order.
    Below min_score (a description hit) there is no answer: such guesses
    gave "CHOLERA" -> Classical Swine Fever, so a person maps those codes.
    """
    phrase = " ".join(text.lower().split())
    ws = words(phrase)
    if not ws:
        return None
    scored = []
    for h in rows:
        name = " ".join((h.get("name") or "").lower().split())
        keywords = (h.get("keywords") or "").lower()
        desc = (h.get("description") or "").lower()
        score, spec, pos = 0, 0, 0
        if name and (phrase == name or phrase.replace(" ", "") == name.replace(" ", "")):
            score = 100
        elif name and re.search(rf"\b{re.escape(phrase)}\b", name):
            score, spec = 80, -len(name)
        elif name and len(name) >= 3 and re.search(rf"\b{re.escape(name)}\b", phrase):
            score, spec = 70, len(name)
        elif keywords and re.search(rf"\b{re.escape(phrase)}\b", keywords):
            score = 60
        elif desc:
            m = re.search(rf"\b{re.escape(phrase)}\b", desc)
            if m:
                score, pos = 40, m.start()
            else:
                hits = [re.search(rf"\b{re.escape(w)}\w*", desc) for w in ws]
                if all(hits):
                    score, pos = 30, min(x.start() for x in hits)
        if score >= min_score:
            scored.append((-score, -spec, pos, -h["level"], h["id"], h))
    return min(scored, key=lambda s: s[:5])[5] if scored else None


CODE_PREFIX = re.compile(r"^[A-Za-z]{2,3} - ")  # DesInventar Pacific names: "<code> - <name>"


def learn_rules(region: dict, di_hazards: dict, translator: Translator) -> dict:
    """
    For each DesInventar hazard code without a rule, find its HIP from the
    English name (then the code) and add "<REG>=<CODE>". Codes left without
    one get the Societal type when their cards are imported (no rule is
    stored, so a later run with a translation can still find theirs).
    """
    hips = Hips()
    reg = region["region_id"]
    found = added = missing = 0
    for index, val in di_hazards.items():
        label = index.replace("'", " ").upper().strip()
        if hips.has_rule(reg, label):
            found += 1
            continue
        name = val.get("name") or ""
        english = translator.to_english(name) if name and (region.get("lang") or "en") != "en" else name
        bare = CODE_PREFIX.sub("", label)  # Pacific: "FL - FLOOD" takes the global rule "=FLOOD"
        hit = (bare != label and next((h for h in hips.rows if f"={bare}" in
                                       [t.strip() for t in (h["join_rules"] or "").split("|")]), None)) \
            or best_hip(hips.rows, CODE_PREFIX.sub("", english)) or best_hip(hips.rows, label.replace("_", " "))
        if hit:
            dix.add_join_rule(hit["id"], f"{reg}={label}")
            log.info("DI code %s (%s) -> HIPs %s %s", label, english, hit["id"], hit.get("name"))
            added += 1
            hips.reload()
        else:
            log.info("No HIPs found for %s=%s (%s): its cards get the Societal type", reg, label, english)
            missing += 1
    return {"hazards": len(di_hazards), "with_rule": found, "rules_added": added, "not_found_societal": missing}


GRP_INFO = re.compile(r"^event:(.*),cause:(.*),magnitude=(.*?)(?:,label=(.*))?$", re.DOTALL)


def grp_info(event, cause, magnitude, label) -> str:
    """A record's source hazard as kept in groupsrecord.grp_info (the DesInventar code last)."""
    text = lambda v: "" if v is None else str(v)
    return f"event:{text(event)},cause:{text(cause)},magnitude={text(magnitude)},label={text(label)}"


def reclassify(region: dict, di_hazards: dict, dry_run: bool = False, batch: int = 5000) -> dict:
    """
    Re-matches every record of a region with the current rules and moves
    those whose HIP changes; grp_info gets the DesInventar code (label), found
    from the event name in the hazards list when the record lacks it. A record
    whose event is not in the list, or is shared by codes that match
    differently, keeps its HIP.
    """
    hips, reg = Hips(), region["region_id"]
    codes = defaultdict(list)
    for code, val in di_hazards.items():
        codes[(val.get("name") or "").strip()].append(code)
    memo: dict = {}

    def hip_of(label, event, cause):
        key = (label, event, cause)
        if key not in memo:
            memo[key] = hips.match(reg, label, event, cause) or hips.societal
        return memo[key]

    links = dix.hazard_links(reg)
    changes, moves, skipped = [], Counter(), Counter()
    for link in links:
        m = GRP_INFO.match(link["grp_info"] or "")
        if not m:
            skipped["no event in grp_info"] += 1
            continue
        event, cause, magnitude, label = m.groups()
        if label is None:
            found = codes.get(event.strip(), [])
            if not found:  # the code the card was matched on is unknown: keep its HIP
                skipped["event not in the hazards list"] += 1
                continue
            if len({hip_of(c, event, cause) for c in found}) > 1:
                skipped["event name shared by codes"] += 1
                continue
            label = found[0]
        hip = hip_of(label, event, cause)
        info = grp_info(event, cause, magnitude, label)
        if hip != link["grp_id"] or info != link["grp_info"]:
            changes.append({"record_id": link["record_id"], "old_grp_id": link["grp_id"], "grp_id": hip, "grp_info": info})
            if hip != link["grp_id"]:
                moves[(link["grp_id"], hip, event, cause)] += 1
    updated = 0
    if not dry_run:
        for i in range(0, len(changes), batch):
            updated += dix.set_hazard_links(reg, changes[i:i + batch])["updated"]
    name = lambda h: (hips.by_id.get(h) or {}).get("name", h)
    return {"records": len(links), "reclassified": sum(moves.values()), "relabelled": len(changes), "updated": updated,
            "dry_run": dry_run, "skipped": dict(skipped),
            "moves": [{"from": name(a), "to": name(b), "event": e, "cause": c, "records": n, "from_id": a, "to_id": b}
                      for (a, b, e, c), n in moves.most_common()]}
