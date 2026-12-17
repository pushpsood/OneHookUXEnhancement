#!/usr/bin/env bash
set -euo pipefail
dest=${1:?absolute artifact directory required}
[[ "$dest" = /* && "$(uname -sm)" = "Linux x86_64" ]] || { echo "Use Linux x86_64 for the App Service ffmpeg binary"; exit 1; }
mkdir -p "$dest" "${TEST_RESULTS:?test directory required}"
(
  cd sdk
  npm run build
  node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination="$TEST_RESULTS/sdk.xml" test/*.test.mjs
  npm run manifest:check-sync
)
(
  cd backend
  npm ci --no-audit
  (cd .. && bash pipelines/test.sh)
  [[ "$BUILD_SOURCEVERSION" =~ ^[0-9a-f]{40}$ ]]
  printf '%s' "$BUILD_SOURCEVERSION" > dist/revision
  cp ../sdk/build/smithy/source/openapi/MrOneHookService.openapi.json "$dest/"
  bash ../pipelines/worker.sh "$dest"
  npm prune --omit=dev --no-audit
  rm -rf dist/__tests__
  test -x node_modules/ffmpeg-static/ffmpeg
  node -e "require('./dist/app')"
  rm -f "$dest/app.zip"
  zip -q -r "$dest/app.zip" dist node_modules package.json package-lock.json
)
(cd "$dest" && sha256sum app.zip feedback.zip MrOneHookService.openapi.json > app.sha256)
