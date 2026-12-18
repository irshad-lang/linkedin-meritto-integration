const config = require('../config/env');
const { AppError } = require('../utils/errors');
const { createHash } = require('node:crypto');
const os = require('node:os');
const logger = require('../utils/logger');

const BODY_READ_LIMIT = 4096;
const MESSAGE_LIMIT = 200;
const HEADER_VALUE_LIMIT = 120;
const REQUEST_ID_HEADERS = [
  'x-request-id', 'x-amzn-requestid', 'x-amzn-trace-id', 'x-amz-cf-id',
  'x-correlation-id', 'request-id', 'cf-ray'
];

// Short, non-reversible fingerprint for comparing configured values with known-good ones.
// Formula: first 12 hex characters of SHA-256 of the trimmed value.
function fingerprint(value) {
  return createHash('sha256').update(value.trim(), 'utf8').digest('hex').slice(0, 12);
}

function credentialDiagnostics(value) {
  const present = typeof value === 'string' && value.trim().length > 0;
  return {
    present,
    length: typeof value === 'string' ? value.length : 0,
    trimmedLength: present ? value.trim().length : 0,
    fingerprint: present ? fingerprint(value) : null
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Removes credentials, contact details and token-like values, then limits the length.
function sanitizeText(value, sensitiveValues = []) {
  if (value === undefined || value === null) return undefined;
  let text = String(value);
  for (const sensitive of sensitiveValues) {
    if (typeof sensitive !== 'string' || !sensitive.trim()) continue;
    const exact = escapeRegExp(sensitive.trim());
    if (sensitive.trim().length >= 4) {
      text = text.replace(new RegExp(exact, 'gi'), '[REDACTED]');
    } else {
      // Short values such as a three-letter name: match the whole word only, so the
      // value is removed without touching longer words that contain it.
      text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${exact}(?![\\p{L}\\p{N}_])`, 'giu'), '[REDACTED]');
    }
  }
  text = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\b(bearer|basic)\s+[^\s,;"']+/gi, '$1 [REDACTED]')
    .replace(/((?:secret|access|api)[-_ ]?key|token|password|authorization)(["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi,
      '$1$2[REDACTED]')
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g, '[REDACTED_EMAIL]')
    .replace(/\+?\d[\d\s()-]{5,}\d/g, '[REDACTED_NUMBER]')
    .replace(/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 3)}...` : text;
}

function safeHeader(response, name) {
  const value = response.headers.get(name);
  if (value === null) return undefined;
  const cleaned = value.replace(/[^\x20-\x7e]/g, '').trim();
  return cleaned ? cleaned.slice(0, HEADER_VALUE_LIMIT) : undefined;
}

function responseContext(response) {
  const requestIds = {};
  for (const name of REQUEST_ID_HEADERS) {
    const value = safeHeader(response, name);
    if (value && /^[A-Za-z0-9._:=;/+-]+$/.test(value)) requestIds[name] = value;
  }
  let url = null;
  try {
    if (response.url) {
      const parsed = new URL(response.url);
      url = { hostname: parsed.hostname, path: parsed.pathname };
    }
  } catch { /* Unknown URL format; leave it out. */ }
  return {
    httpStatus: response.status,
    contentType: safeHeader(response, 'content-type') || null,
    server: safeHeader(response, 'server') || null,
    requestIds,
    url,
    redirected: response.redirected === true,
    app: { hostname: os.hostname(), pid: process.pid }
  };
}

async function readLimitedBody(response) {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = BODY_READ_LIMIT - size;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.subarray(0, remaining)));
        truncated = true;
        void reader.cancel().catch(() => {});
        break;
      }
      size += value.byteLength;
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

// Never returns the full body: only the body kind and a few sanitized error fields.
async function summarizeErrorBody(response, sensitiveValues) {
  const { text, truncated } = await readLimitedBody(response);
  const extra = truncated ? { truncated: true } : {};
  if (!text.trim()) return { kind: 'empty', ...extra };
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const trimmed = text.trim();

  const looksJson = contentType.includes('json') || /^[{[]/.test(trimmed);
  if (looksJson) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch {
      return { kind: 'invalid_json', ...extra, snippet: sanitizeText(trimmed, sensitiveValues) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'json_unrecognized', ...extra };
    }
    const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error : {};
    const summary = { kind: 'json', ...extra };
    if (typeof parsed.status === 'boolean') summary.status = parsed.status;
    const code = firstString(parsed.code, parsed.error_code, parsed.errorCode, nested.code, parsed.status_code);
    const type = firstString(parsed.type, parsed.error_type, parsed.errorType, nested.type,
      typeof parsed.error === 'string' ? parsed.error : undefined);
    const message = firstString(parsed.message, parsed.msg, parsed.error_message, parsed.errorMessage,
      parsed.detail, nested.message, Array.isArray(parsed.errors) ? parsed.errors[0]?.message : undefined);
    if (code !== undefined) summary.code = sanitizeText(code, sensitiveValues);
    if (type !== undefined) summary.type = sanitizeText(type, sensitiveValues);
    if (message !== undefined) summary.message = sanitizeText(message, sensitiveValues);
    return summary;
  }

  if (contentType.includes('html') || /^<(!doctype|html|head|body)/i.test(trimmed)) {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed);
    const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(trimmed);
    const pick = (match) => match ? sanitizeText(match[1].replace(/<[^>]*>/g, ' '), sensitiveValues) : undefined;
    return {
      kind: 'html', ...extra,
      ...(pick(title) ? { title: pick(title) } : {}),
      ...(pick(heading) ? { heading: pick(heading) } : {})
    };
  }

  return { kind: 'text', ...extra, message: sanitizeText(trimmed, sensitiveValues) };
}

// Short label stored in last_error. It is derived from the sanitized summary only.
function classifyFailure(status, body) {
  const text = [body?.code, body?.type, body?.message, body?.snippet, body?.title, body?.heading]
    .filter(Boolean).join(' ').toLowerCase();
  if (/white\s*-?list|\bip\b|ip address/.test(text)) return 'ip_not_allowed';
  if (/secret/.test(text) && /invalid|wrong|incorrect|mismatch/.test(text)) return 'invalid_secret_key';
  if (/access[-_ ]?key/.test(text) && /invalid|wrong|incorrect|mismatch/.test(text)) return 'invalid_access_key';
  if (/expired|expiry|validity|inactive|disabled|deactivated/.test(text)) return 'key_expired_or_disabled';
  if (/invalid credential|invalid key|invalid api|authenticat/.test(text)) return 'invalid_credentials';
  if (/permission|not allowed|forbidden|access denied|not authori[sz]ed/.test(text)) return 'permission_denied';
  if (/unauthori[sz]ed/.test(text)) return 'unauthorized';
  if (body?.kind === 'html') return 'html_error_page';
  if (body?.kind === 'empty') return 'empty_body';
  return `http_${status}_unclassified`;
}

async function logResponseDiagnostics(response, sensitiveValues) {
  // Diagnostics must never change the outcome of the original request.
  let classification = `http_${response.status}_unclassified`;
  let bodyKind = 'unavailable';
  try {
    let responseBody;
    try { responseBody = await summarizeErrorBody(response, sensitiveValues); }
    catch { responseBody = { kind: 'unavailable' }; }
    bodyKind = responseBody.kind;
    classification = classifyFailure(response.status, responseBody);
    logger.error({
      operation: 'meritto_response_diagnostics',
      ...responseContext(response),
      classification,
      responseBody,
      credentials: {
        secret: credentialDiagnostics(config.meritto.secretKey),
        access: credentialDiagnostics(config.meritto.accessKey)
      }
    });
  } catch { /* Preserve the existing HTTP error even if diagnostics fail. */ }
  return { classification, bodyKind };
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
    // Temporary: compare these fingerprints with known-good values (no hashes of full length).
    try {
      const describe = (name) => {
        const value = headers.get(name);
        return {
          present: headers.has(name),
          length: value === null ? 0 : value.length,
          fingerprint: value === null || !value ? null : fingerprint(value)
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

  let diagnostics;
  if (!response.ok) {
    diagnostics = await logResponseDiagnostics(response, [
      config.meritto.secretKey, config.meritto.accessKey, body.email, body.mobile, body.name
    ]);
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
  if (!response.ok) {
    throw new AppError(
      `MERITTO_HTTP_${response.status}`,
      `Meritto rejected the lead with HTTP ${response.status} ` +
        `(reason: ${diagnostics.classification}; body: ${diagnostics.bodyKind}; ` +
        `redirected: ${response.redirected === true})`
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

module.exports = {
  classifyFailure, createMerittoBody, normalizePhone, sanitizeText, sendToMeritto, summarizeErrorBody
};
