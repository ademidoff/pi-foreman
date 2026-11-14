# Pi Foreman: supervisor + Pi workers in one container.
# The full Debian image already has git, curl, python3, make and g++, which workers commonly need.
FROM node:24-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ripgrep fd-find jq less unzip \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*
# Add the toolchains your repositories need here (Go, Rust, a newer Python, …), e.g.:
# RUN curl -fsSL https://go.dev/dl/go1.25.0.linux-amd64.tar.gz | tar -C /usr/local -xz
# ENV PATH=/usr/local/go/bin:$PATH

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

# Durable state: SQLite database, repositories, worktrees, worker sessions and logs.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 PI_SKIP_VERSION_CHECK=1
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
