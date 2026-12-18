import time

import pytest
from fastapi.testclient import TestClient

from ruuvi import db
from ruuvi.config import Config
from ruuvi.web import create_app

MAC = "AA:BB:CC:DD:EE:01"
MAC2 = "AA:BB:CC:DD:EE:02"
SAME = {"Origin": "http://testserver"}


def make_client(tmp_path, **kw) -> TestClient:
    cfg = Config(db_path=str(tmp_path / "r.db"), static_dir=str(tmp_path / "static"), **kw)
    (tmp_path / "static").mkdir(exist_ok=True)
    (tmp_path / "static" / "index.html").write_text("<!doctype html><title>x</title>")
    return TestClient(create_app(cfg))


def seed(path: str, now: int | None = None) -> int:
    now = now or int(time.time())
    with db.connection(path) as c:
        db.upsert_sensor(c, MAC, now - 10, {"data_format": 5, "temperature": 20.0, "humidity": 50.0,
                                            "pressure": 1000.0, "battery": 2.9, "rssi": -60})
        db.upsert_sensor(c, MAC2, now - 1000, {"data_format": 3, "temperature": -5.0, "humidity": 80.0})
        for i in range(120):
            ts = now - 7200 + i * 60
            for m, t in ((MAC, 20 + i / 100), (MAC2, -5 - i / 100)):
                db.insert_measurement(c, m, ts, {"temperature": t, "humidity": 50.0, "pressure": 1000.0,
                                                 "battery": 2.9, "rssi": -60})
        db.set_status(c, "mock", "mock", "scanning", "ok", 42)
    return now


@pytest.fixture
def client(tmp_path):
    c = make_client(tmp_path)
    seed(str(tmp_path / "r.db"))
    return c


def test_health_status_headers(client):
    r = client.get("/api/health")
    assert r.json() == {"ok": True}
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"
    st = client.get("/api/status").json()
    assert st["collector"]["state"] == "scanning"
    assert st["collector"]["stale"] is False
    assert st["auth"] == {"enabled": False, "logged_in": False, "readonly_public": False,
                          "can_view": True, "can_edit": True}
    assert st["version"] == "1.0.0"


def test_no_docs_endpoints(client):
    for p in ("/docs", "/redoc", "/openapi.json", "/api/nope"):
        assert client.get(p).status_code == 404


def test_static_index(client):
    r = client.get("/")
    assert r.status_code == 200 and "<title>" in r.text
    assert r.headers["cache-control"] == "no-cache"


def test_sensors_list(client):
    s = client.get("/api/sensors").json()
    assert [x["mac"] for x in s] == [MAC, MAC2]
    a = s[0]
    assert a["online"] is True and s[1]["online"] is False
    assert a["hidden"] is False
    assert a["dew_point"] == pytest.approx(9.26, abs=0.05)
    assert a["abs_humidity"] == pytest.approx(8.63, abs=0.05)


def test_patch_and_validation(client):
    r = client.patch(f"/api/sensors/{MAC.lower()}", json={"name": "  Living room ", "color": "#AABBCC",
                                                           "hidden": True, "sort_order": 3}, headers=SAME)
    assert r.status_code == 200, r.text
    j = r.json()
    assert (j["name"], j["color"], j["hidden"], j["sort_order"]) == ("Living room", "#aabbcc", True, 3)
    assert client.patch(f"/api/sensors/{MAC}", json={"color": "red"}, headers=SAME).status_code == 422
    assert client.patch(f"/api/sensors/{MAC}", json={"name": "x" * 65}, headers=SAME).status_code == 422
    assert client.patch(f"/api/sensors/{MAC}", json={"bogus": 1}, headers=SAME).status_code == 422
    assert client.patch("/api/sensors/not-a-mac", json={}, headers=SAME).status_code == 400
    assert client.patch("/api/sensors/00:00:00:00:00:00", json={"name": "a"}, headers=SAME).status_code == 404
    # null resets name/color
    j = client.patch(f"/api/sensors/{MAC}", json={"name": None, "color": None}, headers=SAME).json()
    assert j["name"] is None and j["color"] is None


def test_csrf_rejected(client):
    bad = client.patch(f"/api/sensors/{MAC}", json={"name": "x"}, headers={"Origin": "http://evil.example"})
    assert bad.status_code == 403
    bad = client.put("/api/settings", json={}, headers={"Sec-Fetch-Site": "cross-site"})
    assert bad.status_code == 403
    ok = client.put("/api/settings", json={"a": 1}, headers={"Sec-Fetch-Site": "same-origin"})
    assert ok.status_code == 200


def test_settings_roundtrip_and_limits(client):
    assert client.get("/api/settings").json() == {}
    body = {"alerts": {MAC: {"temperature": {"min": 10, "max": 30}}}, "units": {"temp": "C"}}
    assert client.put("/api/settings", json=body, headers=SAME).json() == body
    assert client.get("/api/settings").json() == body
    assert client.put("/api/settings", json=[1, 2], headers=SAME).status_code == 400
    big = {"x": "a" * (70 * 1024)}
    assert client.put("/api/settings", json=big, headers=SAME).status_code == 413
    assert client.put("/api/settings", json={"x": "a" * 200_000}, headers=SAME).status_code == 413


def test_history_raw(client):
    now = int(time.time())
    r = client.get(f"/api/sensors/{MAC}/history",
                   params={"from": now - 3 * 3600, "to": now, "fields": "temperature,dew_point,accel_x"})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["resolution"] == "raw"
    assert len(j["ts"]) == 120 == len(j["temperature"]) == len(j["dew_point"]) == len(j["accel_x"])
    assert j["ts"] == sorted(j["ts"])
    assert j["accel_x"][0] is None


def test_history_hourly(client):
    now = int(time.time())
    j = client.get(f"/api/sensors/{MAC}/history",
                   params={"from": now - 30 * 86400, "to": now, "fields": "temperature,battery,accel_x"}).json()
    assert j["resolution"] == "hour"
    assert 2 <= len(j["ts"]) <= 3
    for k in ("temperature", "temperature_min", "temperature_max", "battery", "accel_x"):
        assert len(j[k]) == len(j["ts"])
    assert "battery_min" not in j
    assert all(v is None for v in j["accel_x"])
    assert all(lo <= hi for lo, hi in zip(j["temperature_min"], j["temperature_max"]))


def test_history_validation(client):
    u = f"/api/sensors/{MAC}/history"
    assert client.get(u, params={"fields": "password"}).status_code == 400
    assert client.get(u, params={"from": 10, "to": 5}).status_code == 400
    assert client.get(u, params={"from": 0, "to": 11 * 366 * 86400}).status_code == 400
    assert client.get(u, params={"from": "abc"}).status_code == 422
    assert client.get(u, params={"resolution": "minute"}).status_code == 422


def test_compare_history(client):
    now = int(time.time())
    j = client.get("/api/history", params={"from": now - 3 * 3600, "to": now, "field": "temperature"}).json()
    assert j["resolution"] == "raw"
    assert set(j["series"]) == {MAC, MAC2}
    assert all(len(v) == len(j["ts"]) for v in j["series"].values())
    assert all(ts % j["bucket"] == 0 for ts in j["ts"])
    j = client.get("/api/history", params={"field": "humidity", "resolution": "hour", "macs": MAC.lower()}).json()
    assert list(j["series"]) == [MAC]


def test_export_csv(client):
    r = client.get(f"/api/sensors/{MAC}/export.csv")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/csv")
    assert "attachment" in r.headers["content-disposition"]
    lines = r.text.strip().splitlines()
    assert lines[0].startswith("timestamp,time_utc,temperature")
    assert len(lines) == 121


def test_delete(client, tmp_path):
    assert client.delete(f"/api/sensors/{MAC}", headers=SAME).status_code == 200
    assert client.delete(f"/api/sensors/{MAC}", headers=SAME).status_code == 404
    with db.connection(str(tmp_path / "r.db")) as c:
        assert c.execute("SELECT COUNT(*) FROM measurements WHERE mac=?", (MAC,)).fetchone()[0] == 0


def test_login_disabled(client):
    assert client.post("/api/login", json={"password": "x"}, headers=SAME).status_code == 400


def test_auth_enabled(tmp_path):
    c = make_client(tmp_path, auth_password="hunter2")
    seed(str(tmp_path / "r.db"))
    assert c.get("/api/health").status_code == 200
    assert c.get("/api/status").json()["auth"]["enabled"] is True
    assert c.get("/api/sensors").status_code == 401
    assert c.get("/api/stream").status_code == 401
    assert c.get("/").status_code == 200  # static login page is public
    assert c.patch(f"/api/sensors/{MAC}", json={"name": "x"}, headers=SAME).status_code == 401
    assert c.post("/api/login", json={"password": "wrong"}, headers=SAME).status_code == 401
    r = c.post("/api/login", json={"password": "hunter2"}, headers=SAME)
    assert r.status_code == 200
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie
    assert c.get("/api/status").json()["auth"]["logged_in"] is True
    assert c.get("/api/sensors").status_code == 200
    assert c.patch(f"/api/sensors/{MAC}", json={"name": "x"}, headers=SAME).status_code == 200
    # login CSRF is checked too
    assert c.post("/api/login", json={"password": "hunter2"},
                  headers={"Origin": "http://evil.example"}).status_code == 403
    c.post("/api/logout", headers=SAME)
    assert c.get("/api/sensors").status_code == 401


def test_tampered_cookie(tmp_path):
    c = make_client(tmp_path, auth_password="pw")
    c.cookies.set("ruuvi_session", f"v1.{int(time.time()) + 999}.deadbeef")
    assert c.get("/api/sensors").status_code == 401


def test_readonly_public(tmp_path):
    c = make_client(tmp_path, auth_password="pw", auth_readonly_public=True)
    seed(str(tmp_path / "r.db"))
    assert c.get("/api/sensors").status_code == 200
    st = c.get("/api/status").json()["auth"]
    assert st["readonly_public"] is True and st["can_view"] is True and st["can_edit"] is False
    assert c.put("/api/settings", json={}, headers=SAME).status_code == 401


def test_login_rate_limit(tmp_path):
    c = make_client(tmp_path, auth_password="pw")
    for _ in range(5):
        assert c.post("/api/login", json={"password": "nope"}, headers=SAME).status_code == 401
    r = c.post("/api/login", json={"password": "pw"}, headers=SAME)
    assert r.status_code == 429
    assert int(r.headers["retry-after"]) > 0
