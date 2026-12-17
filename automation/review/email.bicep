targetScope = 'resourceGroup'

resource mail 'Microsoft.Communication/emailServices@2023-03-31' = {
  name: 'onehook-review-mail-gamma'
  location: 'global'
  properties: { dataLocation: 'India' }
}
resource domain 'Microsoft.Communication/emailServices/domains@2023-03-31' = {
  parent: mail
  name: 'AzureManagedDomain'
  location: 'global'
  properties: {
    domainManagement: 'AzureManaged'
    userEngagementTracking: 'Disabled'
  }
}
resource delivery 'Microsoft.Communication/communicationServices@2023-03-31' = {
  name: 'ohreviewgammaag8rob'
  location: 'global'
  properties: {
    dataLocation: 'India'
    linkedDomains: [domain.id]
  }
}
output sender string = domain.properties.mailFromSenderDomain
output endpoint string = delivery.properties.hostName
