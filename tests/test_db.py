from ruuvi import db


def _vals(t, h=50.0):
    return {"temperature": t, "humidity": h, "pressure": 1000.0, "battery": 3.0, "rssi": -70}


def test_init_idempotent(tmp_path):
    p = str(tmp_path / "sub" / "r.db")
    db.init(p)
    db.init(p)
    with db.connection(p) as c:
        assert c.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert c.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


def test_rollup_and_retention(tmp_path):
    p = str(tmp_path / "r.db")
    db.init(p)
    base = 1_700_000_000 // 3600 * 3600
    with db.connection(p) as c:
        for i in range(180):  # 3 hours of minute samples
            db.insert_measurement(c, "AA:BB:CC:DD:EE:FF", base + i * 60, _vals(20 + (i % 60) / 10))
        n = db.rollup(c, now=base + 3 * 3600 + 5)
        assert n == 3
        rows = c.execute("SELECT * FROM hourly ORDER BY ts").fetchall()
        assert [r["ts"] for r in rows] == [base, base + 3600, base + 7200]
        assert rows[0]["n"] == 60
        assert rows[0]["temperature_min"] == 20.0
        assert rows[0]["temperature_max"] == 25.9
        assert abs(rows[0]["temperature_avg"] - 22.95) < 1e-9
        # Partial current hour is not rolled up.
        db.insert_measurement(c, "AA:BB:CC:DD:EE:FF", base + 3 * 3600 + 1, _vals(1))
        db.rollup(c, now=base + 3 * 3600 + 100)
        assert c.execute("SELECT COUNT(*) FROM hourly").fetchone()[0] == 3
        # Retention: delete raw rows older than 1 day, but never un-rolled-up rows.
        deleted = db.apply_retention(c, 1, now=base + 86400 + 3600)
        assert deleted == 60
        assert c.execute("SELECT COUNT(*) FROM measurements").fetchone()[0] == 121
        assert c.execute("SELECT COUNT(*) FROM hourly").fetchone()[0] == 3


def test_query_hourly_includes_unrolled_tail(tmp_path):
    p = str(tmp_path / "r.db")
    db.init(p)
    base = 1_700_000_000 // 3600 * 3600
    mac = "AA:BB:CC:DD:EE:FF"
    with db.connection(p) as c:
        for i in range(120):
            db.insert_measurement(c, mac, base + i * 60, _vals(10 + i // 60))
        db.rollup(c, now=base + 3600 + 10)  # only first hour rolled
        rows = db.query_hourly(c, mac, base, base + 7200, ["temperature", "battery"])
        assert [r["ts"] for r in rows] == [base, base + 3600]
        assert rows[1]["temperature"] == 11
        assert rows[1]["temperature_min"] == 11
        assert "battery_min" not in rows[1]
        merged = db.query_hourly(c, mac, base, base + 7200, ["temperature"], bucket=7200)
        assert len(merged) == 1 and merged[0]["temperature_min"] == 10 and merged[0]["temperature_max"] == 11


def test_sensor_upsert_keeps_user_fields(tmp_path):
    p = str(tmp_path / "r.db")
    db.init(p)
    mac = "AA:BB:CC:DD:EE:FF"
    with db.connection(p) as c:
        db.upsert_sensor(c, mac, 100, {"temperature": 1.0, "data_format": 5})
        db.update_sensor(c, mac, {"name": "Sauna", "color": "#ff0000"})
        db.upsert_sensor(c, mac, 200, {"temperature": 2.0, "data_format": 5})
        s = db.get_sensor(c, mac)
        assert (s["name"], s["color"], s["first_seen"], s["last_seen"], s["temperature"]) == \
            ("Sauna", "#ff0000", 100, 200, 2.0)
        assert db.delete_sensor(c, mac)
        assert db.get_sensor(c, mac) is None
