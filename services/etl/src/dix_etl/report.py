# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DTS/DELTA upload report (DIX_4 ETL report.py): totals,
# records sent with a safe date, records per year, failures grouped by
# reason, records skipped and sub-item warnings, as Markdown - written to
# <ETL_REPORTS_DIR>/upload_report_<REG>_<stamp>.md and kept on the run.

from datetime import datetime
from pathlib import Path

from dix_etl import NAME, __version__
from dix_etl.config import settings


def new_report(region: str) -> dict:
    return {"region": region, "started": datetime.now(), "finished": None, "total": 0, "succeeded": 0, "failed": 0,
            "safe_date": 0, "safe_dates": [], "errors": [], "warnings": [], "skipped": [], "by_year": {},
            "stopped": None}


def safe_date(report: dict, diid, serial, original_date, used_date, extid=None) -> None:
    report["safe_date"] += 1
    report["safe_dates"].append({"diid": diid, "serial": serial, "original_date": original_date,
                                 "used_date": used_date, "extid": extid})


def year(report: dict, value) -> None:
    report["by_year"][value] = report["by_year"].get(value, 0) + 1


def success(report: dict) -> None:
    report["succeeded"] += 1


def failure(report: dict, diid, serial, reason) -> None:
    report["failed"] += 1
    report["errors"].append({"diid": diid, "serial": serial, "reason": reason})


def skipped(report: dict, diid, serial, reason) -> None:
    report["skipped"].append({"diid": diid, "serial": serial, "reason": reason})


def warning(report: dict, diid, message) -> None:
    report["warnings"].append({"diid": diid, "message": message})


def _table(headers, rows) -> str:
    if not rows:
        return "_None._\n"
    lines = ["| " + " | ".join(headers) + " |", "|" + "|".join(["---"] * len(headers)) + "|"]
    lines += ["| " + " | ".join(str(c).replace("|", "\\|") for c in row) + " |" for row in rows]
    return "\n".join(lines) + "\n"


def _errors_by_reason(errors) -> str:
    if not errors:
        return "_None._\n"
    by_reason: dict[str, list] = {}
    for e in errors:
        by_reason.setdefault(e["reason"], []).append(e["diid"])
    return "\n".join(f"- **{r}**: {', '.join(str(d) for d in by_reason[r])}" for r in sorted(by_reason)) + "\n"


def summary(report: dict) -> dict:
    return {"total": report["total"], "succeeded": report["succeeded"], "failed": report["failed"],
            "safe_date": report["safe_date"], "skipped": len(report["skipped"]), "stopped": report["stopped"]}


def render(report: dict) -> str:
    finished = report["finished"] or datetime.now()
    duration = (finished - report["started"]).total_seconds()
    return "\n".join([
        f"# {NAME} {__version__} - Disaster Records Upload Report", "",
        f"**Region:** {report['region']}  ",
        f"**Run started:** {report['started'].isoformat(timespec='seconds')}  ",
        f"**Run finished:** {finished.isoformat(timespec='seconds')}  ",
        f"**Duration:** {duration:.1f}s", "",
        *([f"**Stopped:** {report['stopped']}", ""] if report["stopped"] else []),
        "## Summary", "",
        _table(["Metric", "Count"], [
            ["Total records processed", report["total"]], ["Uploaded successfully", report["succeeded"]],
            ["Failed", report["failed"]], ["Sent with a safe date", report["safe_date"]],
            ["Skipped (no HIPs hazard or no place)", len(report["skipped"])],
            ["Sub-item warnings", len(report["warnings"])]]), "",
        "## Records sent with a safe date", "",
        ("A record lands here when its month or day doesn't exist (e.g. month 19, Feb 30). DELTA would reject "
        "it, so the record is sent with the valid part of the date (year, or year-month), stays published, "
        "and the original date is kept in legacyData (ORIGINAL_DATE)."), "",
        _table(["DIID", "Serial", "Original date", "Date used", "DELTA id"],
               [[d["diid"], d["serial"], d["original_date"], d["used_date"], d.get("extid")] for d in report["safe_dates"]]),
        "## Records per year", "",
        _table(["Year", "# Records"], [[y, report["by_year"][y]] for y in sorted(report["by_year"])]),
        "## Failed records", "", _errors_by_reason(report["errors"]),
        "## Skipped records", "",
        _table(["DIID", "Serial", "Reason"], [[s["diid"], s["serial"], s["reason"]] for s in report["skipped"]]),
        "## Warnings (sub-items: sectors, damages, disruptions, human effects - sent again in the next run)", "",
        _table(["DIID", "Message"], [[w["diid"], w["message"]] for w in report["warnings"]]),
    ]) + "\n"


def write(report: dict) -> Path:
    report["finished"] = report["finished"] or datetime.now()
    folder = Path(settings.etl_reports_dir)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"upload_report_{report['region']}_{report['started']:%Y%m%d_%H%M%S}.md"
    path.write_text(render(report), encoding="utf-8")
    return path
