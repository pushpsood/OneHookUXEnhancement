# Plan only the model resources. No live credentials, remote state, or notifications.
mock_provider "azurerm" {
  override_during = plan
  mock_resource "azurerm_resource_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/onehook-chatbot-rg"
    }
  }
  mock_resource "azurerm_cognitive_account" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/onehook-chatbot-rg/providers/Microsoft.CognitiveServices/accounts/onehook-openai-svc"
    }
  }
}

mock_provider "azapi" {}
mock_provider "random" {}

# These deployments have declarative imports, which a mock provider cannot read.
override_resource {
  target = azurerm_cognitive_deployment.chat
}

run "gamma_capacity_and_notifications" {
  command = plan
  variables {
    stage = "gamma"
  }
  plan_options {
    target = [azurerm_cognitive_deployment.chat, azurerm_monitor_metric_alert.chat_model]
  }

  assert {
    condition = alltrue([for model in ["gpt-6-luna", "gpt-6.2-sol"] :
      azurerm_cognitive_deployment.chat[model].dynamic_throttling_enabled != true &&
      azurerm_cognitive_deployment.chat[model].sku[0].name == "GlobalStandard" &&
      azurerm_cognitive_deployment.chat[model].sku[0].capacity == 250
    ])
    error_message = "Luna and Sol require 250K TPM on GlobalStandard, which rejects dynamic quota."
  }

  assert {
    condition = (
      azurerm_cognitive_deployment.chat["gpt-6.3-astra"].sku[0].capacity == 50 &&
      azurerm_cognitive_deployment.chat["gpt-6.3-astra"].dynamic_throttling_enabled != true
    )
    error_message = "Keep Astra at its existing allocation."
  }

  assert {
    condition = length(azurerm_monitor_metric_alert.chat_model) == 6 && alltrue([
      for alert in azurerm_monitor_metric_alert.chat_model :
      alert.enabled && alert.auto_mitigate && alert.frequency == "PT1M" &&
      endswith(one(alert.action).action_group_id, "/actionGroups/mr-onehook-gamma-email") &&
      one(alert.scopes) == azurerm_cognitive_account.openai.id
    ])
    error_message = "All six alerts must target the Gamma account and on-call group."
  }

  assert {
    condition = alltrue([for model in ["gpt-6-luna", "gpt-6.2-sol"] :
      alltrue([for key, threshold in { requests = 200, tokens = 200000, throttling = 1 } :
        azurerm_monitor_metric_alert.chat_model["${model}-${key}"].criteria[0].threshold == threshold &&
        azurerm_monitor_metric_alert.chat_model["${model}-${key}"].criteria[0].metric_name == (key == "tokens" ? "TokenTransaction" : "AzureOpenAIRequests") &&
        { for d in azurerm_monitor_metric_alert.chat_model["${model}-${key}"].criteria[0].dimension : d.name => one(d.values) } ==
        merge({ ModelDeploymentName = model }, key == "throttling" ? { StatusCode = "429" } : {})
      ])
    ])
    error_message = "Check per-model usage thresholds and the 429 filter."
  }
}

run "production_is_unchanged" {
  command = plan
  variables {
    stage = "prod"
  }
  plan_options {
    target = [azurerm_cognitive_deployment.chat, azurerm_monitor_metric_alert.chat_model]
  }
  assert {
    condition     = length(azurerm_cognitive_deployment.chat) == 0 && length(azurerm_monitor_metric_alert.chat_model) == 0
    error_message = "Gamma model deployments and alerts must stay out of production."
  }
}
