# The pre-authorized identity, queue and keyless deployment container are
# provisioned by feedback-gamma.bicep. The pipeline cannot assign itself RBAC.
locals {
  feedback_host = "ohgfeedbackag8rob"
}

data "azurerm_user_assigned_identity" "feedback" {
  count               = var.stage == "gamma" ? 1 : 0
  name                = "mr-onehook-feedback-gamma"
  resource_group_name = azurerm_resource_group.rg.name
}

resource "azurerm_service_plan" "feedback" {
  count               = var.stage == "gamma" ? 1 : 0
  name                = "oh-feedback-gamma-fc"
  resource_group_name = azurerm_resource_group.rg.name
  location            = azurerm_resource_group.rg.location
  sku_name            = "FC1"
  os_type             = "Linux"
}

resource "azurerm_function_app_flex_consumption" "feedback" {
  count                                          = var.stage == "gamma" ? 1 : 0
  name                                           = "mr-onehook-feedback-gamma-ag8rob"
  resource_group_name                            = azurerm_resource_group.rg.name
  location                                       = azurerm_resource_group.rg.location
  service_plan_id                                = azurerm_service_plan.feedback[0].id
  storage_container_type                         = "blobContainer"
  storage_container_endpoint                     = "https://${local.feedback_host}.blob.core.windows.net/packages"
  storage_authentication_type                    = "UserAssignedIdentity"
  storage_user_assigned_identity_id              = data.azurerm_user_assigned_identity.feedback[0].id
  runtime_name                                   = "node"
  runtime_version                                = "22"
  maximum_instance_count                         = 40
  instance_memory_in_mb                          = 2048
  https_only                                     = true
  webdeploy_publish_basic_authentication_enabled = false

  identity {
    type         = "UserAssigned"
    identity_ids = [data.azurerm_user_assigned_identity.feedback[0].id]
  }
  site_config {
    minimum_tls_version = "1.2"
  }

  # Gamma operators register dedicated test partitions outside source control.
  lifecycle {
    ignore_changes = [app_settings["GAMMA_FEEDBACK_FIXTURES"]]
  }

  app_settings = merge(local.telemetry_settings, {
    AzureWebJobsStorage__accountName = local.feedback_host
    AzureWebJobsStorage__credential  = "managedidentity"
    AzureWebJobsStorage__clientId    = data.azurerm_user_assigned_identity.feedback[0].client_id
    ReviewQueue__queueServiceUri     = "https://${local.feedback_host}.queue.core.windows.net"
    ReviewQueue__credential          = "managedidentity"
    ReviewQueue__clientId            = data.azurerm_user_assigned_identity.feedback[0].client_id
    ONEHOOK_STAGE                    = "gamma"
    FEEDBACK_QUEUE_ACCOUNT           = local.feedback_host
    FEEDBACK_CONTAINER_URL           = "${azurerm_storage_account.storage.primary_blob_endpoint}${azurerm_storage_container.session_container.name}"
    AZURE_OPENAI_ENDPOINT            = azurerm_cognitive_account.openai.endpoint
    AZURE_OPENAI_DEPLOYMENT          = var.openai_deployment_name
    ONEHOOK_TRIAGE_MODEL             = azurerm_cognitive_deployment.chat["gpt-6-luna"].name
  })
}

output "feedback_function_name" {
  value = try(azurerm_function_app_flex_consumption.feedback[0].name, null)
}
