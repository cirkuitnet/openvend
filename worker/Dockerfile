# Build from the repository root:  docker build -f worker/Dockerfile .
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/contract/package.json packages/contract/
COPY worker/package.json worker/
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci
COPY packages/contract packages/contract
COPY worker worker
RUN npm run build -w @openvend/contract && npm run build -w @openvend/worker && npm prune --omit=dev

# Has Node, Xvfb, fonts and what a browser needs. Keep in step with playwright in package.json.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
# Google Chrome rather than Playwright's test build of Chromium, which the image doesn't need.
RUN npx -y playwright@1.66.1 install --with-deps chrome \
  && rm -rf /ms-playwright/* /var/lib/apt/lists/* /root/.npm
ENV NODE_ENV=production PROFILE_DIR=/profiles
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/contract/package.json packages/contract/
COPY --from=build /app/packages/contract/dist packages/contract/dist
COPY --from=build /app/worker/package.json worker/
COPY --from=build /app/worker/dist worker/dist
RUN install -d -o pwuser -g pwuser -m 700 /profiles
USER pwuser
WORKDIR /app/worker
CMD ["node", "dist/main.js"]
