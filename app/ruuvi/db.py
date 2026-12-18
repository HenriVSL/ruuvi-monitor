"""SQLite storage shared by the collector (writer) and the web service (reader/editor).

Both processes open the same file in WAL mode. Every helper takes an open
connection so callers decide the lifetime (collector: one long-lived connection,
web: one short-lived connection per request).
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

log = logging.getLogger(__name__)

SCHEMA_VERSION = 1

SCHEMA = """
CREATE TABLE IF NOT EXISTS sensors (
  mac TEXT PRIMARY KEY,
  name TEXT,
  color TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  data_format INTEGER,
  temperature REAL, humidity REAL, pressure REAL,
  accel_x REAL, accel_y REAL, accel_z REAL,
  battery REAL,
  tx_power INTEGER, movement_counter INTEGER, measurement_seq INTEGER,
  rssi INTEGER,
  pm25 REAL, co2 REAL, voc REAL, nox REAL, luminosity REAL
);
CREATE TABLE IF NOT EXISTS measurements (
  mac TEXT NOT NULL, ts INTEGER NOT NULL,
  temperature REAL, humidity REAL, pressure REAL, battery REAL, rssi INTEGER,
  movement_counter INTEGER, accel_x REAL, accel_y REAL, accel_z REAL,
  pm25 REAL, co2 REAL, voc REAL, nox REAL, luminosity REAL,
  PRIMARY KEY (mac, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hourly (
  mac TEXT NOT NULL, ts INTEGER NOT NULL,
  n INTEGER NOT NULL,
  temperature_avg REAL, temperature_min REAL, temperature_max REAL,
  humidity_avg REAL, humidity_min REAL, humidity_max REAL,
  pressure_avg REAL, pressure_min REAL, pressure_max REAL,
  battery_avg REAL, rssi_avg REAL,
  co2_avg REAL, pm25_avg REAL, voc_avg REAL, nox_avg REAL, luminosity_avg REAL,
  PRIMARY KEY (mac, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS collector_status (id INTEGER PRIMARY KEY CHECK (id=1),
  backend TEXT, adapter TEXT, state TEXT,
  message TEXT, updated INTEGER, packets_total INTEGER);
"""

SENSOR_COLUMNS = (
    "mac", "name", "color", "hidden", "sort_order", "first_seen", "last_seen", "data_format",
    "temperature", "humidity", "pressure", "accel_x", "accel_y", "accel_z", "battery",
    "tx_power", "movement_counter", "measurement_seq", "rssi",
    "pm25", "co2", "voc", "nox", "luminosity",
)
# Latest-value columns the collector writes into `sensors`.
SENSOR_VALUE_COLUMNS = SENSOR_COLUMNS[7:]

MEASUREMENT_COLUMNS = (
    "temperature", "humidity", "pressure", "battery", "rssi",
    "movement_counter", "accel_x", "accel_y", "accel_z",
    "pm25", "co2", "voc", "nox", "luminosity",
)
# Hourly columns: field -> (avg, min, max) column names (min/max may be None).
HOURLY_FIELDS: dict[str, tuple[str, str | None, str | None]] = {
    "temperature": ("temperature_avg", "temperature_min", "temperature_max"),
    "humidity": ("humidity_avg", "humidity_min", "humidity_max"),
    "pressure": ("pressure_avg", "pressure_min", "pressure_max"),
    "battery": ("battery_avg", None, None),
    "rssi": ("rssi_avg", None, None),
    "co2": ("co2_avg", None, None),
    "pm25": ("pm25_avg", None, None),
    "voc": ("voc_avg", None, None),
    "nox": ("nox_avg", None, None),
    "luminosity": ("luminosity_avg", None, None),
}


# --------------------------------------------------------------------------- #
# Connection / schema
# --------------------------------------------------------------------------- #
def connect(path: str, timeout: float = 5.0) -> sqlite3.Connection:
    conn = sqlite3.connect(path, timeout=timeout, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


@contextmanager
def connection(path: str) -> Iterator[sqlite3.Connection]:
    conn = connect(path)
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")


def init(path: str) -> None:
    """Create the database / run migrations. Idempotent; safe from both services."""
    parent = Path(path).parent
    if not parent.exists():
        parent.mkdir(parents=True, exist_ok=True)
    with connection(path) as conn:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        if version < 1:
            with transaction(conn):
                for stmt in SCHEMA.split(";"):
                    if stmt.strip():
                        conn.execute(stmt)
                conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            log.info("Database initialised at %s (schema v%d)", path, SCHEMA_VERSION)
        # Future migrations: `if version < 2: ...`


def fix_ownership(path: str, uid: int, gid: int | None = None) -> None:
    """When running as root, hand the DB (+ WAL/SHM, directory) to the web service's uid.

    SQLite itself gives -wal/-shm files the owner of the main DB file when run as
    root, so owning the main file and the directory is enough for the unprivileged
    web container to open the database read-write.
    """
    if os.geteuid() != 0:
        return
    gid = uid if gid is None else gid
    targets = [str(Path(path).parent), path, path + "-wal", path + "-shm"]
    for t in targets:
        try:
            st = os.stat(t)
        except FileNotFoundError:
            continue
        if st.st_uid != uid or st.st_gid != gid:
            try:
                os.chown(t, uid, gid)
            except OSError as e:
                log.warning("Could not chown %s to %d:%d: %s", t, uid, gid, e)


# --------------------------------------------------------------------------- #
# Collector side
# --------------------------------------------------------------------------- #
def upsert_sensor(conn: sqlite3.Connection, mac: str, ts: int, values: dict[str, Any]) -> None:
    cols = SENSOR_VALUE_COLUMNS
    params = [mac, ts, ts] + [values.get(c) for c in cols]
    placeholders = ",".join("?" for _ in cols)
    updates = ",".join(f"{c}=excluded.{c}" for c in cols)
    conn.execute(
        f"INSERT INTO sensors (mac, first_seen, last_seen, {','.join(cols)}) "
        f"VALUES (?,?,?,{placeholders}) "
        f"ON CONFLICT(mac) DO UPDATE SET last_seen=excluded.last_seen, {updates}",
        params,
    )


def insert_measurement(conn: sqlite3.Connection, mac: str, ts: int, values: dict[str, Any]) -> None:
    cols = MEASUREMENT_COLUMNS
    conn.execute(
        f"INSERT OR REPLACE INTO measurements (mac, ts, {','.join(cols)}) "
        f"VALUES (?,?,{','.join('?' for _ in cols)})",
        [mac, ts] + [values.get(c) for c in cols],
    )


def last_measurement_times(conn: sqlite3.Connection) -> dict[str, int]:
    rows = conn.execute("SELECT mac, MAX(ts) AS ts FROM measurements GROUP BY mac").fetchall()
    return {r["mac"]: r["ts"] for r in rows}


def _hourly_select_sql() -> str:
    parts = ["mac", "(ts/3600)*3600 AS h", "COUNT(*)"]
    for field, (avg_c, min_c, max_c) in HOURLY_FIELDS.items():
        parts.append(f"AVG({field})")
        if min_c:
            parts.append(f"MIN({field})")
            parts.append(f"MAX({field})")
    return ", ".join(parts)


def _hourly_insert_columns() -> str:
    cols = ["mac", "ts", "n"]
    for avg_c, min_c, max_c in HOURLY_FIELDS.values():
        cols.append(avg_c)
        if min_c:
            cols += [min_c, max_c]
    return ", ".join(cols)


def rollup(conn: sqlite3.Connection, now: int | None = None) -> int:
    """Compute hourly rollups for completed hours that are not rolled up yet.

    Starts one hour before the newest existing rollup (re-doing it is cheap and
    catches late rows), or from the oldest raw row on first run.
    Returns the number of hourly rows written.
    """
    now = int(time.time()) if now is None else now
    current_hour = (now // 3600) * 3600
    last = conn.execute("SELECT MAX(ts) FROM hourly").fetchone()[0]
    start = (last - 3600) if last is not None else 0
    cur = conn.execute(
        f"INSERT OR REPLACE INTO hourly ({_hourly_insert_columns()}) "
        f"SELECT {_hourly_select_sql()} FROM measurements "
        f"WHERE ts >= ? AND ts < ? GROUP BY mac, h",
        (start, current_hour),
    )
    return cur.rowcount


def apply_retention(conn: sqlite3.Connection, retention_days: int, now: int | None = None) -> int:
    now = int(time.time()) if now is None else now
    cutoff = now - retention_days * 86400
    # Never delete raw rows that haven't been rolled up yet.
    last = conn.execute("SELECT MAX(ts) FROM hourly").fetchone()[0]
    if last is None:
        return 0
    cutoff = min(cutoff, last)
    return conn.execute("DELETE FROM measurements WHERE ts < ?", (cutoff,)).rowcount


def set_status(conn: sqlite3.Connection, backend: str, adapter: str, state: str,
               message: str, packets_total: int, now: int | None = None) -> None:
    now = int(time.time()) if now is None else now
    conn.execute(
        "INSERT INTO collector_status (id, backend, adapter, state, message, updated, packets_total) "
        "VALUES (1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET backend=excluded.backend, "
        "adapter=excluded.adapter, state=excluded.state, message=excluded.message, "
        "updated=excluded.updated, packets_total=excluded.packets_total",
        (backend, adapter, state, message, now, packets_total),
    )


# --------------------------------------------------------------------------- #
# Web side
# --------------------------------------------------------------------------- #
def get_status(conn: sqlite3.Connection) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT backend, adapter, state, message, updated, packets_total FROM collector_status WHERE id=1"
    ).fetchone()
    return dict(row) if row else None


def list_sensors(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        f"SELECT {','.join(SENSOR_COLUMNS)} FROM sensors "
        "ORDER BY sort_order, name IS NULL, name COLLATE NOCASE, mac"
    ).fetchall()
    return [dict(r) for r in rows]


def get_sensor(conn: sqlite3.Connection, mac: str) -> dict[str, Any] | None:
    row = conn.execute(f"SELECT {','.join(SENSOR_COLUMNS)} FROM sensors WHERE mac=?", (mac,)).fetchone()
    return dict(row) if row else None


def update_sensor(conn: sqlite3.Connection, mac: str, changes: dict[str, Any]) -> bool:
    allowed = {"name", "color", "hidden", "sort_order"}
    sets = {k: v for k, v in changes.items() if k in allowed}
    if not sets:
        return get_sensor(conn, mac) is not None
    cur = conn.execute(
        f"UPDATE sensors SET {','.join(f'{k}=?' for k in sets)} WHERE mac=?",
        [*sets.values(), mac],
    )
    return cur.rowcount > 0


def delete_sensor(conn: sqlite3.Connection, mac: str) -> bool:
    with transaction(conn):
        n = conn.execute("DELETE FROM sensors WHERE mac=?", (mac,)).rowcount
        conn.execute("DELETE FROM measurements WHERE mac=?", (mac,))
        conn.execute("DELETE FROM hourly WHERE mac=?", (mac,))
    return n > 0


def get_setting(conn: sqlite3.Connection, key: str) -> Any:
    row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    if not row:
        return None
    try:
        return json.loads(row["value"])
    except (TypeError, ValueError):
        return None


def put_setting(conn: sqlite3.Connection, key: str, value: Any) -> None:
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, json.dumps(value, separators=(",", ":"))),
    )


def count_raw(conn: sqlite3.Connection, mac: str, t0: int, t1: int) -> int:
    return conn.execute(
        "SELECT COUNT(*) FROM measurements WHERE mac=? AND ts>=? AND ts<=?", (mac, t0, t1)
    ).fetchone()[0]


def query_raw(conn: sqlite3.Connection, mac: str, t0: int, t1: int, fields: list[str],
              bucket: int = 0) -> list[sqlite3.Row]:
    """Raw rows, or bucket-averaged rows (ts = bucket start) when bucket > 0.

    `fields` must already be validated against MEASUREMENT_COLUMNS.
    """
    if bucket and bucket > 1:
        cols = ", ".join(f"AVG({f}) AS {f}" for f in fields)
        return conn.execute(
            f"SELECT (ts/{bucket})*{bucket} AS ts, {cols} FROM measurements "
            f"WHERE mac=? AND ts>=? AND ts<=? GROUP BY 1 ORDER BY 1",
            (mac, t0, t1),
        ).fetchall()
    cols = ", ".join(fields)
    return conn.execute(
        f"SELECT ts, {cols} FROM measurements WHERE mac=? AND ts>=? AND ts<=? ORDER BY ts",
        (mac, t0, t1),
    ).fetchall()


def query_hourly(conn: sqlite3.Connection, mac: str, t0: int, t1: int, fields: list[str],
                 bucket: int = 3600) -> list[dict[str, Any]]:
    """Hourly rows (ts = hour start) for `fields` (validated against HOURLY_FIELDS).

    Each row has `<field>` (avg) and, where available, `<field>_min` / `<field>_max`.
    Hours newer than the last stored rollup (e.g. the current hour) are aggregated
    on the fly from raw measurements so charts reach "now". If bucket > 3600 the
    hours are merged further (avg of avgs, min of mins, max of maxes).
    """
    h0 = (t0 // 3600) * 3600
    sel_hourly, sel_raw = ["ts"], ["(ts/3600)*3600 AS ts"]
    for f in fields:
        avg_c, min_c, max_c = HOURLY_FIELDS[f]
        sel_hourly.append(f"{avg_c} AS {f}")
        sel_raw.append(f"AVG({f}) AS {f}")
        if min_c:
            sel_hourly += [f"{min_c} AS {f}_min", f"{max_c} AS {f}_max"]
            sel_raw += [f"MIN({f}) AS {f}_min", f"MAX({f}) AS {f}_max"]
    last = conn.execute("SELECT MAX(ts) FROM hourly WHERE mac=?", (mac,)).fetchone()[0]
    raw_from = max(h0, (last + 3600) if last is not None else h0)
    inner = (
        f"SELECT {', '.join(sel_hourly)} FROM hourly WHERE mac=? AND ts>=? AND ts<=? "
        f"UNION ALL "
        f"SELECT {', '.join(sel_raw)} FROM measurements WHERE mac=? AND ts>=? AND ts<=? GROUP BY 1"
    )
    params: tuple = (mac, h0, t1, mac, raw_from, t1)
    if bucket > 3600:
        outer = [f"(ts/{bucket})*{bucket} AS ts"]
        for f in fields:
            outer.append(f"AVG({f}) AS {f}")
            if HOURLY_FIELDS[f][1]:
                outer += [f"MIN({f}_min) AS {f}_min", f"MAX({f}_max) AS {f}_max"]
        sql = f"SELECT {', '.join(outer)} FROM ({inner}) GROUP BY 1 ORDER BY 1"
    else:
        sql = f"SELECT * FROM ({inner}) ORDER BY ts"
    return [dict(r) for r in conn.execute(sql, params).fetchall()]


def count_hourly(conn: sqlite3.Connection, mac: str, t0: int, t1: int) -> int:
    # Upper bound is fine: used only to decide whether to bucket further.
    return (t1 - (t0 // 3600) * 3600) // 3600 + 1


def raw_rows_for_export(conn: sqlite3.Connection, mac: str, t0: int, t1: int) -> Iterator[sqlite3.Row]:
    cur = conn.execute(
        f"SELECT ts, {','.join(MEASUREMENT_COLUMNS)} FROM measurements "
        "WHERE mac=? AND ts>=? AND ts<=? ORDER BY ts",
        (mac, t0, t1),
    )
    while True:
        batch = cur.fetchmany(1000)
        if not batch:
            return
        yield from batch
