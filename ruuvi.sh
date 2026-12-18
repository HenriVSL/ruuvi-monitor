#!/usr/bin/env bash
# ruuvi.sh — one script for running and maintaining Ruuvi Monitor.
#
#   ./ruuvi.sh help            list commands
#   ./ruuvi.sh update          backup + pull code + rebuild with patched base image + restart
#   ./ruuvi.sh backup          consistent SQLite backup to ./backups/
#   ./ruuvi.sh audit           scan dependencies and the image for known vulnerabilities
#
# Works from any directory: it always operates on the project it lives in.
# Needs only bash, docker (with compose v2+) and standard coreutils/gzip.
set -euo pipefail

cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"

# ---------------------------------------------------------------------------
# Settings (overridable via environment or .env)
# ---------------------------------------------------------------------------
IMAGE="ruuvi-monitor:latest"
BASE_IMAGE="python:3.13-slim"
TRIVY_IMAGE="aquasec/trivy:0.77.0"        # pinned; bump deliberately
PIP_AUDIT_VERSION="2.10.1"                # pinned; bump deliberately
BACKUP_DIR="./backups"
HEALTH_TIMEOUT=180                         # seconds to wait for "healthy"
MAX_IMAGE_AGE_DAYS=30                      # status warns when older

# Read KEY from the environment first, then from .env, else use a default.
# (.env is parsed, never sourced, so odd values can't execute anything.)
env_get() {
  local key=$1 default=${2-} line
  if [[ -n ${!key-} ]]; then printf '%s' "${!key}"; return; fi
  if [[ -f .env ]]; then
    line=$(grep -E "^[[:space:]]*${key}=" .env | tail -n1 || true)
    if [[ -n $line ]]; then
      line=${line#*=}; line=${line%\"}; line=${line#\"}; line=${line%\'}; line=${line#\'}
      if [[ -n $line ]]; then printf '%s' "$line"; return; fi
    fi
  fi
  printf '%s' "$default"
}

BACKUP_KEEP=$(env_get BACKUP_KEEP 14)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
if [[ -t 1 ]]; then
  C_B=$'\e[1m'; C_G=$'\e[32m'; C_Y=$'\e[33m'; C_R=$'\e[31m'; C_0=$'\e[0m'
else
  C_B=""; C_G=""; C_Y=""; C_R=""; C_0=""
fi
info() { printf '%s==>%s %s\n' "$C_B" "$C_0" "$*"; }
ok()   { printf '%s ok%s %s\n' "$C_G" "$C_0" "$*"; }
warn() { printf '%swarn%s %s\n' "$C_Y" "$C_0" "$*" >&2; }
die()  { printf '%serror%s %s\n' "$C_R" "$C_0" "$*" >&2; exit 1; }

dc() { docker compose "$@"; }

# Is the given compose service's container running?
running() { [[ -n $(dc ps --status running -q "$1" 2>/dev/null) ]]; }

# Does the data volume exist yet (i.e. has the app ever been started)?
volume_exists() { docker volume inspect ruuvi-data >/dev/null 2>&1; }

# Run python inside the web container: exec if it runs, else a throwaway one.
# Extra args are passed to python; stdin/stdout are passed through (-T).
web_python() {
  if running web; then
    dc exec -T web python "$@"
  else
    dc run --rm --no-deps -T web python "$@"
  fi
}

# Health of a container by name: healthy / unhealthy / starting / none / missing
health_of() {
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$1" 2>/dev/null || echo missing
}

wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) hc hw
  info "Waiting up to ${HEALTH_TIMEOUT}s for containers to become healthy..."
  while :; do
    hc=$(health_of ruuvi-collector); hw=$(health_of ruuvi-web)
    if [[ $hc == healthy && $hw == healthy ]]; then
      ok "collector: $hc, web: $hw"; return 0
    fi
    if (( SECONDS >= deadline )); then
      warn "collector: $hc, web: $hw — not healthy in time. Check: ./ruuvi.sh logs"
      return 1
    fi
    sleep 3
  done
}

# Age in days of an image's creation timestamp; empty if image missing.
image_age_days() {
  local created
  created=$(docker image inspect -f '{{.Created}}' "$1" 2>/dev/null) || return 0
  echo $(( ( $(date +%s) - $(date -d "$created" +%s) ) / 86400 ))
}

# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

cmd_backup() {
  if ! volume_exists; then warn "No ruuvi-data volume yet — nothing to back up."; return 0; fi
  mkdir -p "$BACKUP_DIR"
  local out tmp
  out="$BACKUP_DIR/ruuvi-$(date +%Y%m%d-%H%M%S).db.gz"
  tmp="$out.partial"
  info "Backing up database -> $out"
  # sqlite3 online backup API: a consistent snapshot even while the collector
  # writes. The copy goes to a temp file on the data volume (not the small
  # tmpfs), is integrity-checked, streamed to stdout and deleted.
  # shellcheck disable=SC2016
  web_python -c '
import os, sqlite3, sys
db = os.environ.get("RUUVI_DB", "/data/ruuvi.db")
if not os.path.exists(db):
    sys.exit("database %s does not exist yet" % db)
tmp = os.path.join(os.path.dirname(db), ".backup-%d.db" % os.getpid())
try:
    src = sqlite3.connect(db, timeout=30)
    dst = sqlite3.connect(tmp)
    src.backup(dst)
    src.close()
    res = dst.execute("PRAGMA integrity_check").fetchone()[0]
    dst.close()
    if res != "ok":
        sys.exit("integrity check of backup failed: " + res)
    with open(tmp, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
finally:
    if os.path.exists(tmp):
        os.remove(tmp)
' | gzip -9 > "$tmp" || { rm -f "$tmp"; die "Backup failed."; }
  mv "$tmp" "$out"
  ok "Backup written: $out ($(du -h "$out" | cut -f1))"

  # Keep only the newest $BACKUP_KEEP backups.
  # Names are timestamps, so glob order (sorted) is oldest -> newest.
  local all=() n
  shopt -s nullglob; all=("$BACKUP_DIR"/ruuvi-*.db.gz); shopt -u nullglob
  n=$(( ${#all[@]} - BACKUP_KEEP ))
  if (( n > 0 )); then
    rm -f -- "${all[@]:0:n}"
    info "Removed $n old backup(s) (keeping $BACKUP_KEEP)."
  fi
}

# Print a backup file's raw bytes, decompressing .gz.
read_backup() { if [[ $1 == *.gz ]]; then gzip -dc -- "$1"; else cat -- "$1"; fi; }

cmd_restore() {
  local file=${1-} yes=${2-}
  [[ -n $file ]] || die "Usage: ./ruuvi.sh restore <backup.db[.gz]> [-y]"
  [[ -f $file ]] || die "No such file: $file"
  if [[ $yes != -y ]]; then
    echo "This REPLACES the current database with: $file"
    echo "(A safety backup of the current database is made first.)"
    read -r -p "Type 'yes' to continue: " answer
    [[ $answer == yes ]] || die "Aborted."
  fi
  # Validate before touching anything.
  local magic
  magic=$(read_backup "$file" 2>/dev/null | head -c 15 || true)
  [[ $magic == "SQLite format 3" ]] || die "$file is not an SQLite database (or a gzip of one)."

  cmd_backup || die "Safety backup failed; not restoring."
  info "Stopping services..."
  dc stop
  info "Restoring into the ruuvi-data volume..."
  # shellcheck disable=SC2016
  read_backup "$file" | dc run --rm --no-deps -T web python -c '
import os, shutil, sqlite3, sys
db = os.environ.get("RUUVI_DB", "/data/ruuvi.db")
new = db + ".restore"
with open(new, "wb") as f:
    shutil.copyfileobj(sys.stdin.buffer, f)
c = sqlite3.connect(new)
res = c.execute("PRAGMA integrity_check").fetchone()[0]
c.close()
if res != "ok":
    os.remove(new)
    sys.exit("restored file failed integrity check: " + res)
for ext in ("-wal", "-shm"):
    if os.path.exists(db + ext):
        os.remove(db + ext)
os.replace(new, db)
print("restored", os.path.getsize(db), "bytes")
'
  info "Starting services..."
  dc up -d
  wait_healthy || true
  ok "Restore complete."
}

cmd_update() {
  local build_args=(--pull) before after
  [[ ${1-} == --no-cache ]] && build_args+=(--no-cache)
  before=$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || echo none)

  info "1/5 Backup"
  if running web || volume_exists; then cmd_backup || die "Backup failed — not updating."; fi

  info "2/5 Source code"
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
     && git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    git pull --ff-only || die "git pull --ff-only failed (local changes or diverged branch?)."
  else
    echo "    not a git checkout with an upstream — skipping git pull"
  fi

  info "3/5 Build (fresh base image ${BASE_IMAGE}, pinned deps)"
  dc build "${build_args[@]}"

  info "4/5 Restart"
  dc up -d
  wait_healthy || die "Update deployed but not healthy. Roll back with: ./ruuvi.sh restore <latest backup> (and git checkout of the previous version)."

  info "5/5 Clean up dangling images"
  docker image prune -f >/dev/null

  after=$(docker image inspect -f '{{.Id}}' "$IMAGE")
  echo
  ok "Update finished."
  if [[ $before == "$after" ]]; then
    echo "    image unchanged (${after:7:12}) — nothing new upstream"
  else
    echo "    image ${before:7:12} -> ${after:7:12}"
  fi
  echo "    base image ${BASE_IMAGE} built $(image_age_days "$BASE_IMAGE") day(s) ago upstream"
  echo "    tip: run ./ruuvi.sh audit to scan for known vulnerabilities"
}

cmd_status() {
  info "Containers"
  dc ps
  echo
  printf '    collector health: %s\n    web health:       %s\n' \
    "$(health_of ruuvi-collector)" "$(health_of ruuvi-web)"

  if running web; then
    echo
    info "Collector status (/api/status) and database"
    # shellcheck disable=SC2016
    dc exec -T web python -c '
import json, os, time, urllib.request, urllib.error
try:
    with urllib.request.urlopen("http://127.0.0.1:8080/api/status", timeout=5) as r:
        s = json.load(r)
    c = s.get("collector") or {}
    age = int(time.time() - c["updated"]) if c.get("updated") else None
    print("    version:   %s" % s.get("version"))
    print("    backend:   %s  adapter: %s" % (c.get("backend"), c.get("adapter")))
    print("    state:     %s%s" % (c.get("state"), "  (STALE)" if c.get("stale") else ""))
    print("    message:   %s" % (c.get("message") or "-"))
    print("    heartbeat: %s" % ("%ds ago" % age if age is not None else "never"))
    print("    packets:   %s" % c.get("packets_total"))
    a = s.get("auth") or {}
    print("    auth:      %s" % ("enabled" + (" (read-only public)" if a.get("readonly_public") else "") if a.get("enabled") else "DISABLED (no password)"))
except urllib.error.HTTPError as e:
    print("    /api/status returned HTTP %d" % e.code)
except Exception as e:
    print("    could not query /api/status: %s" % e)
db = os.environ.get("RUUVI_DB", "/data/ruuvi.db")
total = sum(os.path.getsize(db + x) for x in ("", "-wal", "-shm") if os.path.exists(db + x))
print("    db size:   %.1f MiB (%s)" % (total / 1048576, db))
' || true
  fi

  echo
  info "Image age"
  local age base_age
  age=$(image_age_days "$IMAGE"); base_age=$(image_age_days "$BASE_IMAGE")
  echo "    ${IMAGE}: built ${age:-?} day(s) ago"
  echo "    ${BASE_IMAGE}: upstream release ${base_age:-?} day(s) old"
  if [[ -n $age && $age -gt $MAX_IMAGE_AGE_DAYS ]] || [[ -n $base_age && $base_age -gt $MAX_IMAGE_AGE_DAYS ]]; then
    warn "Image is older than ${MAX_IMAGE_AGE_DAYS} days — time to run ./ruuvi.sh update"
  fi

  if [[ -d $BACKUP_DIR ]]; then
    local all=() last=""
    shopt -s nullglob; all=("$BACKUP_DIR"/ruuvi-*.db.gz); shopt -u nullglob
    (( ${#all[@]} )) && last=${all[-1]}
    echo
    info "Backups"
    echo "    latest: ${last:-none}   (keeping $BACKUP_KEEP)"
  fi
}

cmd_audit() {
  local rc=0 pip_rc=0 trivy_rc=0
  [[ -f app/requirements.txt ]] || die "app/requirements.txt not found."

  info "1/2 pip-audit ${PIP_AUDIT_VERSION}: Python dependencies (app/requirements.txt)"
  docker run --rm -v "$PWD/app/requirements.txt:/req.txt:ro" "$BASE_IMAGE" sh -c \
    "pip install -q --root-user-action=ignore --disable-pip-version-check pip-audit==${PIP_AUDIT_VERSION} \
     && pip-audit --progress-spinner off -r /req.txt" || pip_rc=$?

  info "2/2 Trivy (${TRIVY_IMAGE}): OS + library CVEs in ${IMAGE} (HIGH,CRITICAL, fixable)"
  docker image inspect "$IMAGE" >/dev/null 2>&1 || die "Image $IMAGE not built yet (docker compose build)."
  # The image is handed over as a tarball, so Trivy never needs the docker socket.
  local tmp
  tmp=$(mktemp -d)
  docker save -o "$tmp/image.tar" "$IMAGE"
  docker run --rm \
    -v ruuvi-trivy-cache:/root/.cache/trivy \
    -v "$tmp/image.tar:/image.tar:ro" \
    "$TRIVY_IMAGE" image --quiet --input /image.tar \
      --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \
      --exit-code 1 || trivy_rc=$?
  rm -rf "$tmp"

  echo
  info "Audit summary"
  if (( pip_rc == 0 )); then ok "pip-audit: no known vulnerabilities"; else warn "pip-audit: findings (exit $pip_rc) — bump pins in app/requirements.txt"; rc=1; fi
  if (( trivy_rc == 0 )); then ok "trivy: no fixable HIGH/CRITICAL vulnerabilities"; else warn "trivy: findings (exit $trivy_rc) — run ./ruuvi.sh update (fresh base image), then re-audit"; rc=1; fi
  return "$rc"
}

cmd_test() {
  [[ -f app/requirements-dev.txt ]] || die "app/requirements-dev.txt not found."
  info "Running pytest in a throwaway ${BASE_IMAGE} container"
  # Source is mounted read-only; caches go to the container's own /tmp.
  docker run --rm -v "$PWD:/src:ro" -w /src \
    -e PYTHONDONTWRITEBYTECODE=1 -e PYTHONPATH=/src/app \
    "$BASE_IMAGE" sh -c "pip install -q --root-user-action=ignore --disable-pip-version-check \
      -r app/requirements-dev.txt && python -m pytest -q -p no:cacheprovider tests"
}

cmd_install_timer() {
  local dir
  dir=$(pwd)
  cat <<EOF
# Nothing is installed by this command — copy what you want.
# Option A: systemd user timers (no root needed). Create these 4 files:

# ~/.config/systemd/user/ruuvi-update.service
[Unit]
Description=Ruuvi Monitor weekly update
[Service]
Type=oneshot
ExecStart=${dir}/ruuvi.sh update

# ~/.config/systemd/user/ruuvi-update.timer
[Unit]
Description=Ruuvi Monitor weekly update
[Timer]
OnCalendar=Sun *-*-* 04:30
RandomizedDelaySec=30m
Persistent=true
[Install]
WantedBy=timers.target

# ~/.config/systemd/user/ruuvi-backup.service
[Unit]
Description=Ruuvi Monitor daily backup
[Service]
Type=oneshot
ExecStart=${dir}/ruuvi.sh backup

# ~/.config/systemd/user/ruuvi-backup.timer
[Unit]
Description=Ruuvi Monitor daily backup
[Timer]
OnCalendar=*-*-* 03:15
Persistent=true
[Install]
WantedBy=timers.target

# Then enable them (linger keeps user timers running while logged out):
#   systemctl --user daemon-reload
#   systemctl --user enable --now ruuvi-update.timer ruuvi-backup.timer
#   loginctl enable-linger \$USER      # may need sudo once
#   systemctl --user list-timers
#   journalctl --user -u ruuvi-update.service     # see what happened

# Option B: cron (crontab -e)   — mkdir -p ${dir}/backups first
15 3 * * *  ${dir}/ruuvi.sh backup >> ${dir}/backups/cron.log 2>&1
30 4 * * 0  ${dir}/ruuvi.sh update >> ${dir}/backups/cron.log 2>&1
EOF
}

cmd_help() {
  cat <<EOF
Usage: ./ruuvi.sh <command> [args]

  start                 start (or create) the containers
  stop                  stop the containers (data is kept)
  restart               restart the containers
  status                containers, health, collector state, db size, image age
  logs [service]        follow logs (service: collector | web; default both)
  update [--no-cache]   backup, git pull, rebuild with fresh base image, restart
  backup                consistent SQLite backup to ${BACKUP_DIR}/ (keeps ${BACKUP_KEEP})
  restore <file> [-y]   restore a backup (.db or .db.gz) — asks for confirmation
  test                  run the test suite (pytest) in a throwaway container
  audit                 vulnerability scan: pip-audit + Trivy (non-zero exit on findings)
  install-timer         print systemd timer / cron config for automatic update + backup
  help                  this text

Settings: BACKUP_KEEP (env or .env). See MAINTENANCE.md.
EOF
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
command -v docker >/dev/null || die "docker not found."

case ${1-help} in
  start)          dc up -d; wait_healthy || true ;;
  stop)           dc stop ;;
  restart)        dc restart; wait_healthy || true ;;
  status)         cmd_status ;;
  logs)           shift; dc logs -f --tail 200 "$@" ;;
  update)         shift; cmd_update "$@" ;;
  backup)         cmd_backup ;;
  restore)        shift; cmd_restore "$@" ;;
  audit)          cmd_audit ;;
  test)           cmd_test ;;
  install-timer)  cmd_install_timer ;;
  help|-h|--help) cmd_help ;;
  *)              cmd_help; exit 2 ;;
esac
