# Pi Foreman. The same image runs the supervisor and, by default, every worker and sandbox container
# (WORKER_IMAGE can point at an image built FROM this one with more toolchains).
# The full Debian image already has git, curl, python3, make and g++, which workers commonly need.
FROM node:24-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg ripgrep fd-find jq less unzip \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
 && apt-get update && apt-get install -y --no-install-recommends docker-ce-cli \
 && rm -rf /var/lib/apt/lists/*
# Go toolchain (workers' module and build caches live in their HOME, /worker/home, per assignment).
ARG GO_VERSION=1.27.4
ARG TARGETARCH
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH:-amd64}.tar.gz" | tar -C /usr/local -xz \
 && ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=auto
# pnpm and yarn shims (corepack fetches the version a project pins in packageManager, without prompting).
RUN corepack enable
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Add further toolchains your repositories need here (Rust, a newer Python, …).

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# Durable state: SQLite database, repository mirrors, per-assignment workspaces and sessions, logs.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
# No NODE_ENV=production here: workers use this image, and npm would skip devDependencies (tsc, test runners).
ENV DATA_DIR=/data PORT=8080 PI_SKIP_VERSION_CHECK=1
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
