const config = require('../config/env');
const { AppError } = require('../utils/errors');
const { createHash } = require('node:crypto');
const logger = require('../utils/logger');

// Temporary authentication diagnostics. Never log the response or credentials verbatim.
function credentialDiagnostics(value) {
  const present = typeof value === 'string' && value.length > 0;
  return {
    present,
    trimmedLength: present ? value.trim().length : 0,
    sha256: present ? createHash('sha256').update(value, 'utf8').digest('hex') : null
  };
}

async function summarizeUnauthorizedBody(response) {
  const limit = 4096;
  if (!response.body) return { kind: 'empty' };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return { kind: 'too_large' };
      }
      chunks.push(Buffer.from(value));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return { kind: 'empty' };
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { kind: 'unrecognized' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'unrecognized' };
    }
    // Only fixed, explicitly recognized messages can leave this function.
    const messages = new Map([
      ['unauthorized', 'unauthorized'],
      ['invalid credentials', 'invalid_credentials'],
      ['invalid access key', 'invalid_access_key'],
      ['invalid secret key', 'invalid_secret_key']
    ]);
    const message = typeof parsed.message === 'string'
      ? messages.get(parsed.message.trim().toLowerCase()) : undefined;
    return {
      kind: 'json',
      ...(typeof parsed.status === 'boolean' ? { status: parsed.status } : {}),
      ...(message ? { message } : {})
    };
  } finally {
    reader.releaseLock();
  }
}

function normalizePhone(phone, configuredDialCode) {
  if (typeof phone !== 'string' || !phone.trim()) {
    throw new AppError('LEAD_PHONE_MISSING', 'LinkedIn lead is missing a phone number');
  }
  const dialCode = configuredDialCode.replace(/\D/g, '');
  const trimmed = phone.trim();
  const hasInternationalPrefix = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  let mobile = digits;

  if (hasInternationalPrefix) {
    if (!digits.startsWith(dialCode)) {
      throw new AppError(
        'LEAD_PHONE_COUNTRY_MISMATCH',
        'Lead phone country code does not match MERITTO_DEFAULT_COUNTRY_DIAL_CODE'
      );
    }
    mobile = digits.slice(dialCode.length);
  } else if (digits.startsWith(dialCode) && digits.length > dialCode.length + 8) {
    mobile = digits.slice(dialCode.length);
  }

  if (!/^\d{6,15}$/.test(mobile)) {
    throw new AppError('LEAD_PHONE_INVALID', 'LinkedIn lead phone number is invalid');
  }
  return { countryDialCode: `+${dialCode}`, mobile };
}

function createMerittoBody(lead) {
  const name = typeof lead.name === 'string' ? lead.name.trim() :
    [lead.firstName, lead.lastName].filter((part) => typeof part === 'string' && part.trim())
      .map((part) => part.trim()).join(' ');
  const email = typeof lead.email === 'string' ? lead.email.trim().toLowerCase() : '';
  if (!name) throw new AppError('LEAD_NAME_MISSING', 'LinkedIn lead is missing a name');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError('LEAD_EMAIL_INVALID', 'LinkedIn lead email address is missing or invalid');
  }
  const phone = normalizePhone(lead.phone, config.meritto.defaultCountryDialCode);

  const body = {
    name,
    email,
    country_dial_code: phone.countryDialCode,
    mobile: phone.mobile,
    search_criteria: 'email',
    source: config.meritto.source,
    campaign: config.meritto.campaign
  };
  if (typeof lead.city === 'string' && lead.city.trim()) body.city = lead.city.trim();
  return body;
}

async function sendToMeritto(lead, runRequest = (_email, send) => send()) {
  if (!config.meritto.secretKey || !config.meritto.accessKey) {
    throw new AppError('MERITTO_CREDENTIALS_MISSING', 'Meritto credentials are not configured');
  }
  const url = new URL(config.meritto.apiUrl);
  if (url.protocol !== 'https:' && config.nodeEnv === 'production') {
    throw new AppError('MERITTO_HTTPS_REQUIRED', 'Meritto API URL must use HTTPS in production');
  }
  const body = createMerittoBody(lead);
  return runRequest(body.email, () => postLead(url, body));
}

async function postLead(url, body) {
  let response;
  try {
    const headers = new Headers({
      'secret-key': config.meritto.secretKey,
      'access-key': config.meritto.accessKey,
      'content-type': 'application/json',
      accept: 'application/json'
    });
    // Temporary: compare these fingerprints with the existing 401 diagnostics.
    try {
      const describe = (name) => {
        const value = headers.get(name);
        return {
          present: headers.has(name),
          length: value === null ? 0 : value.length,
          sha256: value === null ? null : createHash('sha256').update(value, 'utf8').digest('hex')
        };
      };
      logger.info({
        operation: 'meritto_request_header_diagnostics',
        headers: { secret: describe('secret-key'), access: describe('access-key') }
      });
    } catch { /* Logging must not prevent the request. */ }
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.httpTimeoutMs)
    });
  } catch (error) {
    const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    throw new AppError(
      'MERITTO_OUTCOME_UNKNOWN',
      timeout
        ? 'Meritto request timed out; CRM outcome is unknown and requires reconciliation'
        : 'Meritto connection failed; CRM outcome is unknown and requires reconciliation',
      { ambiguous: true }
    );
  }

  if (response.status === 429) {
    throw new AppError('MERITTO_OUTCOME_UNKNOWN',
      'Meritto returned HTTP 429; CRM outcome requires reconciliation', { ambiguous: true });
  }
  if (response.status >= 500) {
    throw new AppError(
      'MERITTO_OUTCOME_UNKNOWN',
      `Meritto returned HTTP ${response.status}; CRM outcome requires reconciliation`,
      { ambiguous: true }
    );
  }
  if (response.status === 401) {
    // Diagnostics must never change the outcome of the original request.
    try {
      let responseBody;
      try { responseBody = await summarizeUnauthorizedBody(response); }
      catch { responseBody = { kind: 'unavailable' }; }
      logger.error({
        operation: 'meritto_unauthorized_diagnostics',
        httpStatus: response.status,
        responseBody,
        credentials: {
          secret: credentialDiagnostics(config.meritto.secretKey),
          access: credentialDiagnostics(config.meritto.accessKey)
        }
      });
    } catch { /* Preserve the existing HTTP error even if diagnostics fail. */ }
  }
  if (!response.ok) {
    throw new AppError(
      `MERITTO_HTTP_${response.status}`,
      `Meritto rejected the lead with HTTP ${response.status}`
    );
  }
  let result;
  try {
    result = await response.json();
  } catch {
    // The write may have happened even if its response cannot be read.
  }
  const leadId = result?.data?.lead_id;
  if (result?.status !== true || typeof leadId !== 'string' || !leadId.trim()) {
    throw new AppError(
      'MERITTO_OUTCOME_UNKNOWN',
      'Meritto did not confirm the CRM lead ID; reconcile before retrying',
      { ambiguous: true }
    );
  }
  return { status: response.status, leadId };
}

module.exports = { createMerittoBody, normalizePhone, sendToMeritto };
