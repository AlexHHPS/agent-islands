"""The entry's listener: loopback only, inside the gateway's event loop (aiohttp ships with Hermes)."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from . import ingress_config
from .ingress import MAX_BODY, Ingress

logger = logging.getLogger(__name__)
HOST = "127.0.0.1"
SETTINGS_POLL_S = 30.0
BIND_RETRY_S = 3.0


def application(entry: Ingress) -> Any:
    from aiohttp import web

    async def handle(request: Any) -> Any:
        try:
            body = await request.read()
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": {"code": "too_large", "message": "The request body is too large."}},
                                     status=413)
        status, payload = await asyncio.to_thread(entry.handle, request.method, request.raw_path,
                                                  request.headers.get("Authorization", ""), body)
        headers = {"Cache-Control": "no-store"}
        if isinstance(payload, bytes):
            return web.Response(body=payload, status=status, content_type="application/octet-stream", headers=headers)
        return web.json_response(payload, status=status, headers=headers)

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
