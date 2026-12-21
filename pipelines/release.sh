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
args=()
if [[ "$stage" == gamma ]]; then
  # An existing rollback site can be retained but is never recreated after retirement.
  legacy=$(az webapp list -g "$group" --query "length([?name=='onehook-chatbot-api'])" -o tsv)
  [[ "$legacy" == 0 || "$legacy" == 1 ]]
  args+=("-var=retain_gamma_app_service=$([[ "$legacy" == 1 ]] && echo true || echo false)")
fi
terraform plan -input=false -lock-timeout=5m -var-file="stages/$stage.tfvars" "${args[@]}" -out="$plan"
terraform show -json "$plan" | jq -e --arg app "$expected" --arg stage "$stage" -f ../pipelines/safe-release.jq >/dev/null || { echo "Wrong stage or destructive plan. Aborting."; exit 1; }
terraform apply -input=false -lock-timeout=5m "$plan"
url=$(terraform output -raw chatbot_url)
if [[ "$stage" == gamma ]]; then
  worker=$(terraform output -raw feedback_function_name)
  [[ "$worker" == mr-onehook-feedback-gamma-ag8rob ]]
  # Let the live checks verify the signed-in CI partitions before submitting
  # a rating. Keep the short-lived allowlist out of logs and test artifacts.
  (
    umask 077
    az functionapp config appsettings list -g "$group" -n "$worker" \
      --query "[?name=='GAMMA_FEEDBACK_FIXTURES'].value | [0]" -o tsv |
      jq -ce 'to_entries | map(select(.value == "ci") | .key) | select(length >= 2)' \
      > "${AGENT_TEMPDIRECTORY:?}/gamma-ci-partitions.json"
  )
  # AzureRM 4.81 injects an empty-key connection string on Flex writes.
  # A single connection string shadows the identity-based host settings.
  settings=$(az functionapp config appsettings list -g "$group" -n "$worker" --query '[].name' -o tsv)
  for key in accountName clientId credential; do
    grep -Fxq "AzureWebJobsStorage__$key" <<<"$settings" || { echo "Missing host identity setting"; exit 1; }
  done
  if grep -Fxq AzureWebJobsStorage <<<"$settings"; then
    az functionapp config appsettings delete -g "$group" -n "$worker" \
      --setting-names AzureWebJobsStorage --output none --only-show-errors
  fi
  az functionapp deployment source config-zip --resource-group "$group" --name "$worker" \
    --src "$artifact/feedback.zip" --build-remote false --timeout 300 --only-show-errors --output none
  for attempt in {1..24}; do
    names=$(az functionapp function list --resource-group "$group" --name "$worker" --query '[].name' --only-show-errors -o tsv || true)
    if grep -Eq '(^|/)reviewFeedback$' <<<"$names" && grep -Eq '(^|/)recoverFeedback$' <<<"$names"; then
      echo "Queue and recovery triggers registered"
      break
    fi
    [[ "$attempt" != 24 ]] || { echo "Feedback triggers missing"; exit 1; }
    sleep 5
  done
  DEPLOY_STAGE=gamma bash ../serverless/release.sh "$artifact"
  exit 0
fi
app=$(terraform output -raw app_service_name)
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
