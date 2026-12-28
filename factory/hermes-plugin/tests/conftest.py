"""Fakes for the plugin tests: a factory HTTP server, Hermes session/gate modules and a plugin ctx.

The fake ctx mirrors the real ``hermes_cli.plugins_context.PluginContext`` calls the plugin makes
(register_tool, register_command, register_platform_handler, get_config, state, spawn_task).
"""
from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import os
import secrets
import shutil
import sys
import tempfile
import threading
import time
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

TESTS_DIR = Path(__file__).resolve().parent
PLUGIN_DIR = TESTS_DIR.parent
OWNER_ID = "111000111"
STRANGER_ID = "222000222"
PEER = "planner"  # an A2A peer that is trusted and linked
UNLINKED_PEER = "reviewer"  # trusted, but linked to no principal

sys.dont_write_bytecode = True  # no __pycache__ in the plugin tree or in Hermes' checkout
# Test modules import helpers from this file; the plugin root itself stays off sys.path.
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))


class _PluginRootIsNotATestPackage:
    """The plugin root has an __init__.py for Hermes; pytest must not import it as a test package."""

    @pytest.hookimpl(tryfirst=True)
    def pytest_collect_directory(self, path, parent):
        if Path(path).resolve() == PLUGIN_DIR:
            return pytest.Dir.from_parent(parent, path=path)
        return None


def pytest_configure(config):
    if not config.pluginmanager.has_plugin("agent-islands-factory-root"):
        config.pluginmanager.register(_PluginRootIsNotATestPackage(), "agent-islands-factory-root")
    # Importing Hermes must never touch the real home: point it at a throwaway one before any import.
    config._aif_hermes_home = tempfile.mkdtemp(prefix="aif-hermes-home-")
    os.environ["HERMES_HOME"] = config._aif_hermes_home


def pytest_unconfigure(config):
    home = getattr(config, "_aif_hermes_home", None)
    if home:
        shutil.rmtree(home, ignore_errors=True)


class FakeFactory:
    """In-memory controller speaking the factory's JSON contract."""

    def __init__(self, token: str):
        self.token = token
        self.requests: list[dict] = []
        self.jobs: dict[str, dict] = {}
        self.keys: dict[str, str] = {}
        self.artifacts: dict[str, list] = {}
        self.files: dict[tuple[str, str], bytes] = {}
        self.notifications: list[dict] = []
        self.acked: list[int] = []
        self.fail_ack_once = False
        self.redirect_paths: set[str] = set()
        self.delays: dict[str, float] = {}
        self.profiles: list[dict] = [{"id": "claude-work", "name": "Work", "harness": "claude-code"},
                                     {"id": "codex-work", "name": "Codex work", "harness": "codex"},
                                     {"id": "other-one", "name": "Other", "harness": "other"}]
        self.harnesses: dict[str, str] = {"claude-code": "available", "codex": "available", "pi": "missing",
                                          "vibe": "available", "hermes": "missing"}
        self.allowed_profiles: list[str] | None = None
        self.implementer = "claude-code"
        self.usage: list[dict] = []
        self.principals: set[str] = {"owner", "instinct", "muse"}
        self.feedback_sessions: dict[str, dict] = {}
        self.app_open = True

    def handle(self, method: str, path: str, headers: dict, body: dict | None) -> tuple[int, dict, dict]:
        self.requests.append({"method": method, "path": path, "headers": headers, "body": body})
        time.sleep(self.delays.get(path, 0))
        if path in self.redirect_paths:
            return 302, {}, {"Location": "http://127.0.0.1:1/elsewhere"}
        if headers.get("Authorization") != f"Bearer {self.token}":
            return 401, {"error": {"code": "unauthorized", "message": "Missing or wrong token."}}, {}
        url = urlparse(path)
        parts = [p for p in url.path.split("/") if p]
        if parts == ["v1", "health"]:
            return 200, {"api": "ok", "harnesses": self.harnesses, "profiles": self.profiles}, {}
        if parts == ["v1", "capacity"]:
            states = [job["state"] for job in self.jobs.values()]
            return 200, {"harnesses": self.harnesses, "usage": self.usage,
                         "jobs": {"active": states.count("implementing"), "queued": states.count("queued")}}, {}
        if parts == ["v1", "projects"]:
            return 200, {"projects": [{"id": "factory-demo", "name": "factory-demo",
                                       "harnesses": ["claude-code", "codex", "pi", "vibe", "hermes"], "profile": "claude-work",
                                       "implementer": self.implementer, "allowed_profiles": self.allowed_profiles}]}, {}
        if parts == ["v1", "feedback-sessions"] and method == "POST":
            if not self.app_open:
                return 409, {"error": {"code": "app_unavailable", "message": "Agent Islands is not open on this Mac."}}, {}
            session_id = f"00000000-0000-4000-8000-{len(self.feedback_sessions) + 1:012d}"
            self.feedback_sessions[session_id] = {"id": session_id, "project_id": (body or {}).get("project_id"),
                                                  "platform": (body or {}).get("platform"), "state": "open", "job_id": None}
            return 201, {"session": self.feedback_sessions[session_id]}, {}
        if len(parts) == 3 and parts[:2] == ["v1", "feedback-sessions"]:
            if parts[2] not in self.feedback_sessions:
                return 404, {"error": {"code": "not_found", "message": "The feedback session does not exist."}}, {}
            return 200, {"session": self.feedback_sessions[parts[2]]}, {}
        if parts == ["v1", "jobs"] and method == "POST":
            return self._create(body or {})
        if parts == ["v1", "jobs"]:
            return 200, {"jobs": list(reversed(self.jobs.values()))}, {}  # newest first, like the factory
        wanted = parse_qs(url.query).get("path")
        if len(parts) == 4 and parts[:2] == ["v1", "jobs"] and parts[3] == "artifacts" and wanted:
            if (parts[2], wanted[0]) not in self.files:
                return 404, {"error": {"code": "not_found", "message": "The artifact does not exist."}}, {}
            return 200, self.files[(parts[2], wanted[0])], {}
        if len(parts) >= 3 and parts[:2] == ["v1", "jobs"]:
            return self._job(method, parts[2], parts[3:])
        if parts == ["v1", "notifications"]:
            after = int(parse_qs(url.query).get("after", ["0"])[0])
            pending = [n for n in self.notifications if n["id"] > after and n["id"] not in self.acked]
            return 200, {"notifications": pending}, {}
        if len(parts) == 4 and parts[:2] == ["v1", "notifications"] and parts[3] == "ack":
            if self.fail_ack_once:
                self.fail_ack_once = False
                return 500, {"error": {"code": "internal", "message": "ack failed"}}, {}
            self.acked.append(int(parts[2]))
            return 200, {"ok": True}, {}
        return 404, {"error": {"code": "not_found", "message": "Not found."}}, {}

    def _create(self, body: dict) -> tuple[int, dict, dict]:
        if body.get("project_id") != "factory-demo":
            return 400, {"error": {"code": "unknown_project", "message": "Unknown project."}}, {}
        if body["source"]["principal"] not in self.principals:
            return 400, {"error": {"code": "invalid_request", "message": "The principal is not registered."}}, {}
        key = body["idempotency_key"]
        if key in self.keys:
            return 200, {"job": self.jobs[self.keys[key]]}, {}
        job_id = f"JOB-{len(self.jobs) + 1}"
        self.jobs[job_id] = {"id": job_id, "state": "queued", "project_id": body["project_id"],
                             "title": body["title"], "implementer": body["execution"].get("implementer", self.implementer),
                             "profile": body["execution"].get("profile"),
                             "result_sha": None, "reason": None, "attempt": 0}
        self.keys[key] = job_id
        return 201, {"job": self.jobs[job_id]}, {}

    def _job(self, method: str, job_id: str, rest: list) -> tuple[int, dict, dict]:
        job = self.jobs.get(job_id)
        if job is None:
            return 404, {"error": {"code": "not_found", "message": "Unknown job."}}, {}
        if rest == ["cancel"] and method == "POST":
            job["state"] = "cancelled"
            return 200, {"job": job}, {}
        if rest == ["artifacts"]:
            return 200, {"artifacts": self.artifacts.get(job_id, [])}, {}
        return 200, {"job": job}, {}

    def job_rows(self) -> int:
        return len(self.jobs)


def _handler_for(factory: FakeFactory):
    class Handler(BaseHTTPRequestHandler):
        def _serve(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length)) if length else None
            status, payload, extra = factory.handle(self.command, self.path, dict(self.headers), body)
            data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            self.send_response(status)
            for name, value in extra.items():
                self.send_header(name, value)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = _serve

        def log_message(self, *args) -> None:
            pass

    return Handler


@pytest.fixture
def factory(tmp_path, monkeypatch):
    token = secrets.token_hex(24)
    token_file = tmp_path / "token"
    token_file.write_text(token + "\n")
    fake = FakeFactory(token)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler_for(fake))
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    monkeypatch.setenv("AI_FACTORY_URL", f"http://127.0.0.1:{server.server_address[1]}")
    monkeypatch.setenv("AI_FACTORY_TOKEN_FILE", str(token_file))
    yield fake
    server.shutdown()
    server.server_close()


class FakeState:
    def __init__(self):
        self.data: dict = {}

    def get(self, key, default=None):
        return json.loads(json.dumps(self.data[key])) if key in self.data else default

    def set(self, key, value):
        self.data[key] = json.loads(json.dumps(value))


class FakeCtx:
    def __init__(self, settings: dict):
        self.settings = settings
        self.tools: dict[str, dict] = {}
        self.commands: dict[str, dict] = {}
        self.platform_handlers: dict[str, list] = {}
        self.state = FakeState()
        self.tasks: list[asyncio.Task] = []

    def register_tool(self, name, toolset, schema, handler, **kwargs):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, **kwargs}

    def register_command(self, name, handler, description="", args_hint="", **kwargs):
        self.commands[name] = {"handler": handler, "description": description, "args_hint": args_hint}

    def register_platform_handler(self, platform, factory):
        self.platform_handlers.setdefault(platform, []).append(factory)

    def get_config(self, key, default=None):
        return self.settings.get(key, default)

    def spawn_task(self, coro, *, name=None):
        task = asyncio.get_running_loop().create_task(coro, name=name)
        self.tasks.append(task)
        return task


class HermesSession:
    """Stands in for ``gateway.session_context.bound_session_env``, ``platform_gate_env`` and
    ``agent.delegation_context.is_delegated_child_context``. ``vars`` holds what the turn bound."""

    def __init__(self):
        self.vars: dict[str, str] = {}
        self.gates: dict[str, str] = {"TELEGRAM_ALLOWED_USERS": f"{OWNER_ID},{STRANGER_ID}",
                                      "A2A_TRUSTED_PEERS": f"{PEER},{UNLINKED_PEER}"}
        self.delegated = False

    def telegram_turn(self, sender: str, message_id: str, chat_id: str) -> None:
        self.vars = {"HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_ACTOR_ID": sender,
                     "HERMES_SESSION_MESSAGE_ID": message_id, "HERMES_SESSION_CHAT_ID": chat_id,
                     "HERMES_SESSION_ID": "sess-telegram"}

    def a2a_turn(self, peer: str, message_id: str, context_id: str) -> None:
        """A turn another agent delegated over the gateway's A2A platform: the sender is the peer's name and
        the chat is the A2A context."""
        self.vars = {"HERMES_SESSION_PLATFORM": "a2a", "HERMES_SESSION_ACTOR_ID": peer,
                     "HERMES_SESSION_MESSAGE_ID": message_id, "HERMES_SESSION_CHAT_ID": context_id,
                     "HERMES_SESSION_ID": "sess-a2a"}

    def cli_turn(self, session_id: str = "sess-cli", source: str = "oneshot") -> None:
        """What the gateway binds for a local client's turn (tui_gateway.server._set_session_context):
        no platform, the session's creation label as source, not cron. "hermes chat -Q -q" is "oneshot"."""
        self.vars = {"HERMES_SESSION_PLATFORM": "", "HERMES_SESSION_SOURCE": source, "HERMES_CRON_SESSION": "",
                     "HERMES_SESSION_KEY": session_id, "HERMES_SESSION_ID": session_id}


@pytest.fixture
def hermes(monkeypatch):
    session = HermesSession()
    context_mod = types.ModuleType("gateway.session_context")
    context_mod.bound_session_env = lambda name: session.vars.get(name, "")
    shared_mod = types.ModuleType("gateway.platforms._shared")
    shared_mod.platform_gate_env = lambda name, default="": session.gates.get(name, default).strip()
    delegation_mod = types.ModuleType("agent.delegation_context")
    delegation_mod.is_delegated_child_context = lambda: session.delegated
    for name, module in {"gateway": types.ModuleType("gateway"),
                         "agent": types.ModuleType("agent"),
                         "agent.delegation_context": delegation_mod,
                         "gateway.platforms": types.ModuleType("gateway.platforms"),
                         "gateway.session_context": context_mod,
                         "gateway.platforms._shared": shared_mod}.items():
        monkeypatch.setitem(sys.modules, name, module)
    return session


@pytest.fixture
def plugin(monkeypatch):
    name = "aif_plugin_under_test"
    for key in [k for k in sys.modules if k == name or k.startswith(name + ".")]:
        monkeypatch.delitem(sys.modules, key)
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "__init__.py",
                                                  submodule_search_locations=[str(PLUGIN_DIR)])
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, module)
    spec.loader.exec_module(module)
    return module


class Entry:
    """An ingress.json with two clients, and helpers to call the entry as one of them."""

    def __init__(self, file: Path):
        self.file = file
        self.tokens = {"instinct": secrets.token_urlsafe(32), "muse": secrets.token_urlsafe(32)}
        self.settings = {"port": 0, "clients": {
            name: {"token_sha256": hashlib.sha256(token.encode()).hexdigest(), "projects": ["factory-demo"],
                   "email": f"{name}@clients.example"} for name, token in self.tokens.items()}}
        self.save()

    def with_jev(self, tmp_path, monkeypatch, plugin, level="low", confidence=0.9, status=200):
        """Turns risk assessment on against a stand-in for TypeSafe that answers ``level``."""
        door = self
        door.jev = {"level": level, "confidence": confidence, "status": status, "calls": []}

        class Jev(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                door.jev["calls"].append({"authorization": self.headers["Authorization"], "body": body})
                data = json.dumps({"model": body["model"], "answers": {"risk": {
                    "type": "choice", "choice": door.jev["level"], "confidence": door.jev["confidence"]}}}).encode()
                self.send_response(door.jev["status"])
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Jev)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
        monkeypatch.setattr(plugin.risk, "URL", f"http://127.0.0.1:{server.server_address[1]}/v1/systemone")
        key_file = tmp_path / "jev-key"
        key_file.write_text("typesafe-key-for-tests\n")
        self.settings["risk"] = {"key_file": str(key_file), "min_confidence": 0.6}
        self.save()
        return server

    def save(self, mode: int = 0o600) -> None:
        self.file.write_text(json.dumps(self.settings))
        self.file.chmod(mode)

    def auth(self, name: str = "instinct") -> str:
        return f"Bearer {self.tokens[name]}"

    @staticmethod
    def body(**changes) -> bytes:
        return json.dumps({"request_id": "req-104", "project_id": "factory-demo",
                           "instruction": "Add the Unassigned filter", "acceptance": ["Show only unassigned tasks"],
                           **changes}).encode()


@pytest.fixture
def entry(tmp_path, monkeypatch):
    file = tmp_path / "ingress.json"
    monkeypatch.setenv("AI_FACTORY_INGRESS_FILE", str(file))
    return Entry(file)


@pytest.fixture
def ctx(plugin, hermes):
    fake = FakeCtx({"identity_links": {f"telegram:{OWNER_ID}": "owner", f"a2a:{PEER}": "owner"}})
    plugin.register(fake)
    return fake
