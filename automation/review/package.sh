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
  functions.mjs integrity.mjs closure.mjs research.mjs experiments.mjs triage.mjs services.mjs feedback-merge.mjs candidate-proof.mjs worker-review.mjs lifecycle.mjs discussion.mjs exercise.mjs diagnosis.mjs revision.mjs investigation.mjs policy.mjs workflow.mjs board.mjs cases.mjs proposal.mjs engine.mjs repository.mjs api-replay.mjs replay-gate.mjs replay-plan.mjs
zip -qj "$dest" ../../backend/src/feedback/{reviewScope.json,integrity.cjs}
(cd ../../backend && zip -q "$dest" src/agent/{capabilities,conversation,specialists,followUp,discover}.ts src/knowledge/{dateIntent,outings,product}.ts)

if [[ "${BUILD_BUILDID:-}" =~ ^[1-9][0-9]*$ && "${BUILD_SOURCEVERSION:-}" =~ ^[a-f0-9]{40}$ ]]; then
  [[ "$(git rev-parse HEAD)" == "$BUILD_SOURCEVERSION" ]]
  manifest=$(mktemp -d)
  trap 'rm -f "$manifest/BUILD"; rmdir "$manifest"' EXIT
  printf '{"build":%s,"sha":"%s"}' "$BUILD_BUILDID" "$BUILD_SOURCEVERSION" > "$manifest/BUILD"
  zip -qj "$dest" "$manifest/BUILD"
fi
