// Gamma operator bootstrap only. Never reconfigure the environment during image releases.
targetScope = 'resourceGroup'
var gamma = resourceGroup().name == 'onehook-chatbot-rg'
var roles = ['api', 'media', 'erasure', 'handover', 'renewals']

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = if (gamma) {
  name: 'ohgcomputeag8rob'
  location: 'southindia'
  sku: { name: 'Basic' }
  properties: {
    adminUserEnabled: false
  }
}

resource environment 'Microsoft.App/managedEnvironments@2025-01-01' = if (gamma) {
  name: 'mr-onehook-gamma'
  location: 'southindia'
  properties: {
    workloadProfiles: [
      { name: 'Consumption', workloadProfileType: 'Consumption' }
    ]
  }
}

resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for role in roles: if (gamma) {
  name: 'mr-gamma-${role}'
  location: 'southindia'
}]

resource queues 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = [for name in ['mr-media-gamma', 'mr-media-gamma-poison']: if (gamma) {
  name: 'onehookstorageag8rob/default/${name}'
  properties: {}
}]

@description('Enable only once the gamma TXT proof is published.')
param requestCertificate bool = false
resource certificate 'Microsoft.App/managedEnvironments/managedCertificates@2025-01-01' = if (gamma && requestCertificate) {
  name: 'mr-gamma-chat'
  parent: environment
  location: 'southindia'
  properties: {
    subjectName: 'chatbot.gamma.onehook.club'
    domainControlValidation: 'TXT'
  }
}
