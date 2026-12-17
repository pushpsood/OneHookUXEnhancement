# The operator provisions the gamma workspace, data rule and narrow identity grants.
# Terraform passes non-secret routing information only. No resources in other stages.
data "azapi_resource" "telemetry" {
  count                  = var.stage == "gamma" ? 1 : 0
  type                   = "Microsoft.Insights/dataCollectionRules@2023-03-11"
  parent_id              = azurerm_resource_group.rg.id
  name                   = "mr-onehook-trace-gamma"
  response_export_values = ["properties.endpoints.logsIngestion", "properties.immutableId"]
}

locals {
  telemetry_settings = var.stage == "gamma" ? {
    ONEHOOK_TRACE_ENDPOINT = data.azapi_resource.telemetry[0].output.properties.endpoints.logsIngestion
    ONEHOOK_TRACE_RULE     = data.azapi_resource.telemetry[0].output.properties.immutableId
  } : {}
}
