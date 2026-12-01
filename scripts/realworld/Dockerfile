FROM node:24.23.0-bookworm-slim
COPY tzfuzz.tgz /tmp/tzfuzz.tgz
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g /tmp/tzfuzz.tgz \
 && rm /tmp/tzfuzz.tgz
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PATH=/home/node/bin:$PATH
USER node
WORKDIR /home/node
RUN mkdir bin && corepack enable --install-directory bin
COPY --chmod=755 run-one.sh /usr/local/bin/run-one
