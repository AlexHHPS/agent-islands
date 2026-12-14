"""Factory operations for one identified caller: tool results (JSON) and command replies (text).

Every operation resolves the caller's principal first; an unlinked caller gets a refusal and no
request reaches the factory. Replies carry state, job id, harness and artifact counts only.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

from . import client, identity

IMPLEMENTERS = ("claude-code", "codex", "pi", "vibe", "hermes")
JOB_ID_RE = re.compile(r"^JOB-\d+$")
PROFILE_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
NOT_LINKED = "This account is not linked to the factory."
JOBS_SHOWN = 10


@dataclass(frozen=True)
class Caller:
    """Transport identity of one request: surface plus the platform's own ids."""

    surface: str
    sender_id: str = ""
    message_id: str = ""
    chat_id: str = ""
    session_id: str = ""


@dataclass(frozen=True)
class Gate:
    """Live identity inputs, read at call time: a platform's allowlist CSV and identity_links."""

    allowed_users: Callable[[str], str]
    links: Callable[[], Mapping[str, str]]

    def principal(self, caller: Caller) -> Optional[str]:
        return identity.resolve_principal(caller.surface, caller.sender_id, self.allowed_users(caller.surface), self.links())


def idempotency_key(caller: Caller, body: Mapping[str, Any]) -> tuple[str, str]:
    """``(key, source_message_id)`` with key ``<channel>:<source_message_id>``. Telegram message ids are
    unique per chat only, so its source_message_id is ``<chat_id>:<message_id>``. A surface without a
    message id (the local CLI) uses its session id plus a digest of the request."""
    channel = identity.channel_for(caller.surface) or "unknown"
    message_id = caller.message_id.strip()
    if message_id and channel == "telegram":
        message_id = f"{caller.chat_id.strip()}:{message_id}"
    if not message_id:
        digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode("utf-8")).hexdigest()[:16]
        message_id = f"{caller.session_id}-{digest}" if caller.session_id else digest
    return f"{channel}:{message_id}", message_id


def _artifacts(count: int) -> str:
    return f"{count} artifact" if count == 1 else f"{count} artifacts"


def _label(state: object) -> str:
    return str(state or "unknown").replace("_", " ")


def _cancel(job_id: str) -> dict[str, Any]:
    return client.request("POST", client.job_path(job_id, "/cancel"), timeout=client.CANCEL_TIMEOUT_S)["job"]


def _error_json(code: str, message: str) -> str:
    return json.dumps({"error": {"code": code, "message": message}})


class FactoryOps:
    """Operations bound to a gate; ``remember_origin(job_id, chat_id)`` records where a job came from."""

    def __init__(self, gate: Gate, remember_origin: Callable[[str, str], None]):
        self._gate, self._remember_origin = gate, remember_origin

    # Tools: JSON strings, always.
    def tool(self, caller: Caller, run: Callable[[str], dict[str, Any]]) -> str:
        principal = self._gate.principal(caller)
        if principal is None:
            return _error_json("not_linked", NOT_LINKED)
        try:
            return json.dumps(run(principal))
        except client.FactoryError as exc:
            return _error_json(exc.code, exc.message)

    def project_list(self, caller: Caller) -> str:
        return self.tool(caller, lambda _p: {"projects": self._projects()})

    @staticmethod
    def _projects() -> list[dict[str, Any]]:
        """Each project with its default profile and the profiles the app reports for its harnesses."""
        projects = client.request("GET", "/v1/projects").get("projects", [])
        available = client.request("GET", "/v1/health").get("profiles") or []
        return [{**p, "profile": p.get("profile"),
                 "profiles": [a for a in available if a.get("harness") in (p.get("harnesses") or [])]}
                for p in projects]

    def job_create(self, caller: Caller, args: Mapping[str, Any]) -> str:
        return self.tool(caller, lambda principal: self._create(caller, principal, args))

    def _create(self, caller: Caller, principal: str, args: Mapping[str, Any]) -> dict[str, Any]:
        implementer = args.get("implementer") or None
        profile = args.get("profile") or None
        fields = {name: args.get(name) for name in ("project_id", "title", "prompt")}
        if implementer is not None and implementer not in IMPLEMENTERS:
            raise client.FactoryError("bad_request", f"implementer must be one of {', '.join(IMPLEMENTERS)}.")
        if profile is not None and not (isinstance(profile, str) and PROFILE_RE.match(profile)):
            raise client.FactoryError("bad_request", "profile must be an Agent Islands profile id such as claude-work.")
        if not all(isinstance(v, str) and v.strip() for v in fields.values()):
            raise client.FactoryError("bad_request", "project_id, title and prompt are required.")
        # Implementer and profile join the request only when chosen; the factory applies the project's own.
        execution = {**({"implementer": implementer} if implementer else {}), **({"profile": profile} if profile else {})}
        key, source_message_id = idempotency_key(caller, {**fields, **execution})
        body = {**fields, "base_commit": None, "execution": execution,
                "source": {"channel": identity.channel_for(caller.surface), "source_message_id": source_message_id,
                           "principal": principal},
                "idempotency_key": key}
        status, data = client.request_status("POST", "/v1/jobs", body)
        job = data.get("job") or {}
        if caller.surface == "telegram" and caller.chat_id and job.get("id"):
            self._remember_origin(str(job["id"]), caller.chat_id)
        if status == 201:
            return {"job": job}
        return {"job": job, "already_created": True,
                "message": f"This message already created {job.get('id')}; another job needs a new message."}

    def job_get(self, caller: Caller, job_id: str) -> str:
        return self._job_tool(caller, job_id, lambda: {"job": client.request("GET", client.job_path(job_id))["job"]})

    def job_cancel(self, caller: Caller, job_id: str) -> str:
        return self._job_tool(caller, job_id,
                              lambda: {"job": _cancel(job_id)})

    def artifact_list(self, caller: Caller, job_id: str) -> str:
        return self._job_tool(caller, job_id, lambda: {
            "artifacts": client.request("GET", client.job_path(job_id, "/artifacts")).get("artifacts", [])})

    def _job_tool(self, caller: Caller, job_id: object, run: Callable[[], dict[str, Any]]) -> str:
        def checked(_principal: str) -> dict[str, Any]:
            if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
                raise client.FactoryError("bad_request", "job_id must look like JOB-<n>.")
            return run()
        return self.tool(caller, checked)

    # Commands: plain text, always.
    def command(self, caller: Caller, run: Callable[[], str]) -> str:
        if self._gate.principal(caller) is None:
            return NOT_LINKED
        try:
            return run()
        except client.FactoryError as exc:
            return exc.message

    def jobs_text(self, caller: Caller) -> str:
        def run() -> str:
            jobs = client.request("GET", "/v1/jobs").get("jobs", [])[-JOBS_SHOWN:]
            if not jobs:
                return "There are no factory jobs yet."
            return "\n".join(f"{j.get('id')} · {_label(j.get('state'))} · {j.get('implementer')}" for j in jobs)
        return self.command(caller, run)

    def status_text(self, caller: Caller, raw_args: str) -> str:
        def run(job_id: str) -> str:
            job = client.request("GET", client.job_path(job_id))["job"]
            count = len(client.request("GET", client.job_path(job_id, "/artifacts")).get("artifacts", []))
            return f"{job_id} is {_label(job.get('state'))} on {job.get('implementer')}, with {_artifacts(count)}."
        return self._job_command(caller, raw_args, "status", run)

    def cancel_text(self, caller: Caller, raw_args: str) -> str:
        def run(job_id: str) -> str:
            return f"{job_id} is now {_label(_cancel(job_id).get('state'))}."
        return self._job_command(caller, raw_args, "cancel", run)

    def artifacts_text(self, caller: Caller, raw_args: str) -> str:
        def run(job_id: str) -> str:
            count = len(client.request("GET", client.job_path(job_id, "/artifacts")).get("artifacts", []))
            return f"{job_id} has {_artifacts(count)}."
        return self._job_command(caller, raw_args, "artifacts", run)

    def _job_command(self, caller: Caller, raw_args: str, name: str, run: Callable[[str], str]) -> str:
        job_id = (raw_args or "").strip()
        return self.command(caller, lambda: run(job_id) if JOB_ID_RE.match(job_id) else f"Usage: /{name} JOB-<n>")
