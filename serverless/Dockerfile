# Use the exact tested Linux package from Pipelines. Only the unpacked release is in context.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /opt/onehook
COPY package.json package-lock.json ./
COPY dist/ ./dist/
COPY node_modules/ ./node_modules/
ENV NODE_ENV=production PORT=8080
USER node
RUN test -s dist/revision && node --check dist/index.js && node -e "require('./dist/computeJob')" && node_modules/ffmpeg-static/ffmpeg -version >/dev/null
ENTRYPOINT ["node"]
CMD ["dist/index.js"]
