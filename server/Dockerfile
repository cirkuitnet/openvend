# Build from the repository root:  docker build -f server/Dockerfile .

# The web app. Its output is plain files, so it builds once, on the build machine's own platform.
FROM --platform=$BUILDPLATFORM node:24-bookworm AS web
# Keep in step with app.yml and android.yml in .github/workflows.
ARG FLUTTER_VERSION=3.50.4
RUN git clone --quiet --depth 1 --branch ${FLUTTER_VERSION} https://github.com/flutter/flutter.git /opt/flutter
ENV PATH=/opt/flutter/bin:$PATH
RUN flutter config --no-analytics --no-cli-animations && flutter precache --web
WORKDIR /app
COPY app/pubspec.yaml app/pubspec.lock ./
RUN flutter pub get --enforce-lockfile
COPY app ./
# --no-web-resources-cdn: ship the renderer and fonts too, so nothing loads from Google.
RUN flutter build web --release --no-web-resources-cdn --no-wasm-dry-run \
  && find build/web \( -name '*.map' -o -name '*.symbols' \) -delete \
  && find build/web -type f \( -name '*.js' -o -name '*.wasm' -o -name '*.ttf' -o -name '*.otf' -o -name '*.json' \) \
     -exec gzip -9 --keep {} +

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/
COPY server/package.json server/
RUN npm ci
COPY packages/contract packages/contract
COPY server server
RUN npm run build -w @openvend/contract && npm run build -w @openvend/server && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    UPLOAD_DIR=/data/uploads \
    WEB_DIR=/app/web \
    PORT=8080
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/contract/package.json packages/contract/
COPY --from=build /app/packages/contract/dist packages/contract/dist
COPY --from=build /app/server/package.json server/
COPY --from=build /app/server/dist server/dist
COPY --from=web /app/build/web web
RUN mkdir -p /data/uploads /data/worker /data/logs && chown node:node /data/uploads /data/worker /data/logs
USER node
WORKDIR /app/server
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
