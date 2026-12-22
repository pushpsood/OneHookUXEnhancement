# Azure Monitor evaluates each deployment separately, including when the chat
# process or its trace exporter is down. The operator owns the email recipient.
locals {
  gamma_model_notify = "${azurerm_resource_group.rg.id}/providers/Microsoft.Insights/actionGroups/mr-onehook-gamma-email"
  model_warning_rpm  = ceil(local.recommendation_capacity * 0.80)
  model_alerts = {
    requests = {
      metric    = "AzureOpenAIRequests"
      threshold = local.model_warning_rpm
      window    = "PT1M"
      severity  = 3
      summary   = "Request count reached 80% of baseline RPM. Check traffic and retry volume."
    }
    tokens = {
      # TokenTransaction is observed usage. Azure also estimates tokens at admission.
      metric    = "TokenTransaction"
      threshold = local.model_warning_rpm * 1000
      window    = "PT1M"
      severity  = 3
      summary   = "Token count reached 80% of baseline TPM. Check token usage and request sizes."
    }
    throttling = {
      metric    = "AzureOpenAIRequests"
      threshold = 1
      window    = "PT5M"
      severity  = 2
      summary   = "Azure OpenAI returned HTTP 429. Check quota, request bursts and backoff."
    }
  }
  gamma_model_alerts = merge([for deployment in keys(local.recommendation_models) : {
    for signal, rule in local.model_alerts :
    "${deployment}-${signal}" => merge(rule, { deployment = deployment, signal = signal })
  }]...)
}

resource "azurerm_monitor_metric_alert" "chat_model" {
  for_each            = local.gamma_model_alerts
  name                = "mr-onehook-gamma-${each.key}"
  resource_group_name = azurerm_resource_group.rg.name
  scopes              = [azurerm_cognitive_account.openai.id]
  description         = "Gamma ${each.value.deployment}. ${each.value.summary}"
  enabled             = true
  auto_mitigate       = true
  severity            = each.value.severity
  frequency           = "PT1M"
  window_size         = each.value.window

  criteria {
    metric_namespace = "Microsoft.CognitiveServices/accounts"
    metric_name      = each.value.metric
    aggregation      = "Total"
    operator         = "GreaterThanOrEqual"
    threshold        = each.value.threshold

    dimension {
      name     = "ModelDeploymentName"
      operator = "Include"
      values   = [each.value.deployment]
    }
    dynamic "dimension" {
      for_each = each.value.signal == "throttling" ? ["429"] : []
      content {
        name     = "StatusCode"
        operator = "Include"
        values   = [dimension.value]
      }
    }
  }

  action {
    action_group_id = local.gamma_model_notify
  }
}
