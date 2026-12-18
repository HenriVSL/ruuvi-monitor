# Ruuvi Monitor — design spec (contract between components)

RuuviTag BLE scanner + logger + web dashboard. Runs in Docker on an Arch Linux
host (no BlueZ installed on the host). Local-only for now, designed to be safely
exposable later behind a reverse proxy.

## Layout

```
ruuvi-monitor/
  SPEC.md                 this file
  README.md               user docs (install, config, BT adapter, troubleshooting)
  MAINTENANCE.md          update / backup / security procedures
  ruuvi.sh                single maintenance script (update, backup, restore, logs, status, audit)
  Dockerfile              one image, used by both services
  docker-compose.yml
  .env.example
  .gitignore .dockerignore
  app/
    requirements.txt      pinned versions
    ruuvi/
      __init__.py
      config.py           env parsing
      db.py               SQLite schema + helpers (shared by both services)
      decoder.py          Ruuvi data formats 3, 5 (+ 6 / E1 best-effort)
      scanners/
        __init__.py       get_scanner(name) factory
        hci.py            raw HCI socket LE scanner (default; no BlueZ needed)
        bleak_scanner.py  BlueZ/D-Bus via bleak (optional)
        mock.py           simulated tags for dev/testing
      collector.py        entrypoint: `python -m ruuvi.collector`
      web.py              entrypoint: `python -m ruuvi.web` (FastAPI + uvicorn)
    static/               frontend (no build step, no CDN — everything vendored)
      index.html
      app.js / *.js
      style.css
      vendor/uPlot.iife.min.js, vendor/uPlot.min.css
  tests/                  pytest for decoder + db + api
```

## Services (docker-compose)

One image, two services, sharing a named volume `ruuvi-data` mounted at `/data`.

1. **collector** — `python -m ruuvi.collector`
   - `network_mode: host`, `cap_add: [NET_ADMIN, NET_RAW]`, `cap_drop: [ALL]` first.
   - No ports, not reachable from the network. Never exposed.
   - Scanner backend chosen by `RUUVI_SCANNER` = `hci` (default) | `bleak` | `mock`.
   - `hci` backend: opens `AF_BLUETOOTH, SOCK_RAW, BTPROTO_HCI` on `hci{RUUVI_HCI_DEV}` (default 0),
     brings the device up if down (ioctl HCIDEVUP, ignore EALREADY), sets LE scan
     parameters (passive scan, interval/window 0x0010), enables scan with duplicates
     filtering OFF, reads LE Advertising Report events, extracts manufacturer
     specific data (AD type 0xFF) with company id 0x0499 (Ruuvi). If the adapter
     doesn't exist, log a clear error and retry every 30 s (don't crash-loop fast).
     Also handle extended advertising reports minimally if easy, else skip.
   - `mock` backend: 3 simulated tags with stable fake MACs, plausible smoothly
     varying values (indoor ~21 °C, outdoor ~ -5 °C, sauna/fridge etc.), 1 packet/s each.
2. **web** — `python -m ruuvi.web` (uvicorn, port `RUUVI_WEB_PORT`, default 8080 inside)
   - Unprivileged: `user: 10001`, `read_only: true`, `cap_drop: [ALL]`,
     `security_opt: [no-new-privileges:true]`, tmpfs /tmp.
   - Published as `${RUUVI_BIND:-127.0.0.1}:${RUUVI_PORT:-8090}:8080`.
     For LAN access set `RUUVI_BIND=0.0.0.0` (or the LAN IP) in .env.

Collector also runs as uid 10001 where possible (raw HCI needs caps, not root:
grant via `cap_add` + file is not needed since caps apply to the process when
running as non-root only with ambient caps — if that's impractical, collector runs
as root but with cap_drop ALL + only NET_ADMIN/NET_RAW, no ports). Document the choice.

## Configuration (env vars, all optional)

| var | default | meaning |
|---|---|---|
| RUUVI_DB | /data/ruuvi.db | SQLite path |
| RUUVI_SCANNER | hci | hci / bleak / mock |
| RUUVI_HCI_DEV | 0 | adapter index |
| RUUVI_SAMPLE_INTERVAL | 60 | seconds between stored samples per tag |
| RUUVI_RETENTION_DAYS | 90 | raw samples older than this are deleted (hourly rollups kept forever) |
| RUUVI_ALLOWLIST | "" | comma-separated MACs; empty = accept every Ruuvi tag |
| RUUVI_AUTH_PASSWORD | "" | if set, web requires login (see Security) |
| RUUVI_AUTH_READONLY_PUBLIC | false | if true + password set, viewing is public, only edits need login |
| RUUVI_SECRET_KEY | random at start | session cookie signing key (set for sessions surviving restart) |
| RUUVI_TRUST_PROXY | false | honour X-Forwarded-For/Proto (only when behind own reverse proxy) |
| RUUVI_LOG_LEVEL | INFO | |

## Database (SQLite, WAL mode, `busy_timeout=5000`)

Both processes open the same file. Schema created by `db.init()` idempotently
(both services call it at start), with `PRAGMA user_version` for migrations.

```sql
CREATE TABLE sensors (
  mac TEXT PRIMARY KEY,            -- 'AA:BB:CC:DD:EE:FF' uppercase
  name TEXT,                       -- user label, NULL = unnamed
  color TEXT,                      -- user chosen hex color for charts, NULL = auto
  hidden INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,     -- unix seconds
  last_seen INTEGER NOT NULL,
  data_format INTEGER,
  -- latest decoded values (updated by collector at most every 2 s per tag)
  temperature REAL, humidity REAL, pressure REAL,   -- °C, %RH, hPa
  accel_x REAL, accel_y REAL, accel_z REAL,          -- g
  battery REAL,                                      -- V
  tx_power INTEGER, movement_counter INTEGER, measurement_seq INTEGER,
  rssi INTEGER,
  -- format 6/E1 extras (NULL otherwise)
  pm25 REAL, co2 REAL, voc REAL, nox REAL, luminosity REAL
);
CREATE TABLE measurements (        -- raw, one row per tag per RUUVI_SAMPLE_INTERVAL
  mac TEXT NOT NULL, ts INTEGER NOT NULL,
  temperature REAL, humidity REAL, pressure REAL, battery REAL, rssi INTEGER,
  movement_counter INTEGER, accel_x REAL, accel_y REAL, accel_z REAL,
  pm25 REAL, co2 REAL, voc REAL, nox REAL, luminosity REAL,
  PRIMARY KEY (mac, ts)
) WITHOUT ROWID;
CREATE TABLE hourly (              -- rollups, kept forever
  mac TEXT NOT NULL, ts INTEGER NOT NULL,   -- hour start
  n INTEGER NOT NULL,
  temperature_avg REAL, temperature_min REAL, temperature_max REAL,
  humidity_avg REAL, humidity_min REAL, humidity_max REAL,
  pressure_avg REAL, pressure_min REAL, pressure_max REAL,
  battery_avg REAL, rssi_avg REAL,
  co2_avg REAL, pm25_avg REAL, voc_avg REAL, nox_avg REAL, luminosity_avg REAL,
  PRIMARY KEY (mac, ts)
) WITHOUT ROWID;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);  -- e.g. alert thresholds JSON
CREATE TABLE collector_status (id INTEGER PRIMARY KEY CHECK (id=1),
  backend TEXT, adapter TEXT, state TEXT,   -- state: 'scanning' | 'no_adapter' | 'error'
  message TEXT, updated INTEGER, packets_total INTEGER);
```

Collector: stores a raw sample when `now - last_stored[mac] >= RUUVI_SAMPLE_INTERVAL`
(value stored = the latest packet; averaging optional). Every 10 min: compute
hourly rollups for completed hours not yet rolled up (`INSERT OR REPLACE` for the
last 2 hours is fine) and delete raw rows older than retention. Updates
`collector_status` every ~5 s (heartbeat). Never stores non-Ruuvi data.
Duplicate packets (same measurement_seq) are ignored.

## HTTP API (web service). All JSON. Times are unix seconds.

- `GET /api/health` → `{"ok":true}` (no auth, for Docker healthcheck)
- `GET /api/status` → `{"collector": {...collector_status row..., "stale": bool (updated > 30 s ago)}, "version": "x.y.z", "auth": {"enabled": bool, "logged_in": bool, "readonly_public": bool}}`
- `GET /api/sensors` → `[{mac, name, color, hidden, sort_order, first_seen, last_seen, data_format, temperature, humidity, pressure, accel_x, accel_y, accel_z, battery, tx_power, movement_counter, measurement_seq, rssi, pm25, co2, voc, nox, luminosity, dew_point, abs_humidity, online}]`
  - `dew_point` (°C) and `abs_humidity` (g/m³) computed server-side; `online` = last_seen within 120 s.
  - Includes hidden sensors (UI filters). Ordered by sort_order, then name, then mac.
- `PATCH /api/sensors/{mac}` body any of `{name, color, hidden, sort_order}` → updated sensor. (write)
- `DELETE /api/sensors/{mac}` → removes sensor and all its data. (write)
- `GET /api/sensors/{mac}/history?from=&to=&fields=temperature,humidity&resolution=auto|raw|hour`
  → `{"mac":..., "resolution":"raw"|"hour", "ts":[...], "temperature":[...], "temperature_min":[...]?, "temperature_max":[...]?, ...}`
  - columnar arrays (uPlot friendly), nulls allowed. `auto`: raw if span ≤ 7 days else hourly.
    For hourly, also return `<field>_min`/`_max` where they exist. Max 20000 points per series
    (bucket-average raw data if more).
- `GET /api/history?from=&to=&field=temperature&resolution=auto` → multi-sensor for comparison chart:
  `{"resolution":..., "ts":[...union of buckets...], "series": {"<mac>": [...]}}` (bucketed to a common grid).
- `GET /api/sensors/{mac}/export.csv?from=&to=` → CSV download of raw measurements.
- `GET /api/stream` → Server-Sent Events. Every 2 s: `event: sensors` with the same JSON as
  `/api/sensors` if anything changed (and a `: ping` comment every 15 s). Also `event: status`
  when collector status changes. Frontend falls back to polling if SSE fails.
- `GET /api/settings` / `PUT /api/settings` (write) → `{"alerts": {"<mac>": {"temperature": {"min":..,"max":..}, "humidity": {...}}}, "units": {...}}` — free-form JSON object, max 64 KiB, server stores it under key `ui`.
- `POST /api/login` `{password}` → sets session cookie; `POST /api/logout`.

Validation: MAC path params must match `^[0-9A-F]{2}(:[0-9A-F]{2}){5}$` (accept lowercase, normalise).
Name ≤ 64 chars, color `^#[0-9a-fA-F]{6}$`. `from`/`to` ints, span capped at 10 years.

## Security (web)

- If `RUUVI_AUTH_PASSWORD` empty: no auth (LAN mode); log a warning at start if bound publicly is unknowable, so just warn "auth disabled".
- If set: login page; session = signed cookie (itsdangerous or HMAC stdlib), `HttpOnly`,
  `SameSite=Strict`, `Secure` when request is https (via TRUST_PROXY), 30-day expiry.
  Password compared with `hmac.compare_digest`. Login rate limit: 5 failures / 5 min per IP → 429.
- Write endpoints (PATCH/DELETE/PUT/POST except login) require auth when enabled, and
  check `Origin`/`Sec-Fetch-Site` same-origin (CSRF defence) regardless.
- Security headers on every response: strict CSP (`default-src 'self'; img-src 'self' data:;
  style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`),
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `Permissions-Policy` minimal.
  ⇒ Frontend: NO inline scripts, NO inline style attributes set from HTML (setting `el.style.x`
  from JS is allowed by CSP; `style=""` attributes in HTML and `<style>` tags are not).
- No server-side docs endpoints (`docs_url=None, redoc_url=None, openapi_url=None`).
- Static files served with sensible cache headers; index.html no-cache.

## Frontend (static, vanilla JS ES modules, no build step)

Must look great. Dark theme default. Charting: uPlot (vendored in `static/vendor/`).

- **Header**: app name, live indicator (collector state: scanning / no adapter / stale), settings button.
- **Dashboard**: responsive grid of sensor cards. Card: name (or MAC), big temperature,
  humidity, pressure, battery (with low-battery warning < 2.5 V), RSSI as signal bars,
  "last seen Xs ago" ticking live, small sparkline of the last 24 h temperature, offline
  dimming, alert highlight when a threshold is exceeded. Values animate subtly on update.
  Empty state when no sensors yet (explain adapter / mock mode, show collector status message).
- **Sensor detail view** (click a card; hash routing `#/sensor/<mac>`): charts for temperature,
  humidity, pressure, battery/RSSI (+ air-quality fields if present), range picker
  (1h, 6h, 24h, 7d, 30d, 1y, custom), min/max band when hourly, stats (min/max/avg over range),
  rename, color, hide, alert thresholds, CSV export, delete (with confirm), raw details
  (MAC, data format, tx power, movement counter, accel, dew point, absolute humidity).
- **Compare view** (`#/compare`): one chart overlaying all visible sensors for a chosen field.
- **Settings panel** (drawer): theme presets (at least: Midnight (default dark), Graphite, Nord-ish
  "Fjord", Solarized-ish dark "Ember", OLED black, Light), custom accent color picker, units
  (°C/°F, hPa/inHg/mmHg), density (comfortable/compact), show hidden sensors toggle,
  sparkline on/off. Stored in localStorage (wrapped in try/catch). Themes are CSS custom
  properties on `:root[data-theme=...]`; charts read colors from CSS variables and redraw on theme change.
- **Login page** when auth enabled and not logged in (or read-only public mode shows a login button for editing).
- Accessible: keyboard navigable, focus rings, `prefers-reduced-motion` respected, good contrast.
- Mobile friendly (phone width, 16 px gutters, no horizontal scroll).
- Live updates via SSE `/api/stream` (fallback polling `/api/sensors` every 5 s).
- No external network requests at runtime (no Google Fonts / CDNs) — system font stack.
