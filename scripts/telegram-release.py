"""Read or download an unsigned iOS release using Telegram's HTTPS transport."""

import argparse
import asyncio
import json
import logging
import os
import plistlib
import re
import sys
from pathlib import Path
from zipfile import ZipFile

from telethon import TelegramClient
from telethon.network.connection.tcpobfuscated import ConnectionTcpObfuscated
from telethon.sessions import StringSession
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed


class WebSocketStream:
    def __init__(self, socket):
        self.socket = socket
        self.incoming = bytearray()
        self.outgoing = bytearray()

    async def readexactly(self, length):
        while len(self.incoming) < length:
            try:
                data = await self.socket.recv()
            except ConnectionClosed as exc:
                raise ConnectionError(f"Telegram WebSocket closed (code {exc.rcvd.code if exc.rcvd else 'unknown'})") from None
            if not isinstance(data, bytes):
                raise ConnectionError("Expected a binary Telegram frame")
            self.incoming.extend(data)
        data = bytes(self.incoming[:length])
        del self.incoming[:length]
        return data

    def write(self, data):
        self.outgoing.extend(data)

    async def drain(self):
        if self.outgoing:
            data = bytes(self.outgoing)
            self.outgoing.clear()
            await self.socket.send(data)

    def close(self):
        pass

    async def wait_closed(self):
        await self.socket.close()

class TelegramWebSocket(ConnectionTcpObfuscated):
    async def _connect(self, timeout=None, ssl=None):
        host = {1: "pluto", 2: "venus", 3: "aurora", 4: "vesta", 5: "flora"}[self._dc_id]
        socket = await connect(
            f"wss://{host}.web.telegram.org/apiws",
            origin="https://web.telegram.org",
            subprotocols=["binary"],
            open_timeout=12,
            close_timeout=3,
            max_size=4 * 1024 * 1024,
        )
        self._reader = self._writer = WebSocketStream(socket)
        self._codec = self.packet_codec(self)
        self._init_conn()
        await self._writer.drain()

async def run(options):
    pattern = re.compile(r"YinYue-([0-9]+(?:\.[0-9]+)+)\+([0-9]+)-ios-arm64-unsigned\.ipa")
    client = TelegramClient(
        StringSession(os.environ["TELEGRAM_SESSION"].strip()),
        int(os.environ["TELEGRAM_API_ID"]),
        os.environ["TELEGRAM_API_HASH"].strip(),
        connection=TelegramWebSocket,
        connection_retries=2,
        timeout=15,
    )
    async with asyncio.timeout(210):
        try:
            await client.connect()
            if not await client.is_user_authorized():
                raise RuntimeError("Telegram session is unauthorized")
            if options.message is None:
                messages = await client.get_messages(options.channel, limit=60)
                for message in messages:
                    match = pattern.fullmatch(message.file.name or "") if message.document else None
                    if match:
                        description = next((
                            item.raw_text for item in messages
                            if message.grouped_id and item.grouped_id == message.grouped_id
                            and item.raw_text
                        ), message.raw_text)
                        print(json.dumps({
                            "id": message.id,
                            "name": message.file.name,
                            "version": match[1],
                            "build": match[2],
                            "date": message.date.isoformat(),
                            "description": description or f"https://t.me/{options.channel}/{message.id}",
                            "size": message.document.size,
                        }))
                        return
                raise RuntimeError("No YinYue unsigned iOS IPA found in the latest 60 messages")

            message = await client.get_messages(options.channel, ids=options.message)
            match = pattern.fullmatch(message.file.name or "") if message and message.document else None
            if not match or message.file.name != options.name:
                raise RuntimeError("Telegram message no longer contains the selected IPA")
            path = Path(options.output)
            await client.download_file(
                message.document, file=str(path), file_size=message.document.size,
                part_size_kb=128,
            )
            if path.stat().st_size != message.document.size:
                raise RuntimeError("IPA size differs from the Telegram document")
            with ZipFile(path) as ipa:
                plists = [name for name in ipa.namelist()
                          if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)]
                if len(plists) != 1:
                    raise RuntimeError("IPA must contain one top-level application Info.plist")
                metadata = plistlib.loads(ipa.read(plists[0]))
            if (
                metadata.get("CFBundleIdentifier") != options.bundle_id
                or str(metadata.get("CFBundleShortVersionString")) != match[1]
                or str(metadata.get("CFBundleVersion")) != match[2]
            ):
                raise RuntimeError("IPA bundle identifier, version, or build does not match")
        finally:
            await client.disconnect()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("channel")
    parser.add_argument("--message", type=int)
    parser.add_argument("--name")
    parser.add_argument("--output")
    parser.add_argument("--bundle-id")
    options = parser.parse_args()
    if options.message is not None and not all((options.name, options.output, options.bundle_id)):
        parser.error("download requires --name, --output and --bundle-id")
    logging.getLogger("telethon").setLevel(logging.ERROR)
    try:
        asyncio.run(run(options))
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"Telegram request failed ({type(error).__name__})")
