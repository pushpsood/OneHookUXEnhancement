#!/usr/bin/env bash
# Accept an absolute output path so the archive cannot contain itself.
set -euo pipefail
dest=${1:?absolute path to a new zip file}
[[ "$dest" = /* && "$dest" = *.zip && ! -e "$dest" ]]
cd "$(dirname "$0")"
npm ci --ignore-scripts --no-fund --no-audit
npm test
node --check functions.mjs
node --check services.mjs
zip -qr "$dest" package.json package-lock.json host.json node_modules \
  functions.mjs services.mjs diagnosis.mjs revision.mjs investigation.mjs policy.mjs workflow.mjs board.mjs cases.mjs proposal.mjs engine.mjs repository.mjs api-replay.mjs replay-gate.mjs replay-plan.mjs
zip -qj "$dest" ../../backend/src/feedback/reviewScope.json
