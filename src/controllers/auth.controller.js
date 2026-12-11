const crypto = require('node:crypto');
const config = require('../config/env');
const { pool } = require('../config/database');
const { encrypt } = require('../utils/encryption');
const logger = require('../utils/logger');

const stateCookieName = 'linkedin_oauth_state';

function readStateCookie(cookieHeader) {
  if (typeof cookieHeader !== 'string') return '';
  const pair = cookieHeader.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${stateCookieName}=`));
  return pair ? pair.slice(stateCookieName.length + 1) : '';
}

function matchesStateCookie(state, cookieState) {
  if (typeof state !== 'string' || typeof cookieState !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(state) ||
      !/^[A-Za-z0-9_-]{43}$/.test(cookieState)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookieState));
}

function stateCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.nodeEnv === 'production',
    path: '/auth/linkedin/callback'
  };
}

function requireOAuthConfig() {
  if (!config.linkedin.clientId || !config.linkedin.clientSecret ||
      !config.linkedin.redirectUri || !config.linkedin.apiVersion) {
    throw new Error('LinkedIn OAuth configuration is incomplete');
  }
}

async function start(req, res, next) {
  try {
    requireOAuthConfig();
    const state = crypto.randomBytes(32).toString('base64url');
    const stateHash = crypto.createHash('sha256').update(state).digest('hex');
    await pool.execute('DELETE FROM oauth_states WHERE expires_at < UTC_TIMESTAMP()');
    await pool.execute(
      'INSERT INTO oauth_states (state_hash, expires_at) VALUES (?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))',
      [stateHash]
    );
    res.cookie(stateCookieName, state, {
      ...stateCookieOptions(),
      maxAge: 10 * 60 * 1000
    });
    const url = new URL('https://www.linkedin.com/oauth/v2/authorization');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.linkedin.clientId);
    url.searchParams.set('redirect_uri', config.linkedin.redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('scope', config.linkedin.scopes.join(' '));
    return res.redirect(url.toString());
  } catch (error) {
    return next(error);
  }
}

async function callback(req, res, next) {
  try {
    requireOAuthConfig();
    const { code, state } = req.query;
    const cookieState = readStateCookie(req.get('cookie'));
    res.clearCookie(stateCookieName, stateCookieOptions());
    if (typeof code !== 'string' || typeof state !== 'string' ||
        code.length > 4096 || !matchesStateCookie(state, cookieState)) {
      return res.status(400).send('Invalid OAuth callback.');
    }
    const stateHash = crypto.createHash('sha256').update(state).digest('hex');
    const [stateResult] = await pool.execute(
      'DELETE FROM oauth_states WHERE state_hash = ? AND expires_at > UTC_TIMESTAMP()',
      [stateHash]
    );
    if (stateResult.affectedRows !== 1) {
      return res.status(400).send('OAuth state is invalid or expired.');
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.linkedin.clientId,
      client_secret: config.linkedin.clientSecret,
      redirect_uri: config.linkedin.redirectUri
    });
    const response = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(config.httpTimeoutMs)
    });
    if (!response.ok) {
      logger.error({ operation: 'linkedin_token_exchange_failed', status: response.status });
      return res.status(502).send('LinkedIn token exchange failed.');
    }
    const tokenData = await response.json();
    if (typeof tokenData.access_token !== 'string' ||
        !Number.isFinite(tokenData.expires_in) ||
        tokenData.expires_in <= 0 ||
        tokenData.expires_in > 365 * 24 * 60 * 60) {
      logger.error({ operation: 'linkedin_token_response_invalid' });
      return res.status(502).send('LinkedIn returned an invalid token response.');
    }
    const encryptedToken = encrypt(tokenData.access_token);
    const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);
    await pool.execute(
      `INSERT INTO linkedin_oauth_tokens (id, encrypted_access_token, access_token_expires_at)
       VALUES (1, ?, ?)
       ON DUPLICATE KEY UPDATE
         encrypted_access_token = VALUES(encrypted_access_token),
         access_token_expires_at = VALUES(access_token_expires_at)`,
      [encryptedToken, expiresAt]
    );
    logger.info({ operation: 'linkedin_oauth_connected' });
    return res.status(200).send('LinkedIn authorization completed. You may close this page.');
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  callback,
  matchesStateCookie,
  readStateCookie,
  start
};
