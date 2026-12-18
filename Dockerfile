# syntax=docker/dockerfile:1
#
# Ruuvi Monitor — one image used by both services (collector + web).
#
# The base image is pinned by tag. `./ruuvi.sh update` rebuilds with --pull so
# you pick up Debian/Python security patches for that tag. For fully
# reproducible builds you can pin the digest too, e.g.
#   ARG PYTHON_IMAGE=python:3.13-slim@sha256:<digest>
# (get it with: docker buildx imagetools inspect python:3.13-slim) — but then
# you must bump the digest yourself (Dependabot can do it, see .github/).
ARG PYTHON_IMAGE=python:3.13-slim

# ---------------------------------------------------------------------------
# Builder: create a virtualenv with the pinned dependencies.
# ---------------------------------------------------------------------------
FROM ${PYTHON_IMAGE} AS builder

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1

# libcap2-bin provides `setcap`, used below to give ONE copy of the python
# binary the two capabilities the BLE collector needs (see "Capabilities").
RUN apt-get update \
 && apt-get install -y --no-install-recommends libcap2-bin \
 && rm -rf /var/lib/apt/lists/*

RUN python -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH

COPY app/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --upgrade pip \
 && pip install --no-cache-dir -r /tmp/requirements.txt \
 && pip uninstall -y pip
# ^ pip isn't needed at runtime; dropping it removes its vendored libraries
#   (urllib3, msgpack, ...) from the image and from vulnerability scans.

# Capabilities: the collector opens a raw HCI Bluetooth socket and sends LE
# scan commands, which needs CAP_NET_RAW (+ CAP_NET_ADMIN to bring the adapter
# up). Docker only puts cap_add capabilities into the *effective* set for
# uid 0; a non-root process gets them only in its bounding set. Instead of
# running the collector as root we give a dedicated interpreter copy
# (`python-ble`) file capabilities. Only the collector service runs it; the
# web service uses the normal, capability-free `python`.
RUN cp "$(readlink -f /usr/local/bin/python3)" /opt/venv/bin/python-ble \
 && setcap cap_net_raw,cap_net_admin+eip /opt/venv/bin/python-ble \
 && getcap /opt/venv/bin/python-ble

# ---------------------------------------------------------------------------
# Runtime image
# ---------------------------------------------------------------------------
FROM ${PYTHON_IMAGE}

ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown
LABEL org.opencontainers.image.title="ruuvi-monitor" \
      org.opencontainers.image.description="RuuviTag BLE scanner, logger and web dashboard" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.base.name="python:3.13-slim"

ENV PYTHONPATH=/app \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH=/opt/venv/bin:$PATH \
    RUUVI_DB=/data/ruuvi.db

# Apply Debian security updates newer than the base image tag, and remove
# pip/ensurepip from the system Python (not needed at runtime).
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb \
 && rm -rf /usr/local/bin/pip* \
           /usr/local/lib/python3*/site-packages/pip \
           /usr/local/lib/python3*/site-packages/pip-* \
           /usr/local/lib/python3*/ensurepip

# Unprivileged runtime user. Also strip setuid/setgid bits from everything in
# the image: the collector cannot use no-new-privileges (it would block the
# file capabilities above), so make sure there is nothing to escalate with.
RUN groupadd --system --gid 10001 ruuvi \
 && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent \
            --no-create-home --shell /usr/sbin/nologin ruuvi \
 && { find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null || true; } \
 && mkdir -p /data \
 && chown 10001:10001 /data \
 && chmod 0750 /data

# COPY preserves the security.capability xattr set in the builder; fail the
# build loudly if a builder ever drops it.
COPY --from=builder /opt/venv /opt/venv
RUN python -c "import os; os.getxattr('/opt/venv/bin/python-ble', 'security.capability')" \
 || { echo 'python-ble lost its file capabilities' >&2; exit 1; }
COPY app/ruuvi /app/ruuvi
COPY app/static /app/static

WORKDIR /app
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8080

# Healthcheck for the web service. The collector overrides it in compose.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=4).status == 200 else 1)"]

CMD ["python", "-m", "ruuvi.web"]
