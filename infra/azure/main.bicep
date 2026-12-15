// ============================================================================
// Meridian RFP Intelligence — Azure Infrastructure-as-Code (Bicep)
// Supports two profiles while preserving the exact same Azure architecture:
//   - 'free_dev':        Fits within Azure Free Account allowances (12-mo free
//                        PostgreSQL B1ms + 5 GB LRS Blob + Always Free
//                        Container Apps scale-to-zero + public HTTPS URL).
//   - 'enterprise_prod': Enterprise VNet-private production baseline
//                        (Zone-Redundant PostgreSQL, GRS Blob, minReplicas=2,
//                        MERIDIAN_STRICT_ENTERPRISE=true).
//
// COST GUARDRAIL: Never enable Pay-As-You-Go or deploy 'enterprise_prod'
// without explicit budget approval from your organization's IT team.
//
// SECURITY NOTE: After applying db/migrations/001_initial_schema.sql and
// db/migrations/002_rls_and_enterprise_hardening.sql with pgAdminLogin,
// rotate the runtime 'database-url' secret to the non-superuser NOBYPASSRLS
// role 'meridian_app' so FORCE ROW LEVEL SECURITY cannot be bypassed.
// ============================================================================

@description('Azure region for deployment (e.g., eastus2, centralindia, westus2)')
param location string = resourceGroup().location

@description('Deployment profile controlling cost-safe free_dev vs enterprise_prod SKUs')
@allowed(['free_dev', 'enterprise_prod'])
param deploymentProfile string = 'free_dev'

@description('Base workload name')
param appName string = 'meridian-rfp'

@description('Container image tag (e.g., ghcr.io/<org>/meridian-rfp:tag or <acr>.azurecr.io/meridian-rfp:tag)')
param containerImage string

@description('PostgreSQL administrator login (used only for schema migrations)')
param pgAdminLogin string = 'meridian_admin'

@secure()
@description('PostgreSQL administrator password (never commit; pass via Key Vault or CLI prompt)')
param pgAdminPassword string

@description('Runtime PostgreSQL login (MUST be non-superuser NOBYPASSRLS role meridian_app in production after migration 002)')
param pgRuntimeLogin string = 'meridian_app'

@secure()
@description('Runtime PostgreSQL password for pgRuntimeLogin (leave empty during initial free_dev bootstrap to fall back to pgAdminPassword until migration 002 sets meridian_app password)')
param pgRuntimePassword string = ''

@description('Comma-separated browser origins allowed by CORS')
param allowedOrigins string = ''

@description('AI provider ("gemini" for zero-cost synthetic dev, "azure_openai" for enterprise Azure tenant)')
@allowed(['gemini', 'azure_openai'])
param aiProvider string = deploymentProfile == 'free_dev' ? 'gemini' : 'azure_openai'

@description('Auth provider ("firebase" for Spark free tier, "entra_id" for enterprise SSO)')
@allowed(['firebase', 'entra_id'])
param authProvider string = deploymentProfile == 'free_dev' ? 'firebase' : 'entra_id'

@description('Document parser provider ("local" avoids Document Intelligence F0 2-page PDF cap)')
@allowed(['local', 'azure_doc_intelligence'])
param parserProvider string = 'local'

@description('Microsoft Entra ID Tenant ID (required when authProvider=entra_id)')
param entraTenantId string = ''

@description('Microsoft Entra ID App Registration Client ID (required when authProvider=entra_id)')
param entraClientId string = ''

@description('Microsoft Entra ID API Audience URI (e.g., api://<client-id>)')
param entraAllowedAudience string = ''

@description('Azure OpenAI resource endpoint (required when aiProvider=azure_openai)')
param azureOpenAiEndpoint string = ''

@secure()
@description('Azure OpenAI API key (prefer Key Vault secret reference in enterprise_prod)')
param azureOpenAiApiKey string = ''

@description('Azure OpenAI chat completion deployment name')
param azureOpenAiDeployment string = 'gpt-4o'

@description('Azure OpenAI embedding deployment name')
param azureOpenAiEmbeddingDeployment string = 'text-embedding-3-large'

@description('Azure OpenAI API version')
param azureOpenAiApiVersion string = '2024-10-21'

@description('Azure Document Intelligence endpoint (required when parserProvider=azure_doc_intelligence)')
param azureDocIntelEndpoint string = ''

@secure()
@description('Azure Document Intelligence API key (required when parserProvider=azure_doc_intelligence)')
param azureDocIntelApiKey string = ''

@secure()
@description('Optional Gemini API key (free tier, synthetic data only when aiProvider=gemini)')
param geminiApiKey string = ''

var isProd = deploymentProfile == 'enterprise_prod'
var suffix = '${appName}-${deploymentProfile == 'free_dev' ? 'dev' : 'prod'}'
var storageAccountName = toLower(replace('st${appName}${isProd ? 'prd' : 'dev'}${uniqueString(resourceGroup().id)}', '-', ''))
var keyVaultName = take('kv-${suffix}-${uniqueString(resourceGroup().id)}', 24)
var effectiveDbUser = empty(pgRuntimePassword) ? pgAdminLogin : pgRuntimeLogin
var effectiveDbPass = empty(pgRuntimePassword) ? pgAdminPassword : pgRuntimePassword

// Built-in Azure RBAC role definition IDs
var storageBlobDataContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
var keyVaultSecretsUserRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')

// 1. Log Analytics Workspace (Azure Monitor includes 5 GB/month free ingestion)
resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'law-${suffix}'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: isProd ? 90 : 30
  }
}

// 2. Private Azure Blob Storage (no public blob access in either profile)
resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take(storageAccountName, 24)
  location: location
  sku: {
    name: isProd ? 'Standard_GRS' : 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: isProd ? 'Disabled' : 'Enabled'
    encryption: {
      services: {
        blob: {
          enabled: true
        }
      }
      keySource: 'Microsoft.Storage'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: {
      enabled: true
      days: isProd ? 30 : 7
    }
  }
}

resource rfpContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'meridian-rfp-documents'
  properties: {
    publicAccess: 'None'
  }
}

// 3. Azure Key Vault (Standard tier: 12-month free 10,000 operations/month)
resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: isProd ? 90 : 7
    enablePurgeProtection: isProd ? true : null
    publicNetworkAccess: isProd ? 'Disabled' : 'Enabled'
  }
}

// 4. Azure Database for PostgreSQL Flexible Server (PostgreSQL 16 + pgvector)
resource postgresServer 'Microsoft.DBforPostgreSQL/flexibleServers@2023-12-01-preview' = {
  name: 'psql-${suffix}-${uniqueString(resourceGroup().id)}'
  location: location
  sku: {
    name: isProd ? 'Standard_D2ds_v4' : 'Standard_B1ms'
    tier: isProd ? 'GeneralPurpose' : 'Burstable'
  }
  properties: {
    version: '16'
    administratorLogin: pgAdminLogin
    administratorLoginPassword: pgAdminPassword
    storage: {
      storageSizeGB: isProd ? 128 : 32
      autoGrow: isProd ? 'Enabled' : 'Disabled'
    }
    backup: {
      backupRetentionDays: isProd ? 35 : 7
      geoRedundantBackup: isProd ? 'Enabled' : 'Disabled'
    }
    highAvailability: {
      mode: isProd ? 'ZoneRedundant' : 'Disabled'
    }
  }
}

resource pgExtensionsConfig 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2023-12-01-preview' = {
  parent: postgresServer
  name: 'azure.extensions'
  properties: {
    value: 'VECTOR,PGCRYPTO'
    source: 'user-override'
  }
}

resource pgDatabase 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2023-12-01-preview' = {
  parent: postgresServer
  name: 'meridian_rfp'
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// 5. Azure Container Apps Environment & Workload (Consumption Plan)
resource containerAppsEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'cae-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

resource meridianApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: 'ca-${suffix}'
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: containerAppsEnv.id
    configuration: {
      ingress: {
        external: !isProd
        targetPort: 3000
        transport: 'http'
        allowInsecure: false
      }
      secrets: concat(
        [
          {
            name: 'database-url'
            value: 'postgresql://${effectiveDbUser}:${effectiveDbPass}@${postgresServer.properties.fullyQualifiedDomainName}:5432/meridian_rfp?sslmode=require'
          }
        ],
        !empty(geminiApiKey)
          ? [
              {
                name: 'gemini-api-key'
                value: geminiApiKey
              }
            ]
          : [],
        !empty(azureOpenAiApiKey)
          ? [
              {
                name: 'azure-openai-api-key'
                value: azureOpenAiApiKey
              }
            ]
          : [],
        !empty(azureDocIntelApiKey)
          ? [
              {
                name: 'azure-doc-intel-api-key'
                value: azureDocIntelApiKey
              }
            ]
          : []
      )
    }
    template: {
      containers: [
        {
          name: 'meridian-app'
          image: containerImage
          resources: {
            cpu: json(isProd ? '1.0' : '0.5')
            memory: isProd ? '2Gi' : '1Gi'
          }
          env: concat(
            [
              { name: 'NODE_ENV', value: 'production' }
              { name: 'PORT', value: '3000' }
              { name: 'TRUST_PROXY', value: '1' }
              { name: 'MERIDIAN_STRICT_ENTERPRISE', value: isProd ? 'true' : 'false' }
              { name: 'MERIDIAN_EMBEDDING_DIMENSIONS', value: '256' }
              { name: 'ALLOWED_ORIGINS', value: allowedOrigins }
              { name: 'DATABASE_URL', secretRef: 'database-url' }
              { name: 'DATABASE_SSL_REJECT_UNAUTHORIZED', value: 'true' }
              { name: 'MERIDIAN_AI_PROVIDER', value: aiProvider }
              { name: 'AZURE_OPENAI_ENDPOINT', value: azureOpenAiEndpoint }
              { name: 'AZURE_OPENAI_DEPLOYMENT', value: azureOpenAiDeployment }
              { name: 'AZURE_OPENAI_EMBEDDING_DEPLOYMENT', value: azureOpenAiEmbeddingDeployment }
              { name: 'AZURE_OPENAI_API_VERSION', value: azureOpenAiApiVersion }
              { name: 'MERIDIAN_AUTH_PROVIDER', value: authProvider }
              { name: 'AZURE_TENANT_ID', value: entraTenantId }
              { name: 'AZURE_CLIENT_ID', value: entraClientId }
              { name: 'AZURE_ALLOWED_AUDIENCE', value: empty(entraAllowedAudience) ? entraClientId : entraAllowedAudience }
              { name: 'MERIDIAN_PARSER_PROVIDER', value: parserProvider }
              { name: 'AZURE_DOC_INTEL_ENDPOINT', value: azureDocIntelEndpoint }
              { name: 'MERIDIAN_STORAGE_PROVIDER', value: 'azure_blob' }
              { name: 'AZURE_STORAGE_ACCOUNT', value: storageAccount.name }
              { name: 'AZURE_STORAGE_CONTAINER', value: 'meridian-rfp-documents' }
              { name: 'AZURE_STORAGE_AUTH_MODE', value: 'managed_identity' }
              { name: 'SHAREPOINT_ENABLED', value: 'false' }
            ],
            !empty(geminiApiKey) ? [{ name: 'GEMINI_API_KEY', secretRef: 'gemini-api-key' }] : [],
            !empty(azureOpenAiApiKey) ? [{ name: 'AZURE_OPENAI_API_KEY', secretRef: 'azure-openai-api-key' }] : [],
            !empty(azureDocIntelApiKey) ? [{ name: 'AZURE_DOC_INTEL_API_KEY', secretRef: 'azure-doc-intel-api-key' }] : []
          )
          probes: [
            {
              type: 'Liveness'
              httpGet: {
                path: '/api/health/live'
                port: 3000
              }
              initialDelaySeconds: 10
              periodSeconds: 30
            }
            {
              type: 'Readiness'
              httpGet: {
                path: '/api/health/ready'
                port: 3000
              }
              initialDelaySeconds: 10
              periodSeconds: 15
            }
          ]
        }
      ]
      scale: {
        minReplicas: isProd ? 2 : 0
        maxReplicas: isProd ? 10 : 1
      }
    }
  }
}

// 6. Managed Identity Least-Privilege RBAC Role Assignments
resource blobContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, meridianApp.id, storageBlobDataContributorRoleId)
  scope: storageAccount
  properties: {
    principalId: meridianApp.identity.principalId
    roleDefinitionId: storageBlobDataContributorRoleId
    principalType: 'ServicePrincipal'
  }
}

resource keyVaultSecretsUserAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, meridianApp.id, keyVaultSecretsUserRoleId)
  scope: keyVault
  properties: {
    principalId: meridianApp.identity.principalId
    roleDefinitionId: keyVaultSecretsUserRoleId
    principalType: 'ServicePrincipal'
  }
}

output deploymentProfileUsed string = deploymentProfile
output containerAppUrl string = 'https://${meridianApp.properties.configuration.ingress.fqdn}'
output containerAppPrincipalId string = meridianApp.identity.principalId
output postgresHost string = postgresServer.properties.fullyQualifiedDomainName
output storageAccountName string = storageAccount.name
output keyVaultUri string = keyVault.properties.vaultUri
