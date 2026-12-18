"""BlueZ (D-Bus) scanner via bleak. Optional: requires BlueZ on the host and the
system D-Bus socket mounted into the container. bleak is imported lazily so the
default HCI backend works without it.
"""

from __future__ import annotations

import asyncio
import logging

from . import RETRY_SECONDS, PacketCallback, StatusCallback

log = logging.getLogger(__name__)

RUUVI_COMPANY_ID = 0x0499


class BleakBackend:
    backend = "bleak"

    def __init__(self, hci_dev: int = 0) -> None:
        self.adapter = f"hci{hci_dev}"

    async def run(self, on_packet: PacketCallback, on_status: StatusCallback) -> None:
        try:
            from bleak import BleakScanner  # noqa: PLC0415 - lazy on purpose
        except ImportError as e:
            on_status("error", self.adapter, f"bleak is not installed: {e}")
            while True:
                await asyncio.sleep(3600)

        def callback(device, adv) -> None:  # noqa: ANN001
            data = adv.manufacturer_data.get(RUUVI_COMPANY_ID)
            if data:
                on_packet(device.address.upper(), adv.rssi, bytes(data))

        while True:
            scanner = None
            try:
                kwargs = {"detection_callback": callback, "adapter": self.adapter}
                try:
                    # Report every advertisement, not only changed ones.
                    scanner = BleakScanner(**kwargs, bluez={"filters": {"DuplicateData": True}})
                except TypeError:
                    scanner = BleakScanner(**kwargs)
                await scanner.start()
                on_status("scanning", self.adapter, "Scanning via BlueZ (bleak)")
                log.info("bleak scanner started on %s", self.adapter)
                while True:
                    await asyncio.sleep(3600)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - bleak raises many types
                msg = f"BlueZ scan failed on {self.adapter}: {e}. Is BlueZ running and D-Bus mounted? Retrying in {RETRY_SECONDS}s"
                log.error(msg)
                on_status("no_adapter" if "not found" in str(e).lower() else "error", self.adapter, msg)
                await asyncio.sleep(RETRY_SECONDS)
            finally:
                if scanner is not None:
                    try:
                        await asyncio.wait_for(scanner.stop(), 3)
                    except Exception:  # noqa: BLE001
                        pass
