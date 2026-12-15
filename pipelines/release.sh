#!/usr/bin/env bash
set -euo pipefail
stage=${1:?stage required}
artifact=${2:?release directory required}
case "$stage" in
  gamma) group=onehook-chatbot-rg; expected=onehook-chatbot-api ;;
  prod)
    [[ "${BUILD_REASON:-}" = Manual ]] || { echo "Production requires an explicitly queued release"; exit 3; }
    group=onehook-chatbot-prod-rg
    expected=onehook-chatbot-api-prod
    ;;
  *) exit 2 ;;
esac
[[ "${BUILD_SOURCEBRANCH:-}" = refs/heads/main && "${BUILD_REASON:-}" != PullRequest ]] || exit 3
(cd "$artifact" && sha256sum -c app.sha256)
export ARM_CLIENT_ID="${servicePrincipalId:?workload identity required}"
export ARM_TENANT_ID="${tenantId:?tenant required}"
export ARM_OIDC_TOKEN="${idToken:?workload identity required}"
export ARM_USE_OIDC=true ARM_USE_AZUREAD=true ARM_USE_CLI=false TF_IN_AUTOMATION=true
ARM_SUBSCRIPTION_ID=$(az account show --query id -o tsv)
export ARM_SUBSCRIPTION_ID
export ARM_RESOURCE_PROVIDER_REGISTRATIONS=none
cd infra
plan=$(mktemp)
trap 'rm -f "$plan"' EXIT
terraform init -input=false -lockfile=readonly -reconfigure \
  -backend-config="stages/$stage.backend.hcl" -backend-config=use_azuread_auth=true
terraform plan -input=false -lock-timeout=5m -var-file="stages/$stage.tfvars" -out="$plan"
terraform show -json "$plan" | jq -e --arg app "$expected" --arg stage "$stage" '
  .planned_values.outputs.app_service_name.value == $app and
  .planned_values.outputs.stage.value == $stage and
  all(.resource_changes[]?.change.actions[]; . != "delete" and . != "forget")
' >/dev/null || { echo "Wrong stage or destructive plan. Aborting."; exit 1; }
terraform apply -input=false -lock-timeout=5m "$plan"
app=$(terraform output -raw app_service_name)
url=$(terraform output -raw chatbot_url)
az webapp deploy --type zip --resource-group "$group" --name "$app" \
  --src-path "$artifact/app.zip" --restart true --only-show-errors --output none
for attempt in {1..24}; do
  if curl -fsS --max-time 8 "$url/health" | jq -e '.status == "ok"' >/dev/null; then
    echo "Healthy on $url"
    exit 0
  fi
  echo "Waiting for $app ($attempt/24)"
  sleep 10
done
exit 1
