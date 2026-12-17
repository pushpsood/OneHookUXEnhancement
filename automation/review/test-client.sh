#!/bin/bash
set -euo pipefail
runner="$PWD/automation/review/test-ios.py"
export ONEHOOK_GAMMA_TEST_FILE="$AGENT_TEMPDIRECTORY/qa.json"
export CHECKS_DIR="$AGENT_TEMPDIRECTORY/checks"
cd "$AGENT_TEMPDIRECTORY"
if [[ "$1" == prepare ]]; then
  echo "232db2a7f3f6b9e938fafa4fe8c5e3ee454f61e17b3bd8717091b4bafb32fd2c  $CHECKS" | shasum -a 256 -c -
  tar -xzf "$CHECKS"
  python3 "$(dirname "$runner")/exercise.py" "$2"
  if [[ "$2" == Web ]]; then
    mkdir web
    curl -fsSL --retry 3 https://codeload.github.com/pushpsood/OneHookClient/tar.gz/f2de95e0ad88c3732df8303c80966f8128b59b7b | tar -xz --strip-components=1 -C web
    cp checks/web-check.mjs web/scripts/verify.mjs
    cd web
    npm ci --no-audit --no-fund
    exit
  fi
  cat "$FIRST" "$SECOND" >mobile.tar.gz
  echo "28518cfb20f3e106769abfce6c04c6aad273f07732fc3f4ec6a477e2d126c5a3  mobile.tar.gz" | shasum -a 256 -c -
  tar -xzf mobile.tar.gz
  node scripts/sync-api-specs.mjs --ensure
  if [[ "$2" == BuildSimulator ]]; then
    cp checks/ios-check.swift ios/OneHookTests/Features/MrOneHook/MrOneHookGammaTests.swift
    cd ios
    xcodebuild -version
    device=$(python3 "$runner" device)
    # Use a job-local Git configuration. SwiftPM's full AWS history is very
    # large. Accept the shallow mirror only if the tag resolves to the lock SHA.
    export GIT_CONFIG_GLOBAL="$AGENT_TEMPDIRECTORY/hosted-gitconfig"
    git config --global http.version HTTP/1.1
    git config --global http.maxRequests 3
    lock=OneHook.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved
    aws=https://github.com/awslabs/aws-sdk-swift
    rev=$(jq -er --arg url "$aws" '.pins[] | select(.location==$url) | .state.revision' "$lock")
    tag=$(jq -er --arg url "$aws" '.pins[] | select(.location==$url) | .state.version' "$lock")
    [[ "$rev" =~ ^[0-9a-f]{40}$ && "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
    mirror="$AGENT_TEMPDIRECTORY/aws-sdk-swift"
    git init --bare -q "$mirror"
    for attempt in 1 2 3; do
      if git -C "$mirror" fetch -q --depth=1 "$aws" "refs/tags/$tag:refs/tags/$tag"; then
        [[ "$(git -C "$mirror" rev-parse "refs/tags/$tag^{commit}")" == "$rev" ]] || exit 1
        git -C "$mirror" update-ref refs/heads/pinned "$rev"
        git -C "$mirror" symbolic-ref HEAD refs/heads/pinned
        git config --global "url.file://$mirror.insteadOf" "$aws"
        git config --global --add "url.file://$mirror.insteadOf" "$aws.git"
        echo "Verified pinned Swift SDK tag"
        break
      fi
    done
    compile_simulator() {
      xcodebuild -scmProvider system -project OneHook.xcodeproj -scheme 'OneHook Gamma' -destination "platform=iOS Simulator,id=$device" \
      -derivedDataPath ../xcode -skipPackagePluginValidation -skipMacroValidation \
      CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf \
      -onlyUsePackageVersionsFromResolvedFile build-for-testing > ../build.log 2>&1
    }
    if ! compile_simulator; then
      grep -E 'error:|BUILD FAILED|Could not resolve' ../build.log |tail -8 |cut -c1-190 || true
      grep -Eq 'Could not resolve package dependencies|Failed to clone repository' ../build.log || exit 1
      # Retry with the canonical remote and the same immutable package versions.
      git config --global --unset-all "url.file://$mirror.insteadOf" || true
      compile_simulator || { grep -E 'error:|BUILD FAILED|Could not resolve' ../build.log |tail -10 |cut -c1-190; exit 1; }
    fi
  fi
  exit
fi
[[ "$1" == run && -s "$ONEHOOK_GAMMA_TEST_FILE" ]] || { echo "Missing ephemeral gamma fixture"; exit 1; }
export OH_PROMPT='' OH_EXPECT=''
case "$OH_JOURNEY" in
  discover|both_please) ;;
  checkIn) OH_PROMPT='Weekly check-in'; OH_EXPECT=checkIn ;;
  repair) OH_PROMPT='Help me apologize'; OH_EXPECT=repair ;;
  datePlan) OH_PROMPT='Plan a quiet date'; OH_EXPECT=datePlan ;;
  support) OH_PROMPT='I feel lonely' ;;
  product) OH_PROMPT='Is matching optional?' ;;
  memory) OH_PROMPT='Show my memory' ;;
  commonGround) OH_PROMPT='What do we have in common?' ;;
  opener) OH_PROMPT='Give me an icebreaker'; OH_EXPECT=opener ;;
  files) OH_PROMPT='How can I attach a file?' ;;
  general) OH_PROMPT='What is OneHook?' ;;
  *) exit 1 ;;
esac
echo "Running $2 verification"
case "$2" in
  Web) cd web && node scripts/verify.mjs ;;
  Android)
    export JAVA_HOME="$JAVA_HOME_21_X64"
    cd android
    bash gradlew -I "$CHECKS_DIR/verify.gradle" :app:testDebugUnitTest --tests 'club.onehook.android.api.MrOneHookRefinementTest'
    python3 - <<'PY'
import glob,xml.etree.ElementTree as ET
file,=glob.glob('app/build/test-results/testDebugUnitTest/TEST-*MrOneHookRefinementTest.xml')
result=ET.parse(file).getroot()
assert result.get('tests')=='1' and all(result.get(x)=='0' for x in ['failures','errors','skipped'])
PY
    ;;
  iOS) python3 "$runner" test ;;
  *) exit 1 ;;
esac
