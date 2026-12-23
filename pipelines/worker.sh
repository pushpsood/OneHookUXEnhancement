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
cp dist/{plaintextChatSessionStore.js,sealedEnvelope.js,telemetry.js,revision} "$work/dist/"
cp dist/agent/{model,guardrails}.js "$work/dist/agent/"
# Immutable, selected public source from this build for isolated diagnosis. No repository or shell access.
mkdir -p "$work/dist/feedback/source"
cp dist/feedback/integrity.cjs dist/feedback/reviewScope.json "$work/dist/feedback/"
node - "$work/dist/feedback/source" <<'NODE'
const { copyFileSync } = require('node:fs');
const { scopes, knowledge } = require('./dist/feedback/reviewScope.json');
for (const name of new Set(Object.values(scopes).flat())) {
  if (!/^[A-Za-z]+$/.test(name)) throw Error('Invalid source module');
  const area = knowledge.includes(name) ? 'knowledge' : 'agent';
  copyFileSync('src/' + area + '/' + name + '.ts', process.argv[2] + '/' + name + '.ts');
}
NODE
cp dist/feedback/{execution,functions,worker,inbox,queue,reviewer,receipt,diagnosis}.js "$work/dist/feedback/"
(
  cd "$work"
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  node -e "require('./dist/feedback/functions.js')"
  rm -f "$dest/feedback.zip"
  zip -q -r "$dest/feedback.zip" dist node_modules package.json host.json
)
