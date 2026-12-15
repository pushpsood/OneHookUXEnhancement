terraform {
  required_version = ">= 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }

  backend "azurerm" {
    resource_group_name  = "onehook-tfstate-rg"
    storage_account_name = "onehooktfstate4x"
    container_name       = "tfstate"
    # `key` is supplied per stage at init time (partial configuration), so each stage has its own
    # isolated state. gamma keeps the original key so its live resources are never re-created:
    #   terraform init -backend-config=stages/gamma.backend.hcl   (key = terraform.tfstate)
    #   terraform init -backend-config=stages/prod.backend.hcl    (key = prod.terraform.tfstate)
    use_oidc = true
  }
}

provider "azurerm" {
  features {}
  storage_use_azuread = true
}

provider "azuread" {}

provider "azapi" {}

# ── AWS federation (Mr OneHook -> OneHook AWS) ─────────────────────────────────
# The App Service's managed identity requests an Entra token for THIS app registration's identifier URI
# and exchanges it in AWS (IAM OIDC provider + OneHook-MrOneHook-<stage>-Role, both in OneHookBackend CDK)
# for short-lived credentials. The registration is managed here, not by hand; gamma's pre-existing one is
# adopted with the import block below (aws_audience_import_object_id), never re-created.
resource "azuread_application_registration" "aws_audience" {
  for_each     = var.aws_federation_enabled ? toset(["main"]) : toset([])
  display_name = var.aws_audience_display_name
  # v1 tokens: issuer https://sts.windows.net/<tenant>/, which is what the AWS IAM OIDC provider trusts.
  # v2 would change the issuer and break the federation.
  requested_access_token_version = 1
}

resource "azuread_application_identifier_uri" "aws_audience" {
  for_each       = azuread_application_registration.aws_audience
  application_id = each.value.id
  identifier_uri = "api://${each.value.client_id}"
}

import {
  for_each = var.aws_audience_import_object_id == "" ? toset([]) : toset(["main"])
  to       = azuread_application_registration.aws_audience[each.key]
  id       = "/applications/${var.aws_audience_import_object_id}"
}

import {
  for_each = var.aws_audience_import_object_id == "" ? toset([]) : toset(["main"])
  to       = azuread_application_identifier_uri.aws_audience[each.key]
  id       = "/applications/${var.aws_audience_import_object_id}/identifierUris/${base64encode(var.aws_audience_import_identifier_uri)}"
}

locals {
  aws_web_identity_audience = var.aws_federation_enabled ? azuread_application_identifier_uri.aws_audience["main"].identifier_uri : ""
}

resource "azurerm_resource_group" "rg" {
  name     = var.resource_group_name
  location = var.location
}

data "azurerm_client_config" "current" {}

resource "random_string" "suffix" {
  length  = 6
  special = false
  upper   = false
}

resource "azurerm_storage_account" "storage" {
  name                            = "${var.storage_account_name}${random_string.suffix.result}"
  resource_group_name             = azurerm_resource_group.rg.name
  location                        = azurerm_resource_group.rg.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  allow_nested_items_to_be_public = false
}

resource "azurerm_storage_container" "context_container" {
  name                  = var.storage_container_name
  storage_account_id    = azurerm_storage_account.storage.id
  container_access_type = "private"

  depends_on = [azurerm_role_assignment.storage_contributor]
}

resource "azurerm_storage_container" "session_container" {
  name                  = var.session_storage_container_name
  storage_account_id    = azurerm_storage_account.storage.id
  container_access_type = "private"

  depends_on = [azurerm_role_assignment.storage_contributor]
}

resource "azurerm_storage_management_policy" "session_retention" {
  storage_account_id = azurerm_storage_account.storage.id

  rule {
    name    = "delete-expired-chat-sessions"
    enabled = true

    filters {
      prefix_match = ["${azurerm_storage_container.session_container.name}/sessions/"]
      blob_types   = ["blockBlob"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = var.chat_session_max_retention_days
      }
    }
  }

  rule {
    name    = "delete-expired-session-quotas"
    enabled = true

    filters {
      prefix_match = ["${azurerm_storage_container.session_container.name}/session-quotas/"]
      blob_types   = ["blockBlob"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = var.chat_session_max_retention_days
      }
    }
  }

  # Unsent uploads and files from a match chat live one day (the app also deletes them after use).
  rule {
    name    = "delete-unsent-chat-attachments"
    enabled = true

    filters {
      prefix_match = [
        "${azurerm_storage_container.session_container.name}/turns/",
        "${azurerm_storage_container.session_container.name}/attachments/pending/",
        "${azurerm_storage_container.session_container.name}/attachments/ephemeral/",
      ]
      blob_types = ["blockBlob"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = 1
      }
    }
  }

  # Files kept with a saved session: deleted with it, and never kept past the retention cap.
  rule {
    name    = "delete-expired-chat-attachments"
    enabled = true

    filters {
      prefix_match = ["${azurerm_storage_container.session_container.name}/attachments/saved/"]
      blob_types   = ["blockBlob"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = var.chat_session_max_retention_days
      }
    }
  }
}

locals {
  # Pinned deployer principal (the GitHub Actions OIDC service principal) so a local operator run
  # produces the same plan as CI instead of re-pointing this role at whoever ran terraform.
  deployer_principal_id = coalesce(var.deployer_principal_id, data.azurerm_client_config.current.object_id)
  custom_domain_enabled = var.custom_domain != "" && var.custom_domain_enabled
}

# Grant the deploying service principal (GitHub Action OIDC) contributor access
resource "azurerm_role_assignment" "storage_contributor" {
  scope                = azurerm_storage_account.storage.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = local.deployer_principal_id
}

# Azure OpenAI
resource "azurerm_cognitive_account" "openai" {
  name                = var.openai_name
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  kind                = "OpenAI"
  sku_name            = "S0"
  local_auth_enabled  = false
}

# Azure OpenAI Model Deployment
resource "azurerm_cognitive_deployment" "gpt" {
  name                 = var.openai_deployment_name
  cognitive_account_id = azurerm_cognitive_account.openai.id

  model {
    format  = "OpenAI"
    name    = var.openai_model_name
    version = var.openai_model_version
  }

  sku {
    name     = "Standard"
    capacity = 10
  }
}

# Speech-to-text for audio and video attachments (optional; see var.openai_transcription_deployment).
resource "azurerm_cognitive_deployment" "transcription" {
  count                = var.openai_transcription_deployment == null ? 0 : 1
  name                 = var.openai_transcription_deployment.name
  cognitive_account_id = azurerm_cognitive_account.openai.id

  model {
    format  = "OpenAI"
    name    = var.openai_transcription_deployment.model_name
    version = var.openai_transcription_deployment.model_version
  }

  sku {
    name     = var.openai_transcription_deployment.sku_name
    capacity = var.openai_transcription_deployment.capacity
  }
}

# Azure AI Document Intelligence (PDF and Office attachments). Entra auth only: local keys are
# disabled, which needs a custom subdomain. Its own region (var.document_intelligence_location): the
# FormRecognizer kind is not offered in southindia (InvalidApiSetId on create).
resource "azurerm_cognitive_account" "document_intelligence" {
  count                 = var.document_intelligence_enabled ? 1 : 0
  name                  = "${var.document_intelligence_name}-${random_string.suffix.result}"
  location              = var.document_intelligence_location
  resource_group_name   = azurerm_resource_group.rg.name
  kind                  = "FormRecognizer"
  sku_name              = "S0"
  custom_subdomain_name = "${var.document_intelligence_name}-${random_string.suffix.result}"
  local_auth_enabled    = false
}

locals {
  document_intelligence_endpoint = var.document_intelligence_enabled ? azurerm_cognitive_account.document_intelligence[0].endpoint : ""
}

# App Service Plan (Linux)
resource "azurerm_service_plan" "asp" {
  name                = var.app_service_plan_name
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  os_type             = "Linux"
  sku_name            = var.app_service_sku_name
}

# App Service (Node.js API)
resource "azurerm_linux_web_app" "app" {
  name                = var.app_service_name
  location            = azurerm_resource_group.rg.location
  resource_group_name = azurerm_resource_group.rg.name
  service_plan_id     = azurerm_service_plan.asp.id
  # The user-facing custom domain is TLS-only; plain HTTP is redirected to HTTPS.
  https_only = true

  identity {
    type = "SystemAssigned"
  }

  site_config {
    application_stack {
      node_version = "24-lts"
    }
    # Codified here because azure/webapps-deploy sets it; leaving it out makes every plan drift.
    app_command_line                  = "npm start"
    minimum_tls_version               = "1.2"
    health_check_path                 = "/health"
    health_check_eviction_time_in_min = 5
  }

  app_settings = {
    "WEBSITES_ENABLE_APP_SERVICE_STORAGE"        = "false"
    "SCM_DO_BUILD_DURING_DEPLOYMENT"             = "false"
    "AZURE_OPENAI_ENDPOINT"                      = azurerm_cognitive_account.openai.endpoint
    "AZURE_OPENAI_DEPLOYMENT"                    = var.openai_deployment_name
    "AZURE_STORAGE_ACCOUNT"                      = azurerm_storage_account.storage.name
    "AZURE_STORAGE_CONTAINER"                    = azurerm_storage_container.context_container.name
    "AZURE_SESSION_CONTAINER"                    = azurerm_storage_container.session_container.name
    "AZURE_CHAT_QUOTA_TABLE"                     = azapi_resource.chat_quota_table.name
    "AZURE_PRO_TABLE"                            = azapi_resource.pro_table.name
    "ONEHOOK_STAGE"                              = var.stage
    "CONTEXTUAL_AI_ENABLED"                      = tostring(var.contextual_ai_enabled)
    "AUTH_ISSUER"                                = var.auth_issuer
    "AUTH_AUDIENCE"                              = var.auth_audience
    "AUTH_JWKS_URI"                              = var.auth_jwks_uri
    "CORS_ALLOWED_ORIGINS"                       = join(",", var.cors_allowed_origins)
    "ONEHOOK_DATA_API_URL"                       = var.onehook_data_api_url
    "ONEHOOK_MATCHING_API_URL"                   = var.onehook_matching_api_url
    "ONEHOOK_CHAT_API_URL"                       = var.onehook_chat_api_url
    "MESSAGE_CERTIFICATE_JWKS"                   = var.message_certificate_jwks
    "ONEHOOK_DATA_API_AWS_REGION"                = var.onehook_data_api_aws_region
    "ONEHOOK_DATA_API_AWS_ROLE_ARN"              = var.onehook_data_api_aws_role_arn
    "ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE" = local.aws_web_identity_audience
    "UX_ERASURE_QUEUE_URL"                       = var.ux_erasure_queue_url
    "EPHEMERAL_CONTEXT_MAX_MESSAGES"             = tostring(var.ephemeral_context_max_messages)
    "EPHEMERAL_CONTEXT_MAX_CHARACTERS"           = tostring(var.ephemeral_context_max_characters)
    "CONTEXT_REQUEST_MAX_MESSAGES"               = tostring(var.context_request_max_messages)
    "CHAT_SESSION_STORAGE_ENABLED"               = tostring(var.chat_session_storage_enabled)
    "AUTH_TIER_CLAIM"                            = var.auth_tier_claim
    "CHAT_SESSION_MAX_RETENTION_DAYS"            = tostring(var.chat_session_max_retention_days)
    "CHAT_SESSION_PLAN_POLICIES" = jsonencode({
      for plan, policy in var.chat_session_plan_policies : lower(plan) => {
        enabled       = policy.enabled
        maxSessions   = policy.max_sessions
        maxMessages   = policy.max_messages
        retentionDays = policy.retention_days
      }
    })
    "MR_ONEHOOK_PRO_ENABLED"           = tostring(var.mr_onehook_pro_enabled)
    "MR_ONEHOOK_PRO_PRICES"            = jsonencode(var.mr_onehook_pro_prices)
    "MR_ONEHOOK_PRO_PAYMENT_PROVIDER"  = var.mr_onehook_pro_payment_provider
    "MR_ONEHOOK_ENTITLEMENT_QUEUE_URL" = var.mr_onehook_entitlement_queue_url
    "CHAT_ATTACHMENTS_ENABLED"         = tostring(var.chat_attachments_enabled)
    "ATTACHMENT_MONTHLY_BUDGET_MINOR"  = jsonencode(var.attachment_monthly_budget_minor)
    "AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT" = (
      var.openai_transcription_deployment == null ? "" : azurerm_cognitive_deployment.transcription[0].name
    )
    "AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT" = local.document_intelligence_endpoint
  }
}

# Grant App Service identity access to Storage Account
resource "azurerm_role_assignment" "app_storage_reader" {
  scope                = "${azurerm_storage_account.storage.id}/blobServices/default/containers/${azurerm_storage_container.context_container.name}"
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id

  depends_on = [azurerm_storage_container.context_container]
}

# Grant App Service identity access to OpenAI
resource "azurerm_role_assignment" "app_openai_user" {
  scope                = azurerm_cognitive_account.openai.id
  role_definition_name = "Cognitive Services OpenAI User"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id
}

# AI session runtime writes are scoped to the dedicated private session container.
# Free-tier Mr OneHook daily message counters: one row per member (hashed id), overwritten each UTC day.
# Created through ARM (azapi), not the table data plane: the storage account has shared keys disabled, and
# azurerm_storage_table's data-plane ACL step needs a key.
resource "azapi_resource" "chat_quota_table" {
  type      = "Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01"
  name      = "chatquota"
  parent_id = "${azurerm_storage_account.storage.id}/tableServices/default"
}

removed {
  from = azurerm_storage_table.chat_quota
  lifecycle {
    destroy = false
  }
}

import {
  to = azapi_resource.chat_quota_table
  id = "${azurerm_storage_account.storage.id}/tableServices/default/tables/chatquota"
}

# The app may read/write rows in THIS table only (managed identity, no keys).
resource "azurerm_role_assignment" "app_chat_quota_table" {
  scope                = "${azurerm_storage_account.storage.id}/tableServices/default/tables/${azapi_resource.chat_quota_table.name}"
  role_definition_name = "Storage Table Data Contributor"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id
}

# Mr OneHook Pro: subscriptions, charge/refund ledger, notices and the attachment allowance. One row
# set per member (hashed id). Created through ARM like chatquota (shared keys are disabled).
resource "azapi_resource" "pro_table" {
  type      = "Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01"
  name      = "mronehookpro"
  parent_id = "${azurerm_storage_account.storage.id}/tableServices/default"
}

resource "azurerm_role_assignment" "app_pro_table" {
  scope                = "${azurerm_storage_account.storage.id}/tableServices/default/tables/${azapi_resource.pro_table.name}"
  role_definition_name = "Storage Table Data Contributor"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id
}

# Document Intelligence: the app reads documents with its managed identity.
resource "azurerm_role_assignment" "app_document_intelligence_user" {
  count                = var.document_intelligence_enabled ? 1 : 0
  scope                = azurerm_cognitive_account.document_intelligence[0].id
  role_definition_name = "Cognitive Services User"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id
}

resource "azurerm_role_assignment" "app_session_storage_contributor" {
  scope                = "${azurerm_storage_account.storage.id}/blobServices/default/containers/${azurerm_storage_container.session_container.name}"
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_linux_web_app.app.identity[0].principal_id

  depends_on = [azurerm_storage_container.session_container]
}


# ── User-facing custom domain (chatbot[.<stage>].onehook.club) ────────────────────────────────────
# DNS lives in Route53 in the FRONTEND AWS account (OneHookClient infra/stacks/frontend-stack.ts):
#   CNAME  <custom_domain>        -> <app>.azurewebsites.net
#   TXT    asuid.<custom_domain>  -> custom_domain_verification_id (output below)
# Those records must resolve BEFORE the binding is created, hence the custom_domain_enabled gate:
# first apply with it false, deploy DNS, then flip it to true (same pattern as the backend's
# customDomainsEnabled stage flag).
resource "azurerm_app_service_custom_hostname_binding" "chatbot" {
  count               = local.custom_domain_enabled ? 1 : 0
  hostname            = var.custom_domain
  app_service_name    = azurerm_linux_web_app.app.name
  resource_group_name = azurerm_resource_group.rg.name

  # ssl_state/thumbprint are owned by azurerm_app_service_certificate_binding below.
  lifecycle {
    ignore_changes = [ssl_state, thumbprint]
  }
}

# Free App Service managed certificate (auto-renewed by Azure; requires Basic tier or above).
resource "azurerm_app_service_managed_certificate" "chatbot" {
  count                      = local.custom_domain_enabled ? 1 : 0
  custom_hostname_binding_id = azurerm_app_service_custom_hostname_binding.chatbot[0].id
}

resource "azurerm_app_service_certificate_binding" "chatbot" {
  count               = local.custom_domain_enabled ? 1 : 0
  hostname_binding_id = azurerm_app_service_custom_hostname_binding.chatbot[0].id
  certificate_id      = azurerm_app_service_managed_certificate.chatbot[0].id
  ssl_state           = "SniEnabled"
}
