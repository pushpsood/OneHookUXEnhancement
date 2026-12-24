#!/usr/bin/env bash
# Run on the build agent before deployment and again on the deployment agent.
# For the second pass, run the tests against the actual JS shipped in the ZIP.
set -euo pipefail
: "${TEST_RESULTS:?set an absolute test output directory}"
[[ "$TEST_RESULTS" = /* ]] || exit 2
mkdir -p "$TEST_RESULTS"
cd backend
npm run build
if [[ -n "${1:-}" ]]; then
  archive=$1
  (cd "$archive" && sha256sum -c app.sha256)
  contract=../sdk/build/smithy/source/openapi
  mkdir -p "$contract"
  cp "$archive/MrOneHookService.openapi.json" "$contract/"
  # Keep the test code separate from the production package.
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  mv dist/__tests__ "$work/tests"
  mv dist "$work/rebuilt"
  unzip -q "$archive/app.zip" 'dist/*'
  unzip -q "$archive/feedback.zip" 'dist/*' -d "$work/reviewer"
  for module in "$work/reviewer"/dist/{feedback/*.js,feedback/reviewScope.json,agent/*.js,*.js,revision}; do
    cmp "$module" "${module#"$work/reviewer/"}"
  done
  mv "$work/tests" dist/__tests__
  [[ "$(cat dist/revision)" == "$BUILD_SOURCEVERSION" ]]
fi
test -s ../sdk/build/smithy/source/openapi/MrOneHookService.openapi.json
suite() {
  local name=$1
  shift
  node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination="$TEST_RESULTS/$name.xml" "$@"
}
# Collect all suite reports even when one fails. Never mask a failure.
failed=0
suite unit dist/__tests__/*.test.js ../scripts/gamma-pair.test.mjs || failed=1
node scripts/e2e.mjs || failed=1
suite stress dist/__tests__/stress/*.test.js || failed=1
browser=$(python3 -B ../pipelines/test_reports.py --include-browser)
if [[ "$browser" == yes ]]; then
  suite browser scripts/guide.test.mjs || failed=1
else
  echo "Feedback change. Verifying chat through the gamma API."
fi
exit "$failed"
