import pytest

from ruuvi.decoder import absolute_humidity, decode, dew_point, extract_ruuvi_payload
from ruuvi.scanners.hci import parse_le_meta
from ruuvi.scanners.mock import encode_df3, encode_df5


def h(s: str) -> bytes:
    return bytes.fromhex(s)


def test_df5_valid():
    d = decode(h("0512FC5394C37C0004FFFC040CAC364200CDCBB8334C884F"))
    assert d["data_format"] == 5
    assert d["temperature"] == pytest.approx(24.3)
    assert d["humidity"] == pytest.approx(53.49)
    assert d["pressure"] == pytest.approx(1000.44)
    assert (d["accel_x"], d["accel_y"], d["accel_z"]) == pytest.approx((0.004, -0.004, 1.036))
    assert d["battery"] == pytest.approx(2.977)
    assert d["tx_power"] == 4
    assert d["movement_counter"] == 66
    assert d["measurement_seq"] == 205
    assert d["mac"] == "CB:B8:33:4C:88:4F"


def test_df5_max():
    d = decode(h("057FFFFFFEFFFE7FFF7FFF7FFFFFDEFEFFFECBB8334C884F"))
    assert d["temperature"] == pytest.approx(163.835)
    assert d["humidity"] == pytest.approx(163.835)
    assert d["pressure"] == pytest.approx(1155.34)
    assert (d["accel_x"], d["accel_y"], d["accel_z"]) == pytest.approx((32.767, 32.767, 32.767))
    assert d["battery"] == pytest.approx(3.646)
    assert d["tx_power"] == 20
    assert d["movement_counter"] == 254
    assert d["measurement_seq"] == 65534


def test_df5_min():
    d = decode(h("058001000000008001800180010000000000CBB8334C884F"))
    assert d["temperature"] == pytest.approx(-163.835)
    assert d["humidity"] == pytest.approx(0.0)
    assert d["pressure"] == pytest.approx(500.0)
    assert (d["accel_x"], d["accel_y"], d["accel_z"]) == pytest.approx((-32.767, -32.767, -32.767))
    assert d["battery"] == pytest.approx(1.6)
    assert d["tx_power"] == -40
    assert d["movement_counter"] == 0
    assert d["measurement_seq"] == 0


def test_df5_invalid_values_are_none():
    d = decode(h("058000FFFFFFFF800080008000FFFFFFFFFFFFFFFFFFFFFF"))
    assert d["data_format"] == 5
    for k in ("temperature", "humidity", "pressure", "accel_x", "accel_y", "accel_z",
              "battery", "tx_power", "movement_counter", "measurement_seq", "mac"):
        assert d[k] is None, k


def test_df3_valid():
    d = decode(h("03291A1ECE1EFC18F94202CA0B53"))
    assert d["data_format"] == 3
    assert d["temperature"] == pytest.approx(26.3)
    assert d["humidity"] == pytest.approx(20.5)
    assert d["pressure"] == pytest.approx(1027.66)
    assert (d["accel_x"], d["accel_y"], d["accel_z"]) == pytest.approx((-1.0, -1.726, 0.714))
    assert d["battery"] == pytest.approx(2.899)
    assert d["measurement_seq"] is None


def test_df3_max_and_negative():
    d = decode(h("03FF7F63FFFF7FFF7FFF7FFFFFFF"))
    assert d["temperature"] == pytest.approx(127.99)
    assert d["humidity"] == pytest.approx(127.5)
    assert d["pressure"] == pytest.approx(1155.35)
    assert d["battery"] == pytest.approx(65.535)
    d = decode(h("0300FF63000080018001800100 00".replace(" ", "")))
    assert d["temperature"] == pytest.approx(-127.99)
    assert d["pressure"] == pytest.approx(500.0)
    assert d["accel_x"] == pytest.approx(-32.767)


def test_unsupported_and_short():
    assert decode(b"") is None
    assert decode(h("04AABB")) is None  # format 4 (URL) not supported
    assert decode(h("0512FC")) is None  # truncated


def test_df6_best_effort():
    payload = bytes([6]) + bytes.fromhex("12FC" "5394" "C37C" "0064" "0320" "32" "05" "80" "00" "2A" "C0" "AABBCC")
    d = decode(payload)
    assert d["data_format"] == 6
    assert d["temperature"] == pytest.approx(24.3)
    assert d["pm25"] == pytest.approx(10.0)
    assert d["co2"] == 800
    assert d["voc"] == 101   # 0x32<<1 | 1
    assert d["nox"] == 11    # 0x05<<1 | 1
    assert d["measurement_seq"] == 0x2A
    assert d["luminosity"] > 0


def test_dfE1_best_effort():
    b = bytearray(40)
    b[0] = 0xE1
    b[1:3] = (4860).to_bytes(2, "big")
    b[3:5] = (21396).to_bytes(2, "big")
    b[5:7] = (50044).to_bytes(2, "big")
    b[9:11] = (123).to_bytes(2, "big")
    b[15:17] = (650).to_bytes(2, "big")
    b[17], b[18], b[28] = 50, 0xFF, 0x40  # NOx = 0x1FF -> invalid
    b[19:22] = (12345).to_bytes(3, "big")
    b[25:28] = (777).to_bytes(3, "big")
    b[34:40] = bytes.fromhex("CBB8334C884F")
    d = decode(bytes(b))
    assert d["data_format"] == 0xE1
    assert d["temperature"] == pytest.approx(24.3)
    assert d["pm25"] == pytest.approx(12.3)
    assert d["co2"] == 650
    assert d["voc"] == 100
    assert d["nox"] is None
    assert d["luminosity"] == pytest.approx(123.45)
    assert d["measurement_seq"] == 777
    assert d["mac"] == "CB:B8:33:4C:88:4F"


def test_mock_encoders_roundtrip():
    d = decode(encode_df5(-5.25, 85.5, 1012.34, (0.01, -0.02, 1.0), 2.41, 4, 7, 1234, "F0:0D:00:00:00:02"))
    assert d["temperature"] == pytest.approx(-5.25)
    assert d["humidity"] == pytest.approx(85.5)
    assert d["pressure"] == pytest.approx(1012.34)
    assert d["battery"] == pytest.approx(2.41)
    assert d["mac"] == "F0:0D:00:00:00:02"
    d = decode(encode_df3(-3.5, 60.0, 1001.0, (0, 0, 1), 2.9))
    assert d["temperature"] == pytest.approx(-3.5)
    assert d["humidity"] == pytest.approx(60.0)


def test_extract_payload_and_hci_report_parsing():
    mfg = h("0512FC5394C37C0004FFFC040CAC364200CDCBB8334C884F")
    ad = bytes([2, 0x01, 0x06]) + bytes([len(mfg) + 3, 0xFF, 0x99, 0x04]) + mfg
    assert extract_ruuvi_payload(ad) == mfg
    assert extract_ruuvi_payload(bytes([2, 0x01, 0x06, 5, 0xFF, 0x4C, 0x00, 1, 2])) is None
    # LE Advertising Report: subevent, num, evt_type, addr_type, addr(LE), len, data, rssi
    addr = bytes(reversed(h("CBB8334C884F")))
    params = bytes([0x02, 1, 0x03, 0x01]) + addr + bytes([len(ad)]) + ad + bytes([0xB5])
    reports = parse_le_meta(params)
    assert reports == [("CB:B8:33:4C:88:4F", -75, ad)]
    # Extended report
    ext = (bytes([0x0D, 1]) + (0x0010).to_bytes(2, "little") + bytes([1]) + addr
           + bytes([1, 0, 0xFF, 0x7F, 0xC0]) + b"\x00\x00" + bytes([0]) + b"\x00" * 6
           + bytes([len(ad)]) + ad)
    assert parse_le_meta(ext) == [("CB:B8:33:4C:88:4F", -64, ad)]


def test_dew_point_and_abs_humidity():
    assert dew_point(20.0, 50.0) == pytest.approx(9.26, abs=0.05)
    assert absolute_humidity(20.0, 50.0) == pytest.approx(8.63, abs=0.05)
    assert dew_point(None, 50) is None
    assert dew_point(20, 0) is None
