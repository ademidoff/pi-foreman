# Pi Foreman

A durable supervisor agent, built on [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).
It coordinates coding assignments and hands each one to a Pi coding agent (`pi --mode rpc`) that runs in its own
Docker container. You talk to it from the web or from Telegram.

`foreman.example.com` below is a placeholder: replace it with your own domain, here and in `PUBLIC_URL`.

```
 Web UI ─┐                       ┌─ container foreman-worker-a1: pi --mode rpc, mounts only /data/workers/a1
         ├─► supervisor agent ───┼─ container foreman-worker-a2: …
Telegram ┘   (pi-durable, SQLite)└─ …   reports back when done → supervisor reviews (sandbox) → push + PR
```

- **Durable.** Conversations, tool calls, and assignment progress are committed to `/data/foreman.sqlite` before
  anything is shown. If the container restarts, unfinished supervisor turns resume. Each running worker reopens its
  persisted Pi session in a new container and is told to continue (tested with `kill -9`).
- **Supervised.** A finished worker's report (final message, commits, diff stat) comes back to the supervisor as a
  new message. The supervisor can inspect the work and run tests in a sandbox container (`run_in_sandbox`), send fixes (`message_worker` steers a
  running worker, or starts a new run with its full context), and publish (`publish_assignment` pushes the branch
  and opens a PR).
- **One shared conversation.** Web and Telegram are two views of the same supervisor. Every answer is sent to your
  Telegram chat, and every message shows up in the web UI.

## Supervisor tools

| Tool | What it does |
|---|---|
| `start_assignment` | Update the repo mirror, clone it into a new workspace on branch `foreman/<id>-<slug>`, start a worker container |
| `list_assignments`, `assignment_details` | Status, the worker's report, git summary, activity log |
| `message_worker` | Steer a running worker, or start a revision run with the same session |
| `abort_assignment` | Stop a worker (keeps the workspace) |
| `publish_assignment` | Commit leftovers, push, open (or find) the PR |
| `close_assignment` | Remove the workspace and session when merged or abandoned |
| `run_in_sandbox` | Run a review command (diff, tests) in a throwaway container with the workspace |

## Isolation model

| | Supervisor container | Worker / sandbox containers |
|---|---|---|
| Sees | everything in `/data`, Docker socket, all secrets | only `/data/workers/<id>` (workspace, its Pi config and session) |
| Secrets | `GITHUB_TOKEN`, Telegram token, web password | only model API keys (`*_API_KEY`, `*_BASE_URL`, `WORKER_ENV`) |
| Network | default compose network | `foreman-workers` bridge (internet, cannot reach the supervisor) |
| Limits | none | `--cap-drop ALL`, `no-new-privileges`, memory/CPU/PID limits, `--rm` |

A worker can write any file in its workspace, including its `.git` config and hooks. So the supervisor never runs
git in a workspace itself. Status, diffs, and commits run in sandbox containers. Commits come back as a `git bundle`
(plain data), are fetched into a private bare mirror, and are pushed from there. That mirror is the only place git
sees the token. The supervisor also has no shell tool of its own.

The supervisor has the Docker socket, which is root-equivalent on the host. Protect it like root: use a strong
`WEB_PASSWORD`, set `TELEGRAM_ALLOWED_USERS`, and keep the port bound to `127.0.0.1`.

## Deploy on the VPS (Docker)

```bash
# 1. Docker (skip if installed)
curl -fsSL https://get.docker.com | sh

# 2. Code, data directory, config
git clone <this repo> /opt/pi-foreman && cd /opt/pi-foreman   # or scp/rsync the directory
sudo install -d -o 1000 -g 1000 /srv/pi-foreman/data           # all state; owned by the image's uid 1000
cp .env.example .env && chmod 600 .env && nano .env           # models, keys, GITHUB_TOKEN, WEB_PASSWORD, Telegram
echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" >> .env

# 3. Run
docker compose up -d --build
docker compose logs -f        # "pi-foreman ready …" and, with Telegram, "telegram: webhook set to …"
```

`restart: always` brings it back after crashes and reboots. On start it removes worker containers left over from
the previous process, and the runs resume in new ones. All state is in `/srv/pi-foreman/data`. Back it up with
`sudo tar czf foreman-data.tgz -C /srv/pi-foreman data`.

To update, run `git pull && docker compose up -d --build`. In-flight work resumes after the restart.

### Reverse proxy

The app listens on `127.0.0.1:8080`. Proxy the whole host (your domain) to it. Two details matter:

1. Server-sent events (`/api/events`) must not be buffered.
2. `/webhook/*` must be reachable from the internet. `/webhook/telegram` authenticates Telegram by its secret
   header; everything else needs a login.

**nginx**

```nginx
server {
    server_name foreman.example.com;
    listen 443 ssl http2;
    # ssl_certificate … (e.g. certbot --nginx -d foreman.example.com)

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

**Caddy**: `foreman.example.com { reverse_proxy 127.0.0.1:8080 { flush_interval -1 } }`

**Traefik**: drop the `ports:` mapping, put the container on Traefik's network, and add labels for
``Host(`foreman.example.com`)`` with service port 8080. Traefik streams SSE without extra settings.

### Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and put its token in `TELEGRAM_BOT_TOKEN`.
2. Message the bot. It answers "Not authorized. Your Telegram user ID is …". Put that ID in
   `TELEGRAM_ALLOWED_USERS` and run `docker compose up -d`.
3. `TELEGRAM_MODE=webhook` (default): at startup the app calls `setWebhook` with
   `https://foreman.example.com/webhook/telegram` and a secret token. Check it with
   `curl https://api.telegram.org/bot<TOKEN>/getWebhookInfo`.
   `TELEGRAM_MODE=polling` uses outbound long polling instead. It needs no public route and works even when the
   web UI is down.

Commands: `/status` lists assignments, `/stop` interrupts the supervisor's current answer. Any other text goes to
the supervisor.

## Configuration notes

- **Models.** `SUPERVISOR_MODEL` is used through pi-ai. `WORKER_MODEL` is passed to `pi --model`. Each can be any
  `provider/id` with its API key set (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, …). The
  supervisor can also pick a model per assignment.
- **Worker Pi config.** `/srv/pi-foreman/data/pi-agent` is a template. Each new assignment gets its own copy as
  `PI_CODING_AGENT_DIR`. Put `settings.json`, skills, extensions, or an `auth.json` (for subscription logins)
  there. A worker can only change its own copy. Workers run with `--no-approve`, so a repository's own `.pi/`
  configuration is ignored.
- **Toolchains.** Workers and sandboxes use `WORKER_IMAGE` (default: this image, with Node, Python, git, and build
  tools). For Go, Rust, etc., build an image `FROM pi-foreman:latest` that adds them, and set `WORKER_IMAGE`. Keep
  the Pi CLI at `WORKER_PI_CLI`.
- **Resources.** `WORKER_MEMORY`, `WORKER_CPUS`, and `WORKER_PIDS_LIMIT` apply per container, and
  `MAX_PARALLEL_WORKERS` caps how many run at once.

## Development

```bash
npm install
docker build -t pi-foreman:latest .   # the worker image
cp .env.example .env   # set DATA_DIR and HOST_DATA_DIR to the same absolute path, SECURE_COOKIES=false
set -a; . ./.env; set +a; npm start
npm run typecheck
```

Node ≥ 22.19 runs the TypeScript sources directly (type stripping). There is no build step.
