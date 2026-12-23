// Gamma only. Configuration comes from the gamma Terraform outputs, independent of App Service.
// Supply an immutable image and pre-authorized role identities. Start with manual jobs.
targetScope = 'resourceGroup'

@description('Private Azure Container Registry in this resource group, without the DNS suffix.')
param registryName string = 'ohgcomputeag8rob'
@secure()
param settings object
param publicIngress bool = false
param domainCertificateId string = ''
param pendingDomain bool = false
@allowed([0,1])
param apiFloor int = 0
@minLength(64)
@maxLength(64)
param imageSha256 string
// A job stays manual until that specific consumer is ready for the handoff.
param activateMedia bool = false
param activateErasure bool = false
param activateHandover bool = false
param activateRenewals bool = false
@allowed([1, 2, 3, 5, 10])
param erasureMinutes int = 2
@allowed([1, 2, 3, 5, 10])
param handoverMinutes int = 1
@allowed([5, 10, 15, 30])
param renewalMinutes int = 5
@minValue(1)
@maxValue(8)
param apiLimit int = 4
@minValue(1)
@maxValue(6)
param mediaLimit int = 3
@minValue(1)
@maxValue(4)
param erasureParallelism int = 1
@minValue(1)
@maxValue(4)
param handoverParallelism int = 1

var gamma = resourceGroup().name == 'onehook-chatbot-rg'
var roles = ['api', 'media', 'erasure', 'handover', 'renewals']
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = { name: registryName }
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: 'onehookstorageag8rob' }
resource queues 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = [for name in ['mr-media-gamma', 'mr-media-gamma-poison']: if (gamma) {
  name: '${storage.name}/default/${name}'
  properties: {}
}]

// Provision the environment once. A release must never replace the TLS environment.
resource environment 'Microsoft.App/managedEnvironments@2025-01-01' existing = {
  name: 'mr-onehook-gamma'
}

// Copy only named non-secret configuration. Never expose list results in parameters or outputs.
var common = [
  'ONEHOOK_STAGE'
  'AZURE_STORAGE_ACCOUNT'
  'AZURE_SESSION_CONTAINER'
  'AZURE_PRO_TABLE'
  'ONEHOOK_TRACE_ENDPOINT'
  'ONEHOOK_TRACE_RULE'
]
var federation = [
  'ONEHOOK_DATA_API_AWS_REGION'
  'ONEHOOK_DATA_API_AWS_ROLE_ARN'
  'ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE'
]
var billing = [
  'ONEHOOK_DATA_API_URL'
  'MR_ONEHOOK_PRO_ENABLED'
  'MR_ONEHOOK_PRO_PRICES'
  'MR_ONEHOOK_PRO_PAYMENT_PROVIDER'
]
var media = [
  'CHAT_ATTACHMENTS_ENABLED'
  'ATTACHMENT_MONTHLY_BUDGET_MINOR'
  'AZURE_OPENAI_ENDPOINT'
  'AZURE_OPENAI_DEPLOYMENT'
  'AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT'
  'AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT'
]
var api = [
  'AUTH_ISSUER'
  'AUTH_AUDIENCE'
  'AUTH_JWKS_URI'
  'AUTH_TIER_CLAIM'
  'CONTEXTUAL_AI_ENABLED'
  'CORS_ALLOWED_ORIGINS'
  'CHAT_SESSION_STORAGE_ENABLED'
  'CHAT_SESSION_PLAN_POLICIES'
  'CHAT_SESSION_MAX_RETENTION_DAYS'
  'CONTEXT_REQUEST_MAX_MESSAGES'
  'EPHEMERAL_CONTEXT_MAX_CHARACTERS'
  'EPHEMERAL_CONTEXT_MAX_MESSAGES'
  'AZURE_CHAT_QUOTA_TABLE'
  'AZURE_STORAGE_CONTAINER'
  'ONEHOOK_MATCHING_API_URL'
  'ONEHOOK_CHAT_API_URL'
  'ONEHOOK_ADVISOR_MODEL'
  'ONEHOOK_QUICK_MODEL'
  'MESSAGE_CERTIFICATE_JWKS'
  'FEEDBACK_QUEUE_ACCOUNT'
]
var keys = {
  api: concat(common, api, federation, billing, media)
  media: concat(common, media)
  erasure: concat(common, federation, ['UX_ERASURE_QUEUE_URL', 'AZURE_CHAT_QUOTA_TABLE'])
  handover: concat(common, federation, billing, ['MR_ONEHOOK_ENTITLEMENT_QUEUE_URL'])
  renewals: concat(common, federation, billing)
}

var triggers = {
  api: false
  media: activateMedia
  erasure: activateErasure
  handover: activateHandover
  renewals: activateRenewals
}

module compute 'role.bicep' = [for (role,i) in roles: if (gamma) {
  name: 'mr-gamma-${role}'
  params: {
    role: role
    environmentId: environment.id
    registryHost: registry.properties.loginServer
    imageSha256: imageSha256
    settings: union(toObject(keys[role], key => key, key => key == 'ONEHOOK_DATA_API_AWS_ROLE_ARN' ? replace(settings[key], 'gamma-Role', 'gamma-${role}') : settings[key]), contains(['api','media','erasure'],role) ? { ONEHOOK_GAMMA_HYBRID: 'v1' } : {})
    publicIngress: publicIngress
    domainCertificateId: domainCertificateId
    pendingDomain: pendingDomain
    apiFloor: apiFloor
    active: triggers[role]
    intervalMinutes: role == 'erasure' ? erasureMinutes : role == 'handover' ? handoverMinutes : renewalMinutes
    maxReplicas: i == 0 ? apiLimit : mediaLimit
    parallelism: role == 'erasure' ? erasureParallelism : role == 'handover' ? handoverParallelism : 1
  }
  dependsOn: [queues]
}]
