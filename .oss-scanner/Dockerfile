# Build image for Anthropic's OSS Scanner. The build has network access, and the
# scan that follows does not, so everything the node-only tests need is installed here.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      git \
      python3 \
    && rm -rf /var/lib/apt/lists/*

COPY . /src
WORKDIR /src

# --ignore-scripts: the root postinstall only places agent skills on a developer's machine.
RUN npm ci --ignore-scripts && npm ci --ignore-scripts --prefix daemon

# The files listed by check:js come from git, which refuses a tree owned by another user.
RUN git config --global --add safe.directory /src

RUN npm run check:js \
    && npm run test:slug \
    && npm run test:recipe \
    && npm run test:prompt \
    && npm run test:workflow-lib \
    && npm run test:ai-client \
    && npm run test:judge \
    && npm run test:eg2 \
    && npm run test:agent-verbs
