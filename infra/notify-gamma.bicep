// Operator only. Keep the recipient out of git, Terraform state and pipeline logs.
targetScope = 'resourceGroup'
@secure()
@minLength(5)
param notifyEmail string

var gammaOnly = resourceGroup().name == 'onehook-chatbot-rg'
resource notify 'Microsoft.Insights/actionGroups@2023-01-01' = if (gammaOnly) {
  name: 'mr-onehook-gamma-email'
  location: 'global'
  properties: {
    groupShortName: 'OHGamma'
    enabled: true
    emailReceivers: [
      {
        name: 'GammaOnCall'
        emailAddress: notifyEmail
        useCommonAlertSchema: true
      }
    ]
  }
}
