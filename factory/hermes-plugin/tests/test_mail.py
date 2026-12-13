"""Result mail: a template with state, counts and file names; queued per client job and retried."""
import asyncio

from conftest import FakeState

PATCH = """diff --git a/src/filter.js b/src/filter.js
--- a/src/filter.js
+++ b/src/filter.js
@@ -1,2 +1,3 @@
-const SECRET_LINE = 1
+const a = 1
+const b = 2
diff --git a/test/filter.test.js b/test/filter.test.js
+++ b/test/filter.test.js
+test()
"""
LOG = "ok 1 - filter\n# tests 12\n# suites 0\n# pass 12\n# fail 0\n"


def ready_job(factory):
    factory.jobs["JOB-1"] = {"id": "JOB-1", "state": "ready_for_review", "project_id": "factory-demo",
                             "title": "Add the Unassigned filter", "implementer": "codex", "result_sha": "abc1234",
                             "reason": None, "attempt": 1}
    files = {"checks/test.log": LOG.encode(), "diff.patch": PATCH.encode(), "shots/filter.png": b"\x89PNG"}
    factory.artifacts["JOB-1"] = [{"path": p, "sha256": "0" * 64, "bytes": len(d)} for p, d in files.items()]
    factory.files.update({("JOB-1", p): d for p, d in files.items()})


def item(**changes):
    return {"client": "instinct", "request_id": "req-104", "job_id": "JOB-1", "state": "ready_for_review", **changes}


def note(note_id, channel="ingress", source="instinct:req-104"):
    return {"id": note_id, "job_id": "JOB-1", "state": "ready_for_review", "channel": channel,
            "source_message_id": source, "artifact_count": 3, "created_at": "2026-12-13T00:00:00Z"}


def test_the_mail_reports_counts_and_file_names_but_no_code(plugin, factory):
    ready_job(factory)
    message = plugin.mailer.compose(item(), "factory@owner.example", "instinct@clients.example")
    body = message.get_body(preferencelist=("plain",)).get_content()
    assert message["Subject"] == "[Factory][factory-demo][JOB-1] Listo para revisar"
    assert message["To"] == "instinct@clients.example"
    for expected in ("Solicitud: req-104", "- Tests ejecutados: 12", "- Superados: 12", "- src/filter.js (+2 -1)",
                     "- test/filter.test.js (+1 -0)", "No se ha hecho push ni publicación."):
        assert expected in body
    assert "SECRET_LINE" not in message.as_string()
    assert [part.get_filename() for part in message.iter_attachments()] == ["status.json", "shots_filter.png"]


def test_a_declined_request_gets_a_short_mail(plugin, factory):
    message = plugin.mailer.compose(item(job_id=None, state="rejected", title="Add the filter",
                                         project_id="factory-demo"), "f@owner.example", "i@clients.example")
    assert message["Subject"] == "[Factory][factory-demo][req-104] Rechazado por el propietario"
    assert "Verificación" not in message.get_body(preferencelist=("plain",)).get_content()


async def _ok(chat_id, text):
    return True


def test_a_client_job_is_mailed_once_and_local_jobs_are_not(plugin, factory, entry, monkeypatch):
    ready_job(factory)
    entry.settings["smtp"] = {"host": "smtp.owner.example", "port": 587, "user": "u", "password": "p",
                              "from": "factory@owner.example"}
    entry.save()
    sent = []
    monkeypatch.setattr(plugin.mailer, "send", lambda message, smtp: sent.append((message["To"], smtp.host)))
    factory.notifications = [note(1), note(2, channel="local", source="m")]
    box = plugin.outbox.Outbox(FakeState(), _ok, lambda: "9001")
    assert asyncio.run(box.deliver_once()) == 2
    assert asyncio.run(box.mail_once()) == 1 and asyncio.run(box.mail_once()) == 0
    assert sent == [("instinct@clients.example", "smtp.owner.example")]


def test_a_failed_mail_is_retried_and_an_unconfigured_one_is_dropped(plugin, factory, entry, monkeypatch):
    ready_job(factory)
    state = FakeState()
    queue = plugin.mailer.Queue(state)
    box = plugin.outbox.Outbox(state, _ok, lambda: "9001")
    queue.add(item())
    assert asyncio.run(box.mail_once()) == 0 and queue.items() == []  # no mail account: nothing to retry
    entry.settings["smtp"] = {"host": "smtp.owner.example", "from": "factory@owner.example"}
    entry.save()

    def refuse(message, smtp):
        raise OSError("connection refused")
    monkeypatch.setattr(plugin.mailer, "send", refuse)
    queue.add(item())
    assert asyncio.run(box.mail_once()) == 0 and [i["attempts"] for i in queue.items()] == [1]
    monkeypatch.setattr(plugin.mailer, "send", lambda message, smtp: None)
    assert asyncio.run(box.mail_once()) == 1 and queue.items() == []
