targetScope = 'resourceGroup'

// Operator bootstrap, gamma only. The release identity cannot grant permissions.
// Existing resources are references only. The worker has its own keyless host account.
resource api 'Microsoft.Web/sites@2024-04-01' existing = { name: 'onehook-chatbot-api' }
resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = { name: 'onehook-openai-svc' }
resource sessions 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = {
  name: 'onehookstorageag8rob/default/aisessions'
}

resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'mr-onehook-feedback-gamma'
  location: 'southindia'
}
resource host 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'ohgfeedbackag8rob'
  location: 'southindia'
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    defaultToOAuthAuthentication: true
  }
}
resource releases 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${host.name}/default/packages'
  properties: { publicAccess: 'None' }
}
resource jobs 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  name: '${host.name}/default/mr-feedback'
  properties: {}
}
resource poison 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  name: '${host.name}/default/mr-feedback-poison'
  properties: {}
}

var blobOwner = subscriptionResourceId('Microsoft.Authorization/roleDefinitions','b7e6dc6d-f1e8-4753-8033-0f276bb0955b')
var blobWriter = subscriptionResourceId('Microsoft.Authorization/roleDefinitions','ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var queueWriter = subscriptionResourceId('Microsoft.Authorization/roleDefinitions','974c5e8b-45b9-4653-ba55-5f855dd0fb88')
var sender = subscriptionResourceId('Microsoft.Authorization/roleDefinitions','c6a89b2d-59bc-44d0-9896-0f6e12d7b80a')
var modelUser = subscriptionResourceId('Microsoft.Authorization/roleDefinitions','5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')

resource hostAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in [blobOwner, queueWriter]: {
  scope: host
  name: guid(host.id, worker.id, role)
  properties: {
    roleDefinitionId: role
    principalId: worker.properties.principalId
    principalType: 'ServicePrincipal'
  }
}]
resource invokeModel 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: openai
  name: guid(openai.id, worker.id, modelUser)
  properties: {
    roleDefinitionId: modelUser
    principalId: worker.properties.principalId
    principalType: 'ServicePrincipal'
  }
}
resource enqueue 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: jobs
  name: guid(jobs.id, api.id, sender)
  properties: {
    roleDefinitionId: sender
    principalId: api.identity.principalId
    principalType: 'ServicePrincipal'
  }
}
// Only review records and the existing receipt key. No session transcripts,
// attachments, account erasure or container-level modifications.
resource evidence 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: sessions
  name: guid(sessions.id, worker.id, blobWriter)
  properties: {
    roleDefinitionId: blobWriter
    principalId: worker.properties.principalId
    principalType: 'ServicePrincipal'
    conditionVersion: '2.0'
    condition: '''
(
  (ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'} AND SubOperationMatches{'Blob.List'})
  AND @Request[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:prefix] StringStartsWith 'feedback/'
)
OR
(
  (ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'} AND NOT SubOperationMatches{'Blob.List'})
  AND (
    @Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringStartsWith 'feedback/'
    OR @Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringEquals 'feedback-keys/v1'
  )
)
OR
(
  ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write'}
  AND @Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs:path] StringStartsWith 'feedback/'
)
'''
  }
}
