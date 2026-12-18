#!/usr/bin/env bash
set -euo pipefail
image=${1:?image required}
name="oh-smoke-$$"
trap 'docker stop -t 5 "$name" >/dev/null 2>&1 || true' EXIT
# No access to cloud networks, persistent credentials or member data.
docker run --rm -d --network none --platform linux/amd64 --name "$name" \
  -e ONEHOOK_COMPUTE_ROLE=api -e ONEHOOK_STAGE=gamma -e AZURE_STORAGE_ACCOUNT=onehookstorageag8rob \
  -e AZURE_SESSION_CONTAINER=aisessions -e AZURE_OPENAI_ENDPOINT=https://synthetic.invalid/ \
  -e AZURE_OPENAI_DEPLOYMENT=synthetic "$image" >/dev/null
docker exec "$name" node -e '
 const run = async () => {
   for (let i=0;i<40;i++) {
     try {
       const r=await fetch("http://127.0.0.1:8080/health")
       if (r.ok && (await r.json()).status==="ok" && r.headers.get("x-onehook-revision")===require("node:fs").readFileSync("dist/revision","utf8").trim()) return
     } catch {}
     await new Promise(resolve=>setTimeout(resolve,250))
   }
   process.exitCode=1
 }; run()'
for role in erasure renewals handover media; do
  # Refuse missing or non-gamma configuration before starting a job.
  if docker exec -e ONEHOOK_COMPUTE_ROLE="$role" -e ONEHOOK_STAGE=invalid "$name" node dist/computeJob.js >/dev/null 2>&1; then
    echo "Unsafe startup for $role"; exit 1
  fi
done
echo "Isolated API ready. All four workers rejected an invalid environment."
