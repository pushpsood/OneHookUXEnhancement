// Bootstrap only, with the existing Gamma operator. No production parameter or shared data credentials.
targetScope = 'resourceGroup'
var gamma = resourceGroup().name == 'onehook-chatbot-rg'
var name = 'mr-gamma-chat-ag8rob'
var location = 'southindia'
var tags = { environment: 'gamma', service: 'mr-onehook' }
resource account 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' = if (gamma) {
  name: name
  location: location
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    locations: [ {locationName: location, failoverPriority: 0} ]
    capabilities: [ {name: 'EnableServerless'} ]
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
    disableLocalAuth: true
    disableKeyBasedMetadataWriteAccess: true
    minimalTlsVersion: 'Tls12'
    backupPolicy: {
      type: 'Periodic'
      periodicModeProperties: {
        backupIntervalInMinutes: 240
        backupRetentionIntervalInHours: 8
        backupStorageRedundancy: 'Local'
      }
    }
  }
}
resource database 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-11-15' = if (gamma) {
  parent: account
  name: 'mr'
  properties: {resource: {id: 'mr'}}
}
resource state 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = if (gamma) {
  parent: database
  name: 'state'
  properties: {
    resource: {
      id: 'state'
      defaultTtl: -1
      partitionKey: { paths: ['/pk'], kind: 'Hash', version: 2 }
      indexingPolicy: {
        automatic: true
        indexingMode: 'consistent'
        includedPaths: [ {path: '/kind/?'}, {path: '/dueHour/?'} ]
        excludedPaths: [ {path: '/*'} ]
      }
    }
  }
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = if (gamma) {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: {family: 'A', name: 'standard'}
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    accessPolicies: []
  }
}
var users = ['mr-gamma-api','mr-gamma-erasure']
resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = [for user in users: {name:user}]
resource sqlRoles 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-11-15' = [for (user,i) in users: if (gamma) {
  parent: account
  name: guid(account.id,user,'member-state')
  properties: {
    principalId: identities[i].properties.principalId
    scope: '${account.id}/dbs/mr/colls/state'
    roleDefinitionId: '${account.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'
  }
  dependsOn: [state]
}]
resource keyReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (gamma) {
  name: guid(vault.id,'api-secret-user')
  scope: vault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions','4633458b-17de-408a-b874-0445c86b69e6')
    principalId: identities[0].properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Deploy this binding after the one-time creation of the file secret.
param authorizeMedia bool = false
resource media 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {name:'mr-gamma-media'}
resource fileSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = {
  parent: vault
  name: 'member-files-v1'
}
resource mediaReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (gamma && authorizeMedia) {
  name: guid(fileSecret.id,'gamma-media-file-reader')
  scope: fileSecret
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions','4633458b-17de-408a-b874-0445c86b69e6')
    principalId: media.properties.principalId
    principalType: 'ServicePrincipal'
  }
}
