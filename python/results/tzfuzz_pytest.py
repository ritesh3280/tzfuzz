import json
import os

MAX_MESSAGE = 4000
state = {"path": None, "root": "", "results": {}}


def pytest_addoption(parser):
    parser.addoption("--tzfuzz-results", default=None)


def pytest_configure(config):
    if hasattr(config.option, "reruns"):
        config.option.reruns = 0
    is_worker = hasattr(config, "workerinput")
    state["path"] = None if is_worker else config.getoption("--tzfuzz-results")
    state["root"] = str(config.rootpath)


def message_of(report):
    crash = getattr(report.longrepr, "reprcrash", None)
    text = crash.message if crash is not None else str(report.longrepr or "")
    where = "" if report.when in ("call", "collect") else f"({report.when}) "
    return (where + text)[:MAX_MESSAGE]


def record(nodeid, kind, status, message=None):
    path, _, rest = nodeid.partition("::")
    parts = rest.split("::") if rest else []
    title = parts[-1] if parts else "(file)"
    entry = state["results"].setdefault(
        nodeid,
        {
            "file": os.path.join(state["root"], path),
            "name": " ".join(parts) if parts else title,
            "suites": parts[:-1],
            "title": title,
            "kind": kind,
            "status": "passed",
        },
    )
    if entry["status"] == "failed":
        return
    if status == "failed" or (status == "skipped" and entry["status"] == "passed"):
        entry["status"] = status
        if message is not None:
            entry["message"] = message


def pytest_runtest_logreport(report):
    failed = report.outcome == "failed"
    record(report.nodeid, "test", report.outcome, message_of(report) if failed else None)


def pytest_collectreport(report):
    if report.outcome == "failed":
        record(report.nodeid, "file", "failed", message_of(report))


def pytest_sessionfinish(session):
    if state["path"]:
        with open(state["path"], "w") as out:
            json.dump({"tests": list(state["results"].values())}, out)
