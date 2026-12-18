"""Web service: JSON API, Server-Sent Events and the static dashboard.

Run with `python -m ruuvi.web`. See SPEC.md for the API contract.
"""

from __future__ import annotations

import asyncio
import csv
import hashlib
import hmac
import io
import json
import logging
import math
import re
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.staticfiles import StaticFiles

from . import __version__, db
from .config import Config, normalize_mac, setup_logging
from .decoder import absolute_humidity, dew_point

log = logging.getLogger("ruuvi.web")

ONLINE_SECONDS = 120
STALE_SECONDS = 30
MAX_SPAN = 10 * 366 * 86400
MAX_POINTS = 20000
COMPARE_POINTS = 1500
SETTINGS_MAX_BYTES = 64 * 1024
BODY_MAX_BYTES = 128 * 1024
SESSION_COOKIE = "ruuvi_session"
SESSION_DAYS = 30
LOGIN_MAX_FAILURES = 5
LOGIN_WINDOW = 300
MAX_SSE_CLIENTS = 64
SSE_TICK = 2.0
SSE_PING = 15.0

DERIVED_FIELDS = ("dew_point", "abs_humidity")
HISTORY_FIELDS = set(db.MEASUREMENT_COLUMNS) | set(DERIVED_FIELDS)
DEFAULT_HISTORY_FIELDS = "temperature,humidity,pressure,battery,rssi"

CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
       "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
SECURITY_HEADERS = [
    (b"content-security-policy", CSP.encode()),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"same-origin"),
    (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), payment=(), usb=()"),
    (b"x-frame-options", b"DENY"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"cross-origin-resource-policy", b"same-origin"),
]

# Set when uvicorn receives SIGTERM/SIGINT so open SSE streams end promptly.
shutting_down = threading.Event()


# =========================================================================== #
# Helpers
# =========================================================================== #
def now() -> int:
    return int(time.time())


def sensor_out(row: dict[str, Any], t: int | None = None) -> dict[str, Any]:
    t = now() if t is None else t
    out = dict(row)
    out["hidden"] = bool(out["hidden"])
    out["dew_point"] = dew_point(row["temperature"], row["humidity"])
    out["abs_humidity"] = absolute_humidity(row["temperature"], row["humidity"])
    out["online"] = (t - (row["last_seen"] or 0)) <= ONLINE_SECONDS
    return out


def mac_or_400(mac: str) -> str:
    norm = normalize_mac(mac)
    if not norm:
        raise HTTPException(400, "invalid MAC address")
    return norm


def parse_range(from_: int | None, to: int | None, default_span: int = 86400) -> tuple[int, int]:
    t1 = now() if to is None else to
    t0 = t1 - default_span if from_ is None else from_
    if t0 >= t1:
        raise HTTPException(400, "'from' must be before 'to'")
    if t1 - t0 > MAX_SPAN:
        raise HTTPException(400, "time range too long (max 10 years)")
    return t0, t1


def parse_fields(raw: str) -> list[str]:
    fields = [f.strip() for f in raw.split(",") if f.strip()]
    if not fields:
        raise HTTPException(400, "no fields requested")
    bad = [f for f in fields if f not in HISTORY_FIELDS]
    if bad:
        raise HTTPException(400, f"unknown field(s): {', '.join(bad)}")
    return list(dict.fromkeys(fields))  # dedupe, keep order


def pick_resolution(resolution: str, t0: int, t1: int) -> str:
    if resolution == "auto":
        return "raw" if t1 - t0 <= 7 * 86400 else "hour"
    return resolution


def _derive(field: str, t: float | None, h: float | None) -> float | None:
    return dew_point(t, h) if field == "dew_point" else absolute_humidity(t, h)


def _round(v: Any) -> Any:
    return round(v, 4) if isinstance(v, float) else v


# =========================================================================== #
# Sessions & login rate limit
# =========================================================================== #
class Auth:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        # Key depends on the password, so changing the password logs everyone out.
        self.key = hmac.new(cfg.secret_key.encode(), b"session:" + cfg.auth_password.encode(),
                            hashlib.sha256).digest()
        self.pw_digest = hashlib.sha256(cfg.auth_password.encode()).digest()

    def make_token(self) -> str:
        exp = now() + SESSION_DAYS * 86400
        sig = hmac.new(self.key, f"v1.{exp}".encode(), hashlib.sha256).hexdigest()
        return f"v1.{exp}.{sig}"

    def check_token(self, token: str | None) -> bool:
        if not token or len(token) > 200:
            return False
        parts = token.split(".")
        if len(parts) != 3 or parts[0] != "v1" or not parts[1].isdigit():
            return False
        expected = hmac.new(self.key, f"v1.{parts[1]}".encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, parts[2]) and int(parts[1]) > now()

    def check_password(self, password: str) -> bool:
        # Compare fixed-length digests so timing does not leak the password length.
        given = hashlib.sha256(password.encode()).digest()
        return hmac.compare_digest(given, self.pw_digest)


class LoginLimiter:
    def __init__(self, max_failures: int = LOGIN_MAX_FAILURES, window: int = LOGIN_WINDOW):
        self.max, self.window = max_failures, window
        self.failures: dict[str, deque[float]] = {}
        self.lock = threading.Lock()

    def retry_after(self, ip: str) -> int:
        with self.lock:
            q = self.failures.get(ip)
            if not q:
                return 0
            t = time.monotonic()
            while q and t - q[0] > self.window:
                q.popleft()
            if len(q) >= self.max:
                return int(self.window - (t - q[0])) + 1
            return 0

    def fail(self, ip: str) -> None:
        with self.lock:
            if len(self.failures) > 10000:  # bound memory under a spray attack
                t = time.monotonic()
                self.failures = {k: v for k, v in self.failures.items() if v and t - v[-1] < self.window}
            self.failures.setdefault(ip, deque(maxlen=self.max * 2)).append(time.monotonic())

    def reset(self, ip: str) -> None:
        with self.lock:
            self.failures.pop(ip, None)


# =========================================================================== #
# ASGI middleware: security headers + request body cap
# =========================================================================== #
class SecurityMiddleware:
    def __init__(self, app, trust_proxy: bool):  # noqa: ANN001
        self.app = app
        self.trust_proxy = trust_proxy

    async def __call__(self, scope, receive, send):  # noqa: ANN001
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        is_https = scope.get("scheme") == "https"

        async def send_wrapper(message):  # noqa: ANN001
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                headers.extend(SECURITY_HEADERS)
                if is_https:
                    headers.append((b"strict-transport-security", b"max-age=31536000"))
                message["headers"] = headers
            await send(message)

        # Reject oversized bodies early (declared length) and while streaming.
        for k, v in scope.get("headers", []):
            if k == b"content-length":
                try:
                    if int(v) > BODY_MAX_BYTES:
                        return await self._too_large(send_wrapper)
                except ValueError:
                    pass
        received = 0

        async def receive_wrapper():  # noqa: ANN202
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > BODY_MAX_BYTES:
                    raise HTTPException(413, "request body too large")
            return message

        await self.app(scope, receive_wrapper, send_wrapper)

    @staticmethod
    async def _too_large(send):  # noqa: ANN001, ANN205
        body = b'{"detail":"request body too large"}'
        await send({"type": "http.response.start", "status": 413,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})


class CachedStaticFiles(StaticFiles):
    """Static files with revalidation for app code and longer caching for vendor libs."""

    def file_response(self, full_path, stat_result, scope, status_code=200):  # noqa: ANN001, ANN201
        response = super().file_response(full_path, stat_result, scope, status_code)
        path = scope.get("path", "")
        if "/vendor/" in path:
            response.headers["cache-control"] = "public, max-age=604800"
        else:
            # No build step = no hashed filenames: always revalidate (cheap 304s via ETag).
            response.headers["cache-control"] = "no-cache"
        return response


# =========================================================================== #
# Request models
# =========================================================================== #
class SensorPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, max_length=64)
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    hidden: bool | None = None
    sort_order: int | None = Field(default=None, ge=-1_000_000, le=1_000_000)


class LoginBody(BaseModel):
    model_config = ConfigDict(extra="ignore")
    password: str = Field(max_length=1024)


_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


# =========================================================================== #
# App factory
# =========================================================================== #
def create_app(cfg: Config) -> FastAPI:
    auth = Auth(cfg)
    limiter = LoginLimiter()
    sse_clients = {"n": 0}

    app = FastAPI(title="Ruuvi Monitor", version=__version__,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.cfg = cfg
    app.state.limiter = limiter

    try:
        db.init(cfg.db_path)
    except Exception as e:  # noqa: BLE001 - e.g. /data not writable yet; collector may fix it
        log.error("Cannot initialise database %s: %s (is /data writable by this user? "
                  "the collector creates it on first start)", cfg.db_path, e)

    # ------------------------------------------------------------ auth deps
    def logged_in(request: Request) -> bool:
        return cfg.auth_enabled and auth.check_token(request.cookies.get(SESSION_COOKIE))

    def auth_info(request: Request) -> dict[str, Any]:
        li = logged_in(request)
        return {
            "enabled": cfg.auth_enabled,
            "logged_in": li,
            "readonly_public": cfg.auth_enabled and cfg.auth_readonly_public,
            # convenience flags for the UI
            "can_view": (not cfg.auth_enabled) or cfg.auth_readonly_public or li,
            "can_edit": (not cfg.auth_enabled) or li,
        }

    def check_same_origin(request: Request) -> None:
        """CSRF defence for state-changing requests (always on, even without auth)."""
        site = request.headers.get("sec-fetch-site")
        if site is not None:
            if site != "same-origin":
                raise HTTPException(403, "cross-site request rejected")
            return
        origin = request.headers.get("origin")
        if origin is None:
            return  # non-browser client (curl etc.); browsers always send Origin on writes
        host = request.headers.get("host", "")
        if cfg.trust_proxy:
            host = request.headers.get("x-forwarded-host", host).split(",")[0].strip()
        if origin == "null" or urlsplit(origin).netloc.lower() != host.lower():
            raise HTTPException(403, "cross-origin request rejected")

    def require_read(request: Request) -> None:
        if cfg.auth_enabled and not cfg.auth_readonly_public and not logged_in(request):
            raise HTTPException(401, "authentication required")

    def require_write(request: Request) -> None:
        check_same_origin(request)
        if cfg.auth_enabled and not logged_in(request):
            raise HTTPException(401, "authentication required")

    def client_ip(request: Request) -> str:
        # With RUUVI_TRUST_PROXY uvicorn already replaced client.host from X-Forwarded-For.
        return request.client.host if request.client else "unknown"

    # ------------------------------------------------------------ snapshots
    def status_payload(conn, auth_part: dict[str, Any]) -> dict[str, Any]:  # noqa: ANN001
        st = db.get_status(conn) or {"backend": None, "adapter": None, "state": None,
                                     "message": "Collector has not reported yet", "updated": None,
                                     "packets_total": 0}
        st["stale"] = st["updated"] is None or now() - st["updated"] > STALE_SECONDS
        return {"collector": st, "version": __version__, "auth": auth_part}

    def sensors_payload(conn) -> list[dict[str, Any]]:  # noqa: ANN001
        t = now()
        return [sensor_out(r, t) for r in db.list_sensors(conn)]

    # ------------------------------------------------------------ routes
    @app.get("/api/health")
    def health() -> dict[str, bool]:
        return {"ok": True}

    @app.get("/api/status")
    def status(request: Request) -> dict[str, Any]:
        with db.connection(cfg.db_path) as conn:
            return status_payload(conn, auth_info(request))

    @app.get("/api/sensors", dependencies=[Depends(require_read)])
    def sensors() -> list[dict[str, Any]]:
        with db.connection(cfg.db_path) as conn:
            return sensors_payload(conn)

    @app.patch("/api/sensors/{mac}", dependencies=[Depends(require_write)])
    def patch_sensor(mac: str, body: SensorPatch) -> dict[str, Any]:
        mac = mac_or_400(mac)
        changes: dict[str, Any] = {}
        fields = body.model_fields_set
        if "name" in fields:
            name = _CONTROL_CHARS.sub("", body.name or "").strip()
            changes["name"] = name or None
        if "color" in fields:
            changes["color"] = body.color.lower() if body.color else None
        if "hidden" in fields and body.hidden is not None:
            changes["hidden"] = 1 if body.hidden else 0
        if "sort_order" in fields and body.sort_order is not None:
            changes["sort_order"] = body.sort_order
        with db.connection(cfg.db_path) as conn:
            if not db.update_sensor(conn, mac, changes):
                raise HTTPException(404, "sensor not found")
            return sensor_out(db.get_sensor(conn, mac))

    @app.delete("/api/sensors/{mac}", dependencies=[Depends(require_write)])
    def delete_sensor(mac: str) -> dict[str, Any]:
        mac = mac_or_400(mac)
        with db.connection(cfg.db_path) as conn:
            if not db.delete_sensor(conn, mac):
                raise HTTPException(404, "sensor not found")
        return {"ok": True, "mac": mac}

    @app.get("/api/sensors/{mac}/history", dependencies=[Depends(require_read)])
    def sensor_history(
        mac: str,
        from_: int | None = Query(None, alias="from"),
        to: int | None = Query(None),
        fields: str = Query(DEFAULT_HISTORY_FIELDS, max_length=500),
        resolution: str = Query("auto", pattern="^(auto|raw|hour)$"),
    ) -> dict[str, Any]:
        mac = mac_or_400(mac)
        t0, t1 = parse_range(from_, to)
        req = parse_fields(fields)
        res = pick_resolution(resolution, t0, t1)
        need_th = any(f in DERIVED_FIELDS for f in req)
        out: dict[str, Any] = {"mac": mac, "resolution": res, "from": t0, "to": t1}
        with db.connection(cfg.db_path) as conn:
            if res == "raw":
                cols = [f for f in req if f in db.MEASUREMENT_COLUMNS]
                if need_th:
                    cols += [c for c in ("temperature", "humidity") if c not in cols]
                n = db.count_raw(conn, mac, t0, t1)
                bucket = 0 if n <= MAX_POINTS else math.ceil((t1 - t0 + 1) / MAX_POINTS)
                rows = db.query_raw(conn, mac, t0, t1, cols, bucket)
                out["bucket"] = bucket or None
                out["ts"] = [r["ts"] for r in rows]
                for f in req:
                    if f in DERIVED_FIELDS:
                        out[f] = [_derive(f, r["temperature"], r["humidity"]) for r in rows]
                    else:
                        out[f] = [_round(r[f]) for r in rows]
            else:
                cols = [f for f in req if f in db.HOURLY_FIELDS]
                if need_th:
                    cols += [c for c in ("temperature", "humidity") if c not in cols]
                hours = db.count_hourly(conn, mac, t0, t1)
                bucket = 3600 if hours <= MAX_POINTS else math.ceil(hours / MAX_POINTS) * 3600
                rows = db.query_hourly(conn, mac, t0, t1, cols, bucket)
                out["bucket"] = bucket
                out["ts"] = [r["ts"] for r in rows]
                for f in req:
                    if f in DERIVED_FIELDS:
                        out[f] = [_derive(f, r["temperature"], r["humidity"]) for r in rows]
                    elif f in db.HOURLY_FIELDS:
                        out[f] = [_round(r[f]) for r in rows]
                        if db.HOURLY_FIELDS[f][1]:
                            out[f + "_min"] = [_round(r[f + "_min"]) for r in rows]
                            out[f + "_max"] = [_round(r[f + "_max"]) for r in rows]
                    else:  # not kept in hourly rollups (accel, movement counter)
                        out[f] = [None] * len(rows)
        return out

    @app.get("/api/history", dependencies=[Depends(require_read)])
    def compare_history(
        from_: int | None = Query(None, alias="from"),
        to: int | None = Query(None),
        field: str = Query("temperature", max_length=40),
        resolution: str = Query("auto", pattern="^(auto|raw|hour)$"),
        macs: str | None = Query(None, max_length=2000),
    ) -> dict[str, Any]:
        t0, t1 = parse_range(from_, to)
        if field not in HISTORY_FIELDS:
            raise HTTPException(400, f"unknown field: {field}")
        res = pick_resolution(resolution, t0, t1)
        if res == "hour" and field not in db.HOURLY_FIELDS and field not in DERIVED_FIELDS:
            raise HTTPException(400, f"field {field} has no hourly data")
        span = t1 - t0
        if res == "raw":
            bucket = max(cfg.sample_interval, math.ceil(span / COMPARE_POINTS))
        else:
            bucket = max(3600, math.ceil(span / COMPARE_POINTS / 3600) * 3600)
        cols = ["temperature", "humidity"] if field in DERIVED_FIELDS else [field]
        wanted = None
        if macs:
            wanted = {mac_or_400(m) for m in macs.split(",") if m.strip()}
        per_mac: dict[str, dict[int, Any]] = {}
        with db.connection(cfg.db_path) as conn:
            for s in db.list_sensors(conn):
                mac = s["mac"]
                if wanted is not None and mac not in wanted:
                    continue
                if res == "raw":
                    rows = [dict(r) for r in db.query_raw(conn, mac, t0, t1, cols, bucket)]
                    # Align to the common grid even when no averaging was needed.
                    for r in rows:
                        r["ts"] = (r["ts"] // bucket) * bucket
                else:
                    rows = db.query_hourly(conn, mac, t0, t1, cols, bucket)
                    for r in rows:
                        r["ts"] = (r["ts"] // bucket) * bucket
                if field in DERIVED_FIELDS:
                    per_mac[mac] = {r["ts"]: _derive(field, r["temperature"], r["humidity"]) for r in rows}
                else:
                    per_mac[mac] = {r["ts"]: _round(r[field]) for r in rows}
        grid = sorted({ts for m in per_mac.values() for ts in m})
        return {
            "resolution": res, "field": field, "bucket": bucket, "from": t0, "to": t1,
            "ts": grid,
            "series": {mac: [vals.get(ts) for ts in grid] for mac, vals in per_mac.items()},
        }

    @app.get("/api/sensors/{mac}/export.csv", dependencies=[Depends(require_read)])
    def export_csv(
        mac: str,
        from_: int | None = Query(None, alias="from"),
        to: int | None = Query(None),
    ) -> StreamingResponse:
        mac = mac_or_400(mac)
        t0, t1 = parse_range(from_, to, default_span=MAX_SPAN)
        header = ["timestamp", "time_utc", *db.MEASUREMENT_COLUMNS]

        def rows() -> Iterator[str]:
            buf = io.StringIO()
            w = csv.writer(buf)
            w.writerow(header)
            with db.connection(cfg.db_path) as conn:
                for i, r in enumerate(db.raw_rows_for_export(conn, mac, t0, t1)):
                    iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(r["ts"]))
                    w.writerow([r["ts"], iso, *("" if r[c] is None else r[c] for c in db.MEASUREMENT_COLUMNS)])
                    if i % 500 == 0:
                        yield buf.getvalue()
                        buf.seek(0)
                        buf.truncate()
            yield buf.getvalue()

        fname = f"ruuvi-{mac.replace(':', '')}-{time.strftime('%Y%m%d', time.gmtime(t1))}.csv"
        return StreamingResponse(rows(), media_type="text/csv; charset=utf-8",
                                 headers={"content-disposition": f'attachment; filename="{fname}"',
                                          "cache-control": "no-store"})

    @app.get("/api/stream", dependencies=[Depends(require_read)])
    async def stream(request: Request) -> StreamingResponse:
        if sse_clients["n"] >= MAX_SSE_CLIENTS:
            raise HTTPException(503, "too many live connections")
        auth_part = auth_info(request)

        def snapshot() -> tuple[str, str, str]:
            with db.connection(cfg.db_path) as conn:
                s = json.dumps(sensors_payload(conn), separators=(",", ":"))
                st = status_payload(conn, auth_part)
            c = st["collector"]
            key = json.dumps([c["backend"], c["adapter"], c["state"], c["message"], c["stale"]])
            return s, json.dumps(st, separators=(",", ":")), key

        async def events():  # noqa: ANN202
            sse_clients["n"] += 1
            try:
                yield "retry: 5000\n\n"
                last_s = last_key = None
                last_ping = time.monotonic()
                while not shutting_down.is_set():
                    try:
                        s, st, key = await run_in_threadpool(snapshot)
                    except Exception as e:  # noqa: BLE001 - e.g. DB locked; try again next tick
                        log.warning("SSE snapshot failed: %s", e)
                    else:
                        if s != last_s:
                            last_s = s
                            yield f"event: sensors\ndata: {s}\n\n"
                        if key != last_key:
                            last_key = key
                            yield f"event: status\ndata: {st}\n\n"
                    if time.monotonic() - last_ping >= SSE_PING:
                        last_ping = time.monotonic()
                        yield ": ping\n\n"
                    for _ in range(int(SSE_TICK / 0.5)):
                        await asyncio.sleep(0.5)
                        if shutting_down.is_set() or await request.is_disconnected():
                            return
            finally:
                sse_clients["n"] -= 1

        return StreamingResponse(events(), media_type="text/event-stream",
                                 headers={"cache-control": "no-store", "x-accel-buffering": "no"})

    @app.get("/api/settings", dependencies=[Depends(require_read)])
    def get_settings() -> dict[str, Any]:
        with db.connection(cfg.db_path) as conn:
            value = db.get_setting(conn, "ui")
        return value if isinstance(value, dict) else {}

    @app.put("/api/settings", dependencies=[Depends(require_write)])
    async def put_settings(request: Request) -> dict[str, Any]:
        body = await request.body()
        if len(body) > SETTINGS_MAX_BYTES:
            raise HTTPException(413, "settings too large (max 64 KiB)")
        try:
            value = json.loads(body or b"null")
        except ValueError:
            raise HTTPException(400, "invalid JSON") from None
        if not isinstance(value, dict):
            raise HTTPException(400, "settings must be a JSON object")

        def save() -> None:
            with db.connection(cfg.db_path) as conn:
                db.put_setting(conn, "ui", value)

        await run_in_threadpool(save)
        return value

    @app.post("/api/login")
    async def login(request: Request, body: LoginBody) -> JSONResponse:
        check_same_origin(request)
        if not cfg.auth_enabled:
            raise HTTPException(400, "authentication is disabled")
        ip = client_ip(request)
        wait = limiter.retry_after(ip)
        if wait:
            raise HTTPException(429, "too many failed logins, try again later",
                                headers={"retry-after": str(wait)})
        if not auth.check_password(body.password):
            limiter.fail(ip)
            log.warning("Failed login from %s", ip)
            await asyncio.sleep(0.5)  # slow down guessing a little more
            raise HTTPException(401, "wrong password")
        limiter.reset(ip)
        resp = JSONResponse({"ok": True})
        resp.set_cookie(SESSION_COOKIE, auth.make_token(), max_age=SESSION_DAYS * 86400,
                        httponly=True, samesite="strict", secure=request.url.scheme == "https",
                        path="/")
        return resp

    @app.post("/api/logout")
    def logout(request: Request) -> JSONResponse:
        check_same_origin(request)
        resp = JSONResponse({"ok": True})
        resp.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="strict",
                           secure=request.url.scheme == "https")
        return resp

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
                   include_in_schema=False)
    def api_not_found(rest: str) -> Response:
        raise HTTPException(404, "not found")

    # ------------------------------------------------------------ static
    static = Path(cfg.static_dir)
    if static.is_dir():
        app.mount("/", CachedStaticFiles(directory=str(static), html=True), name="static")
    else:
        log.warning("Static directory %s not found; only the API is served", static)

    app.add_middleware(SecurityMiddleware, trust_proxy=cfg.trust_proxy)
    return app


def main() -> None:
    import uvicorn

    cfg = Config.from_env()
    setup_logging(cfg.log_level)
    if not cfg.auth_enabled:
        log.warning("Authentication is DISABLED (RUUVI_AUTH_PASSWORD not set). "
                    "Do not expose this service to the internet without setting a password.")
    elif not cfg.secret_key_from_env:
        log.info("RUUVI_SECRET_KEY not set: sessions are invalidated on restart")
    if cfg.trust_proxy:
        log.info("Trusting X-Forwarded-* headers (RUUVI_TRUST_PROXY=true)")
    log.info("Ruuvi web %s on %s:%d, db=%s, static=%s", __version__, cfg.web_host, cfg.web_port,
             cfg.db_path, cfg.static_dir)

    app = create_app(cfg)
    config = uvicorn.Config(
        app, host=cfg.web_host, port=cfg.web_port,
        log_level=cfg.log_level.lower(), log_config=None,
        access_log=cfg.log_level == "DEBUG",
        proxy_headers=cfg.trust_proxy,
        forwarded_allow_ips="*" if cfg.trust_proxy else None,
        server_header=False, timeout_graceful_shutdown=3,
    )
    server = uvicorn.Server(config)
    original = server.handle_exit

    def handle_exit(sig, frame):  # noqa: ANN001, ANN202
        shutting_down.set()
        original(sig, frame)

    server.handle_exit = handle_exit  # type: ignore[method-assign]
    server.run()


if __name__ == "__main__":
    main()
