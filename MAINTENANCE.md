# Maintenance

Everything routine goes through one script: **`./ruuvi.sh`**. It runs from any
directory. Run `./ruuvi.sh help` for the list of commands.

## Routine update: one command

```sh
./ruuvi.sh update
```

What it does:

1. **Backup.** Takes a consistent SQLite snapshot to `./backups/`. If the
   backup fails, the update stops.
2. **Code.** Runs `git pull --ff-only` if this is a git checkout with an
   upstream. Otherwise it skips this step, and it never merges or overwrites
   local changes.
3. **Rebuild.** Runs `docker compose build --pull`, which pulls the latest
   `python:3.13-slim` (Debian and Python security patches) and reinstalls the
   pinned Python dependencies.
4. **Restart.** Runs `docker compose up -d` and waits until both containers
   are healthy.
5. **Clean up.** Removes dangling images and prints a summary: whether the
   image changed, and how old the base image is.

Use `./ruuvi.sh update --no-cache` to force a full rebuild. That is useful if
apt or pip caches look stale.

**How often:** weekly, or right away when an audit (below) reports something.
`./ruuvi.sh status` warns when the image is more than 30 days old.

### Automate it

`./ruuvi.sh install-timer` prints ready-to-use **systemd user timers**. They
need no root, run the update weekly (Sunday 04:30) and the backup daily
(03:15). It also prints the equivalent **cron** lines. It installs nothing;
you copy the files yourself:

```sh
./ruuvi.sh install-timer             # read it, then create the 4 unit files it shows
systemctl --user daemon-reload
systemctl --user enable --now ruuvi-update.timer ruuvi-backup.timer
loginctl enable-linger "$USER"       # so timers run while you're logged out (may need sudo once)
systemctl --user list-timers
journalctl --user -u ruuvi-update.service   # results of the last run
```

Automatic updates are safe here: there's a backup first, `git pull` is
fast-forward only, and a failed health check exits non-zero, which shows up in
`systemctl --user --failed`.

## Backup and restore

```sh
./ruuvi.sh backup                                   # -> backups/ruuvi-YYYYmmdd-HHMMSS.db.gz
./ruuvi.sh restore backups/ruuvi-20261217-031500.db.gz
```

- The backup uses SQLite's online backup API inside the web container, so it
  is consistent while the collector keeps writing. Each copy is
  integrity-checked and then gzipped.
- It keeps the newest `BACKUP_KEEP` backups (14 by default; set it in `.env` or
  the environment).
- Restore asks for confirmation (`-y` skips it). It takes a safety backup of
  the current DB, stops the stack, verifies the file, replaces the database in
  the volume and starts the stack again.
- **Off-site:** `./backups/` is on the same disk. Copy it somewhere else from
  time to time, for example with rsync or restic.
- Moving to another machine: copy the project folder and a backup, then run
  `docker compose up -d --build` followed by `./ruuvi.sh restore <file>`.

## Logs

```sh
./ruuvi.sh logs              # both services, follow
./ruuvi.sh logs collector    # only the scanner
docker compose logs --since 1h web
```

Docker rotates logs (json-file, 3 × 10 MB per container). The HTTP access log
is only shown at `DEBUG`. For more detail, set
`RUUVI_LOG_LEVEL=DEBUG` in `.env` and run `docker compose up -d`. Set it back
to `INFO` when done.

## Status and health

`./ruuvi.sh status` shows container state and health. It also shows the
collector state (`scanning`, `no_adapter` or `error`), the heartbeat age,
the packet count, whether auth is on, the DB size, the image age and the
latest backup.

- The **web** healthcheck calls `GET /api/health`.
- The **collector** healthcheck checks that it wrote its heartbeat to the
  database in the last 60 s. The collector is still "healthy" while it waits
  for an adapter; the UI and `status` show `no_adapter`.

## Disk usage and retention

- Raw samples are about 80–100 bytes per row. At the default 60 s interval
  that is about 1440 rows per tag per day, or about 10–15 MB per tag for 90
  days. Hourly rollups are kept forever, at roughly 1 MB per tag per decade.
- Lower or raise retention with `RUUVI_RETENTION_DAYS`, and the sample rate
  with `RUUVI_SAMPLE_INTERVAL`. The collector deletes expired rows every 10
  minutes.
- SQLite doesn't shrink the file on its own after deletes. The space is
  reused, so the file stops growing. To shrink it after lowering retention:

  ```sh
  ./ruuvi.sh backup && ./ruuvi.sh stop
  docker compose run --rm --no-deps web python -c \
    "import sqlite3; c=sqlite3.connect('/data/ruuvi.db'); c.execute('VACUUM'); print('ok')"
  ./ruuvi.sh start
  ```
- Check sizes: `./ruuvi.sh status`, `du -sh backups/`, `docker system df -v | grep ruuvi`.

## Dependency upgrades

Python dependencies are **pinned** in `app/requirements.txt`, so builds are
reproducible and `update` doesn't pull in surprise changes. `update` still
refreshes the OS base image. To upgrade the Python packages:

1. Check what's outdated or vulnerable:
   ```sh
   ./ruuvi.sh audit
   docker run --rm -v "$PWD/app:/src:ro" python:3.13-slim sh -c \
     "pip install -q -r /src/requirements.txt && pip list --outdated"
   ```
2. Bump the versions in `app/requirements.txt`. Bump related packages
   together: fastapi/starlette/pydantic/pydantic_core, uvicorn/h11, and
   bleak/dbus-fast.
3. Run the tests in a throwaway container: `./ruuvi.sh test`
4. Rebuild and deploy: `./ruuvi.sh update`. Then run `./ruuvi.sh audit` again.
5. Commit the change.

Once the repo is on GitHub, `.github/dependabot.yml` opens these PRs for you
(pip, Docker base image and GitHub Actions).

**Python minor version** (e.g. 3.13 → 3.14): change `python:3.13-slim` in
the `Dockerfile` (`ARG PYTHON_IMAGE`) and in `ruuvi.sh` (`BASE_IMAGE`). Then
run the tests and `./ruuvi.sh update --no-cache`.

**Digest pinning (optional).** For fully reproducible images, pin the base by
digest. Get it with `docker buildx imagetools inspect python:3.13-slim`, then
set `ARG PYTHON_IMAGE=python:3.13-slim@sha256:...`. Downside: `update` no
longer picks up patches on its own. You (or Dependabot) must bump the digest.

**Audit tool versions.** `ruuvi.sh` pins `aquasec/trivy` and `pip-audit`
(`TRIVY_IMAGE`, `PIP_AUDIT_VERSION` at the top of the script). Bump them
now and then. Only take versions from the official sources.

## Security audit

```sh
./ruuvi.sh audit
```

- **pip-audit** checks `app/requirements.txt` against the PyPI/OSV advisory
  databases. It runs in a throwaway container.
- **Trivy** scans the built `ruuvi-monitor:latest` image for OS-package and
  library CVEs, showing only *fixable* HIGH/CRITICAL ones. The image is passed
  as a tarball (`docker save`), so Trivy never gets the Docker socket. Its
  vulnerability DB is cached in the `ruuvi-trivy-cache` volume.
- The command exits non-zero when anything is found. A finding in an OS
  package is usually fixed by `./ruuvi.sh update`, which pulls a fresh base
  image. A Python finding means bumping the pin (see above).

## Rotating the secret key

`RUUVI_SECRET_KEY` signs session cookies. To rotate it, for example after a
leak or when someone shouldn't stay logged in:

```sh
python3 -c "import secrets; print(secrets.token_hex(32))"   # new key
# put it in .env as RUUVI_SECRET_KEY=..., then
docker compose up -d
```

All existing sessions become invalid and everyone has to log in again. To
change the password, edit `RUUVI_AUTH_PASSWORD` the same way, and rotate the
key at the same time.

## Security checklist: before exposing to the internet

Right now it's **local only** (`RUUVI_BIND=127.0.0.1`), which is the safe
default. Before making it reachable from the internet, go through **all** of
these:

- [ ] **Set a strong password.** `RUUVI_AUTH_PASSWORD` should be 20+ random
      characters (`python3 -c "import secrets; print(secrets.token_urlsafe(24))"`).
- [ ] **Set `RUUVI_SECRET_KEY`** to a random 64-hex value (see above).
- [ ] **Consider `RUUVI_AUTH_READONLY_PUBLIC`.** Leave it `false` unless you
      really want anyone to see your sensor data. With `true`, viewing is
      public and only editing needs the password.
- [ ] **Never publish the container port directly.** Keep
      `RUUVI_BIND=127.0.0.1` (or use no published port at all) and put it
      **behind the existing nginx with TLS** (see below). Don't port-forward
      8090 on the router.
- [ ] **Set `RUUVI_TRUST_PROXY=true`**, but only when nginx is in front. Then
      the login rate limit sees real client IPs and cookies get `Secure`.
      With this on, uvicorn trusts `X-Forwarded-*` from **any** source IP, so
      the web port must be reachable **only by the proxy**. Keep it bound to
      `127.0.0.1`, or unpublished on the proxy's Docker network as below.
      Never use `RUUVI_BIND=0.0.0.0` together with `RUUVI_TRUST_PROXY=true`.
- [ ] **Never expose the collector.** It has no ports by design. Don't add any.
- [ ] **Run `./ruuvi.sh update` and `./ruuvi.sh audit`.** The audit must be
      clean. Then enable the weekly update timer.
- [ ] **Rate limiting and bans.** The app answers repeated failed logins with
      HTTP **429** (5 failures per 5 minutes per IP). Add nginx `limit_req` on
      `/api/login` (example below), and optionally have fail2ban watch the
      nginx access log for `POST /api/login` returning 401 or 429 and ban
      those IPs.
- [ ] **Back up off-site** before and after.

### nginx (running in Docker)

If your nginx runs **in Docker** on its own network, it can't reach the
host's `127.0.0.1:8090`. The cleanest setup is to attach the ruuvi `web`
container to the proxy's network and keep it unpublished. Put this in
`docker-compose.override.yml` in this folder:

```yaml
services:
  web:
    ports: !reset []            # no host port at all
    networks: [default, web_net]
networks:
  web_net:
    external: true
    name: proxy_net             # your nginx's network: docker network ls
```

Then add a server block to your nginx config, with a TLS certificate (e.g.
Let's Encrypt) that covers the new name.

```nginx
# Rate-limit logins: put this in the http context (e.g. top of your nginx.conf or conf.d file).
limit_req_zone $binary_remote_addr zone=ruuvi_login:10m rate=5r/m;

server {
    listen 443 ssl;
    http2 on;
    server_name ruuvi.example.com;

    ssl_certificate     /etc/letsencrypt/live/ruuvi.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ruuvi.example.com/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 128k;

    # Docker DNS + variable so nginx starts even when ruuvi is down.
    resolver 127.0.0.11 valid=30s;
    set $upstream_ruuvi ruuvi-web;

    location = /api/login {
        limit_req zone=ruuvi_login burst=5 nodelay;
        limit_req_status 429;
        proxy_pass http://$upstream_ruuvi:8080;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://$upstream_ruuvi:8080;
        proxy_http_version 1.1;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Server-Sent Events (/api/stream): no buffering, long-lived.
        proxy_buffering    off;
        proxy_cache        off;
        proxy_read_timeout 1h;
        proxy_set_header   Connection "";
    }
}
```

Reload with
`docker exec nginx nginx -t && docker exec nginx nginx -s reload` (or restart
the infra stack). Set `RUUVI_TRUST_PROXY=true` in `.env` and run
`docker compose up -d`.

Check it from outside: the login page appears, `curl -I https://ruuvi.<domain>/`
shows the CSP and HSTS headers, and `http://<public-ip>:8090` does **not**
connect.

## Uninstall

```sh
docker compose down          # stop and remove containers (data kept)
docker compose down -v       # ... and DELETE the data volume
docker image rm ruuvi-monitor:latest
docker volume rm ruuvi-trivy-cache   # audit cache, if you ran audit
```
