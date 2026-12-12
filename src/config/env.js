require('dotenv').config()

function integer (name, fallback, min, max) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

function boolean (name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  if (!['true', 'false'].includes(raw.toLowerCase())) {
    throw new Error(`${name} must be set to true or false`)
  }
  return raw.toLowerCase() === 'true'
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: integer('PORT', 3000, 1, 65535),
  listenBacklog: integer('HTTP_LISTEN_BACKLOG', 2048, 128, 65535),
  logLevel: process.env.LOG_LEVEL || 'info',
  appBaseUrl: process.env.APP_BASE_URL || 'http://localhost:3000',
  database: {
    host: process.env.DATABASE_HOST || 'localhost',
    port: integer('DATABASE_PORT', 3306, 1, 65535),
    name: process.env.DATABASE_NAME || 'linkedin_integration',
    user: process.env.DATABASE_USER || 'root',
    password: process.env.DATABASE_PASSWORD || '',
    ssl: (process.env.DATABASE_SSL || 'false').toLowerCase() === 'true',
    sslCaPath: process.env.DATABASE_SSL_CA_PATH || '',
    serverPublicKeyPath: process.env.DATABASE_SERVER_PUBLIC_KEY_PATH || '',
    connectionLimit: integer('DATABASE_CONNECTION_LIMIT', 10, 1, 100),
    queueLimit: integer('DATABASE_QUEUE_LIMIT', 1500, 1, 10000)
  },
  linkedin: {
    clientId: process.env.LINKEDIN_CLIENT_ID || '',
    clientSecret: process.env.LINKEDIN_CLIENT_SECRET || '',
    redirectUri: process.env.LINKEDIN_REDIRECT_URI || '',
    apiVersion: process.env.LINKEDIN_API_VERSION || '',
    scopes: (process.env.LINKEDIN_SCOPES || 'r_marketing_leadgen_automation')
      .split(/\s+/)
      .filter(Boolean),
    tokenEncryptionKey: process.env.LINKEDIN_ACCESS_TOKEN_ENCRYPTION_KEY || ''
  },
  meritto: {
    apiUrl:
      process.env.MERITTO_API_URL ||
      'https://api.nopaperforms.io/lead/v1/createOrUpdate',
    secretKey: process.env.MERITTO_SECRET_KEY || '',
    accessKey: process.env.MERITTO_ACCESS_KEY || '',
    source: process.env.MERITTO_SOURCE || 'LinkedIn',
    campaign: process.env.MERITTO_CAMPAIGN || 'LinkedIn Test Campaign',
    defaultCountryDialCode:
      process.env.MERITTO_DEFAULT_COUNTRY_DIAL_CODE || '+91'
  },
  worker: {
    enabled: boolean('ENABLE_LEAD_WORKER', false),
    concurrency: integer('WORKER_CONCURRENCY', 3, 1, 20),
    pollIntervalMs: integer('WORKER_POLL_INTERVAL_MS', 5000, 250, 300000),
    leaseSeconds: integer('WORKER_LEASE_SECONDS', 120, 10, 3600),
    maxAttempts: integer('MAX_RETRY_ATTEMPTS', 5, 1, 20)
  },
  httpTimeoutMs: integer('HTTP_TIMEOUT_MS', 10000, 1000, 120000),
  internalTestSecret: process.env.INTERNAL_TEST_SECRET || '',
  adminApiKey: process.env.ADMIN_API_KEY || ''
}

const approvedLinkedInScopes = new Set(['r_marketing_leadgen_automation'])
if (
  config.linkedin?.scopes?.some(scope => !approvedLinkedInScopes.has(scope))
) {
  throw new Error(
    'LINKEDIN_SCOPES contains a scope not used or approved by this integration'
  )
}
if (
  process.env.DATABASE_SSL !== undefined &&
  !['true', 'false'].includes(process.env.DATABASE_SSL.toLowerCase())
) {
  throw new Error('DATABASE_SSL must be set to true or false')
}

function validateProductionConfig () {
  if (config.nodeEnv !== 'production') return

  const required = [
    ['DATABASE_HOST', process.env.DATABASE_HOST],
    ['DATABASE_NAME', process.env.DATABASE_NAME],
    ['DATABASE_USER', process.env.DATABASE_USER],
    ['DATABASE_PASSWORD', process.env.DATABASE_PASSWORD],
    ['DATABASE_SSL=true', config.database.ssl],
    ['APP_BASE_URL', process.env.APP_BASE_URL],
    ['LINKEDIN_CLIENT_ID', config.linkedin.clientId],
    ['LINKEDIN_CLIENT_SECRET', config.linkedin.clientSecret],
    ['LINKEDIN_REDIRECT_URI', config.linkedin.redirectUri],
    ['LINKEDIN_API_VERSION', config.linkedin.apiVersion],
    [
      'LINKEDIN_ACCESS_TOKEN_ENCRYPTION_KEY',
      config.linkedin.tokenEncryptionKey
    ],
    ['MERITTO_SECRET_KEY', config.meritto.secretKey],
    ['MERITTO_ACCESS_KEY', config.meritto.accessKey],
    ['ADMIN_API_KEY', config.adminApiKey]
  ]
  const missing = required.filter(([, value]) => !value).map(([name]) => name)
  if (missing.length) {
    throw new Error(`Missing production configuration: ${missing.join(', ')}`)
  }
  if (
    !/^https:\/\//i.test(config.appBaseUrl) ||
    !/^https:\/\//i.test(config.linkedin.redirectUri)
  ) {
    throw new Error(
      'APP_BASE_URL and LINKEDIN_REDIRECT_URI must use HTTPS in production'
    )
  }
  if (new URL(config.appBaseUrl).pathname !== '/') {
    throw new Error('APP_BASE_URL must be an origin without a path')
  }
  const expectedRedirect = `${config.appBaseUrl.replace(
    /\/+$/,
    ''
  )}/auth/linkedin/callback`
  if (config.linkedin.redirectUri !== expectedRedirect) {
    throw new Error(
      'LINKEDIN_REDIRECT_URI must match APP_BASE_URL/auth/linkedin/callback exactly'
    )
  }
  if (!/^\d{6}$/.test(config.linkedin.apiVersion)) {
    throw new Error('LINKEDIN_API_VERSION must use the YYYYMM format')
  }
  if (!/^\+\d{1,4}$/.test(config.meritto.defaultCountryDialCode)) {
    throw new Error(
      'MERITTO_DEFAULT_COUNTRY_DIAL_CODE must be an international dialing code'
    )
  }
  if (new URL(config.meritto.apiUrl).protocol !== 'https:') {
    throw new Error('MERITTO_API_URL must use HTTPS in production')
  }
}

config.validateProductionConfig = validateProductionConfig

module.exports = config
