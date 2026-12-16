"""External entry: closed operations for registered clients; every request waits for the owner.

A client creates, reads and cancels its own requests and reads their artifacts. A request becomes a
factory job only when the owner accepts it, and the job names the client as its principal.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Optional
from urllib.parse import parse_qs, quote, urlsplit

from . import client, ingress_config, risk
from .factory_ops import IMPLEMENTERS, PROFILE_RE

logger = logging.getLogger(__name__)

CHANNEL = "ingress"
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
REQUEST_ROUTE_RE = re.compile(r"^/v1/requests/([^/]+)(/cancel|/artifacts)?$")
NUMBER_RE = re.compile(r"^R-(\d{1,9})$")
MAX_BODY = 64 * 1024
MAX_ACCEPTANCE = 20
# The owner must read everything that will run, so the whole prompt has to fit in one Telegram message.
MAX_PROMPT = 3000
MAX_PENDING = 20
MAX_PER_HOUR = 30
MAX_LISTED = 50
REPORTS_USAGE = frozenset({"claude-code", "codex"})  # the others say nothing until they hit a limit
MAX_WAIT_S = 50.0  # one waiting read; the client asks again
KEPT_PER_CLIENT = 200
QUOTE = "│ "
UNPRINTABLE_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f\u2028\u2029]")
PENDING, REJECTED, CANCELLED, APPROVED = "pending_approval", "rejected", "cancelled", "approved"
PASSED_ON = {400: 400, 404: 404, 409: 409}

# Requests are changed from HTTP worker threads and from command handlers.
_lock = threading.RLock()


class Refused(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def _error(code: str, message: str) -> dict[str, Any]:
    return {"error": {"code": code, "message": message}}


def _etag(listed: list[dict[str, Any]]) -> str:
    """Changes whenever any listed request does, so a client can wait for news with one call."""
    return hashlib.sha256(json.dumps(listed, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def held(method: str, target: str, status: int, payload: Any) -> bool:
    """True while a waiting read (``?wait=``) still shows what the client already knows: the ``status`` it
    named for one request, or the ``etag`` it named for its list."""
    url = urlsplit(target)
    if method != "GET" or status != 200 or not isinstance(payload, dict) or not url.path.startswith("/v1/requests"):
        return False
    known = parse_qs(url.query)
    if "request" in payload:
        return known.get("status", [None])[0] == payload["request"].get("status")
    return "etag" in payload and known.get("etag", [None])[0] == payload["etag"]


def wait_seconds(target: str) -> float:
    try:
        asked = float(parse_qs(urlsplit(target).query).get("wait", ["0"])[0])
    except ValueError:
        return 0.0
    return max(0.0, min(asked, MAX_WAIT_S)) if asked == asked else 0.0


def source_message_id(client_id: str, request_id: str) -> str:
    return f"{client_id}:{request_id}"


def split_source(source: str) -> tuple[str, str]:
    client_id, _, request_id = str(source or "").partition(":")
    return client_id, request_id


class Requests:
    """The requests received, in the plugin's durable state, keyed by client and request id."""

    def __init__(self, state: Any):
        self._state = state

    def _all(self) -> dict[str, dict[str, Any]]:
        return dict(self._state.get("requests") or {})

    def find(self, client_id: str, request_id: str) -> Optional[dict[str, Any]]:
        return self._all().get(source_message_id(client_id, request_id))

    def numbered(self, number: int) -> Optional[dict[str, Any]]:
        return next((r for r in self._all().values() if r["n"] == number), None)

    def of(self, client_id: str) -> list[dict[str, Any]]:
        """One client's requests, newest first."""
        return sorted((r for r in self._all().values() if r["client"] == client_id), key=lambda r: -r["n"])

    def pending(self) -> list[dict[str, Any]]:
        return [r for r in self._all().values() if r["status"] == PENDING]

    def add(self, entry: Mapping[str, Any]) -> dict[str, Any]:
        number = int(self._state.get("requests_seq") or 0) + 1
        saved = {**entry, "n": number, "status": PENDING, "job_id": None,
                 "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        requests = {**self._all(), source_message_id(saved["client"], saved["request_id"]): saved}
        # A client can only push its own finished requests out of the record, never another client's.
        finished = [k for k, r in requests.items() if r["client"] == saved["client"] and r["status"] != PENDING]
        dropped = set(finished[:-KEPT_PER_CLIENT])
        self._state.set("requests_seq", number)
        self._state.set("requests", {k: r for k, r in requests.items() if k not in dropped})
        return saved

    def admit(self, client_id: str, now: datetime) -> bool:
        """Counts this request against the client's hourly allowance; False when it is used up. The count
        is kept apart from the requests, so cancelling or losing old ones does not give it back."""
        times = dict(self._state.get("request_times") or {})
        recent = [t for t in times.get(client_id, []) if datetime.fromisoformat(t) > now - timedelta(hours=1)]
        if len(recent) >= MAX_PER_HOUR:
            return False
        self._state.set("request_times", {**times, client_id: recent + [now.isoformat(timespec="seconds")]})
        return True

    def update(self, entry: Mapping[str, Any], **changes: Any) -> dict[str, Any]:
        saved = {**entry, **changes}
        self._state.set("requests", {**self._all(), source_message_id(saved["client"], saved["request_id"]): saved})
        return saved


def _checked(who: ingress_config.Client, body: Any) -> dict[str, Any]:
    """A request's fields, validated; the client and its permissions come from the credential."""
    if not isinstance(body, dict):
        raise Refused(400, "invalid_request", "The request body must be a JSON object.")
    request_id, project_id, instruction = body.get("request_id"), body.get("project_id"), body.get("instruction")
    acceptance, title = body.get("acceptance") or [], body.get("title")
    implementer, continues = body.get("implementer") or None, body.get("continues")
    if continues is not None and not (isinstance(continues, str) and REQUEST_ID_RE.match(continues)):
        raise Refused(400, "invalid_request", "continues must be the request_id of an earlier request.")
    # The account a job runs under is the owner's choice: the project's default applies, unless the owner
    # let this client choose (ingress_admin.py profiles); the factory then checks it like an owner's choice.
    profile = body.get("profile")
    if "profile" in body and not who.choose_profile:
        raise Refused(400, "invalid_request", "profile cannot be set by a client; the project's default applies.")
    if profile is not None and not (isinstance(profile, str) and PROFILE_RE.match(profile)):
        raise Refused(400, "invalid_request", "profile must be an Agent Islands profile id such as claude-work.")
    if not isinstance(request_id, str) or not REQUEST_ID_RE.match(request_id):
        raise Refused(400, "invalid_request", "request_id must be 1-80 letters, digits, '.', '_' or '-'.")
    if not isinstance(instruction, str) or not instruction.strip():
        raise Refused(400, "invalid_request", "instruction is required.")
    if (not isinstance(acceptance, list) or len(acceptance) > MAX_ACCEPTANCE
            or not all(isinstance(a, str) and a.strip() and len(a) <= 500 for a in acceptance)):
        raise Refused(400, "invalid_request", f"acceptance must be up to {MAX_ACCEPTANCE} short texts.")
    if title is not None and (not isinstance(title, str) or not title.strip() or len(title) > 200 or "\n" in title):
        raise Refused(400, "invalid_request", "title must be one line of up to 200 characters.")
    if any(UNPRINTABLE_RE.search(text) for text in (instruction, title or "", *acceptance)):
        raise Refused(400, "invalid_request", "Texts must not contain control characters.")
    if implementer is not None and implementer not in IMPLEMENTERS:
        raise Refused(400, "invalid_request", f"implementer must be one of {', '.join(IMPLEMENTERS)}.")
    if not isinstance(project_id, str) or project_id not in who.projects:
        raise Refused(403, "project_not_allowed", "This client may not use that project.")
    prompt = instruction.strip()
    if acceptance:
        prompt += "\n\nAcceptance criteria:\n" + "\n".join(f"- {a.strip()}" for a in acceptance)
    if len(prompt) > MAX_PROMPT:
        raise Refused(400, "invalid_request", f"instruction and acceptance together must fit in {MAX_PROMPT} characters.")
    return {"client": who.id, "request_id": request_id, "project_id": project_id,
            "title": (title or instruction.strip().splitlines()[0][:80]).strip(), "prompt": prompt,
            "implementer": implementer, **({"profile": profile} if profile else {}),
            **({"continues": continues} if continues else {})}


# Jev's level decides: these run at once, "major" also tells the owner, anything else waits for the owner.
RUNS_UNATTENDED = ("low", "medium", "major")
QUIET = ("low", "medium")


def announcement(entry: Mapping[str, Any]) -> str:
    """What the owner reads: the whole prompt, every client line quoted so that none of them can pass
    for this message's own header or for a command. A request that already runs asks for nothing."""
    quoted = "\n".join(QUOTE + line for line in [entry["title"], "", *entry["prompt"].splitlines()])
    head = f"R-{entry['n']} · {entry['client']} · {entry['implementer']} job in {entry['project_id']}"
    if entry.get("profile"):
        head += f" · profile {entry['profile']}"
    if entry.get("continues"):
        head += f" · continues {entry['continues']}"
    if entry.get("job_id"):
        return f"{head}\nRisk: {entry['risk']}. Started as {entry['job_id']}; /cancel {entry['job_id']} stops it.\n\n{quoted}"
    return (f"{head}\nRisk: {entry.get('risk') or 'not assessed'}. Waiting for you.\n\n{quoted}\n\n"
            f"/accept R-{entry['n']} or /decline R-{entry['n']}")


class Ingress:
    """``announce(text)`` tells the owner about a new request; ``mail(item)`` queues a message to a client."""

    def __init__(self, state: Any, mail: Callable[[Mapping[str, Any]], None],
                 settings: Callable[[], Optional[ingress_config.Settings]] = ingress_config.load):
        self._requests, self._mail, self._settings = Requests(state), mail, settings
        self.announce: Callable[[str], None] = lambda text: logger.warning("factory ingress: no owner chat yet")

    # HTTP side: (status, JSON body or raw bytes).
    def handle(self, method: str, target: str, authorization: str, body: bytes) -> tuple[int, Any]:
        try:
            return self._route(method, target, authorization, body)
        except Refused as refused:
            return refused.status, _error(refused.code, refused.message)
        except client.FactoryError as exc:
            if exc.status in PASSED_ON:
                return PASSED_ON[exc.status], _error(exc.code, exc.message)
            logger.warning("factory ingress: the factory answered %s", exc.code)
            return 502, _error("factory_unavailable", "The factory cannot take this request right now.")

    def _route(self, method: str, target: str, authorization: str, body: bytes) -> tuple[int, Any]:
        settings = self._settings()
        who = settings.authenticate(authorization) if settings else None
        if who is None:
            raise Refused(401, "unauthorized", "A valid client credential is required.")
        url = urlsplit(target)
        if method == "GET" and url.path == "/v1/health":
            return 200, {"ok": True, "client": who.id}
        if method == "GET" and url.path == "/v1/projects":
            return 200, {"projects": self._projects(who)}
        if method == "GET" and url.path == "/v1/capacity":
            return 200, self._capacity()
        if method == "GET" and url.path == "/v1/requests":
            listed = [{**self._view(r), "created_at": r.get("created_at")}
                      for r in self._requests.of(who.id)[:MAX_LISTED]]
            return 200, {"requests": listed, "etag": _etag(listed)}
        if method == "POST" and url.path == "/v1/requests":
            return self._create(who, body, settings)
        route = REQUEST_ROUTE_RE.match(url.path)
        entry = route and REQUEST_ID_RE.match(route.group(1)) and self._requests.find(who.id, route.group(1))
        if not entry:
            raise Refused(404, "not_found", "Unknown endpoint or request.")
        action = (method, route.group(2) or "")
        if action == ("GET", ""):
            return 200, {"request": self._view(entry)}
        if action == ("POST", "/cancel"):
            return 200, {"request": self._cancel(entry)}
        if action == ("GET", "/artifacts"):
            return 200, self._artifacts(entry, parse_qs(url.query).get("path", [None])[0])
        raise Refused(405, "method_not_allowed", "Method not allowed.")

    def _projects(self, who: ingress_config.Client) -> list[dict[str, Any]]:
        """The client's projects with the implementers that can run now and, only for a client that may
        choose, the profiles each project allows; nobody else learns which accounts exist."""
        health = client.request("GET", "/v1/health")
        running, known = health.get("harnesses") or {}, health.get("profiles") or []
        return [self._offer(p, running, known if who.choose_profile else None)
                for p in client.request("GET", "/v1/projects").get("projects", []) if p.get("id") in who.projects]

    @staticmethod
    def _capacity() -> dict[str, Any]:
        """Which implementers can run, the usage left where the agent reports it (the tightest window leads, every
        window is listed, ``as_of`` dates the reading), and how busy the factory is.
        Accounts are merged per implementer, so a client never learns which profiles exist."""
        report = client.request("GET", "/v1/capacity")
        implementers: dict[str, dict[str, Any]] = {
            name: {"state": state, "usage_reported": name in REPORTS_USAGE, "left_percent": None, "resets_at": None,
                   "windows": [], "as_of": None}
            for name, state in (report.get("harnesses") or {}).items()}
        for row in report.get("usage") or []:
            known, left = implementers.get(row.get("harness")), row.get("left_percent")
            if known is not None and isinstance(left, (int, float)) and left > (known["left_percent"] or -1):
                windows = [{key: w.get(key) for key in ("window", "left_percent", "resets_at")}
                           for w in row.get("windows") or [] if isinstance(w, dict)]
                known.update(left_percent=left, resets_at=row.get("resets_at"), windows=windows, as_of=row.get("as_of"))
        jobs = report.get("jobs") or {}
        return {"implementers": implementers, "jobs": {"active": int(jobs.get("active") or 0),
                                                       "queued": int(jobs.get("queued") or 0)}}

    @staticmethod
    def _offer(project: Mapping[str, Any], running: Mapping[str, Any], known: Optional[list]) -> dict[str, Any]:
        harnesses, allowed = project.get("harnesses") or [], project.get("allowed_profiles")
        offer = {"id": project.get("id"), "name": project.get("name"), "harnesses": harnesses,
                 "implementer": project.get("implementer") or "claude-code",
                 "implementers": [h for h in harnesses if running.get(h) == "available"]}
        if known is None:
            return offer
        profiles = [{"id": p.get("id"), "name": p.get("name"), "harness": p.get("harness")} for p in known
                    if p.get("harness") in harnesses and (allowed is None or p.get("id") in allowed)]
        return {**offer, "profile": project.get("profile"), "profiles": profiles}

    def _create(self, who: ingress_config.Client, body: bytes, settings: ingress_config.Settings) -> tuple[int, Any]:
        try:
            fields = _checked(who, json.loads(body.decode("utf-8")))
        except ValueError:
            raise Refused(400, "invalid_json", "The request body is not valid JSON.") from None
        project = next((p for p in self._projects(who) if p.get("id") == fields["project_id"]), None)
        # A request that names no implementer runs on the project's own.
        fields["implementer"] = fields["implementer"] or (project or {}).get("implementer") or "claude-code"
        if project is None or fields["implementer"] not in (project.get("harnesses") or []):
            raise Refused(400, "invalid_request", "The project is not registered for that implementer.")
        chosen = fields.get("profile")
        if chosen and not any(p["id"] == chosen and p["harness"] == fields["implementer"]
                              for p in project.get("profiles") or []):
            raise Refused(400, "invalid_request",
                          f"The {chosen} profile is not available for {fields['implementer']} in that project.")
        with _lock:
            existing = self._requests.find(who.id, fields["request_id"])
            if existing:
                return 200, {"request": self._view(existing), "already_received": True}
        if fields.get("continues"):
            fields["base_commit"] = self._result_to_continue(who, fields)
        with _lock:
            existing = self._requests.find(who.id, fields["request_id"])
            if existing:
                return 200, {"request": self._view(existing), "already_received": True}
            if sum(1 for r in self._requests.pending() if r["client"] == who.id) >= MAX_PENDING:
                raise Refused(429, "too_many_pending", "Too many requests are waiting for the owner.")
            if not self._requests.admit(who.id, datetime.now(timezone.utc)):
                raise Refused(429, "too_many_requests", "Too many requests in the last hour.")
            entry = self._requests.add(fields)
        entry = self._triage(entry, settings)
        if entry["status"] == PENDING or entry.get("risk") not in QUIET:
            self.announce(announcement(entry))
        return 202, {"request": self._view(entry)}

    def _result_to_continue(self, who: ingress_config.Client, fields: Mapping[str, Any]) -> str:
        """The commit an earlier request of the same client and project ended on; the new job starts there."""
        earlier = self._requests.find(who.id, fields["continues"])
        if not earlier or earlier["project_id"] != fields["project_id"]:
            raise Refused(404, "not_found", "continues must name an earlier request of yours in the same project.")
        sha = earlier["job_id"] and client.request("GET", client.job_path(earlier["job_id"]))["job"].get("result_sha")
        if not sha:
            raise Refused(409, "not_ready", "The earlier request has no result to continue from yet.")
        return str(sha)

    def _triage(self, entry: Mapping[str, Any], settings: ingress_config.Settings) -> dict[str, Any]:
        """Asks Jev and starts the job when the level allows it; without a confident answer, or when the
        factory cannot start it, the request waits for the owner."""
        verdict = risk.assess(entry, settings.risk)
        with _lock:
            current = self._requests.find(entry["client"], entry["request_id"]) or dict(entry)
            if current["status"] != PENDING:
                return current
            if verdict is None:
                return self._requests.update(current, risk=None)
            current = self._requests.update(current, risk=verdict["level"], risk_confidence=verdict["confidence"])
            if verdict["level"] not in RUNS_UNATTENDED:
                return current
            try:
                job = self._start(current)
            except client.FactoryError as exc:
                logger.warning("factory ingress: could not start an assessed request (%s)", exc.code)
                return current
            return self._requests.update(current, status=APPROVED, job_id=job["id"])

    def _view(self, entry: Mapping[str, Any]) -> dict[str, Any]:
        view = {"request_id": entry["request_id"], "status": entry["status"], "project_id": entry["project_id"],
                "title": entry["title"], "job_id": entry["job_id"], "risk": entry.get("risk"),
                "result_sha": None, "reason": None, "changed": None, "review": None,
                **({"continues": entry["continues"]} if entry.get("continues") else {})}
        if entry["job_id"]:
            job = client.request("GET", client.job_path(entry["job_id"]))["job"]
            view.update(status=job.get("state"), result_sha=job.get("result_sha"), reason=job.get("reason"),
                        changed=job.get("changed"), review=job.get("review"))
        return view

    def _cancel(self, entry: Mapping[str, Any]) -> dict[str, Any]:
        with _lock:
            current = self._requests.find(entry["client"], entry["request_id"]) or entry
            if current["status"] == PENDING:
                return self._view(self._requests.update(current, status=CANCELLED))
        if not current["job_id"]:
            raise Refused(409, "invalid_state", "The request has already finished.")
        client.request("POST", client.job_path(current["job_id"], "/cancel"), timeout=client.CANCEL_TIMEOUT_S)
        return self._view(current)

    def _artifacts(self, entry: Mapping[str, Any], path: Optional[str]) -> Any:
        if not entry["job_id"]:
            raise Refused(409, "not_started", "The request has no job yet.")
        base = client.job_path(entry["job_id"], "/artifacts")
        if path is None:
            return {"artifacts": client.request("GET", base).get("artifacts", [])}
        return client.request_bytes(f"{base}?path={quote(path, safe='')}")

    # Owner side: plain text replies for the commands.
    def pending_text(self) -> str:
        pending = self._requests.pending()
        if not pending:
            return "No requests are waiting."
        return "\n".join(f"R-{r['n']} · {r['client']} · {r['project_id']} · risk {r.get('risk') or 'not assessed'} · "
                         f"{r['title']}" for r in pending)

    def decide_text(self, raw_args: str, accept: bool) -> str:
        match = NUMBER_RE.match((raw_args or "").strip())
        if not match:
            return f"Usage: /{'accept' if accept else 'decline'} R-<n>"
        label = f"R-{match.group(1)}"
        with _lock:
            entry = self._requests.numbered(int(match.group(1)))
            if entry is None:
                return f"{label} does not exist."
            if entry["status"] != PENDING:
                return f"{label} is no longer waiting ({entry['status'].replace('_', ' ')})."
            if not accept:
                self._requests.update(entry, status=REJECTED)
                self._mail({"client": entry["client"], "request_id": entry["request_id"], "job_id": None,
                            "state": REJECTED, "title": entry["title"], "project_id": entry["project_id"]})
                return f"{label} declined."
            settings = self._settings()
            if settings is None or settings.client(entry["client"]) is None:
                return f"{label} cannot start: its client is no longer registered."
            if entry.get("profile") and not settings.client(entry["client"]).choose_profile:
                return f"{label} cannot start: its client may no longer choose a profile."
            job = self._start(entry)
            self._requests.update(entry, status=APPROVED, job_id=job["id"])
            return f"{label} accepted: {job['id']} is {str(job.get('state')).replace('_', ' ')}."

    @staticmethod
    def _execution(entry: Mapping[str, Any]) -> dict[str, Any]:
        # The profile joins the job only when the client chose one; otherwise the factory applies the default.
        return {"implementer": entry["implementer"], **({"profile": entry["profile"]} if entry.get("profile") else {})}

    def _start(self, entry: Mapping[str, Any]) -> dict[str, Any]:
        source = source_message_id(entry["client"], entry["request_id"])
        body = {"project_id": entry["project_id"], "title": entry["title"], "prompt": entry["prompt"],
                "base_commit": entry.get("base_commit"), "execution": self._execution(entry),
                "source": {"channel": CHANNEL, "source_message_id": source, "principal": entry["client"]},
                "idempotency_key": f"{CHANNEL}:{source}"}
        return client.request("POST", "/v1/jobs", body)["job"]
