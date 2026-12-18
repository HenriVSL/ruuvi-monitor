# Ruuvi Monitor

Self-hosted **RuuviTag** scanner, logger and web dashboard in Docker.
A small collector listens for RuuviTag Bluetooth LE broadcasts, stores them in
SQLite, and a web UI shows live values, history charts and comparisons — with
a dark theme by default and several others to choose from.

- No cloud, no Ruuvi Gateway, no phone app needed — just a USB Bluetooth adapter.
- No BlueZ needed on the host (default scanner talks to the adapter directly).
- One `./ruuvi.sh update` keeps it patched. See [MAINTENANCE.md](MAINTENANCE.md).

## Screenshots

**Dashboard** (Midnight, the default dark theme) — live values, 24 h trend, signal and battery:

![Dashboard](docs/dashboard.png)

**Sensor detail** — history charts with range picker, min/avg/max, alerts, rename, CSV export:

![Sensor detail](docs/detail.png)

**Compare** — all sensors on one chart:

![Compare view](docs/compare.png)

**Settings** — theme presets, accent colour, units, density, chart smoothing:

![Settings drawer](docs/settings.png)

| Light theme | Phone (Fjord theme) |
|---|---|
| ![Light theme](docs/dashboard-light.png) | ![Mobile](docs/mobile.png) |

## Features

- **Live dashboard**: a card per tag with temperature, humidity, pressure,
  battery (low-battery warning), signal bars, "last seen" and a 24 h sparkline.
  Values update live via Server-Sent Events, with a polling fallback.
- **Sensor detail**: temperature, humidity, pressure, battery/RSSI charts
  (plus air-quality fields for Ruuvi Air / format 6 / E1), with ranges from 1 h
  to 1 y or custom, a min/max band on long ranges, and stats. You can also
  rename a tag, give it a colour, hide it, set alert thresholds, export CSV,
  delete it, and see raw details (dew point, absolute humidity, acceleration...).
- **Compare view**: every sensor on one chart for a chosen measurement.
- **Customizable look**: Midnight (default dark), Graphite, Fjord, Ember, OLED
  black and Light themes, a custom accent colour, °C/°F, hPa/inHg/mmHg, and
  compact or comfortable density. Settings are saved in your browser.
- **Chart smoothing**: Off / Light / Medium / Strong moving average on chart lines
  (default Light). Min/avg/max figures always use the raw readings, and axes never
  shrink below a sensible span (1 °C, 4 %RH, 1 hPa), so sensor noise isn't magnified.
- **Data formats**: Ruuvi RAWv1 (3), RAWv2 (5), with best-effort support for 6 and E1.
- **Storage**: one raw sample per tag per minute (configurable), kept for 90 days.
  Hourly min/avg/max rollups are kept forever.
- **Security**: optional password login, a read-only public mode, a strict CSP,
  CSRF checks and login rate limiting. Containers are non-root, read-only and
  run without capabilities, except the two the collector needs for Bluetooth.
- **Ops**: one maintenance script for update, backup/restore, status, logs and
  vulnerability audit. Docker healthchecks and log rotation are set up.

## Quick start

```sh
cd ruuvi-monitor
cp .env.example .env            # optional — defaults are fine to start
docker compose up -d --build
```

Open **http://localhost:8090**. Run `./ruuvi.sh status` to check the collector.

### Try it without an adapter (mock mode)

```sh
RUUVI_SCANNER=mock docker compose up -d --build
```

(The shell variable only applies to that one command. Later `docker compose`
or `./ruuvi.sh` commands use `.env` again, so put it there to stay in mock mode.)

This gives you three simulated tags (indoor, outdoor and a sauna/fridge style
one) that send one packet per second. To keep mock mode, set `RUUVI_SCANNER=mock`
in `.env`. Switch back to `hci` once the adapter is in. Mock tags then stop
updating. Delete them in the UI (sensor detail → Delete) or start fresh with
`docker compose down -v`, which **deletes all data**.

### Access from the LAN

By default the UI listens on `127.0.0.1` only. For other devices on the LAN,
set this in `.env`:

```sh
RUUVI_BIND=0.0.0.0          # or e.g. 192.168.1.10 (your host's LAN IP) to bind just that interface
```

then run `docker compose up -d` and open `http://<host-lan-ip>:8090/`.

**Optional: a nice name.** If you run local DNS plus a reverse proxy, you can
serve it as e.g. `http://ruuvi.lan/`. Point the proxy at `<host-lan-ip>:8090`.
A proxy running in Docker reaches the host via its LAN IP, so use
`RUUVI_BIND=0.0.0.0` or the LAN IP. Make sure the proxy has
`proxy_buffering off` for `/api/stream`, or live updates (SSE) will stall.

## Bluetooth adapter

The collector needs a **Bluetooth Low Energy (4.0+) adapter** that Linux shows
as `hci0`.

> **Headset dongles don't work.** Devices like the Jabra Link 380/390 contain
> Bluetooth but show up in Linux as USB audio/HID devices (`snd-usb-audio`),
> not as a Bluetooth HCI controller (`hci0`), so they **cannot be used**.

**Good choices** (cheap, well supported by the in-kernel `btusb` driver):

| Adapter | Chip | Notes |
|---|---|---|
| TP-Link UB500 | Realtek RTL8761BU | BT 5.0, very common, works out of the box on recent kernels |
| ASUS USB-BT500 | Realtek RTL8761BU | BT 5.0 |
| Other "RTL8761B(U)" dongles | Realtek | check that the listing names the chip |
| Intel AX200/AX210 cards, CSR8510 dongles | Intel / CSR | also fine |

Avoid no-name "CSR 5.0" clones (often fake chips) and Windows-only adapters.
A short USB extension cable helps a lot if the host is in a cabinet or near
USB 3 ports, which emit 2.4 GHz noise.

**On Arch** the `btusb` kernel module loads automatically. Realtek chips also
need firmware from the `linux-firmware` package (`linux-firmware-realtek` on
newer split packaging). Check after plugging it in:

```sh
ls /sys/class/bluetooth          # should list hci0
dmesg | grep -i bluetooth        # look for "hci0: RTL: fw version ..." and no errors
rfkill list                      # "Soft blocked: no" and "Hard blocked: no"
```

**BlueZ is not required on the host** for the default `hci` scanner. The
collector opens a raw HCI socket, brings the adapter up and runs a passive LE
scan itself. If `bluetoothd` *is* running on the host it may fight over the
adapter, for example by stopping the scan when it runs its own discovery. If
you don't use Bluetooth for anything else on this host, disable it with
`systemctl disable --now bluetooth`.

**Alternative: `RUUVI_SCANNER=bleak`.** If you'd rather let host BlueZ own the
adapter (for example to share it with other software), install `bluez` on the
host, start `bluetooth.service`, set `RUUVI_SCANNER=bleak` and give the
collector the system D-Bus. Put this in a `docker-compose.override.yml`:

```yaml
services:
  collector:
    volumes:
      - /run/dbus:/run/dbus:ro
```

The host's D-Bus policy may also need to allow uid 10001 to talk to
`org.bluez`. The `hci` scanner is simpler and is the recommended default.

## Configuration

Copy `.env.example` to `.env`. Every variable is optional and documented there.
Apply changes with `docker compose up -d`.

| Variable | Default | Meaning |
|---|---|---|
| `RUUVI_BIND` | `127.0.0.1` | Host address the web UI is published on (`0.0.0.0` = LAN) |
| `RUUVI_PORT` | `8090` | Host port for the web UI |
| `RUUVI_SCANNER` | `hci` | `hci` (raw socket, no BlueZ), `bleak` (BlueZ/D-Bus), `mock` |
| `RUUVI_HCI_DEV` | `0` | Adapter index (`hci0`, `hci1`, ...) |
| `RUUVI_HCI_EXTENDED` | `0` | `1` = also BT5 extended scanning (Ruuvi Air E1 packets; needs a BT 5 adapter) |
| `RUUVI_ALLOWLIST` | _(empty)_ | Comma-separated MACs; empty = all RuuviTags in range |
| `RUUVI_DB` | `/data/ruuvi.db` | SQLite path inside the containers |
| `RUUVI_SAMPLE_INTERVAL` | `60` | Seconds between stored samples per tag |
| `RUUVI_RETENTION_DAYS` | `90` | Raw sample retention; hourly rollups are kept forever |
| `RUUVI_AUTH_PASSWORD` | _(empty)_ | Set to require a login (required before internet exposure) |
| `RUUVI_AUTH_READONLY_PUBLIC` | `false` | With a password: viewing is public, editing needs login |
| `RUUVI_SECRET_KEY` | _(random per start)_ | Signs session cookies; set it to keep logins across restarts |
| `RUUVI_TRUST_PROXY` | `false` | Trust `X-Forwarded-*`; only behind your own reverse proxy |
| `RUUVI_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING`, `ERROR` (HTTP access log only at `DEBUG`) |
| `RUUVI_WEB_HOST` | `0.0.0.0` | Listen address inside the web container |
| `RUUVI_WEB_PORT` | `8080` | Listen port inside the web container (keep 8080; the compose mapping and healthcheck use it) |
| `RUUVI_STATIC_DIR` | `/app/static` | Frontend files |
| `RUUVI_DATA_UID` | `10001` | If the collector ever runs as root, it chowns the DB to this uid so web can write |
| `BACKUP_KEEP` | `14` | Backups kept by `./ruuvi.sh backup` |

## Architecture

```mermaid
flowchart LR
  tags["RuuviTags<br/>(BLE adverts)"] -- 2.4 GHz --> adapter["USB BT adapter<br/>hci0"]
  subgraph host["Docker host"]
    adapter -- raw HCI socket --> collector
    subgraph compose["docker compose"]
      collector["collector<br/>python -m ruuvi.collector<br/>network_mode: host, no ports<br/>CAP_NET_RAW + NET_ADMIN only"]
      web["web<br/>python -m ruuvi.web (FastAPI)<br/>unprivileged, :8080"]
      vol[("ruuvi-data volume<br/>/data/ruuvi.db (SQLite WAL)")]
      collector -- writes --> vol
      web -- reads / edits --> vol
    end
  end
  browser["Browser"] -- "http://127.0.0.1:8090<br/>(REST + SSE)" --> web
```

Plain-text version:

```
 RuuviTags ))) BLE )))  [USB adapter hci0]
                              |  raw HCI socket (no BlueZ)
                      +-------v--------+        +-----------------+
                      |   collector    |        |       web       |
                      | host network,  |        | FastAPI, uid    |
                      | no ports, uid  |        | 10001, no caps, |<--- browser :8090
                      | 10001 + 2 caps |        | read-only fs    |     (REST + SSE)
                      +-------+--------+        +--------+--------+
                              |    ruuvi-data volume     |
                              +---->  /data/ruuvi.db  <--+
                                     (SQLite, WAL)
```

- **One image, two services.** `collector` decodes Ruuvi manufacturer data
  (company ID 0x0499). It stores the latest value per tag, one raw sample per
  `RUUVI_SAMPLE_INTERVAL`, and hourly rollups, and writes a heartbeat to
  `collector_status`. `web` serves the API and the static frontend. The
  frontend has no build step, and every asset is vendored, so there are no
  CDN requests.
- **Why the collector uses `network_mode: host`:** Linux Bluetooth sockets exist
  only in the host's network namespace. The collector opens no listening
  sockets, so this exposes nothing.

### Collector privileges (design decision)

Raw HCI scanning needs `CAP_NET_RAW` (to send LE scan commands) and
`CAP_NET_ADMIN` (to bring `hci0` up). Docker only makes `cap_add` capabilities
*effective* for uid 0. A non-root container process gets them only in its
bounding set. Instead of running the collector as root:

1. The image contains a copy of the Python interpreter,
   `/opt/venv/bin/python-ble`, with **file capabilities**
   `cap_net_raw,cap_net_admin+eip`. The collector runs as `python-ble -m
   ruuvi.collector`. The web service uses plain `python`, which has no
   capabilities.
2. Both containers run as **uid 10001**, with `cap_drop: ALL`, a read-only root
   filesystem, `no-new-privileges`, and pid and memory limits. The collector
   only gets `cap_add: [NET_ADMIN, NET_RAW]`. That is the bounding set, so
   the file caps can never grant more than these two.
3. `no-new-privileges` stays **on**. It still works because Docker (runc)
   keeps the added capabilities in the *permitted* set when it `exec`s the
   container's first process. The file caps are within that set, so the
   kernel allows them. This only holds while `python-ble` is the command
   itself (exec form). Wrapping it in `sh -c` or `init: true` would make it
   lose the capabilities. Tested result: `CapEff=0x3000` (NET_ADMIN+NET_RAW) for
   the collector and `0` for plain `python`.
4. setuid/setgid bits are stripped from every file in the image.

Without `cap_add`, `python-ble` refuses to start (`operation not permitted`),
so it can't be used by accident in the web container.

## Data and retention

- All data lives in the named Docker volume **`ruuvi-data`** (`/data/ruuvi.db`).
  `docker compose down` keeps it, but `docker compose down -v` **deletes it**.
- Raw samples: one per tag every `RUUVI_SAMPLE_INTERVAL` seconds (60). They
  are deleted after `RUUVI_RETENTION_DAYS` (90). That is roughly 130k rows,
  or about 10 MB, per tag.
- Hourly rollups (avg/min/max) are kept forever, which is tiny. Charts over
  7 days use them automatically.
- Back up with `./ruuvi.sh backup`. See [MAINTENANCE.md](MAINTENANCE.md).

## API

All JSON, times are unix seconds. Write calls need a login when a password is
set, and always need a same-origin request.

| Method & path | Description |
|---|---|
| `GET /api/health` | `{"ok":true}`; liveness, no auth |
| `GET /api/status` | collector state/heartbeat, app version, auth state |
| `GET /api/sensors` | all sensors with latest values, `dew_point`, `abs_humidity`, `online` |
| `PATCH /api/sensors/{mac}` | set `name`, `color`, `hidden`, `sort_order` |
| `DELETE /api/sensors/{mac}` | delete a sensor and all its data |
| `GET /api/sensors/{mac}/history?from=&to=&fields=&resolution=auto\|raw\|hour` | columnar history (uPlot format) |
| `GET /api/history?from=&to=&field=&resolution=` | all sensors on a common time grid |
| `GET /api/sensors/{mac}/export.csv?from=&to=` | CSV of raw measurements |
| `GET /api/stream` | Server-Sent Events: `sensors`, `status` |
| `GET` / `PUT /api/settings` | UI settings and alert thresholds (JSON, ≤ 64 KiB) |
| `POST /api/login`, `POST /api/logout` | session cookie |

Example: `curl -s http://127.0.0.1:8090/api/sensors | python -m json.tool`

## Maintenance

```sh
./ruuvi.sh status        # health, collector state, db size, image age
./ruuvi.sh update        # backup + rebuild with patched base image + restart
./ruuvi.sh backup        # consistent backup to ./backups/
./ruuvi.sh audit         # vulnerability scan (pip-audit + Trivy)
./ruuvi.sh logs collector
```

Everything else, including the security checklist to go through before
exposing this to the internet, is in **[MAINTENANCE.md](MAINTENANCE.md)**.

## Troubleshooting

**Status says "no adapter" / collector logs `No such device`.**
`ls /sys/class/bluetooth` must show `hci0`. If it's empty, the dongle isn't a
working Bluetooth controller: check `dmesg | grep -i -e bluetooth -e btusb`
and `lsusb`. Realtek adapters print `RTL: loading firmware` lines, and a
firmware error means `linux-firmware` is missing or old. The collector retries
every 30 s, so you don't need to restart it after plugging the adapter in.
If the adapter is `hci1`, set `RUUVI_HCI_DEV=1`.

**rfkill blocked.** `rfkill list` shows `Soft blocked: yes`. Fix it with
`rfkill unblock bluetooth`; this may need root. `Hard blocked: yes` is a
hardware switch or BIOS setting.

**Adapter is down.** The collector brings `hci0` up itself (HCIDEVUP). If that
fails, `./ruuvi.sh logs collector` shows the error. Try unplugging and
replugging the dongle, or `docker compose restart collector`. If BlueZ is
installed, `btmgmt info` or `hciconfig` shows the adapter state.

**Permission errors (`EPERM` / `Operation not permitted`).** Check that the
collector runs with `cap_add: [NET_ADMIN, NET_RAW]` and command
`python-ble -m ruuvi.collector`, exactly as in `docker-compose.yml`. A shell
wrapper or `init: true` drops the file capabilities. Check with
`docker exec ruuvi-collector grep CapEff /proc/1/status`, which should show
`0000000000003000`.

**`Address family not supported` (`EAFNOSUPPORT`).** The container isn't in
the host network namespace (`network_mode: host` is missing), or the host
kernel has no `bluetooth` module (`lsmod | grep bluetooth`).

**No tags show up, but status says "scanning".** Check that the tags are
within range and their batteries are OK. Check whether host `bluetoothd`
is interfering (see above), and look at `RUUVI_ALLOWLIST`. With
`RUUVI_LOG_LEVEL=DEBUG` the collector logs every Ruuvi packet it sees.

**Port already in use.** `Bind for 127.0.0.1:8090 failed: port is already
allocated` means another service is using the port. Set another one, e.g.
`RUUVI_PORT=8095`, in `.env` and run `docker compose up -d`. Check with
`ss -ltnp | grep 8090`.

**Login keeps getting lost after restarts.** Set `RUUVI_SECRET_KEY`.

**Rebuild from scratch** (after editing code, or if something is weird):

```sh
docker compose build --no-cache && docker compose up -d
# or: ./ruuvi.sh update --no-cache
```

**Database is locked / corrupt.** Restore the latest backup:
`./ruuvi.sh restore backups/ruuvi-<date>.db.gz`.

## Development

```sh
./ruuvi.sh test          # pytest in a throwaway python:3.13-slim container
# or locally, from the repo root:
pip install -r app/requirements-dev.txt && python -m pytest tests
```

## License

MIT, see [LICENSE](LICENSE).
