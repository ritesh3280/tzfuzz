FROM node:24-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends faketime git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s "$(find /usr/lib -name libfaketimeMT.so.1 | head -n 1)" /usr/local/lib/libfaketimeMT.so.1
ARG TZFUZZ_COMMIT=unknown
ENV TZFUZZ_COMMIT=$TZFUZZ_COMMIT FAKETIME_LIB=/usr/local/lib/libfaketimeMT.so.1 COREPACK_ENABLE_STRICT=0
WORKDIR /tzfuzz
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build
COPY eval ./eval
ENTRYPOINT ["node", "eval/run.mjs"]
