// Operator bootstrap in onehook-chatbot-rg. CI cannot grant itself permissions.
// No access keys, automatic request capture, application stdout or payload logs.
targetScope = 'resourceGroup'
var gammaOnly = resourceGroup().name == 'onehook-chatbot-rg'

resource api 'Microsoft.Web/sites@2024-04-01' existing = { name: 'onehook-chatbot-api' }
resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: 'mr-onehook-feedback-gamma'
}

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = if (gammaOnly) {
  name: 'mr-onehook-traces-gamma-ag8rob'
  location: 'southindia'
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: json('0.1') }
    features: {
      disableLocalAuth: true
      enableLogAccessUsingOnlyResourcePermissions: false
    }
  }
}

var tableName = 'MrOneHookTrace_CL'
var columns = [
  { name: 'TimeGenerated', type: 'datetime' }
  { name: 'TraceId', type: 'string' }
  { name: 'SpanId', type: 'string' }
  { name: 'ParentId', type: 'string' }
  { name: 'Service', type: 'string' }
  { name: 'Revision', type: 'string' }
  { name: 'Operation', type: 'string' }
  { name: 'Outcome', type: 'string' }
  { name: 'Fault', type: 'string' }
  { name: 'Source', type: 'string' }
  { name: 'Status', type: 'int' }
  { name: 'DurationMs', type: 'int' }
]
resource traceTable 'Microsoft.OperationalInsights/workspaces/tables@2022-10-01' = if (gammaOnly) {
  parent: workspace
  name: tableName
  properties: {
    schema: {
      name: tableName
      columns: columns
    }
    plan: 'Analytics'
    retentionInDays: 30
    totalRetentionInDays: 30
  }
}

resource rule 'Microsoft.Insights/dataCollectionRules@2023-03-11' = if (gammaOnly) {
  name: 'mr-onehook-trace-gamma'
  location: 'southindia'
  kind: 'Direct'
  properties: {
    streamDeclarations: {
      'Custom-MrOneHookTrace_CL': { columns: columns }
    }
    destinations: {
      logAnalytics: [
        {
          workspaceResourceId: workspace.id
          name: 'trace'
        }
      ]
    }
    dataFlows: [
      {
        streams: [ 'Custom-MrOneHookTrace_CL' ]
        destinations: [ 'trace' ]
        transformKql: '''source
| where Service in ("api", "feedback") and Outcome in ("ok","failed","rejected","degraded","aborted")
| where TraceId matches regex "^[a-f0-9]{32}$" and SpanId matches regex "^[a-f0-9]{16}$" and ParentId matches regex "^([a-f0-9]{16})?$"
| where Operation matches regex "^[a-z][a-z0-9.]{1,47}$" and Fault matches regex "^[a-z0-9_.-]{0,48}$"
| where Source matches regex "^([a-zA-Z0-9_-]{1,48}:[0-9]{1,6})?$" and Revision matches regex "^([a-f0-9]{40}|unknown)$"
| project TimeGenerated, TraceId, SpanId, ParentId, Service, Revision, Operation, Outcome, Fault, Source, Status, DurationMs'''
        outputStream: 'Custom-MrOneHookTrace_CL'
      }
    ]
  }
  dependsOn: [ traceTable ]
}

var publish = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '3913510d-42f4-4e42-8a64-420c390055eb')
resource ingestion 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for id in [api.id, worker.id]: if (gammaOnly) {
  scope: rule
  name: guid(rule.id, id, publish)
  properties: {
    roleDefinitionId: publish
    principalType: 'ServicePrincipal'
    principalId: id == api.id ? api.identity.principalId : worker.properties.principalId
  }
}]
