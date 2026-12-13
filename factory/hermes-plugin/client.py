"""HTTP client for the Agent Islands factory controller (stdlib urllib only)."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_TOKEN_FILE = Path.home() / "Library" / "Application Support" / "Agent Islands" / "factory" / "token"
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
TIMEOUT_S = 15
# The controller may wait about as long as TIMEOUT_S for a harness to confirm an interrupt.
CANCEL_TIMEOUT_S = 45


class FactoryError(Exception):
    """A request the factory refused or could not answer; ``message`` is safe to show."""

    def __init__(self, code: str, message: str, status: Optional[int] = None):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The bearer token must never follow a redirect to another URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # slop-ok: urllib's redirect hook
        raise FactoryError("redirect_refused", "The factory answered with a redirect, which is refused.", code)


_OPENER = urllib.request.build_opener(_NoRedirect)


def _base_url() -> str:
    url = os.environ.get("AI_FACTORY_URL") or DEFAULT_URL
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "http" or parsed.hostname not in LOOPBACK_HOSTS:
        raise FactoryError("bad_factory_url", "The factory URL must be a local http address.")
    return url.rstrip("/")


def _token() -> str:
    path = Path(os.environ.get("AI_FACTORY_TOKEN_FILE") or DEFAULT_TOKEN_FILE)
    try:
        token = path.read_text(encoding="utf-8").strip()
    except OSError:
        raise FactoryError("token_missing", "The factory token is not available.") from None
    if not token:
        raise FactoryError("token_missing", "The factory token is not available.")
    return token


def _error_from_body(raw: bytes, status: int) -> FactoryError:
    try:
        error = json.loads(raw.decode("utf-8")).get("error") or {}
        return FactoryError(str(error.get("code") or "http_error"), str(error.get("message") or f"HTTP {status}"), status)
    except (ValueError, AttributeError):
        return FactoryError("http_error", f"The factory answered HTTP {status}.", status)


def request(method: str, path: str, body: Optional[dict[str, Any]] = None,
            timeout: Optional[float] = None) -> dict[str, Any]:
    return request_status(method, path, body, timeout)[1]


def request_status(method: str, path: str, body: Optional[dict[str, Any]] = None,
                   timeout: Optional[float] = None) -> tuple[int, dict[str, Any]]:
    """One JSON request, answered as ``(HTTP status, body)``."""
    status, raw = _open(method, path, body, timeout)
    return status, json.loads(raw.decode("utf-8") or "{}")


def request_bytes(path: str) -> bytes:
    """The raw body of a GET, for an artifact's content."""
    return _open("GET", path, None, None)[1]


def _open(method: str, path: str, body: Optional[dict[str, Any]], timeout: Optional[float]) -> tuple[int, bytes]:
    """The token is read from its file on every call and sent only as a header."""
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(_base_url() + path, data=data, method=method)
    req.add_header("Authorization", f"Bearer {_token()}")
    req.add_header("Accept", "application/json")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with _OPENER.open(req, timeout=timeout or TIMEOUT_S) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        raise _error_from_body(exc.read(), exc.code) from None
    except (urllib.error.URLError, TimeoutError, ConnectionError):
        raise FactoryError("factory_unreachable", "The factory is not reachable.") from None


def job_path(job_id: str, suffix: str = "") -> str:
    return f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}{suffix}"
