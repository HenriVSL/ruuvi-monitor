"""Raw HCI socket BLE scanner (Linux, stdlib only, no BlueZ daemon needed).

Talks to the kernel's HCI layer directly: opens a raw `AF_BLUETOOTH/BTPROTO_HCI`
socket on hciN, brings the adapter up, configures a passive LE scan with
duplicate filtering off and parses LE Advertising Report events.

Needs CAP_NET_RAW (raw socket + sending HCI commands) and CAP_NET_ADMIN
(bringing the device up). Bluetooth sockets only work in the host's network
namespace, so the container must use `network_mode: host`.

Legacy vs extended scanning: a controller that has seen any "extended"
advertising/scanning command rejects legacy ones (status 0x0C, Command
Disallowed) until it is reset, and vice versa. We use legacy scanning by
default (works on every BT 4.x/5.x adapter) and switch to extended scanning
automatically if the legacy command is disallowed, or when
RUUVI_HCI_EXTENDED=1 (needed to receive Ruuvi Air "E1" BT5-only packets;
Ruuvi Air also sends format 6 over legacy advertising).
"""

from __future__ import annotations

import asyncio
import ctypes
import errno
import fcntl
import logging
import os
import socket
import struct
import time

from ..decoder import extract_ruuvi_payload
from . import RETRY_SECONDS, PacketCallback, StatusCallback

log = logging.getLogger(__name__)

AF_BLUETOOTH = getattr(socket, "AF_BLUETOOTH", 31)
BTPROTO_HCI = getattr(socket, "BTPROTO_HCI", 1)
SOL_HCI = 0
HCI_FILTER = 2
HCIDEVUP = 0x400448C9
HCI_CHANNEL_RAW = 0

HCI_COMMAND_PKT = 0x01
HCI_EVENT_PKT = 0x04
EVT_CMD_COMPLETE = 0x0E
EVT_CMD_STATUS = 0x0F
EVT_LE_META = 0x3E
LE_ADV_REPORT = 0x02
LE_EXT_ADV_REPORT = 0x0D


def _opcode(ogf: int, ocf: int) -> int:
    return (ogf << 10) | ocf


OP_READ_BD_ADDR = _opcode(0x04, 0x0009)
OP_LE_SET_EVENT_MASK = _opcode(0x08, 0x0001)
OP_LE_SET_SCAN_PARAMS = _opcode(0x08, 0x000B)
OP_LE_SET_SCAN_ENABLE = _opcode(0x08, 0x000C)
OP_LE_SET_EXT_SCAN_PARAMS = _opcode(0x08, 0x0041)
OP_LE_SET_EXT_SCAN_ENABLE = _opcode(0x08, 0x0042)

HCI_STATUS = {
    0x01: "Unknown HCI Command",
    0x0C: "Command Disallowed",
    0x11: "Unsupported Feature or Parameter Value",
    0x12: "Invalid HCI Command Parameters",
    0x1F: "Unspecified Error",
}

SCAN_INTERVAL = 0x0010  # 10 ms (units of 0.625 ms)
SCAN_WINDOW = 0x0010    # window == interval -> listen continuously
WATCHDOG_SECONDS = 300  # re-initialise if no advertisement at all for this long
CMD_TIMEOUT = 2.0


class HciError(Exception):
    def __init__(self, message: str, state: str = "error"):
        super().__init__(message)
        self.state = state


def _status_text(status: int) -> str:
    return f"0x{status:02X} {HCI_STATUS.get(status, 'error')}"


def _bind(sock: socket.socket, dev: int) -> None:
    """Bind to hciN. Uses ctypes if this Python was built without Bluetooth support."""
    try:
        sock.bind((dev,))
        return
    except OSError as e:
        if e.errno is not None:
            raise
    except TypeError:
        pass

    class SockaddrHci(ctypes.Structure):
        _fields_ = [("family", ctypes.c_ushort), ("dev", ctypes.c_ushort), ("channel", ctypes.c_ushort)]

    libc = ctypes.CDLL(None, use_errno=True)
    addr = SockaddrHci(AF_BLUETOOTH, dev, HCI_CHANNEL_RAW)
    if libc.bind(sock.fileno(), ctypes.byref(addr), ctypes.sizeof(addr)) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def _describe_oserror(e: OSError, adapter: str) -> tuple[str, str]:
    """Map an OSError to (state, helpful message)."""
    code = e.errno
    if code == errno.EAFNOSUPPORT:
        return "no_adapter", (
            "Kernel Bluetooth sockets unavailable (EAFNOSUPPORT). Load the host modules "
            "(`modprobe bluetooth btusb`) and run the collector with network_mode: host."
        )
    if code in (errno.ENODEV, errno.ENXIO):
        return "no_adapter", (
            f"Bluetooth adapter {adapter} not found. Plug in a USB Bluetooth adapter "
            f"(check `ls /sys/class/bluetooth` on the host) or set RUUVI_HCI_DEV."
        )
    if code in (errno.EPERM, errno.EACCES):
        return "error", (
            f"Permission denied on {adapter}: the collector needs the NET_ADMIN and NET_RAW "
            f"capabilities (cap_add) and network_mode: host."
        )
    if code == getattr(errno, "ERFKILL", 132):
        return "error", f"{adapter} is blocked by rfkill. Run `rfkill unblock bluetooth` on the host."
    if code == errno.EBUSY:
        return "error", f"{adapter} is busy (is BlueZ/bluetoothd using it on the host?)."
    if code in (errno.ENETDOWN, errno.EBADFD):
        return "no_adapter", f"{adapter} went down or was unplugged."
    return "error", f"{adapter}: {e.strerror or e}"


def parse_le_meta(params: bytes) -> list[tuple[str, int | None, bytes]]:
    """Parse an LE Meta event; return (mac, rssi, ad_data) for each advertising report."""
    out: list[tuple[str, int | None, bytes]] = []
    if not params:
        return out
    sub = params[0]
    try:
        if sub == LE_ADV_REPORT:
            num = params[1]
            i = 2
            for _ in range(num):
                # event_type(1) addr_type(1) addr(6) len(1) data(len) rssi(1)
                addr = params[i + 2:i + 8]
                dlen = params[i + 8]
                data = params[i + 9:i + 9 + dlen]
                rssi = struct.unpack_from("b", params, i + 9 + dlen)[0]
                i += 10 + dlen
                out.append((_addr(addr), None if rssi == 127 else rssi, bytes(data)))
        elif sub == LE_EXT_ADV_REPORT:
            num = params[1]
            i = 2
            for _ in range(num):
                # event_type(2) addr_type(1) addr(6) prim_phy(1) sec_phy(1) sid(1)
                # tx_power(1) rssi(1) periodic_interval(2) direct_addr_type(1)
                # direct_addr(6) data_len(1) data(len)
                ev_type = params[i] | (params[i + 1] << 8)
                addr = params[i + 3:i + 9]
                rssi = struct.unpack_from("b", params, i + 13)[0]
                dlen = params[i + 23]
                data = params[i + 24:i + 24 + dlen]
                i += 24 + dlen
                if (ev_type >> 5) & 0x03:  # incomplete / truncated fragment: skip
                    continue
                out.append((_addr(addr), None if rssi == 127 else rssi, bytes(data)))
    except (IndexError, struct.error):
        pass  # malformed event; keep what we parsed
    return out


def _addr(raw: bytes) -> str:
    return ":".join(f"{b:02X}" for b in reversed(raw))


class HciScanner:
    backend = "hci"

    def __init__(self, dev: int = 0, extended: bool | None = None) -> None:
        self.dev = dev
        self.adapter = f"hci{dev}"
        if extended is None:
            extended = os.environ.get("RUUVI_HCI_EXTENDED", "").strip().lower() in {"1", "true", "yes", "on"}
        self.prefer_extended = extended
        self.sock: socket.socket | None = None
        self.extended_active = False
        self._last_msg = ("", 0.0)

    # ------------------------------------------------------------------ #
    async def run(self, on_packet: PacketCallback, on_status: StatusCallback) -> None:
        while True:
            delay = RETRY_SECONDS
            try:
                await self._session(on_packet, on_status)
                delay = 1  # watchdog restart
            except asyncio.CancelledError:
                raise
            except HciError as e:
                self._report(on_status, e.state, str(e) + f" Retrying in {RETRY_SECONDS}s.")
            except OSError as e:
                state, msg = _describe_oserror(e, self.adapter)
                self._report(on_status, state, msg + f" Retrying in {RETRY_SECONDS}s.")
            except Exception as e:  # noqa: BLE001 - never crash-loop the collector
                log.exception("Unexpected HCI scanner error")
                self._report(on_status, "error", f"Unexpected error: {e}. Retrying in {RETRY_SECONDS}s.")
            finally:
                self._close()
            await asyncio.sleep(delay)

    def _report(self, on_status: StatusCallback, state: str, msg: str) -> None:
        # Log repeated identical errors only every 10 minutes to keep logs readable.
        last, when = self._last_msg
        now = time.monotonic()
        if msg != last or now - when > 600:
            log.error(msg)
            self._last_msg = (msg, now)
        on_status(state, self.adapter, msg)

    # ------------------------------------------------------------------ #
    def _open(self) -> socket.socket:
        sock = socket.socket(AF_BLUETOOTH, socket.SOCK_RAW | socket.SOCK_CLOEXEC, BTPROTO_HCI)
        try:
            try:
                fcntl.ioctl(sock.fileno(), HCIDEVUP, self.dev)
                log.info("Brought %s up", self.adapter)
            except OSError as e:
                if e.errno != errno.EALREADY:
                    raise
            _bind(sock, self.dev)
            # Filter: HCI event packets; Command Complete/Status + LE Meta events.
            type_mask = 1 << HCI_EVENT_PKT
            ev0 = (1 << EVT_CMD_COMPLETE) | (1 << EVT_CMD_STATUS)
            ev1 = 1 << (EVT_LE_META - 32)
            # struct hci_ufilter is 16 bytes incl. 2 bytes tail padding; newer kernels
            # (copy_safe_from_sockptr, ~6.x) reject the unpadded 14-byte form with EINVAL.
            sock.setsockopt(SOL_HCI, HCI_FILTER, struct.pack("<IIIH2x", type_mask, ev0, ev1, 0))
            sock.setblocking(False)
        except BaseException:
            sock.close()
            raise
        return sock

    def _close(self) -> None:
        sock, self.sock = self.sock, None
        if sock is None:
            return
        try:
            # Best effort: stop scanning so the adapter isn't left busy.
            if self.extended_active:
                pkt = struct.pack("<BHB", HCI_COMMAND_PKT, OP_LE_SET_EXT_SCAN_ENABLE, 6) + b"\x00" * 6
            else:
                pkt = struct.pack("<BHB", HCI_COMMAND_PKT, OP_LE_SET_SCAN_ENABLE, 2) + b"\x00\x00"
            sock.send(pkt)
            log.info("Scan disabled on %s", self.adapter)
        except OSError:
            pass
        finally:
            sock.close()

    async def _cmd(self, opcode: int, params: bytes = b"") -> bytes:
        """Send an HCI command, return its return parameters (first byte = status)."""
        assert self.sock is not None
        loop = asyncio.get_running_loop()
        pkt = struct.pack("<BHB", HCI_COMMAND_PKT, opcode, len(params)) + params
        await loop.sock_sendall(self.sock, pkt)
        deadline = loop.time() + CMD_TIMEOUT
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise HciError(f"{self.adapter}: timeout waiting for HCI command 0x{opcode:04X}.")
            try:
                data = await asyncio.wait_for(loop.sock_recv(self.sock, 1024), remaining)
            except TimeoutError:
                continue
            if len(data) < 3 or data[0] != HCI_EVENT_PKT:
                continue
            evt, p = data[1], data[3:3 + data[2]]
            if evt == EVT_CMD_COMPLETE and len(p) >= 3 and (p[1] | p[2] << 8) == opcode:
                return bytes(p[3:]) or b"\x00"
            if evt == EVT_CMD_STATUS and len(p) >= 4 and (p[2] | p[3] << 8) == opcode and p[0] != 0:
                return bytes([p[0]])

    async def _setup_legacy(self) -> int:
        # Disable first; the status is ignored (0x0C here just means "already off",
        # extended-mode controllers are detected by the set-params result below).
        await self._cmd(OP_LE_SET_SCAN_ENABLE, b"\x00\x00")
        params = struct.pack("<BHHBB", 0x00, SCAN_INTERVAL, SCAN_WINDOW, 0x00, 0x00)
        st = (await self._cmd(OP_LE_SET_SCAN_PARAMS, params))[0]
        if st:
            return st
        return (await self._cmd(OP_LE_SET_SCAN_ENABLE, b"\x01\x00"))[0]  # enable, no dup filter

    async def _setup_extended(self) -> int:
        await self._cmd(OP_LE_SET_EXT_SCAN_ENABLE, struct.pack("<BBHH", 0, 0, 0, 0))
        # LE event mask: defaults (bits 0-4) + Extended Advertising Report (bit 12).
        await self._cmd(OP_LE_SET_EVENT_MASK, struct.pack("<Q", 0x1F | (1 << 12)))
        params = struct.pack("<BBB", 0x00, 0x00, 0x01) + struct.pack("<BHH", 0x00, SCAN_INTERVAL, SCAN_WINDOW)
        st = (await self._cmd(OP_LE_SET_EXT_SCAN_PARAMS, params))[0]
        if st:
            return st
        return (await self._cmd(OP_LE_SET_EXT_SCAN_ENABLE, struct.pack("<BBHH", 1, 0, 0, 0)))[0]

    async def _session(self, on_packet: PacketCallback, on_status: StatusCallback) -> None:
        self.sock = self._open()
        self.extended_active = False

        addr = ""
        ret = await self._cmd(OP_READ_BD_ADDR)
        if ret[0] == 0 and len(ret) >= 7:
            addr = _addr(ret[1:7])
        label = f"{self.adapter} ({addr})" if addr else self.adapter

        if self.prefer_extended:
            st = await self._setup_extended()
            if st:
                log.warning("Extended LE scan failed on %s (%s); trying legacy scan", label, _status_text(st))
                st = await self._setup_legacy()
            else:
                self.extended_active = True
        else:
            st = await self._setup_legacy()
            if st == 0x0C:
                log.warning("Legacy LE scan disallowed on %s (controller in extended mode); "
                            "switching to extended scanning", label)
                st = await self._setup_extended()
                self.extended_active = st == 0
        if st:
            raise HciError(f"Could not start LE scan on {label}: HCI status {_status_text(st)}.")

        mode = "extended" if self.extended_active else "legacy"
        log.info("Passive LE scan running on %s (%s)", label, mode)
        on_status("scanning", label, f"Scanning on {label} ({mode} passive scan)")

        loop = asyncio.get_running_loop()
        last_heartbeat = 0.0
        while True:
            try:
                data = await asyncio.wait_for(loop.sock_recv(self.sock, 1024), WATCHDOG_SECONDS)
            except TimeoutError:
                log.warning("No advertisements for %ds on %s; re-initialising scan", WATCHDOG_SECONDS, label)
                return
            if len(data) < 4 or data[0] != HCI_EVENT_PKT or data[1] != EVT_LE_META:
                continue
            for mac, rssi, ad in parse_le_meta(data[3:3 + data[2]]):
                payload = extract_ruuvi_payload(ad)
                if payload:
                    on_packet(mac, rssi, payload)
            now = loop.time()
            if now - last_heartbeat > 5:
                last_heartbeat = now
                on_status("scanning", label, f"Scanning on {label} ({mode} passive scan)")
