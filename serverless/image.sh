#!/usr/bin/env bash
set -euo pipefail
artifact=$(cd "${1:?release artifact directory}" && pwd)
base=$(cd "$(dirname "$0")" && pwd)
context=$(mktemp -d)
trap 'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$context"' EXIT
[[ "${BUILD_SOURCEVERSION:?}" =~ ^[0-9a-f]{40}$ ]]
(cd "$artifact" && sha256sum -c app.sha256)
unzip -q "$artifact/app.zip" -d "$context"
[[ "$(cat "$context/dist/revision")" == "$BUILD_SOURCEVERSION" ]]
tag="mr-onehook-gamma:$BUILD_SOURCEVERSION"
docker build --platform linux/amd64 -t "$tag" -f "$base/Dockerfile" "$context"
bash "$base/smoke.sh" "$tag"
