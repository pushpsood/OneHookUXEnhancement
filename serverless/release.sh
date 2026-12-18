#!/usr/bin/env bash
# Deploy the actual image tested by Build, using only the gamma service connection.
set -euo pipefail
artifact=${1:?path to release}
root=$(cd "$(dirname "$0")/.." && pwd)
[[ "${DEPLOY_STAGE:?}" = gamma && "${BUILD_SOURCEBRANCH:?}" = refs/heads/main ]]
[[ "${BUILD_SOURCEVERSION:?}" =~ ^[a-f0-9]{40}$ ]]
group=onehook-chatbot-rg
registry=ohgcomputeag8rob
host=ohgcomputeag8rob.azurecr.io
envId=$(az resource show -g "$group" --name mr-onehook-gamma --resource-type Microsoft.App/managedEnvironments --query id -o tsv)
certId="$envId/managedCertificates/mr-gamma-chat"
[[ $(az rest --method get --url "$certId?api-version=2025-01-01" --query properties.provisioningState -o tsv) = Succeeded ]]
(cd "$artifact" && sha256sum -c compute.sha256)
docker load -i "$artifact/compute.tar.gz"
tag="mr-onehook-gamma:$BUILD_SOURCEVERSION"
[[ $(docker run --rm --entrypoint cat "$tag" dist/revision) = "$BUILD_SOURCEVERSION" ]]
az acr login -n "$registry" --only-show-errors -o none
remote="$host/$tag"
docker tag "$tag" "$remote"
docker push "$remote"
digest=$(az acr repository show -n "$registry" --image "$tag" --query digest -o tsv)
digest=${digest#sha256:}
[[ "$digest" =~ ^[0-9a-f]{64}$ ]]
umask 077
parameters=$(mktemp)
trap 'rm -f "$parameters"; docker logout "$host" >/dev/null' EXIT
terraform -chdir="$root/infra" output -json gamma_runtime_settings |
  jq -e 'select(.ONEHOOK_STAGE=="gamma" and .AZURE_STORAGE_ACCOUNT=="onehookstorageag8rob" and .MR_ONEHOOK_PRO_PAYMENT_PROVIDER=="fake") | {settings:{value:.}}' > "$parameters"
az deployment group create --resource-group "$group" --name "compute-$BUILD_BUILDID" \
  --template-file "$root/serverless/gamma.bicep" --only-show-errors -o none \
  --parameters "@$parameters" imageSha256="$digest" publicIngress=true domainCertificateId="$certId" apiFloor=1 \
    activateErasure=true activateHandover=true activateRenewals=true activateMedia=true
for job in media erasure handover renewals; do
  config=$(az resource show -g "$group" --name "mr-gamma-$job" --resource-type Microsoft.App/jobs --api-version 2025-01-01 \
    --query '[properties.template.containers[0].image,properties.configuration.triggerType,properties.provisioningState]' -o json)
  trigger=Schedule
  if [[ "$job" = media ]]; then trigger=Event; fi
  jq -e --arg digest "$digest" --arg trigger "$trigger" \
    '(.[0]|endswith("@sha256:"+$digest)) and .[1]==$trigger and .[2]=="Succeeded"' <<<"$config" >/dev/null
done
for _ in {1..36}; do
  if curl --max-time 12 --fail --silent -D - -o /dev/null https://chatbot.gamma.onehook.club/health |
    tr -d '\r' | grep -iq "^x-onehook-revision: $BUILD_SOURCEVERSION$"; then
    echo "Verified new gamma API and all four job digests"
    exit 0
  fi
  sleep 5
done
echo "Gamma hostname did not serve the intended revision" >&2
exit 1
