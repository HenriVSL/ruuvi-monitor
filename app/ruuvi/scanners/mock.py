"""Simulated RuuviTags for development and demos (RUUVI_SCANNER=mock).

Three tags with stable fake MACs send one packet per second each, encoded as
real Ruuvi payloads so the whole decode -> store -> API path is exercised.
"""

from __future__ import annotations

import asyncio
import math
import random
import struct
import time

from . import PacketCallback, StatusCallback


def encode_df5(temp: float, hum: float, pressure_hpa: float, accel: tuple[float, float, float],
               battery_v: float, tx: int, movement: int, seq: int, mac: str) -> bytes:
    power = ((int(round(battery_v * 1000)) - 1600) << 5) | ((tx + 40) // 2)
    return struct.pack(
        ">BhHHhhhHBH6s", 5,
        int(round(temp / 0.005)), int(round(hum / 0.0025)), int(round(pressure_hpa * 100)) - 50000,
        *(int(round(a * 1000)) for a in accel),
        power, movement & 0xFF, seq & 0xFFFF, bytes.fromhex(mac.replace(":", "")),
    )


def encode_df3(temp: float, hum: float, pressure_hpa: float, accel: tuple[float, float, float],
               battery_v: float) -> bytes:
    t = abs(temp)
    ti, tf = int(t), int(round((t - int(t)) * 100)) % 100
    return struct.pack(
        ">BBBBHhhhH", 3, int(round(hum * 2)) & 0xFF, ti | (0x80 if temp < 0 else 0), tf,
        int(round(pressure_hpa * 100)) - 50000, *(int(round(a * 1000)) for a in accel),
        int(round(battery_v * 1000)),
    )


class _Tag:
    def __init__(self, mac: str, fmt: int, base_t: float, amp_t: float, base_h: float,
                 rssi: int, battery: float, phase: float):
        self.mac, self.fmt = mac, fmt
        self.base_t, self.amp_t, self.base_h = base_t, amp_t, base_h
        self.rssi_base, self.battery, self.phase = rssi, battery, phase
        self.noise_t = 0.0
        self.noise_h = 0.0
        self.seq = random.randint(0, 60000)
        self.movement = random.randint(0, 50)

    def packet(self, now: float) -> tuple[int, bytes]:
        day = 2 * math.pi * (now % 86400) / 86400
        # Mean-reverting random walk on top of a daily sine wave.
        self.noise_t = self.noise_t * 0.98 + random.gauss(0, 0.03)
        self.noise_h = self.noise_h * 0.98 + random.gauss(0, 0.1)
        temp = self.base_t + self.amp_t * math.sin(day + self.phase) + self.noise_t
        hum = min(100.0, max(0.0, self.base_h - 0.8 * self.amp_t * math.sin(day + self.phase) + self.noise_h))
        pressure = 1010 + 8 * math.sin(2 * math.pi * now / (3 * 86400)) + random.gauss(0, 0.02)
        if random.random() < 0.002:
            self.movement += 1
        self.seq = (self.seq + 1) % 65535
        accel = (random.gauss(0, 0.004), random.gauss(0, 0.004), 1.0 + random.gauss(0, 0.004))
        rssi = self.rssi_base + random.randint(-4, 4)
        if self.fmt == 3:
            return rssi, encode_df3(temp, hum, pressure, accel, self.battery)
        return rssi, encode_df5(temp, hum, pressure, accel, self.battery, 4,
                                self.movement, self.seq, self.mac)


class MockScanner:
    backend = "mock"

    def __init__(self) -> None:
        self.tags = [
            _Tag("F0:0D:00:00:00:01", 5, 21.5, 1.0, 38.0, -62, 2.98, 0.0),   # living room
            _Tag("F0:0D:00:00:00:02", 5, -5.0, 4.0, 85.0, -84, 2.41, 1.0),   # outdoor, low battery
            _Tag("F0:0D:00:00:00:03", 3, 4.0, 0.5, 60.0, -75, 2.85, 2.0),    # fridge, old firmware (DF3)
        ]

    async def run(self, on_packet: PacketCallback, on_status: StatusCallback) -> None:
        on_status("scanning", "mock", f"Simulating {len(self.tags)} RuuviTags")
        while True:
            now = time.time()
            for tag in self.tags:
                rssi, payload = tag.packet(now)
                on_packet(tag.mac, rssi, payload)
            await asyncio.sleep(1.0)
