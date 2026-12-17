#!/bin/bash
set -euo pipefail
export ONEHOOK_GAMMA_TEST_FILE="$AGENT_TEMPDIRECTORY/qa.json"
export CHECKS_DIR="$AGENT_TEMPDIRECTORY/checks"
cd "$AGENT_TEMPDIRECTORY"
if [[ "$1" == prepare ]]; then
  echo "232db2a7f3f6b9e938fafa4fe8c5e3ee454f61e17b3bd8717091b4bafb32fd2c  $CHECKS" | shasum -a 256 -c -
  tar -xzf "$CHECKS"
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
  if [[ "$2" == iOS ]]; then
    cp checks/ios-check.swift ios/OneHookTests/Features/MrOneHook/MrOneHookGammaTests.swift
    cd ios
    xcodebuild -version
    device=$(xcrun simctl list devices available -j | python3 -c 'import json,sys; print(next(v["udid"] for os,devices in reversed(list(json.load(sys.stdin)["devices"].items())) if "iOS-26" in os for v in devices if "iPhone" in v["name"]))')
    echo "platform=iOS Simulator,id=$device" > ../destination
    xcodebuild -project OneHook.xcodeproj -scheme 'OneHook Gamma' -destination "$(cat ../destination)" \
      -derivedDataPath ../xcode -skipPackagePluginValidation -skipMacroValidation \
      CODE_SIGNING_ALLOWED=NO COMPILER_INDEX_STORE_ENABLE=NO DEBUG_INFORMATION_FORMAT=dwarf \
      -onlyUsePackageVersionsFromResolvedFile build-for-testing > ../build.log 2>&1 || {
        grep -E 'error:|BUILD FAILED|Could not resolve' ../build.log |tail -12 | cut -c1-190
        exit 1
      }
  fi
  exit
fi
[[ "$1" == run && -s "$ONEHOOK_GAMMA_TEST_FILE" ]] || { echo "Missing ephemeral gamma fixture"; exit 1; }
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
  iOS) export DESTINATION="$(cat destination)"; python3 checks/run-ios.py "$EXPECT_REVISION" ;;
  *) exit 1 ;;
esac
