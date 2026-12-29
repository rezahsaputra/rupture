FROM oven/bun:1.3.14-debian AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang git ripgrep bash curl nodejs && rm -rf /var/lib/apt/lists/*
ENV PATH="/opt/blood:/app/node_modules/.bin:${PATH}"
WORKDIR /app
ARG BLOOD_SHA=0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84
RUN mkdir -p /opt/blood && curl -fsSL --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz -o /tmp/blood.tar.gz && echo "$BLOOD_SHA  /tmp/blood.tar.gz" | sha256sum -c - && tar -xzf /tmp/blood.tar.gz -C /opt/blood && rm /tmp/blood.tar.gz && blood --version
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
FROM base AS release
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY core/ ./core/
RUN mkdir bin && cd core && blood check && blood test && blood build -o /app/bin/rupture-core
COPY src/ ./src/
COPY tests/ ./tests/
COPY tsconfig.json ./
RUN mkdir -p /slots/1 /slots/2 /slots/3 /home/bun/.rupture && chown -R bun:bun /slots /home/bun/.rupture && git config --system --add safe.directory /workspace
RUN install -d -o bun -g bun -m 0700 /run/rupture /home/bun/.rupture-auth
USER bun
ENTRYPOINT ["bun", "/app/src/main.ts"]
