#!/usr/bin/env bash
# Run from backend/ after compilation. No App Service routes, static assets,
# ffmpeg, AWS credentials or admin API dependencies belong in the worker.
set -euo pipefail
dest=${1:?absolute output directory}
[[ "$dest" = /* && -s dist/revision ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/dist/feedback" "$work/dist/agent"
cp worker/{package.json,package-lock.json,host.json} "$work/"
cp dist/{plaintextChatSessionStore.js,telemetry.js,revision} "$work/dist/"
cp dist/agent/{model,guardrails}.js "$work/dist/agent/"
# Immutable, selected public source from this build for isolated diagnosis. No repository or shell access.
mkdir -p "$work/dist/feedback/source"
cp src/agent/{orchestrator,memberOutput,runTurn,discover,followUp,specialists,conversation,memory,turnJournal,capabilities}.ts "$work/dist/feedback/source/"
cp dist/feedback/{functions,worker,inbox,queue,reviewer,receipt,diagnosis}.js "$work/dist/feedback/"
(
  cd "$work"
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  node -e "require('./dist/feedback/functions.js')"
  rm -f "$dest/feedback.zip"
  zip -q -r "$dest/feedback.zip" dist node_modules package.json host.json
)
