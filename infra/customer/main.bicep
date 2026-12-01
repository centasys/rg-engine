// Customer-side evidence infrastructure: the Key Vault key that signs manifests and the immutable
// Blob container that stores them (ADR-3). Deployed INTO THE CUSTOMER'S subscription; nothing here
// is shared with the publisher and the portal never sees it.
//
// NOT YET VALIDATED: no `az bicep build` or `what-if` has been run (the compiler is not installed on
// the authoring machine). Items marked (verify) were written from memory of the ARM schemas.
//   az bicep build -f main.bicep
//   az deployment group what-if -g <rg> -f main.bicep -p pipelineIdentityPrincipalId=<id>
targetScope = 'resourceGroup'

@description('Short name used in resource names, e.g. rgcust')
@minLength(2)
@maxLength(10)
param prefix string = 'rg'

param location string = resourceGroup().location

@description('Object (principal) id of the identity behind the pipeline Azure service connection. It gets sign-only rights on ONE key and write rights on ONE container, nothing else.')
param pipelineIdentityPrincipalId string

@description('Optional: principals (e.g. an auditors group) that may read the evidence. Read-only.')
param auditorPrincipalIds array = []

@description('Retention for evidence blobs, in days. 2555 is about 7 years: align with your own policy.')
@minValue(1)
param retentionDays int = 2555

@description('Unlocked can still be shortened or removed by an administrator: use it for the sandbox. Locked is IRREVERSIBLE (the policy can only be extended). Production should use Locked once you are sure.')
@allowed(['Unlocked', 'Locked'])
param retentionState string = 'Unlocked'

param keyName string = 'rg-signing'
param containerName string = 'evidence'

@allowed(['Standard_ZRS', 'Standard_GRS', 'Standard_LRS'])
param storageSku string = 'Standard_ZRS'

var suffix = toLower(uniqueString(resourceGroup().id))

// Built-in role ids (verify each against the Azure built-in roles page before first deploy).
var kvCryptoUser = '12338af0-0e69-4776-bea7-57ae8d297424' // Key Vault Crypto User
var blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe' // Storage Blob Data Contributor
var blobReader = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1' // Storage Blob Data Reader

resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: take('kv-${prefix}-${suffix}', 24)
  location: location
  properties: {
    sku: { family: 'A', name: 'standard' }
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    // Without purge protection a deleted signing key could be destroyed along with its audit trail.
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled' // restrict with a private endpoint or firewall rules per your policy
  }
}

// EC P-256: what ES256 needs. The private half is created inside Key Vault and cannot be read out.
resource signingKey 'Microsoft.KeyVault/vaults/keys@2023-07-01' = {
  parent: kv
  name: keyName
  properties: {
    kty: 'EC'
    curveName: 'P-256'
    keyOps: ['sign', 'verify']
    attributes: { enabled: true }
  }
}

// Dedicated account: the account-level default immutability policy below applies to everything in it.
resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take('st${prefix}${suffix}', 24)
  location: location
  sku: { name: storageSku }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false // Entra only: no account keys to leak
    // Version-level immutability with a default time-based policy (verify the exact property
    // names and the Unlocked/Locked state values against the current ARM reference).
    immutableStorageWithVersioning: {
      enabled: true
      immutabilityPolicy: {
        immutabilityPeriodSinceCreationInDays: retentionDays
        state: retentionState
      }
    }
  }
}

resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: sa
  name: 'default'
  properties: {
    isVersioningEnabled: true // required for version-level immutability
    deleteRetentionPolicy: { enabled: true, days: 30 }
    containerDeleteRetentionPolicy: { enabled: true, days: 30 }
  }
}

resource evidence 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: containerName
  properties: {
    publicAccess: 'None'
    immutableStorageWithVersioning: { enabled: true }
  }
}

// The pipeline identity may use the key to SIGN (and read its public half), on this key only.
resource raSign 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: signingKey
  name: guid(signingKey.id, pipelineIdentityPrincipalId, kvCryptoUser)
  properties: {
    principalId: pipelineIdentityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvCryptoUser)
  }
}

// It may WRITE blobs to this container. The immutability policy, not the role, is what prevents
// deletion and overwrite: even an owner cannot remove a blob inside its retention period.
resource raWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: evidence
  name: guid(evidence.id, pipelineIdentityPrincipalId, blobContributor)
  properties: {
    principalId: pipelineIdentityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobContributor)
  }
}

resource raRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for p in auditorPrincipalIds: {
    scope: evidence
    name: guid(evidence.id, p, blobReader)
    properties: {
      principalId: p
      principalType: 'Group'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobReader)
    }
  }
]

@description('Value for the pipeline setting RG_SIGNING_KEY_URL (includes the exact key version).')
output signingKeyUrl string = signingKey.properties.keyUriWithVersion

@description('Value for the pipeline setting RG_EVIDENCE_CONTAINER_URL.')
output evidenceContainerUrl string = '${sa.properties.primaryEndpoints.blob}${containerName}'
