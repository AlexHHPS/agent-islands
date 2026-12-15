"""The entry's listener: loopback only, inside the gateway's event loop (aiohttp ships with Hermes)."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from . import ingress_config
from .ingress import MAX_BODY, Ingress, held, wait_seconds

logger = logging.getLogger(__name__)
HOST = "127.0.0.1"
SETTINGS_POLL_S = 30.0
BIND_RETRY_S = 3.0
WORKERS = 4
WAIT_POLL_S = 2.0
MAX_WAITING = 16


def application(entry: Ingress) -> Any:
    from aiohttp import web

    async def handle(request: Any) -> Any:
        try:
            body = await request.read()
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": {"code": "too_large", "message": "The request body is too large."}},
                                     status=413)
        authorization = request.headers.get("Authorization", "")
        if not ingress_config.BEARER_RE.match(authorization):  # refused here: no worker for a caller with no credential
            return web.json_response({"error": {"code": "unauthorized", "message": "A valid client credential is required."}},
                                     status=401)
        deadline = asyncio.get_running_loop().time() + wait_seconds(request.raw_path)
        waited = False
        try:
            while True:
                async with busy:  # the gateway's worker threads are shared with the rest of Hermes
                    status, payload = await asyncio.to_thread(entry.handle, request.method, request.raw_path,
                                                              authorization, body)
                # A waiting read holds no worker between looks, and only so many may wait at once.
                if not held(request.method, request.raw_path, status, payload):
                    break
                if asyncio.get_running_loop().time() >= deadline or (not waited and waiting.locked()):
                    break
                if not waited:
                    await waiting.acquire()
                    waited = True
                await asyncio.sleep(WAIT_POLL_S)
        finally:
            if waited:
                waiting.release()
        headers = {"Cache-Control": "no-store"}
        if isinstance(payload, bytes):
            return web.Response(body=payload, status=status, content_type="application/octet-stream", headers=headers)
        return web.json_response(payload, status=status, headers=headers)

    busy = asyncio.Semaphore(WORKERS)
    waiting = asyncio.Semaphore(MAX_WAITING)
    app = web.Application(client_max_size=MAX_BODY)
    app.router.add_route("*", "/{tail:.*}", handle)
    return app


async def serve(entry: Ingress) -> None:
    """Waits until the entry is set up, then listens until cancelled."""
    from aiohttp import web

    while (settings := ingress_config.load()) is None:
        await asyncio.sleep(SETTINGS_POLL_S)
    runner = web.AppRunner(application(entry), access_log=None)
    await runner.setup()
    try:
        while True:
            try:
                await web.TCPSite(runner, HOST, settings.port).start()
                break
            except OSError:  # the previous listener of this process may still be closing
                logger.warning("factory ingress: port %s is busy; retrying", settings.port)
                await asyncio.sleep(BIND_RETRY_S)
        logger.info("factory ingress: listening on %s:%s", HOST, settings.port)
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()
