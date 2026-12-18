#!/usr/bin/env bash
# No service connection, secure files, member credentials or model secrets in this job.
set -euo pipefail
[[ $BEFORE =~ ^[0-9a-f]{40}$ && $AFTER =~ ^[0-9a-f]{40}$ && $AFTER != "$BEFORE" ]]
[[ $TICKET =~ ^[0-9a-f]{64}$ ]]
root="${AGENT_TEMPDIRECTORY:?}/feedback-proof"
mkdir "$root"
image='node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8'
docker pull "$image" >/dev/null
for sha in "$BEFORE" "$AFTER"; do
  mkdir "$root/$sha"
  curl -fsSL --retry 3 "https://codeload.github.com/pushpsood/OneHookUXEnhancement/tar.gz/$sha" | tar -xz --strip-components=1 -C "$root/$sha"
done
cd "$root"
python3 - <<'PY'
import os,shutil,re
from pathlib import Path
base,tip = [Path(os.environ[k]) for k in ('BEFORE','AFTER')]
def paths(tree):
    result = {}
    for f in tree.rglob('*'):
        if f.is_symlink():
            if f.relative_to(tree).as_posix() == 'backend/src/node_modules' and os.readlink(f) == '../../OneHookUXEnhancement/backend/node_modules':
                f.unlink()
                continue
            raise ValueError("Unexpected symlink")
        if f.is_file():
            result[str(f.relative_to(tree))] = f
    return result
a,b = paths(base),paths(tip)
test, = b.keys()-a.keys()
stem = 'backend/src/__tests__/feedback_' + os.environ['TICKET'][:20]
prior = stem + '.test.ts'
# Preserve the first regression when a merged fix fails live release checks.
assert test == (stem + '_followup.test.ts' if prior in a else prior)
assert not a.keys()-b.keys()
changed = {k for k,v in a.items() if v.read_bytes()!=b[k].read_bytes()}
assert changed and all(re.fullmatch('backend/src/(agent|knowledge)/[a-zA-Z]+[.]ts',k) for k in changed)
shutil.copyfile(b[test],base/test)
Path('test-file').write_text(Path(test).stem + '.js')
PY
testfile=$(cat test-file)
# A failed installation, a compilation error or an exception is never proof.
for sha in "$BEFORE" "$AFTER"; do
  cd "$root/$sha/backend"
  env -i PATH="$PATH" HOME="$root" npm ci --ignore-scripts --no-audit --no-fund >"$root/install.log" 2>&1
  env -i PATH="$PATH" HOME="$root" node node_modules/typescript/bin/tsc >"$root/compile.log" 2>&1 || { echo "Type check failed"; exit 1; }
  # Date routing and outing tests use the same offline SQLite snapshot as
  # the service. Build it once from the base, never from the proposed edit.
  if [[ -f scripts/index-geography.mjs && -f data/geography.tsv.gz ]]; then
    if [[ $sha == "$BEFORE" ]]; then
      env -i PATH="$PATH" HOME="$root" timeout 120s node scripts/index-geography.mjs >"$root/index.log" 2>&1 || { echo "Offline geography index failed"; exit 1; }
    else
      mkdir -p dist/data
      cp "$root/$BEFORE/backend/dist/data/geography.db" dist/data/geography.db
    fi
  fi
  result=0
  timeout 40s docker run --rm --network=none --read-only --user=1000:1000 --memory=1g --pids-limit=96 \
    --cap-drop=ALL --security-opt=no-new-privileges --tmpfs=/tmp:rw,noexec,nosuid,size=16m \
    -v "$PWD:/app:ro" -w /app "$image" node --test --test-reporter=tap "dist/__tests__/$testfile" >"$root/result" 2>&1 || result=$?
  grep -qx '# tests 1' "$root/result"
  grep -qx '# skipped 0' "$root/result"
  if [[ $sha == "$BEFORE" ]]; then
    [[ $result == 1 ]]
    grep -q "code: 'ERR_ASSERTION'" "$root/result"
    echo "Confirmed the failing assertion on the base commit"
  else
    [[ $result == 0 ]]
    grep -qx '# pass 1' "$root/result"
    echo "The same regression passed on the candidate"
  fi
done
