"""Environment-variable configuration shared by the collector and the web service."""

from __future__ import annotations

import logging
import os
import re
import secrets
from dataclasses import dataclass, field
from pathlib import Path

MAC_RE = re.compile(r"^[0-9A-F]{2}(:[0-9A-F]{2}){5}$")

_TRUE = {"1", "true", "yes", "on"}


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _env_int(name: str, default: int, minimum: int | None = None, maximum: int | None = None) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        logging.getLogger(__name__).warning("%s=%r is not an integer, using %s", name, raw, default)
        return default
    if minimum is not None and value < minimum:
        value = minimum
    if maximum is not None and value > maximum:
        value = maximum
    return value


def _env_bool(name: str, default: bool = False) -> bool:
    raw = _env(name).lower()
    if not raw:
        return default
    return raw in _TRUE


def normalize_mac(value: str) -> str | None:
    """Return 'AA:BB:CC:DD:EE:FF' or None if the value is not a valid MAC."""
    mac = value.strip().upper().replace("-", ":")
    return mac if MAC_RE.match(mac) else None


def _default_static_dir() -> str:
    # Package lives at <root>/ruuvi, static files at <root>/static. This holds both
    # in Docker (/app/ruuvi + /app/static) and in the repo (app/ruuvi + app/static).
    return str(Path(__file__).resolve().parent.parent / "static")


@dataclass
class Config:
    db_path: str = "/data/ruuvi.db"
    scanner: str = "hci"
    hci_dev: int = 0
    sample_interval: int = 60
    retention_days: int = 90
    allowlist: frozenset[str] = field(default_factory=frozenset)
    auth_password: str = ""
    auth_readonly_public: bool = False
    secret_key: str = field(default_factory=lambda: secrets.token_hex(32))
    secret_key_from_env: bool = False
    trust_proxy: bool = False
    log_level: str = "INFO"
    web_host: str = "0.0.0.0"
    web_port: int = 8080
    static_dir: str = field(default_factory=_default_static_dir)
    data_uid: int = 10001  # owner given to the DB files when the collector runs as root

    @property
    def auth_enabled(self) -> bool:
        return bool(self.auth_password)

    @classmethod
    def from_env(cls) -> "Config":
        allow = set()
        for item in _env("RUUVI_ALLOWLIST").split(","):
            if item.strip():
                mac = normalize_mac(item)
                if mac:
                    allow.add(mac)
                else:
                    logging.getLogger(__name__).warning("Ignoring invalid MAC in RUUVI_ALLOWLIST: %r", item)
        secret = _env("RUUVI_SECRET_KEY")
        return cls(
            db_path=_env("RUUVI_DB", "/data/ruuvi.db"),
            scanner=_env("RUUVI_SCANNER", "hci").lower() or "hci",
            hci_dev=_env_int("RUUVI_HCI_DEV", 0, 0, 63),
            sample_interval=_env_int("RUUVI_SAMPLE_INTERVAL", 60, 1, 86400),
            retention_days=_env_int("RUUVI_RETENTION_DAYS", 90, 1, 36500),
            allowlist=frozenset(allow),
            auth_password=os.environ.get("RUUVI_AUTH_PASSWORD", ""),
            auth_readonly_public=_env_bool("RUUVI_AUTH_READONLY_PUBLIC"),
            secret_key=secret or secrets.token_hex(32),
            secret_key_from_env=bool(secret),
            trust_proxy=_env_bool("RUUVI_TRUST_PROXY"),
            log_level=(_env("RUUVI_LOG_LEVEL", "INFO") or "INFO").upper(),
            web_host=_env("RUUVI_WEB_HOST", "0.0.0.0") or "0.0.0.0",
            web_port=_env_int("RUUVI_WEB_PORT", 8080, 1, 65535),
            static_dir=_env("RUUVI_STATIC_DIR") or _default_static_dir(),
            data_uid=_env_int("RUUVI_DATA_UID", 10001, 0, 2**31 - 1),
        )


def setup_logging(level: str) -> None:
    logging.basicConfig(
        level=getattr(logging, level, logging.INFO),
        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
