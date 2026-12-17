# Separate gamma text deployments allow the reviewer, vision and transcription
# to keep their own contracts and deployment cycles. Standard on-demand billing.
locals {
  gamma_chat_models = var.stage == "gamma" ? {
    "gpt-6.3-astra" = "2026-12-11"
    "gpt-6.2-sol"   = "2026-11-17"
    "gpt-6-luna"    = "2026-09-22"
  } : {}
  chat_model_settings = var.stage == "gamma" ? {
    ONEHOOK_ADVISOR_MODEL = azurerm_cognitive_deployment.chat["gpt-6.2-sol"].name
    ONEHOOK_QUICK_MODEL   = azurerm_cognitive_deployment.chat["gpt-6-luna"].name
  } : {}
}

# Adopt the verified gamma deployments without replacing an active model.
import {
  for_each = local.gamma_chat_models
  to       = azurerm_cognitive_deployment.chat[each.key]
  id       = "${azurerm_cognitive_account.openai.id}/deployments/${each.key}"
}

resource "azurerm_cognitive_deployment" "chat" {
  for_each               = local.gamma_chat_models
  name                   = each.key
  cognitive_account_id   = azurerm_cognitive_account.openai.id
  version_upgrade_option = "NoAutoUpgrade"

  model {
    format  = "OpenAI"
    name    = each.key
    version = each.value
  }

  sku {
    name     = "GlobalStandard"
    capacity = 50
  }
}
