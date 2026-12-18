"""Scanner backends.

Every backend exposes `async run(on_packet, on_status)` which runs until cancelled:
  on_packet(mac: str, rssi: int | None, payload: bytes)
      payload = Ruuvi manufacturer data after the 0x0499 company id.
  on_status(state: str, adapter: str, message: str)
      state is 'scanning' | 'no_adapter' | 'error'.
"""

from __future__ import annotations

from typing import Callable, Protocol

PacketCallback = Callable[[str, "int | None", bytes], None]
StatusCallback = Callable[[str, str, str], None]

RETRY_SECONDS = 30


class Scanner(Protocol):
    backend: str

    async def run(self, on_packet: PacketCallback, on_status: StatusCallback) -> None: ...


def get_scanner(name: str, hci_dev: int = 0) -> Scanner:
    name = (name or "hci").lower()
    if name == "hci":
        from .hci import HciScanner
        return HciScanner(hci_dev)
    if name == "bleak":
        from .bleak_scanner import BleakBackend
        return BleakBackend(hci_dev)
    if name == "mock":
        from .mock import MockScanner
        return MockScanner()
    raise ValueError(f"Unknown RUUVI_SCANNER {name!r} (expected hci, bleak or mock)")
