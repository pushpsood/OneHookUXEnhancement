@allowed(['api', 'media', 'erasure', 'handover', 'renewals'])
param role string
param environmentId string
param registryHost string
param imageSha256 string
@secure()
param settings object
param active bool
param publicIngress bool
param domainCertificateId string
param pendingDomain bool
param apiFloor int
@minValue(1)
@maxValue(30)
param intervalMinutes int
param maxReplicas int
param parallelism int

var gamma = resourceGroup().name == 'onehook-chatbot-rg'
var serviceName = 'mr-gamma-${role}'
resource runtime 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: serviceName
}
var identity = {
  type: 'UserAssigned'
  userAssignedIdentities: {
    '${runtime.id}': {}
  }
}
var registries = [
  {
    server: registryHost
    identity: runtime.id
  }
]
var container = {
  name: role
  image: '${registryHost}/mr-onehook-gamma@sha256:${imageSha256}'
  args: [role == 'api' ? 'dist/index.js' : 'dist/computeJob.js']
  resources: {
    cpu: json(role == 'media' ? '1.0' : role == 'api' ? '0.5' : '0.25')
    memory: role == 'media' ? '2Gi' : role == 'api' ? '1Gi' : '0.5Gi'
  }
  env: concat(map(items(settings), setting => {name: setting.key, value: setting.value}), [
    { name: 'AZURE_CLIENT_ID', value: runtime.properties.clientId }
    { name: 'ONEHOOK_COMPUTE_ROLE', value: role }
  ])
}
resource app 'Microsoft.App/containerApps@2025-01-01' = if (gamma && role == 'api') {
  name: serviceName
  location: 'southindia'
  identity: identity
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      registries: registries
      activeRevisionsMode: 'Single'
      ingress: {
        external: publicIngress
        customDomains: pendingDomain ? [
          {
            name: 'chatbot.gamma.onehook.club'
            bindingType: 'Disabled'
          }
        ] : empty(domainCertificateId) ? [] : [
          {
            name: 'chatbot.gamma.onehook.club'
            bindingType: 'SniEnabled'
            certificateId: domainCertificateId
          }
        ]
        allowInsecure: false
        targetPort: 8080
        transport: 'http'
      }
    }
    template: {
      containers: [
        union(container,{
          probes: [
            {
              type: 'Readiness'
              httpGet: { path: '/health', port: 8080 }
              periodSeconds: 5
              failureThreshold: 6
            }
          ]
        })
      ]
      scale: {
        minReplicas: apiFloor
        maxReplicas: maxReplicas
        rules: [
          {
            name: 'chat-traffic'
            http: { metadata: { concurrentRequests: '12' } }
          }
        ]
      }
    }
  }
}

var manual = {
  triggerType: 'Manual'
  manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
}
var scheduled = {
  triggerType: 'Schedule'
  scheduleTriggerConfig: {
    cronExpression: intervalMinutes == 1 ? '* * * * *' : '*/${intervalMinutes} * * * *'
    parallelism: parallelism
    replicaCompletionCount: parallelism
  }
}
var media = {
  triggerType: 'Event'
  eventTriggerConfig: {
    parallelism: 1
    replicaCompletionCount: 1
    scale: {
      minExecutions: 0
      maxExecutions: maxReplicas
      pollingInterval: 10
      rules: [
        {
          name: 'media-queue'
          type: 'azure-queue'
          identity: runtime.id
          metadata: {
            accountName: 'onehookstorageag8rob'
            queueName: 'mr-media-gamma'
            queueLength: '1'
          }
        }
      ]
    }
  }
}

resource job 'Microsoft.App/jobs@2025-01-01' = if (gamma && role != 'api') {
  name: serviceName
  location: 'southindia'
  identity: identity
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: union({
      registries: registries
      replicaTimeout: role == 'media' ? 220 : 180
      replicaRetryLimit: 0
    }, !active ? manual : role == 'media' ? media : scheduled)
    template: { containers: [container] }
  }
}
