#!/bin/bash
set -euo pipefail
[[ "$(id -un)" == ohgamma && "$HOME" == /Users/ohgamma && "$OH_GAMMA_MOBILE" == 1 ]]
[[ "$BUILD_SOURCEBRANCH" == refs/heads/codex/mr-feedback-tests && "$AGENT_ID" == 25 ]]
[[ "$SYSTEM_DEFINITIONID" == 3 && "$(uname -m)" == arm64 ]]
[[ -x "$JAVA_HOME/bin/java" && -d "$ANDROID_HOME/platforms/android-36.1" ]]
"$JAVA_HOME/bin/java" -version
xcodebuild -version
df -h "$HOME" | tail -1
xcrun simctl list runtimes available | grep 'iOS 26'
python3 -c 'import plistlib, ssl;print("Python ready")'
