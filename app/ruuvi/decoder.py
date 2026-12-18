"""Decoders for RuuviTag / Ruuvi Air BLE manufacturer data.

Input is the manufacturer-specific data *after* the 2-byte company id 0x0499
(i.e. the first byte is the data format). Output is a dict whose keys match the
column names in the database (see db.py), or None if the payload is not a
supported/valid Ruuvi packet.

References: https://docs.ruuvi.com/communication/bluetooth-advertisements
  - Data format 3 (RAWv1)  - deprecated, still sent by old firmware
  - Data format 5 (RAWv2)  - current RuuviTag format
  - Data format 6          - Ruuvi Air, legacy (BT4) advertisement, best-effort
  - Data format E1         - Ruuvi Air, extended (BT5) advertisement, best-effort

"Not available" sentinel values defined by the spec are mapped to None.
"""

from __future__ import annotations

import math
import struct
from typing import Any

RUUVI_COMPANY_ID = 0x0499

# All keys a decoded packet may contain; missing ones are None.
FIELDS = (
    "data_format", "temperature", "humidity", "pressure",
    "accel_x", "accel_y", "accel_z", "battery", "tx_power",
    "movement_counter", "measurement_seq", "mac",
    "pm25", "co2", "voc", "nox", "luminosity",
)


def _empty(fmt: int) -> dict[str, Any]:
    d: dict[str, Any] = dict.fromkeys(FIELDS)
    d["data_format"] = fmt
    return d


def _mac(raw: bytes) -> str | None:
    if all(b == 0xFF for b in raw):
        return None
    return ":".join(f"{b:02X}" for b in raw)


# --------------------------------------------------------------------------- #
# Data format 3 (RAWv1), 14 bytes
# --------------------------------------------------------------------------- #
def decode_df3(data: bytes) -> dict[str, Any] | None:
    if len(data) < 14:
        return None
    d = _empty(3)
    hum_raw = data[1]
    temp_int = data[2]
    temp_frac = data[3]
    pressure_raw, ax, ay, az, batt_mv = struct.unpack(">HhhhH", data[4:14])

    d["humidity"] = hum_raw * 0.5
    # Temperature: bit 7 of the integer byte is the sign, fraction is 1/100 degrees.
    temp = (temp_int & 0x7F) + temp_frac / 100.0
    d["temperature"] = round(-temp if temp_int & 0x80 else temp, 2)
    d["pressure"] = round((pressure_raw + 50000) / 100.0, 2)
    d["accel_x"] = ax / 1000.0
    d["accel_y"] = ay / 1000.0
    d["accel_z"] = az / 1000.0
    d["battery"] = batt_mv / 1000.0
    return d


# --------------------------------------------------------------------------- #
# Data format 5 (RAWv2), 24 bytes
# --------------------------------------------------------------------------- #
def decode_df5(data: bytes) -> dict[str, Any] | None:
    if len(data) < 24:
        return None
    d = _empty(5)
    (temp, hum, pres, ax, ay, az, power, move, seq) = struct.unpack(">hHHhhhHBH", data[1:18])

    if temp != -0x8000:
        d["temperature"] = round(temp * 0.005, 3)
    if hum != 0xFFFF:
        d["humidity"] = round(hum * 0.0025, 4)
    if pres != 0xFFFF:
        d["pressure"] = round((pres + 50000) / 100.0, 2)
    if ax != -0x8000:
        d["accel_x"] = ax / 1000.0
    if ay != -0x8000:
        d["accel_y"] = ay / 1000.0
    if az != -0x8000:
        d["accel_z"] = az / 1000.0
    batt = power >> 5  # 11 bits, mV above 1600
    tx = power & 0x1F  # 5 bits, dBm = -40 + 2*n
    if batt != 0x7FF:
        d["battery"] = (batt + 1600) / 1000.0
    if tx != 0x1F:
        d["tx_power"] = -40 + 2 * tx
    if move != 0xFF:
        d["movement_counter"] = move
    if seq != 0xFFFF:
        d["measurement_seq"] = seq
    d["mac"] = _mac(data[18:24])
    return d


# --------------------------------------------------------------------------- #
# Ruuvi Air formats (best-effort). Implemented from the published format
# descriptions; not verified against real hardware here. Values that are
# not available map to None like above.
# --------------------------------------------------------------------------- #
def _air_common(d: dict[str, Any], temp: int, hum: int, pres: int) -> None:
    if temp != -0x8000:
        d["temperature"] = round(temp * 0.005, 3)
    if hum != 0xFFFF:
        d["humidity"] = round(hum * 0.0025, 4)
    if pres != 0xFFFF:
        d["pressure"] = round((pres + 50000) / 100.0, 2)


def _df6_luminosity(code: int) -> float | None:
    # Format 6 packs lux logarithmically into one byte: 0..254 maps to 0..65535 lux.
    if code == 0xFF:
        return None
    delta = math.log(65535 + 1) / 254
    return round(math.exp(code * delta) - 1, 1)


def decode_df6(data: bytes) -> dict[str, Any] | None:
    """Ruuvi Air legacy advertisement (20 bytes).

    Layout: 0 fmt | 1-2 temp int16*0.005 | 3-4 hum u16*0.0025 | 5-6 pressure u16+50000 Pa
    | 7-8 PM2.5 u16*0.1 | 9-10 CO2 u16 ppm | 11 VOC index bits 8..1 | 12 NOx index bits 8..1
    | 13 luminosity (log) | 14 reserved | 15 sequence (low 8 bits) | 16 flags
    (bit7 = VOC bit0, bit6 = NOx bit0) | 17-19 lowest 3 bytes of MAC.
    """
    if len(data) < 20:
        return None
    d = _empty(6)
    temp, hum, pres, pm25, co2 = struct.unpack(">hHHHH", data[1:11])
    _air_common(d, temp, hum, pres)
    if pm25 != 0xFFFF:
        d["pm25"] = round(pm25 * 0.1, 1)
    if co2 != 0xFFFF:
        d["co2"] = float(co2)
    flags = data[16]
    voc = (data[11] << 1) | ((flags >> 7) & 1)
    nox = (data[12] << 1) | ((flags >> 6) & 1)
    if voc != 0x1FF:
        d["voc"] = float(voc)
    if nox != 0x1FF:
        d["nox"] = float(nox)
    d["luminosity"] = _df6_luminosity(data[13])
    d["measurement_seq"] = data[15]
    # Only 3 MAC bytes are present; the full address comes from the BLE report.
    return d


def decode_dfE1(data: bytes) -> dict[str, Any] | None:
    """Ruuvi Air extended advertisement (40 bytes, needs BT5 extended scanning).

    Layout: 0 fmt 0xE1 | 1-2 temp | 3-4 hum | 5-6 pressure | 7-8 PM1.0 | 9-10 PM2.5
    | 11-12 PM4.0 | 13-14 PM10 (all PM u16*0.1) | 15-16 CO2 u16 | 17 VOC bits 8..1
    | 18 NOx bits 8..1 | 19-21 luminosity u24*0.01 lux | 22-24 reserved
    | 25-27 sequence u24 | 28 flags (bit7 VOC bit0, bit6 NOx bit0) | 29-33 reserved | 34-39 MAC.
    Only PM2.5 is stored (schema has no PM1/4/10 columns).
    """
    if len(data) < 40:
        return None
    d = _empty(0xE1)
    temp, hum, pres = struct.unpack(">hHH", data[1:7])
    _air_common(d, temp, hum, pres)
    pm25 = struct.unpack(">H", data[9:11])[0]
    co2 = struct.unpack(">H", data[15:17])[0]
    if pm25 != 0xFFFF:
        d["pm25"] = round(pm25 * 0.1, 1)
    if co2 != 0xFFFF:
        d["co2"] = float(co2)
    flags = data[28]
    voc = (data[17] << 1) | ((flags >> 7) & 1)
    nox = (data[18] << 1) | ((flags >> 6) & 1)
    if voc != 0x1FF:
        d["voc"] = float(voc)
    if nox != 0x1FF:
        d["nox"] = float(nox)
    lum = int.from_bytes(data[19:22], "big")
    if lum != 0xFFFFFF:
        d["luminosity"] = round(lum * 0.01, 2)
    seq = int.from_bytes(data[25:28], "big")
    if seq != 0xFFFFFF:
        d["measurement_seq"] = seq
    d["mac"] = _mac(data[34:40])
    return d


_DECODERS = {3: decode_df3, 5: decode_df5, 6: decode_df6, 0xE1: decode_dfE1}


def decode(data: bytes) -> dict[str, Any] | None:
    """Decode Ruuvi manufacturer data (bytes after company id). None if unsupported."""
    if not data:
        return None
    fn = _DECODERS.get(data[0])
    if fn is None:
        return None
    try:
        return fn(bytes(data))
    except (struct.error, IndexError, ValueError):
        return None


def extract_ruuvi_payload(ad: bytes) -> bytes | None:
    """Walk BLE AD structures and return Ruuvi manufacturer data (after company id)."""
    i = 0
    n = len(ad)
    while i < n:
        length = ad[i]
        if length == 0:
            break
        end = i + 1 + length
        if end > n:
            break
        ad_type = ad[i + 1]
        if ad_type == 0xFF and length >= 3:
            company = ad[i + 2] | (ad[i + 3] << 8)
            if company == RUUVI_COMPANY_ID:
                return bytes(ad[i + 4:end])
        i = end
    return None


# --------------------------------------------------------------------------- #
# Derived values (used by the web API)
# --------------------------------------------------------------------------- #
def dew_point(temp_c: float | None, rh: float | None) -> float | None:
    """Dew point in degrees C using the Magnus formula (Sonntag 1990 constants)."""
    if temp_c is None or rh is None or rh <= 0:
        return None
    a, b = 17.62, 243.12
    rh = min(rh, 100.0)
    gamma = math.log(rh / 100.0) + a * temp_c / (b + temp_c)
    return round(b * gamma / (a - gamma), 2)


def absolute_humidity(temp_c: float | None, rh: float | None) -> float | None:
    """Absolute humidity in g/m^3."""
    if temp_c is None or rh is None or rh < 0:
        return None
    rh = min(rh, 100.0)
    svp = 6.112 * math.exp(17.67 * temp_c / (temp_c + 243.5))  # hPa
    return round(svp * rh * 2.1674 / (273.15 + temp_c), 2)
