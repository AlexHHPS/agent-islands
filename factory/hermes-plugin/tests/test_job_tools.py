"""job_list, job_report, capacity and job_create's continues."""
import json

import pytest

CREATE = {"project_id": "factory-demo", "title": "Add sum", "prompt": "Add sum(a, b) with a test"}
SHA = "a1" * 20


def call(ctx, name, args=None):
    return json.loads(ctx.tools[name]["handler"](args or {}, task_id="t1"))


def finished(factory, job_id="JOB-1", **changes):
    factory.jobs[job_id] = {"id": job_id, "state": "ready_for_review", "project_id": "factory-demo",
                            "title": "Add sum", "implementer": "codex", "profile": None, "result_sha": SHA,
                            "changed": True, "review": None, "reason": None, "attempt": 1,
                            "updated_at": "2026-01-01T00:00:00.000Z", **changes}


def test_job_list_shows_the_newest_twenty_with_their_outcome(ctx, factory, hermes):
    hermes.cli_turn()
    for number in range(1, 23):
        finished(factory, f"JOB-{number}", title=f"Task {number}")
    jobs = call(ctx, "job_list")["jobs"]
    assert [j["id"] for j in jobs] == [f"JOB-{n}" for n in range(22, 2, -1)]
    assert jobs[0] == {"id": "JOB-22", "state": "ready_for_review", "project_id": "factory-demo", "title": "Task 22",
                       "implementer": "codex", "changed": True, "review": None, "reason": None,
                       "updated_at": "2026-01-01T00:00:00.000Z"}


def test_job_list_is_empty_without_jobs(ctx, factory, hermes):
    hermes.cli_turn()
    assert call(ctx, "job_list") == {"jobs": []}


def test_job_report_returns_the_summary_and_the_report(ctx, factory, hermes):
    hermes.cli_turn()
    finished(factory)
    factory.files[("JOB-1", "summary.md")] = "Added sum.".encode()
    factory.files[("JOB-1", "report/REPORT.md")] = ("# Report\n" + "é" * 7000).encode()
    result = call(ctx, "job_report", {"job_id": "JOB-1"})
    assert result["job"]["state"] == "ready_for_review" and result["summary"] == "Added sum."
    assert result["report"].startswith("# Report\n") and len(result["report"]) == 6000
    assert factory.requests[-1]["path"] == "/v1/jobs/JOB-1/artifacts?path=report%2FREPORT.md"


def test_job_report_of_a_job_without_those_files_is_empty_text(ctx, factory, hermes):
    hermes.cli_turn()
    call(ctx, "job_create", CREATE)
    result = call(ctx, "job_report", {"job_id": "JOB-1"})
    assert (result["job"]["state"], result["summary"], result["report"]) == ("queued", "", "")


def test_job_report_passes_on_other_errors(ctx, factory, hermes):
    hermes.cli_turn()
    assert call(ctx, "job_report", {"job_id": "JOB-9"})["error"]["code"] == "not_found"
    assert call(ctx, "job_report", {"job_id": "nine"})["error"]["code"] == "bad_request"
    finished(factory)
    factory.redirect_paths = {"/v1/jobs/JOB-1/artifacts?path=summary.md"}
    assert call(ctx, "job_report", {"job_id": "JOB-1"})["error"]["code"] == "redirect_refused"


def test_capacity_is_the_factory_answer(ctx, factory, hermes):
    hermes.cli_turn()
    factory.usage = [{"implementer": "codex", "left_percent": 40}]
    call(ctx, "job_create", CREATE)
    assert call(ctx, "capacity") == {"harnesses": factory.harnesses, "usage": factory.usage,
                                     "jobs": {"active": 0, "queued": 1}}
    assert factory.requests[-1]["path"] == "/v1/capacity"


def test_a_job_continues_from_the_result_of_an_earlier_one(ctx, factory, hermes):
    hermes.cli_turn()
    finished(factory)
    result = call(ctx, "job_create", {**CREATE, "title": "Rename it", "continues": "JOB-1"})
    assert result["job"]["id"] == "JOB-2"
    assert factory.requests[-1]["body"]["base_commit"] == SHA
    assert "continues" not in factory.requests[-1]["body"]


def test_continuing_and_starting_fresh_are_different_requests(ctx, factory, hermes):
    hermes.cli_turn()
    finished(factory)
    fresh, built_on = call(ctx, "job_create", CREATE), call(ctx, "job_create", {**CREATE, "continues": "JOB-1"})
    assert fresh["job"]["id"] != built_on["job"]["id"] and "already_created" not in built_on


@pytest.mark.parametrize("earlier, message", [
    ({"state": "implementing", "result_sha": None}, "JOB-1 has no result to continue from yet."),
    ({"state": "failed"}, "JOB-1 has no result to continue from yet."),
    ({"result_sha": None}, "JOB-1 has no result to continue from yet."),
    ({"project_id": "another"}, "continues must name an earlier job in the same project."),
])
def test_a_job_cannot_continue_one_without_a_usable_result(ctx, factory, hermes, earlier, message):
    hermes.cli_turn()
    finished(factory, **earlier)
    assert call(ctx, "job_create", {**CREATE, "continues": "JOB-1"})["error"] == {"code": "bad_request", "message": message}
    assert factory.job_rows() == 1 and all(r["method"] == "GET" for r in factory.requests)


def test_a_malformed_or_unknown_continues_creates_nothing(ctx, factory, hermes):
    hermes.cli_turn()
    for continues in ("JOB-1/../x", "req-104", 7):
        assert call(ctx, "job_create", {**CREATE, "continues": continues})["error"] == {
            "code": "bad_request", "message": "continues must be the id of an earlier job, like JOB-<n>."}
    assert factory.requests == []
    assert call(ctx, "job_create", {**CREATE, "continues": "JOB-9"})["error"]["code"] == "not_found"
    assert factory.job_rows() == 0
