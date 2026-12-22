# Deploy with Cloudflare

One small server runs the API, database and backups in Docker; **Cloudflare Tunnel** puts the API on your domain
(e.g. `api.yourcafe.com`) with HTTPS. No port is opened on the server: the tunnel connects out to Cloudflare.
The web app is the separate **pos-frontend** project on Cloudflare Workers; set its `API_ORIGIN` to this address.

```
 phones / tills / admin ──HTTPS──► pos-frontend (Cloudflare Worker) ──/api──► Cloudflare tunnel ──► cloudflared ──► api ──► postgres, redis
                                                                                                                  backup (nightly) ──► R2 (optional)
```

| Container | What it does |
|---|---|
| `api` | NestJS API. On start: database migrations, then the first admin (empty database only) |
| `brown-engine` | Go front door for BROWN App calls (`/api/v1/brown/*`), built from the brown-engine repo. See "BROWN App calls" below |
| `brown-api` | The same API image as `api`, answering only BROWN App calls passed on by `brown-engine` |
| `postgres`, `redis` | Data and background jobs. Not reachable from outside |
| `cloudflared` | Cloudflare Tunnel (turned on with `COMPOSE_PROFILES=tunnel`) |
| `backup` | `pg_dump` every night into `deploy/backups`, kept 14 days |
| `backup-r2` | Optional hourly copy of the backups to Cloudflare R2 (`COMPOSE_PROFILES=tunnel,r2`) |

## 1. Server

Any VPS with Ubuntu 22.04 / 24.04, 2 CPU and 2–4 GB memory (DigitalOcean, Vultr, Hetzner, AWS Lightsail…).
A server in Singapore is close to Cambodia.

```bash
curl -fsSL https://get.docker.com | sh
```

```bash
git clone git@github.com:cheaphearom/pos-backend.git
```

```bash
cd pos-backend/deploy && cp .env.example .env
```

## 2. Cloudflare

1. Add your domain to Cloudflare (free plan is enough) and change the domain's name servers to the two Cloudflare
   shows you.
2. **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**, name it `pos`.
   On the "Install connector" step, copy the **token** (the long text after `--token`). You do not need to run the
   command shown there: Docker runs it.
3. **Public hostname**: subdomain `api`, your domain, **Service type `HTTP`, URL `api:3000`** → Save.
   Then in the **pos-frontend** Worker set `API_ORIGIN` = `https://api.yourcafe.com`.
4. Recommended (Cloudflare dashboard of the domain):
   - **SSL/TLS → Edge Certificates → Always Use HTTPS**: on.
   - **Caching → Cache Rules**: "Bypass cache" when *URI Path starts with* `/api/`.
   - **Security → WAF → Rate limiting rules** (optional): limit `/api/v1/auth/login` and `/api/v1/public/member/otp`
     to about 20 requests per minute per IP. The API limits them too.
   - Do not turn on "Under Attack" mode or Bot Fight Mode for `/api/`: tills and integrations call it without a browser
     challenge.

## 3. Settings: `deploy/.env`

Fill in at least:

| Setting | Value |
|---|---|
| `PUBLIC_URL` | `https://api.yourcafe.com` (this API) |
| `CORS_ORIGINS` | the web app's address(es), e.g. `https://pos.yourcafe.com` |
| `CLOUDFLARE_TUNNEL_TOKEN` | the token from step 2 |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `JWT_ACCESS_SECRET`, `MEMBER_JWT_SECRET` | `openssl rand -hex 32` (each a different value) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | the first super admin (password 10+ characters) |
| `MEMBER_OTP_WEBHOOK_URL` | your SMS gateway, for member app login codes (see the main README) |
| `KHQR_MODE`, `BAKONG_TOKEN` | `bakong` + token for automatic KHQR checks, or keep `manual` |

`deploy/.env` holds secrets: it is ignored by git, never commit it.

## 4. Start

```bash
docker compose up -d --build
```

```bash
docker compose ps
```

All containers should be `healthy` / `Up` within about a minute. Check `https://api.yourcafe.com/health`, then open
the web app (pos-frontend), log in with
`ADMIN_EMAIL`, **change the password**, and remove `ADMIN_PASSWORD` from `deploy/.env`.
Create your stores (Stores page: tax, riel rate, café mode, KHQR account…), users and products.

Check the server alone, without Cloudflare: `curl http://127.0.0.1:3000/health` on the server.

## Web app on the same server (optional)

Instead of Vercel or Cloudflare Workers, this server can also serve the web app: one more container, `web` (nginx),
serves the built **pos-frontend** and forwards `/api`, `/docs` and `/health` to `api`. One address for everything,
and no `API_ORIGIN` to keep up to date.

```
 phones / tills / admin ──HTTPS──► Cloudflare tunnel ──► web (nginx: the app) ──/api──► api ──► postgres, redis
```

1. Clone **pos-frontend** next to pos-backend on the server (`~/pos-backend` and `~/pos-frontend`):

```bash
cd ~ && git clone https://github.com/cheaphearom/pos-frontend.git
```

2. In `deploy/.env`, turn on the add-on (on Windows, separate the files with `;` instead of `:`):

```
COMPOSE_FILE=docker-compose.yml:docker-compose.web.yml
```

   With the ML monitoring add-on too: `COMPOSE_FILE=docker-compose.yml:docker-compose.web.yml:docker-compose.monitoring.yml`.

3. Point the tunnel at the web app instead of the API: in Cloudflare (Zero Trust → Networks → Tunnels → your tunnel →
   Public Hostname), change the service from `http://api:3000` to **`http://web:80`**. With a quick tunnel, start it
   with `--url http://web:80`.

4. Build and start:

```bash
cd ~/pos-backend/deploy && docker compose up -d --build
```

5. Check: `curl http://127.0.0.1:8088/health` on the server (the web app answers on `127.0.0.1:8088` for checking;
   `WEB_PORT` changes it), then your address in a browser.

`TRUST_PROXY=2` (the tunnel and nginx) keeps the customer's address for login limits and the audit log.

**Updating the web app:** `cd ~/pos-frontend && git pull`, then `cd ~/pos-backend/deploy && docker compose up -d --build`.

## BROWN App calls: brown-engine and brown-api

```
 BROWN server ──► tunnel ──► brown-engine (Go) ──► brown-api (POS API copy) ──► postgres
                               │  key, limit,          └─ if brown-api is down: api
                               └─ member balances and order status straight from postgres
```

- **brown-engine** (Go, [cheaphearom/brown-engine](https://github.com/cheaphearom/brown-engine)): checks the API key
  and the per-minute limit, answers member balances and order status from the database (about 13 times faster than
  the POS API), and passes quotes, orders, status changes and member updates on. It never prices anything.
- **brown-api**: the same image as `api`, answering only `/api/v1/brown/*` (anything else: 404). Prices, promotions,
  coupons, member types and points come from the same code as the tills, so the app and the till always agree. It
  has its own small database pool (`BROWN_DB_CONNECTIONS`, default 5), runs no migrations and no timed jobs
  (`BACKGROUND_JOBS=false`), and logs to `deploy/logs/brown-api.log`. A rush of BROWN orders cannot slow the tills.

**First time**

1. Clone brown-engine next to pos-backend:

```bash
cd ~ && git clone https://github.com/cheaphearom/brown-engine.git
```

2. Build and start (brown-engine is built from `~/brown-engine`; `BROWN_ENGINE_DIR` in `deploy/.env` changes it):

```bash
cd ~/pos-backend/deploy && docker compose up -d --build
```

3. Check on the server: `curl http://127.0.0.1:8080/health` (`BROWN_ENGINE_PORT` changes the port).

**Send BROWN calls to it**

- *Web app on this server* (`docker-compose.web.yml`): nothing to do. nginx sends `/api/v1/brown/` to
  `brown-engine`, and falls back to `api` while `brown-engine` is not running.
- *Tunnel straight to `api`*: in Cloudflare (Zero Trust → Networks → Tunnels → your tunnel → Public Hostname) add a
  hostname **above** the existing one: the same subdomain and domain, **Path `^/api/v1/brown/`**, service
  `http://brown-engine:8080`. Cloudflare uses the first rule that matches, so the BROWN rule must come first.
  BROWN keeps the same address. If you stop `brown-engine`, delete or move that rule, or BROWN calls fail.

Without either, the BROWN containers sit idle and `api` answers BROWN as before.

**Notes**

- If `brown-api` is down, `brown-engine` sends the call to `api` instead (only when nothing was sent, so an order is
  never made twice).
- A key revoked in Integrations stops working in `brown-engine` within 30 seconds.
- Kitchen print slips from BROWN orders reach the store's LOK Print at once (copies wake each other through Redis).
- `LOYALTY_POINT_VALUE` is read by both; set it in `deploy/.env` only (not per container).
- **Updating:** `cd ~/brown-engine && git pull`, then `cd ~/pos-backend/deploy && docker compose up -d --build`.

## Big server: more copies of the API

One Node.js process uses about one CPU core. On a big server (e.g. 16 cores / 32 GB) run several copies so all
cores are used. In `deploy/.env`:

```
API_EXTRA_COPIES=3        # api + 3 = 4 copies for the tills, admin and LOK Print
BROWN_API_COPIES=2        # copies answering BROWN App checkouts and orders
API_DB_CONNECTIONS=15     # database connections per api copy
POSTGRES_MAX_CONNECTIONS=200
POSTGRES_SHARED_BUFFERS=8GB
POSTGRES_EFFECTIVE_CACHE_SIZE=20GB
POSTGRES_SHM_SIZE=1g
```

Then `docker compose up -d` (the web app too, if you use it: see "Web app on the same server").

How it works:

- `api` stays the main copy: it runs the database migrations, creates the first admin and runs the background jobs
  (scheduled price changes, the daily summary). `api-copies` are the same image without those.
- The copies answer to the same name `api`. The web container (nginx) looks the name up and shares requests between
  all copies; when a copy is restarting, requests go to the others. **Point the tunnel at `http://web:80`**, not
  straight at `api:3000`, so the sharing is even (Cloudflare's connector keeps its connections to one copy for long).
- `brown-engine` shares BROWN calls between the `brown-api` copies in turn and skips one that is down.
- What must be the same on every copy is kept in Redis: rate limits (one count per caller, not one per copy), print
  wake-ups (a slip added on one copy wakes the store's LOK Print waiting on another), the promotions cache (a change
  shows on every copy at once) and the BROWN "Sync all stores" progress. If Redis stops, every copy keeps answering;
  limits then count per copy and promotion changes reach the other copies within 30 seconds.
- Each copy writes its own log file in `deploy/logs` (`pos-api-<container>.log`, `brown-api-<container>.log`).

Database connections: (1 + `API_EXTRA_COPIES`) × `API_DB_CONNECTIONS` + `BROWN_API_COPIES` × `BROWN_DB_CONNECTIONS`
+ `BROWN_ENGINE_DB_CONNECTIONS` + a few for backups must stay under `POSTGRES_MAX_CONNECTIONS`. With the values above:
4 × 15 + 2 × 5 + 5 = 75 of 200.

Check: `docker compose ps` shows `api`, `pos-api-copies-1..3` and `pos-brown-api-1..2` running.

## Logs, Loki and the ML anomaly detector (optional)

The API writes JSON logs to `deploy/logs` (rotated daily or at 100 MB, 14 old files kept). The monitoring add-on
(`docker-compose.monitoring.yml`) ships them with **Grafana Alloy** to **Loki** and connects the API to the **ML
anomaly detector**, which sends alerts to Telegram. Loki, Grafana and the detector are the separate
[ml-detector](https://github.com/cheaphearom/ml-detector) project; on the same server they need about 1–1.5 GB more
memory (check `free -h`).

1. Install the ml-detector stack (its README): clone it, fill in its `.env` (Grafana password, `DETECTOR_API_KEY`,
   Telegram) and `docker compose up -d --build`. It creates the Docker network `pos-monitoring`.
2. In `deploy/.env` here:

```
COMPOSE_FILE=docker-compose.yml:docker-compose.monitoring.yml
DETECTOR_API_KEY=<the same key as in the ml-detector .env>
```

3. Apply it:

```bash
docker compose up -d
```

   Alloy starts and the API joins the `pos-monitoring` network. The System monitor page of the web app shows the
   detector as reachable; until it is trained only its fixed rules run.
4. **Train after at least 1 day of normal traffic** (in the ml-detector folder):

```bash
docker compose exec ml-detector python -m detector.cli train --hours 24
```

5. Press **Send test Telegram message** on the System monitor page.

### Grafana through Cloudflare

Grafana listens on the server only. To open it from anywhere, put it behind the Cloudflare Tunnel **and Cloudflare
Access** (a login by Cloudflare before Grafana's own; free for up to 50 users). With the monitoring add-on on, the
`cloudflared` container is on the `pos-monitoring` network and can reach Grafana.

1. **Zero Trust → Networks → Tunnels →** your tunnel **→ Public hostname → Add**: subdomain `grafana`, your
   domain, **Service type `HTTP`, URL `grafana:3000`**.
2. **Zero Trust → Access → Applications → Add → Self-hosted**: domain `grafana.yourcafe.com`; a policy that
   **Allows** only your **Emails**; login method One-time PIN. Do this before using the address: without it, only
   Grafana's password protects the logs.
3. In the ml-detector `.env`: `GRAFANA_ROOT_URL=https://grafana.yourcafe.com`, then
   `docker compose up -d grafana` there.
4. Open the address in a private window: Cloudflare's code by email, then Grafana's login (`admin` /
   `GRAFANA_ADMIN_PASSWORD`). Give other people their own Grafana users with the Viewer role.

Only Grafana gets a hostname: Loki and the detector stay private.

Loki on another server: set `LOKI_PUSH_URL` (e.g. `https://loki.example.com/loki/api/v1/push` behind Cloudflare Access
or over Tailscale) and `DETECTOR_URL`, and leave out the API's network line in `docker-compose.monitoring.yml`.
Turning the add-on off (remove `COMPOSE_FILE`, `docker compose up -d --remove-orphans`) has no effect on the POS.

## Updating to a new version

```bash
cd ~/pos-backend && git pull
```

```bash
cd deploy && docker compose up -d --build
```

Database changes are applied automatically when the API starts. With the web app on this server, also run
`git pull` in `~/pos-frontend` first.

## Backups

- Every night at `BACKUP_TIME` (03:30 Cambodia time by default) into `deploy/backups/pos-YYYYMMDD-HHMMSS.sql.gz`,
  kept `BACKUP_KEEP_DAYS` days.
- **Copy to Cloudflare R2** (recommended, so a backup survives losing the server): create a bucket, then
  *R2 → Manage API tokens → Create API token* (Object Read & Write, that bucket). Put `R2_ACCOUNT_ID`,
  `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` in `deploy/.env` and set `COMPOSE_PROFILES=tunnel,r2`.
- Backup now:

```bash
docker compose exec backup sh /backup.sh once
```

- Restore (replaces **all** current data with the backup; stop the tills first):

```bash
docker compose exec backup sh /backup.sh restore /backups/pos-20260101-033000.sql.gz
```

## Useful commands

```bash
docker compose logs -f api
```

```bash
docker compose restart api
```

```bash
docker compose exec postgres psql -U pos -d pos
```

## Notes

- **HTTPS is required** for customers' phones (online ordering, member app) and for the POS to work offline (service
  worker). Cloudflare gives you HTTPS automatically.
- The database stores times in UTC; reports and Z reports use `REPORT_TIMEZONE`.
- Tested: the image builds, a fresh database gets its migrations and first admin, every container becomes healthy, the
  whole backend test passes, and backup + restore work. The Cloudflare Tunnel itself needs your Cloudflare account.
