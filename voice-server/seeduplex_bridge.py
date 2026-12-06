#!/usr/bin/env python3
"""Local Seeduplex WebSocket relay for the WeChat Sim extension.

The browser never receives the Volcano Engine API key. The bridge adds the
X-Api-Key header and transparently relays Realtime JSON events in both
directions.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

try:
    from websockets.asyncio.client import connect
    from websockets.asyncio.server import serve
    from websockets.exceptions import ConnectionClosed
except ImportError as exc:
    print(
        "Missing dependency: websockets. Run "
        "`pip install -r requirements.txt` in voice-server.",
        file=sys.stderr,
    )
    raise SystemExit(1) from exc


UPSTREAM_URL = "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue"
BRIDGE_PATH = "/seeduplex"
LOGGER = logging.getLogger("seeduplex-bridge")


def load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key:
            os.environ.setdefault(key, value)


def configured_origins() -> set[str]:
    raw = os.environ.get("ALLOWED_ORIGINS", "").strip()
    return {item.strip() for item in raw.split(",") if item.strip()}


def origin_allowed(origin: Optional[str]) -> bool:
    allowed = configured_origins()
    if not allowed:
        return True
    return bool(origin and origin in allowed)


async def relay(websocket) -> None:
    parsed = urlparse(websocket.request.path)
    if parsed.path != BRIDGE_PATH:
        await websocket.close(code=1008, reason="Unknown bridge path")
        return
    if not origin_allowed(websocket.request.headers.get("Origin")):
        await websocket.close(code=1008, reason="Origin is not allowed")
        return

    try:
        first_frame = await asyncio.wait_for(websocket.recv(), timeout=15)
        first_event = json.loads(first_frame)
    except (asyncio.TimeoutError, json.JSONDecodeError, ConnectionClosed):
        await websocket.close(code=1008, reason="Expected bridge.start")
        return

    if first_event.get("type") != "bridge.start":
        await websocket.close(code=1008, reason="Expected bridge.start")
        return

    api_key = os.environ.get("VOLC_API_KEY", "").strip()
    if not api_key:
        await websocket.send(
            json.dumps(
                {
                    "type": "bridge.error",
                    "message": "VOLC_API_KEY is not configured in voice-server/.env",
                },
                ensure_ascii=False,
            )
        )
        await websocket.close(code=1011, reason="Missing API key")
        return

    try:
        upstream = await connect(
            UPSTREAM_URL,
            additional_headers={"X-Api-Key": api_key},
            ping_interval=None,
            max_size=None,
            close_timeout=3,
        )
    except Exception as exc:  # websocket handshake errors include useful HTTP details
        LOGGER.exception("Unable to connect to Seeduplex")
        await websocket.send(
            json.dumps(
                {
                    "type": "bridge.error",
                    "message": f"Unable to connect to Seeduplex: {exc}",
                },
                ensure_ascii=False,
            )
        )
        await websocket.close(code=1011, reason="Upstream connection failed")
        return

    await websocket.send(
        json.dumps(
            {
                "type": "bridge.ready",
                "upstream": UPSTREAM_URL,
            },
            ensure_ascii=False,
        )
    )

    async def browser_to_upstream() -> None:
        async for message in websocket:
            if isinstance(message, bytes):
                message = message.decode("utf-8")
            try:
                event = json.loads(message)
            except json.JSONDecodeError:
                await websocket.send(
                    json.dumps(
                        {"type": "bridge.error", "message": "Invalid JSON event"},
                        ensure_ascii=False,
                    )
                )
                continue

            event_type = str(event.get("type", ""))
            if event_type == "bridge.close":
                return
            if event_type != "input_audio_buffer.append":
                LOGGER.info("browser -> Seeduplex: %s", event_type or "(missing type)")
            await upstream.send(json.dumps(event, ensure_ascii=False, separators=(",", ":")))

    async def upstream_to_browser() -> None:
        async for message in upstream:
            if isinstance(message, bytes):
                message = message.decode("utf-8")
            try:
                event_type = json.loads(message).get("type", "")
            except json.JSONDecodeError:
                event_type = "(invalid upstream JSON)"
            if event_type != "response.output_audio.delta":
                LOGGER.info("Seeduplex -> browser: %s", event_type)
            await websocket.send(message)

    tasks = [
        asyncio.create_task(browser_to_upstream()),
        asyncio.create_task(upstream_to_browser()),
    ]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            error = task.exception()
            if error and not isinstance(error, ConnectionClosed):
                LOGGER.warning("Relay ended: %s", error)
    finally:
        for task in tasks:
            task.cancel()
        await upstream.close()
        try:
            await websocket.close()
        except ConnectionClosed:
            pass


async def main() -> None:
    base_dir = Path(__file__).resolve().parent
    load_dotenv(base_dir / ".env")

    host = os.environ.get("BRIDGE_HOST", "127.0.0.1")
    port = int(os.environ.get("BRIDGE_PORT", "8788"))
    log_level = os.environ.get("LOG_LEVEL", "INFO").upper()
    logging.basicConfig(
        level=getattr(logging, log_level, logging.INFO),
        format="%(asctime)s %(levelname)s %(message)s",
    )

    if not os.environ.get("VOLC_API_KEY", "").strip():
        LOGGER.warning(
            "VOLC_API_KEY is not set. The bridge will start, but sessions will "
            "fail until voice-server/.env is configured."
        )

    LOGGER.info("Seeduplex bridge listening on ws://%s:%s%s", host, port, BRIDGE_PATH)
    async with serve(relay, host, port, max_size=None):
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
