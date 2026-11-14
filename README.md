# Pi Foreman

A durable supervisor agent, built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).
It coordinates coding assignments and hands each one to a Pi coding agent (`pi --mode rpc`) that works in its own git
worktree. You talk to it from the web (`https://code.demidoff.me`) or from Telegram.

```
 Web UI ─┐                       ┌─ worker a1: pi --mode rpc  (worktree /data/work/a1, branch foreman/a1-…)
         ├─► supervisor agent ───┼─ worker a2: pi --mode rpc
Telegram ┘   (pi-durable, SQLite)└─ …          reports back when done → supervisor reviews → push + PR
```

- **Durable.** Conversations, tool calls, and assignment progress are committed to `/data/foreman.sqlite` before
  anything is shown. If the container restarts, unfinished supervisor turns resume. Each running worker reopens its
  persisted Pi session and is told to continue (tested with `kill -9`).
- **Supervised.** A finished worker's report (final message, commits, diff stat) comes back to the supervisor as a
  new message. The supervisor can inspect the worktree with `read`/`bash`, send fixes (`message_worker` steers a
  running worker, or starts a new run with its full context), and publish (`publish_assignment` pushes the branch
  and opens a PR).
- **One shared conversation.** Web and Telegram are two views of the same supervisor. Every answer is sent to your
  Telegram chat, and every message shows up in the web UI.

## Supervisor tools

| Tool | What it does |
|---|---|
| `start_assignment` | Clone/fetch the repo, create branch `foreman/<id>-<slug>` and a worktree, start a worker in the background |
| `list_assignments`, `assignment_details` | Status, the worker's report, git summary, activity log |
| `message_worker` | Steer a running worker, or start a revision run with the same session |
| `abort_assignment` | Stop a worker (keeps the worktree) |
| `publish_assignment` | Commit leftovers, push, open (or find) the PR |
| `close_assignment` | Remove the worktree when merged or abandoned |
| `read`, `bash` | Review work in `/data/work` (secrets are removed from the environment) |

## Deploy on the VPS (Docker)

```bash
# 1. Docker (skip if installed)
curl -fsSL https://get.docker.com | sh

# 2. Code and config
git clone <this repo> /opt/pi-foreman && cd /opt/pi-foreman   # or scp/rsync the directory
cp .env.example .env && chmod 600 .env && nano .env           # models, API keys, GITHUB_TOKEN, WEB_PASSWORD, Telegram

# 3. Run
docker compose up -d --build
docker compose logs -f        # "pi-foreman ready …" and, with Telegram, "telegram: webhook set to …"
```

`restart: always` brings it back after crashes and reboots. Data lives in the named volume `foreman-data`
(`docker volume inspect pi-foreman_foreman-data`). Back it up with:

```bash
docker run --rm -v pi-foreman_foreman-data:/data -v "$PWD":/backup debian tar czf /backup/foreman-data.tgz -C /data .
```

To update, run `git pull && docker compose up -d --build`. In-flight work resumes after the restart.

### Reverse proxy for code.demidoff.me

The app listens on `127.0.0.1:8080`. Proxy the whole host to it. Two details matter:

1. Server-sent events (`/api/events`) must not be buffered.
2. `/webhook/*` must be reachable from the internet. `/webhook/telegram` authenticates Telegram by its secret
   header; everything else needs a login.

**nginx**

```nginx
server {
    server_name code.demidoff.me;
    listen 443 ssl http2;
    # ssl_certificate … (e.g. certbot --nginx -d code.demidoff.me)

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;          # SSE
        proxy_read_timeout 1h;        # SSE
        client_max_body_size 2m;
    }
}
```

**Caddy**: `code.demidoff.me { reverse_proxy 127.0.0.1:8080 { flush_interval -1 } }`

**Traefik**: drop the `ports:` mapping, put the container on Traefik's network, and add labels for
``Host(`code.demidoff.me`)`` with service port 8080. Traefik streams SSE without extra settings.

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and put its token in `TELEGRAM_BOT_TOKEN`.
2. Message the bot. It answers "Not authorized. Your Telegram user ID is …". Put that ID in
   `TELEGRAM_ALLOWED_USERS` and run `docker compose up -d`.
3. `TELEGRAM_MODE=webhook` (default): at startup the app calls `setWebhook` with
   `https://code.demidoff.me/webhook/telegram` and a secret token. Check it with
   `curl https://api.telegram.org/bot<TOKEN>/getWebhookInfo`.
   `TELEGRAM_MODE=polling` uses outbound long polling instead. It needs no public route and works even when the
   web UI is down.

Commands: `/status` lists assignments, `/stop` interrupts the supervisor's current answer. Any other text goes to
the supervisor.

## Configuration notes

- **Models.** `SUPERVISOR_MODEL` is used through pi-ai. `WORKER_MODEL` is passed to `pi --model`. Each can be any
  `provider/id` with its API key set (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …). The
  supervisor can also pick a model per assignment.
- **Worker Pi config.** Workers use `PI_CODING_AGENT_DIR=/data/pi-agent`. Put `settings.json`, skills, extensions,
  or an `auth.json` (for subscription logins) there:
  `docker compose cp ~/.pi/agent/auth.json foreman:/data/pi-agent/`. Workers run with `--no-approve`, so a
  repository's own `.pi/` configuration is ignored.
- **Secrets.** `GITHUB_TOKEN`, the Telegram token, and the web password are removed from the environment of
  workers and of the supervisor's `bash`. git gets the token only through a credential helper in the supervisor's
  own git processes. Workers commit locally; only `publish_assignment` pushes.
- **Toolchains.** Workers run the project's tests inside this container. Add the Go/Rust/… toolchains your repos
  need to the `Dockerfile`.
- **Isolation.** All workers share the container, and its user can reach the network. Treat the container as the
  trust boundary. For untrusted repositories, run one container per worker instead.

## Development

```bash
npm install
cp .env.example .env   # set DATA_DIR=./data and SECURE_COOKIES=false for http://localhost
set -a; . ./.env; set +a; npm start
npm run typecheck
```

Node ≥ 22.19 runs the TypeScript sources directly (type stripping). There is no build step.
