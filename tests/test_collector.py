import asyncio
import errno

from ruuvi import db
from ruuvi.collector import Collector
from ruuvi.config import Config
from ruuvi.scanners import hci
from ruuvi.scanners.mock import encode_df5

MAC = "F0:0D:00:00:00:01"


def pkt(seq: int, temp: float = 21.0) -> bytes:
    return encode_df5(temp, 40.0, 1000.0, (0, 0, 1), 3.0, 4, 1, seq, MAC)


def test_collector_dedupe_allowlist_and_sampling(tmp_path):
    cfg = Config(db_path=str(tmp_path / "r.db"), sample_interval=60,
                 allowlist=frozenset({MAC}))
    col = Collector(cfg)
    db.init(cfg.db_path)
    col.conn = db.connect(cfg.db_path)
    col.on_packet(MAC.lower(), -50, pkt(1))
    col.on_packet(MAC, -50, pkt(1))          # duplicate seq -> ignored
    col.on_packet(MAC, -51, pkt(2, 22.0))    # new seq, but within sample interval
    col.on_packet("AA:AA:AA:AA:AA:AA", -40, pkt(3))  # not allowlisted
    col.on_packet(MAC, -50, b"\x04garbage")  # unsupported format
    assert col.packets_total == 2
    col.on_status("scanning", "hci0", "ok")
    col.flush()
    col.heartbeat()
    s = db.get_sensor(col.conn, MAC)
    assert s["temperature"] == 22.0 and s["rssi"] == -51 and s["measurement_seq"] == 2
    assert col.conn.execute("SELECT COUNT(*) FROM measurements").fetchone()[0] == 1
    assert db.get_status(col.conn)["packets_total"] == 2
    assert db.get_sensor(col.conn, "AA:AA:AA:AA:AA:AA") is None


def test_hci_no_adapter_retries_and_reports(monkeypatch):
    calls = []

    def fail_open(self):
        raise OSError(errno.ENODEV, "No such device")

    monkeypatch.setattr(hci.HciScanner, "_open", fail_open)
    monkeypatch.setattr(hci, "RETRY_SECONDS", 0.05)

    async def go():
        sc = hci.HciScanner(0)
        task = asyncio.create_task(sc.run(lambda *a: None, lambda *a: calls.append(a)))
        await asyncio.sleep(0.2)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(go())
    assert len(calls) >= 2
    state, adapter, msg = calls[0]
    assert state == "no_adapter" and adapter == "hci0" and "not found" in msg
