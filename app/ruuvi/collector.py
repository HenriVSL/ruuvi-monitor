"""Collector service: scan BLE, decode Ruuvi packets, store them in SQLite.

Run with `python -m ruuvi.collector`. Packets are handled in memory; a 1 s
flush task writes changed sensors and pending samples in one transaction so
SQLite sees a handful of small writes per second at most.
"""

from __future__ import annotations

import asyncio
import logging
import signal
import sqlite3
import time
from typing import Any

from . import __version__, db
from .config import Config, setup_logging
from .decoder import decode
from .scanners import get_scanner

log = logging.getLogger("ruuvi.collector")

SENSOR_UPDATE_MIN_INTERVAL = 2      # seconds between `sensors` row updates per tag
HEARTBEAT_INTERVAL = 5
MAINTENANCE_INTERVAL = 600


class Collector:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.conn: sqlite3.Connection | None = None
        self.packets_total = 0
        self.latest: dict[str, dict[str, Any]] = {}      # mac -> latest decoded values
        self.last_seq: dict[str, int] = {}
        self.dirty: dict[str, int] = {}                   # mac -> ts of latest unsaved packet
        self.last_sensor_write: dict[str, float] = {}
        self.last_stored: dict[str, int] = {}
        self.pending_samples: list[tuple[str, int, dict[str, Any]]] = []
        self.status = {"backend": cfg.scanner, "adapter": "", "state": "", "message": "Starting"}
        self.status_dirty = False
        self.ignored_macs: set[str] = set()

    # ----------------------------------------------------------- callbacks
    def on_packet(self, mac: str, rssi: int | None, payload: bytes) -> None:
        mac = mac.upper()
        if self.cfg.allowlist and mac not in self.cfg.allowlist:
            if mac not in self.ignored_macs:
                self.ignored_macs.add(mac)
                log.info("Ignoring Ruuvi tag %s (not in RUUVI_ALLOWLIST)", mac)
            return
        values = decode(payload)
        if values is None:
            return
        seq = values.get("measurement_seq")
        if seq is not None:
            if self.last_seq.get(mac) == seq:
                return  # same measurement re-broadcast
            self.last_seq[mac] = seq
        values["rssi"] = rssi
        values.pop("mac", None)  # the BLE address is authoritative
        now = int(time.time())
        self.packets_total += 1
        if mac not in self.latest:
            log.info("New Ruuvi tag %s (data format %s)", mac, _fmt(values.get("data_format")))
        self.latest[mac] = values
        self.dirty[mac] = now
        if now - self.last_stored.get(mac, 0) >= self.cfg.sample_interval:
            self.last_stored[mac] = now
            self.pending_samples.append((mac, now, values))

    def on_status(self, state: str, adapter: str, message: str) -> None:
        new = {"backend": self.cfg.scanner, "adapter": adapter, "state": state, "message": message}
        if new != self.status:
            self.status = new
            self.status_dirty = True

    # ----------------------------------------------------------- DB tasks
    def flush(self) -> None:
        assert self.conn is not None
        mono = time.monotonic()
        due = [m for m in self.dirty
               if mono - self.last_sensor_write.get(m, 0) >= SENSOR_UPDATE_MIN_INTERVAL]
        samples, self.pending_samples = self.pending_samples, []
        if not due and not samples:
            return
        with db.transaction(self.conn):
            for mac in due:
                db.upsert_sensor(self.conn, mac, self.dirty.pop(mac), self.latest[mac])
                self.last_sensor_write[mac] = mono
            for mac, ts, values in samples:
                db.insert_measurement(self.conn, mac, ts, values)

    def heartbeat(self) -> None:
        assert self.conn is not None
        if not self.status["state"]:
            return  # scanner hasn't reported yet
        db.set_status(self.conn, self.status["backend"], self.status["adapter"],
                      self.status["state"], self.status["message"], self.packets_total)
        self.status_dirty = False

    def maintenance(self) -> None:
        assert self.conn is not None
        t0 = time.monotonic()
        with db.transaction(self.conn):
            rolled = db.rollup(self.conn)
            deleted = db.apply_retention(self.conn, self.cfg.retention_days)
        self.conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
        log.info("Maintenance: %d hourly rows updated, %d old raw rows deleted (%.2fs)",
                 rolled, deleted, time.monotonic() - t0)

    async def _periodic(self, interval: float, fn, name: str) -> None:  # noqa: ANN001
        while True:
            try:
                fn()
            except sqlite3.Error as e:
                log.error("%s failed: %s", name, e)
            await asyncio.sleep(interval)

    async def _status_loop(self) -> None:
        # Heartbeat every 5 s, but publish state changes within 1 s.
        last = 0.0
        while True:
            now = time.monotonic()
            if self.status_dirty or now - last >= HEARTBEAT_INTERVAL:
                try:
                    self.heartbeat()
                    last = now
                except sqlite3.Error as e:
                    log.error("Heartbeat failed: %s", e)
            await asyncio.sleep(1)

    # ----------------------------------------------------------- main
    async def run(self) -> None:
        cfg = self.cfg
        db.init(cfg.db_path)
        db.fix_ownership(cfg.db_path, cfg.data_uid)
        self.conn = db.connect(cfg.db_path)
        db.fix_ownership(cfg.db_path, cfg.data_uid)  # -wal/-shm now exist
        self.last_stored = db.last_measurement_times(self.conn)

        scanner = get_scanner(cfg.scanner, cfg.hci_dev)
        log.info("Ruuvi collector %s starting: backend=%s db=%s sample_interval=%ss retention=%sd%s",
                 __version__, cfg.scanner, cfg.db_path, cfg.sample_interval, cfg.retention_days,
                 f" allowlist={sorted(cfg.allowlist)}" if cfg.allowlist else "")

        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop.set)

        tasks = [
            asyncio.create_task(scanner.run(self.on_packet, self.on_status), name="scanner"),
            asyncio.create_task(self._periodic(1, self.flush, "flush"), name="flush"),
            asyncio.create_task(self._status_loop(), name="status"),
            asyncio.create_task(self._periodic(MAINTENANCE_INTERVAL, self.maintenance, "maintenance"),
                                name="maintenance"),
        ]
        stopper = asyncio.create_task(stop.wait())
        done, _ = await asyncio.wait([stopper, *tasks], return_when=asyncio.FIRST_COMPLETED)
        for t in done:
            if t is not stopper and t.exception():
                log.error("Task %s died: %r", t.get_name(), t.exception())
        log.info("Shutting down")
        for t in [stopper, *tasks]:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)  # scanner disables scan in finally
        try:
            self.last_sensor_write.clear()  # write every pending sensor update now
            self.flush()
        except sqlite3.Error as e:
            log.error("Final flush failed: %s", e)
        self.conn.close()
        log.info("Collector stopped")


def _fmt(f: Any) -> str:
    return "E1" if f == 0xE1 else str(f)


def main() -> None:
    cfg = Config.from_env()
    setup_logging(cfg.log_level)
    try:
        asyncio.run(Collector(cfg).run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
