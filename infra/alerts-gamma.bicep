// Install after the API and feedback timer emit heartbeats. All email comes
// from the existing operator-managed group. No log rows or user IDs in alerts.
targetScope = 'resourceGroup'
var gammaOnly = resourceGroup().name == 'onehook-chatbot-rg'
resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: 'mr-onehook-traces-gamma-ag8rob'
}
resource notify 'Microsoft.Insights/actionGroups@2023-01-01' existing = { name: 'mr-onehook-gamma-email' }
resource api 'Microsoft.App/containerApps@2025-01-01' existing = { name: 'mr-gamma-api' }

// Independent of the application process, credentials, ingestion and daily log quota.
resource errors 'Microsoft.Insights/metricAlerts@2018-03-01' = if (gammaOnly) {
  name: 'mr-onehook-gamma-compute-5xx'
  location: 'global'
  properties: {
    description: 'Gamma Container Apps ingress returned a server error. Check service health and trace failures in MrOneHookTrace_CL.'
    severity: 1
    enabled: true
    scopes: [api.id]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    autoMitigate: true
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'ServerErrors'
          criterionType: 'StaticThresholdCriterion'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'Requests'
          dimensions: [
            {
              name: 'statusCodeCategory'
              operator: 'Include'
              values: ['5xx']
            }
          ]
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
        }
      ]
    }
    actions: [ { actionGroupId: notify.id } ]
  }
}

var signals = [
  {
    name: 'feedback-evidence'
    severity: 0
    description: 'Gamma feedback evidence missing or corrupt. Closure blocked. Inspect Gamma Admin and storage audit logs. Never reconstruct evidence.'
    query: '''MrOneHookTrace_CL
| where Operation == "feedback.evidence" and Outcome == "failed" and Fault in ("evidence.missing", "evidence.corrupt")'''
  }
  {
    name: 'operations'
    severity: 1
    description: 'Gamma request, asynchronous task or telemetry export failed. Group failures by Operation and Fault, then follow TraceId.'
    query: '''MrOneHookTrace_CL
| where Outcome == "failed" and Fault != "abort"
| where isempty(ParentId) or Operation in ("attachment.process","feedback.deliver","erasure.process","pro.handover")
| summarize Failures=count() by Service, Operation
| where Failures > 0'''
  }
  {
    name: 'degradation'
    severity: 2
    description: 'Multiple gamma traces experienced dependency or recovery problems, or at least three chat requests exceeded ten seconds.'
    query: '''MrOneHookTrace_CL
| where Outcome == "degraded" or (Operation in ("model.call","model.decode","agent.validate","onehook.sign","onehook.request","product.refresh","forecast.fetch","feedback.enqueue","feedback.review","memory.read","attachment.vision","attachment.document","attachment.audio") and (Outcome == "failed" or Status == 429) and Fault !in ("abort","filter")) or (Operation in ("api.public","api.member") and DurationMs > 10000)
| summarize Affected=dcount(TraceId) by Service, Operation
| where Affected >= 3'''
  }
  {
    name: 'heartbeat'
    severity: 1
    description: 'API, feedback recovery or scheduled job missing for 15 minutes. Check Container Apps executions, Functions, ingestion quota and identity permissions.'
    query: '''MrOneHookTrace_CL
| summarize Api=countif(Operation == "api.heartbeat"), Worker=countif(Operation == "feedback.recover"),
    Erasure=countif(Service == "erasure" and Operation == "erasure.poll" and Outcome == "ok"),
    Handover=countif(Service == "handover" and Operation == "pro.poll" and Outcome == "ok"),
    Renewals=countif(Service == "renewals" and Operation == "pro.renew" and Outcome == "ok")
| where Api == 0 or Worker == 0 or Erasure == 0 or Handover == 0 or Renewals == 0'''
  }
]
resource alerts 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [for signal in signals: if (gammaOnly) {
  name: 'mr-onehook-gamma-${signal.name}'
  location: 'southindia'
  kind: 'LogAlert'
  properties: {
    description: signal.description
    enabled: true
    severity: signal.severity
    scopes: [workspace.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    autoMitigate: true
    criteria: {
      allOf: [
        {
          query: signal.query
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [notify.id] }
  }
}]
