"""agent-islands-factory: create and follow Agent Islands factory jobs from Hermes.

Tools (model-facing), deterministic slash commands (no model), and Telegram outbox delivery. The
caller's identity always comes from the platform session, never from what the message says.
"""
from __future__ import annotations

import asyncio
import re
from typing import Any, Optional

from . import factory_ops, identity, ingress, ingress_http, mailer, outbox, schemas
from .factory_ops import Caller, FactoryOps, Gate

TOOLSET = "agent_islands_factory"
POLL_INTERVAL_S = 10.0
# Hermes' built-in /status keeps its name; only "/status JOB-<n>" on Telegram is answered here.
STATUS_RE = re.compile(r"^/status(?:@\w+)?\s+(JOB-\d+)\s*$")

# The route the gateway itself gives a session opened from this machine ("hermes chat", the TUI): its last
# slot is the session's own chat id. A Telegram chat's detached conversation and a cron run have other routes.
LOCAL_ROUTE_RE = re.compile(r"^agent:[^:]+:local:dm:(local-[0-9a-f]+)$")
# Platforms whose allowlist is not <PLATFORM>_ALLOWED_USERS: A2A lists the peers it trusts.
ALLOWLIST_VARS = {"a2a": "A2A_TRUSTED_PEERS"}

_poller: Optional[asyncio.Task] = None
_listener: Optional[asyncio.Task] = None


def _session(name: str) -> str:
    """The value this turn bound, "" when none was: never the process environment."""
    from gateway.session_context import bound_session_env
    return bound_session_env(name) or ""


def _surface() -> str:
    """A gateway platform, or the source a local client's session bound; "" (refused) for a cron run, a
    delegated child, a context with nothing bound, or a platform other than Telegram and A2A."""
    from agent.delegation_context import is_delegated_child_context
    if _session("HERMES_CRON_SESSION") == "1" or is_delegated_child_context():
        return ""
    platform = _session("HERMES_SESSION_PLATFORM")
    if platform == "local":
        route = LOCAL_ROUTE_RE.match(_session("HERMES_SESSION_KEY"))
        return "cli" if route and route.group(1) == _session("HERMES_SESSION_CHAT_ID") else ""
    if platform:
        return platform if platform in identity.JOB_PLATFORMS else ""
    return _session("HERMES_SESSION_SOURCE")


def _allowed_users(platform: str) -> str:
    from gateway.platforms._shared import platform_gate_env
    name = (platform or "").strip().lower()
    return platform_gate_env(ALLOWLIST_VARS.get(name, f"{name.upper()}_ALLOWED_USERS")) if name.isidentifier() else ""


def tool_caller() -> Caller:
    """The calling turn's identity. ACTOR_ID is who asked this turn (empty when nobody in particular)."""
    return Caller(surface=_surface(), sender_id=_session("HERMES_SESSION_ACTOR_ID"),
                  message_id=_session("HERMES_SESSION_MESSAGE_ID"), chat_id=_session("HERMES_SESSION_CHAT_ID"),
                  session_id=_session("HERMES_SESSION_ID"))


def command_caller(platform: str, source: Any) -> Caller:
    """Identity of a slash command: the messaging sender from the gateway's SessionSource, or, with no
    sender (a local client), whatever session this command's turn bound. The gateway hands a local
    client's command a source too, on its own "local" platform: that one is read like no source."""
    if source is None or (platform or "").strip().lower() == "local":
        bound = tool_caller()
        # A classic CLI outside the gateway binds nothing; only then does the dispatcher's own label count.
        if bound.surface or _session("HERMES_SESSION_PLATFORM") or _session("HERMES_CRON_SESSION") == "1":
            return bound
        return Caller(surface=platform or "")
    return Caller(surface=platform or "", sender_id=str(getattr(source, "user_id", "") or ""),
                  message_id=str(getattr(source, "message_id", "") or ""),
                  chat_id=str(getattr(source, "chat_id", "") or ""))


def _register_tools(ctx: Any, ops: FactoryOps) -> None:
    handlers = {
        "project_list": lambda args, **kw: ops.project_list(tool_caller()),
        "job_create": lambda args, **kw: ops.job_create(tool_caller(), args),
        "job_get": lambda args, **kw: ops.job_get(tool_caller(), args.get("job_id")),
        "job_cancel": lambda args, **kw: ops.job_cancel(tool_caller(), args.get("job_id")),
        "artifact_list": lambda args, **kw: ops.artifact_list(tool_caller(), args.get("job_id")),
        "job_list": lambda args, **kw: ops.job_list(tool_caller()),
        "job_report": lambda args, **kw: ops.job_report(tool_caller(), args.get("job_id")),
        "capacity": lambda args, **kw: ops.capacity(tool_caller()),
        "feedback_start": lambda args, **kw: ops.feedback_start(tool_caller(), args),
        "feedback_status": lambda args, **kw: ops.feedback_status(tool_caller(), args.get("session_id")),
    }
    for schema in schemas.ALL:
        ctx.register_tool(name=schema["name"], toolset=TOOLSET, schema=schema, handler=handlers[schema["name"]],
                          description=schema["description"])


def _register_commands(ctx: Any, ops: FactoryOps) -> None:
    def jobs(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.jobs_text(command_caller(platform, source))

    def cancel(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.cancel_text(command_caller(platform, source), raw_args)

    def artifacts(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.artifacts_text(command_caller(platform, source), raw_args)

    ctx.register_command("jobs", jobs, description="List recent factory jobs")
    ctx.register_command("cancel", cancel, description="Cancel a factory job", args_hint="<JOB>")
    ctx.register_command("artifacts", artifacts, description="Count a factory job's artifacts", args_hint="<JOB>")


def _register_owner_commands(ctx: Any, ops: FactoryOps, entry: ingress.Ingress) -> None:
    """Hermes keeps /approve and /deny for its own approvals, so requests use /accept and /decline."""
    def requests(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.command(command_caller(platform, source), entry.pending_text)

    def accept(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.command(command_caller(platform, source), lambda: entry.decide_text(raw_args, True))

    def decline(raw_args: str, *, platform: str = "", source: Any = None) -> str:
        return ops.command(command_caller(platform, source), lambda: entry.decide_text(raw_args, False))

    ctx.register_command("requests", requests, description="List external requests waiting for you")
    ctx.register_command("accept", accept, description="Accept an external request", args_hint="<R-n>")
    ctx.register_command("decline", decline, description="Decline an external request", args_hint="<R-n>")


def start_ingress(ctx: Any, adapter: Any, entry: ingress.Ingress) -> asyncio.Task:
    """One listener per process; new requests are announced in the owner's Telegram home chat."""
    global _listener
    loop = asyncio.get_running_loop()

    def announce(text: str) -> None:
        home = getattr(getattr(getattr(adapter, "config", None), "home_channel", None), "chat_id", None)
        if home:
            asyncio.run_coroutine_threadsafe(adapter.send(str(home), text), loop)

    entry.announce = announce
    if _listener is not None and not _listener.done():
        _listener.cancel()
    _listener = ctx.spawn_task(ingress_http.serve(entry), name="agent-islands-factory:ingress")
    return _listener


def telegram_wiring(ctx: Any, ops: FactoryOps, entry: Optional[ingress.Ingress] = None):
    """Factory for ``ctx.register_platform_handler("telegram", ...)``: answers "/status JOB-<n>" ahead of
    the built-in /status, and runs the outbox poller on the adapter's own send path."""

    def wire(application: Any, adapter: Any) -> None:
        from telegram.ext import MessageHandler, filters

        async def on_status(update: Any, _context: Any) -> None:
            message, user = update.effective_message, update.effective_user
            caller = Caller(surface="telegram", sender_id=str(user.id) if user else "",
                            message_id=str(message.message_id), chat_id=str(message.chat_id))
            job_id = STATUS_RE.match(message.text or "").group(1)
            text = await asyncio.to_thread(ops.status_text, caller, job_id)
            await adapter.send(str(message.chat_id), text, reply_to=str(message.message_id))

        application.add_handler(MessageHandler(filters.Regex(STATUS_RE), on_status))
        start_outbox(ctx, adapter)
        if entry is not None:
            start_ingress(ctx, adapter, entry)

    return wire


def start_outbox(ctx: Any, adapter: Any) -> asyncio.Task:
    """One poller per process, restarted when the adapter (re)connects."""
    global _poller

    async def send(chat_id: str, text: str) -> Any:
        result = await adapter.send(chat_id, text)
        if not getattr(result, "success", False):
            return False
        return str(getattr(result, "message_id", "") or "") or True

    def home_chat() -> Optional[str]:
        home = getattr(getattr(adapter, "config", None), "home_channel", None)
        return getattr(home, "chat_id", None)

    if _poller is not None and not _poller.done():
        _poller.cancel()
    _poller = ctx.spawn_task(outbox.Outbox(ctx.state, send, home_chat).run(POLL_INTERVAL_S),
                             name="agent-islands-factory:outbox")
    return _poller


def register(ctx: Any) -> None:
    origins = outbox.Origins(ctx.state)
    gate = Gate(allowed_users=_allowed_users, links=lambda: ctx.get_config("identity_links", {}) or {})
    ops = factory_ops.FactoryOps(gate, origins.remember)
    _register_tools(ctx, ops)
    _register_commands(ctx, ops)
    entry = ingress.Ingress(ctx.state, mailer.Queue(ctx.state).add)
    _register_owner_commands(ctx, ops, entry)
    ctx.register_platform_handler("telegram", telegram_wiring(ctx, ops, entry))
