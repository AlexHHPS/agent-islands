"""Result mail for an external client: a fixed template filled from the job, no model involved.

The message carries state, test counts, changed file names and image artifacts, plus a status.json
attachment. It never carries code or logs, and it grants nothing: it is information for the client.
"""
from __future__ import annotations

import json
import logging
import mimetypes
import re
import smtplib
import ssl
import threading
from email.message import EmailMessage
from typing import Any, Mapping, Optional
from urllib.parse import quote

from . import client, ingress_config

logger = logging.getLogger(__name__)

LABELS = {"ready_for_review": "Listo para revisar", "failed": "Ha fallado",
          "blocked": "Bloqueado: necesita una decisión", "rejected": "Rechazado por el propietario",
          "cancelled": "Cancelado"}
IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".webp")
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_FILES_LISTED = 30
MAX_ATTEMPTS = 30
QUEUE_KEPT = 100
SMTP_TIMEOUT_S = 30
_lock = threading.Lock()


class Queue:
    """Messages still to send, in the plugin's durable state."""

    def __init__(self, state: Any):
        self._state = state

    def items(self) -> list[dict[str, Any]]:
        return list(self._state.get("mail_queue") or [])

    def add(self, item: Mapping[str, Any]) -> None:
        with _lock:
            self._state.set("mail_queue", (self.items() + [{**item, "attempts": 0}])[-QUEUE_KEPT:])

    def settle(self, item: Mapping[str, Any], retry: bool) -> None:
        """Drop a message that was sent or cannot be; put a failed one back with one more attempt."""
        with _lock:
            rest = [i for i in self.items() if i != item]
            again = {**item, "attempts": int(item.get("attempts") or 0) + 1}
            self._state.set("mail_queue", rest + [again] if retry and again["attempts"] < MAX_ATTEMPTS else rest)


def changed_files(patch: str) -> list[str]:
    """``path (+added -removed)`` per file of a unified diff."""
    files: list[list[Any]] = []
    for line in patch.splitlines():
        header = re.match(r"^diff --git a/(.+) b/(.+)$", line)
        if header:
            files.append([header.group(2), 0, 0])
        elif files and line.startswith("+") and not line.startswith("+++"):
            files[-1][1] += 1
        elif files and line.startswith("-") and not line.startswith("---"):
            files[-1][2] += 1
    return [f"{name} (+{added} -{removed})" for name, added, removed in files]


def node_test_counts(log: str) -> Optional[tuple[int, int]]:
    """``(run, passed)`` from a node:test summary, or None when the log has none."""
    run, passed = re.search(r"^[#ℹ] tests (\d+)", log, re.M), re.search(r"^[#ℹ] pass (\d+)", log, re.M)
    return (int(run.group(1)), int(passed.group(1))) if run and passed else None


def _body(item: Mapping[str, Any], job: Mapping[str, Any], counts: Optional[tuple[int, int]],
          files: list[str], attached: list[str]) -> str:
    state = str(item["state"])
    lines = [f"Solicitud: {item['request_id']}", f"Proyecto: {job.get('project_id')}",
             f"Trabajo: {job.get('id') or 'sin trabajo'} · {job.get('title')}", f"Estado: {LABELS.get(state, state)}"]
    if job.get("reason"):
        lines.append(f"Motivo: {str(job['reason'])[:300]}")
    if job.get("id"):
        lines += ["", "Verificación"]
        lines += ([f"- Tests ejecutados: {counts[0]}", f"- Superados: {counts[1]}"] if counts
                  else ["- No hay resultados de tests registrados."])
        if files:
            lines += ["", "Cambios"] + [f"- {name}" for name in files[:MAX_FILES_LISTED]]
        if job.get("result_sha"):
            lines += ["", f"Resultado: commit {job['result_sha']} en la rama job/{job['id']} del Mac."]
    lines += ["", "Pendiente del propietario"]
    lines.append("Revisar el resultado. No se ha hecho push ni publicación." if state == "ready_for_review"
                 else "Nada se ha publicado. Este mensaje es informativo y no concede permisos.")
    return "\n".join(lines + ["", "Adjuntos"] + [f"- {name}" for name in attached]) + "\n"


def compose(item: Mapping[str, Any], sender: str, to: str) -> EmailMessage:
    """Builds the message; reads the job and its artifacts from the factory when there is a job."""
    job: dict[str, Any] = {"id": None, "title": item.get("title"), "project_id": item.get("project_id")}
    artifacts: list[dict[str, Any]] = []
    counts, files, images = None, [], []
    if item.get("job_id"):
        base = client.job_path(str(item["job_id"]), "/artifacts")
        job = client.request("GET", client.job_path(str(item["job_id"])))["job"]
        artifacts = client.request("GET", base).get("artifacts", [])
        paths = {a["path"]: int(a.get("bytes") or 0) for a in artifacts}

        def read(path: str) -> bytes:
            return client.request_bytes(f"{base}?path={quote(path, safe='')}")
        if "checks/test.log" in paths:
            counts = node_test_counts(read("checks/test.log").decode("utf-8", "replace"))
        if "diff.patch" in paths:
            files = changed_files(read("diff.patch").decode("utf-8", "replace"))
        budget = MAX_IMAGE_BYTES
        for path, size in paths.items():
            if path.lower().endswith(IMAGE_SUFFIXES) and size <= budget:
                images.append((path, read(path)))
                budget -= size
    status = {"request_id": item["request_id"], "state": item["state"], "job": job, "artifacts": artifacts,
              "tests": {"run": counts[0], "passed": counts[1]} if counts else None, "changed_files": files}
    message = EmailMessage()
    message["From"], message["To"] = sender, to
    message["Subject"] = (f"[Factory][{job.get('project_id')}][{job.get('id') or item['request_id']}] "
                          f"{LABELS.get(str(item['state']), item['state'])}")
    message.set_content(_body(item, job, counts, files, ["status.json"] + [path for path, _ in images]))
    message.add_attachment(json.dumps(status, indent=1, ensure_ascii=False).encode("utf-8"),
                           maintype="application", subtype="json", filename="status.json")
    for path, data in images:
        maintype, _, subtype = (mimetypes.guess_type(path)[0] or "application/octet-stream").partition("/")
        message.add_attachment(data, maintype=maintype, subtype=subtype, filename=path.replace("/", "_"))
    return message


def send(message: EmailMessage, smtp: ingress_config.Smtp) -> None:
    """Implicit TLS on 465, STARTTLS otherwise; a server that offers neither is refused."""
    context = ssl.create_default_context()
    if smtp.port == 465:
        server: smtplib.SMTP = smtplib.SMTP_SSL(smtp.host, smtp.port, timeout=SMTP_TIMEOUT_S, context=context)
    else:
        server = smtplib.SMTP(smtp.host, smtp.port, timeout=SMTP_TIMEOUT_S)
    with server:
        if smtp.port != 465:
            server.starttls(context=context)
        if smtp.user:
            server.login(smtp.user, smtp.password)
        server.send_message(message)


def deliver(item: Mapping[str, Any]) -> Optional[bool]:
    """True when sent, False to retry later, None when this client has no mail set up."""
    settings = ingress_config.load()
    target = settings.client(str(item.get("client"))) if settings else None
    if settings is None or settings.smtp is None or target is None or not target.email:
        logger.warning("factory mail: no mail set up for client %s", item.get("client"))
        return None
    try:
        send(compose(item, settings.smtp.sender, target.email), settings.smtp)
        return True
    except (client.FactoryError, OSError, smtplib.SMTPException) as exc:
        logger.warning("factory mail: sending failed (%s); retrying later", type(exc).__name__)
        return False
