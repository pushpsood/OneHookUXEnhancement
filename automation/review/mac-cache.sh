#!/bin/bash
# Persistent builds are restricted to the non-login gamma account. Runtime
# credentials, test results and recorded simulator sessions aren't cache keys.
set -euo pipefail
umask 077
[[ "$(id -un)" == ohgamma && "$HOME" == /Users/ohgamma && "$OH_GAMMA_MOBILE" == 1 ]]
[[ "$BUILD_SOURCEBRANCH" == refs/heads/codex/mr-feedback-tests && "$AGENT_ID" == 25 ]]
[[ "$SYSTEM_DEFINITIONID" == 3 && "$(uname -m)" == arm64 ]]
scripts="$PWD/automation/review"
root="$HOME/Library/Caches/OneHook-Gamma"
mkdir -p "$root"
# test-client.sh pins both secure source digests. Backend revisions, journeys
# and user tokens do not influence either build.
key() {
  {
    echo "mobile-build-v1-$1-$(uname -m)"
    shasum -a 256 "$scripts/test-client.sh" "$scripts/exercise.py"
    if [[ "$1" == iOS ]]; then
      xcodebuild -version
      xcrun --sdk iphonesimulator --show-sdk-build-version
    else
      "$JAVA_HOME/bin/java" -version 2>&1
      shasum -a 256 "$ANDROID_HOME/platforms/android-36.1/source.properties"
      ls -1 "$ANDROID_HOME/build-tools"
    fi
  } | shasum -a 256 | cut -c1-64
}
ready() {
  local path="$root/$1"
  [[ -f "$path/.ready" && "$(cat "$path/.ready")" == "$(key "$1")" ]] || return 1
  if [[ "$1" == iOS ]]; then
    compgen -G "$path/xcode/Build/Products/OneHook Gamma*.xctestrun" >/dev/null
  else
    [[ -f "$path/android/gradlew" && -f "$path/checks/verify.gradle" ]]
  fi
}
if [[ "$1" == capacity ]]; then
  # Reserve space for the running system. Only a pre-test refusal can reroute.
  free=$(df -k "$HOME" | awk 'END{print int($4/1048576)}')
  need=4
  if [[ "$OH_EXERCISE" != android ]] && ! ready iOS; then need=$((need+10)); fi
  if [[ "$OH_EXERCISE" == android || "$OH_EXERCISE" == all || "$OH_EXERCISE" == exercise ]] && ! ready Android; then need=$((need+4)); fi
  echo "Mac agent available GiB $free (estimated minimum $need)"
  if ((free < need)); then
    echo '##vso[task.setvariable variable=fallback;isOutput=true]true'
    echo '##vso[task.setvariable variable=localReady]false'
  else
    echo '##vso[task.setvariable variable=fallback;isOutput=true]false'
    echo '##vso[task.setvariable variable=localReady]true'
  fi
  exit
fi
case "$1" in iOS) platform=BuildSimulator ;; Android) platform=Android ;; *) exit 2 ;; esac
target="$root/$1"
[[ ! -L "$root" && ! -L "$target" ]]
if ready "$1"; then
  echo "$1 cache hit"
else
  echo "$1 cache miss"
  # Replace only our own incomplete or obsolete platform cache. Preserve
  # the user's build trees, private test fixtures and unrelated device data.
  if [[ -d "$target" ]]; then
    [[ -f "$target/.managed" ]]
    python3 -c 'import shutil,sys;shutil.rmtree(sys.argv[1])' "$target"
  fi
  mkdir -m 700 "$target"
  touch "$target/.managed"
  # Share the laptop with foreground development. This function is inherited
  # only by the local build shell, never by a hosted job or another login.
  xcodebuild() {
    if [[ "$1" == "-scmProvider" ]]; then
      /usr/bin/xcodebuild -jobs 4 "$@"
    else
      /usr/bin/xcodebuild "$@"
    fi
  }
  export -f xcodebuild
  AGENT_TEMPDIRECTORY="$target" bash "$scripts/test-client.sh" prepare "$platform"
  if [[ "$1" == iOS ]]; then
    # The hosted fixture uses only Products at runtime. Drop temporary source
    # checkouts and compiler intermediates from this account after a cold build.
    python3 - "$target" <<'PY'
from pathlib import Path
import shutil,sys
root = Path(sys.argv[1])
products = root / 'xcode/Build/Products'
assert list(products.glob('OneHook Gamma*.xctestrun'))
products.rename(root / 'products')
for path in root.iterdir():
    if path.name not in ('products','.managed'):
        if path.is_dir() and not path.is_symlink(): shutil.rmtree(path)
        else: path.unlink()
products.parent.mkdir(parents=True)
(root / 'products').rename(products)
PY
  else
    # Retain Gradle's dependency and compilation outputs. Force only the live
    # test task to re-execute, even if its inputs appear identical.
    cat >> "$target/checks/verify.gradle" <<'GRADLE'

allprojects {
    tasks.withType(org.gradle.api.tasks.testing.Test).configureEach {
        outputs.upToDateWhen { false }
        outputs.cacheIf { false }
    }
}
GRADLE
    unlink "$target/mobile.tar.gz"
  fi
  key "$1" > "$target/.ready"
fi
if [[ "$1" == iOS ]]; then
  mkdir -p "$AGENT_TEMPDIRECTORY/xcode/Build"
  cp -cR "$target/xcode/Build/Products" "$AGENT_TEMPDIRECTORY/xcode/Build/Products"
  echo 'Using simulator products without recompiling the test'
else
  results="$target/android/app/build/test-results/testDebugUnitTest"
  if [[ -d "$results" ]]; then
    find "$results" -maxdepth 1 -type f -name 'TEST-*MrOneHookRefinementTest.xml' -delete
  fi
  ln -s "$target/checks" "$AGENT_TEMPDIRECTORY/checks"
  ln -s "$target/android" "$AGENT_TEMPDIRECTORY/android"
fi
