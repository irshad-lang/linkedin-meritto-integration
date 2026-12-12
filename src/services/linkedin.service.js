const crypto = require('node:crypto');
const config = require('../config/env');
const { pool } = require('../config/database');
const { decrypt } = require('../utils/encryption');
const { AppError } = require('../utils/errors');

function apiHeaders(accessToken) {
  if (!/^\d{6}$/.test(config.linkedin.apiVersion)) {
    throw new AppError('LINKEDIN_API_VERSION_MISSING', 'LinkedIn API version is not configured');
  }
  return {
    authorization: `Bearer ${accessToken}`,
    'linkedin-version': config.linkedin.apiVersion,
    'x-restli-protocol-version': '2.0.0',
    accept: 'application/json'
  };
}

async function linkedinGet(url, accessToken) {
  let response;
  try {
    response = await fetch(url, {
      headers: apiHeaders(accessToken),
      signal: AbortSignal.timeout(config.httpTimeoutMs)
    });
  } catch (error) {
    const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    throw new AppError(
      timeout ? 'LINKEDIN_TIMEOUT' : 'LINKEDIN_NETWORK_ERROR',
      timeout ? 'LinkedIn request timed out' : 'LinkedIn network request failed',
      { retryable: true }
    );
  }

  if (!response.ok) {
    throw new AppError(
      `LINKEDIN_HTTP_${response.status}`,
      `LinkedIn request returned HTTP ${response.status}`,
      { retryable: response.status === 429 || response.status >= 500 }
    );
  }
  try {
    return await response.json();
  } catch {
    throw new AppError('LINKEDIN_INVALID_RESPONSE', 'LinkedIn returned invalid JSON');
  }
}

async function getAccessToken(db = pool) {
  const [rows] = await db.execute(
    'SELECT encrypted_access_token, access_token_expires_at FROM linkedin_oauth_tokens WHERE id = 1'
  );
  if (!rows.length) {
    throw new AppError('LINKEDIN_NOT_CONNECTED', 'LinkedIn OAuth has not been completed');
  }
  const expiresAt = new Date(rows[0].access_token_expires_at).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 60000) {
    throw new AppError('LINKEDIN_TOKEN_EXPIRED', 'LinkedIn access token has expired; reconnect LinkedIn');
  }
  try {
    return decrypt(rows[0].encrypted_access_token);
  } catch {
    throw new AppError('LINKEDIN_TOKEN_DECRYPT_FAILED', 'Unable to decrypt LinkedIn access token');
  }
}

function leadFormIdFromUrn(urn) {
  if (typeof urn !== 'string') {
    throw new AppError('LINKEDIN_FORM_REFERENCE_INVALID', 'LinkedIn lead form reference is missing');
  }
  const match = urn.match(/urn:li:leadGenForm:(\d+)/);
  if (!match) {
    throw new AppError('LINKEDIN_FORM_REFERENCE_INVALID', 'LinkedIn lead form reference is invalid');
  }
  return match[1];
}

function versionedFormFromUrn(urn) {
  const match = typeof urn === 'string' && urn.match(
    /^urn:li:versionedLeadGenForm:\(urn:li:leadGenForm:(\d+),\s*(\d+)\)$/
  );
  if (!match) {
    throw new AppError('LINKEDIN_FORM_REFERENCE_INVALID', 'A versioned LinkedIn form reference is required');
  }
  return { id: match[1], version: match[2] };
}

function leadResponseIdFromUrn(urn) {
  if (typeof urn !== 'string') {
    throw new AppError('LINKEDIN_LEAD_REFERENCE_INVALID', 'LinkedIn lead reference is missing');
  }
  const match = urn.match(/^urn:li:leadGenFormResponse:([A-Za-z0-9-]+)$/);
  if (!match) {
    throw new AppError('LINKEDIN_LEAD_REFERENCE_INVALID', 'LinkedIn lead reference is invalid');
  }
  return match[1];
}

function textAnswer(answer) {
  const text = answer && answer.answerDetails &&
    answer.answerDetails.textQuestionAnswer &&
    answer.answerDetails.textQuestionAnswer.answer;
  return typeof text === 'string' ? text.trim() : '';
}

function mapNormalizedLeadResponse(response, form) {
  const questions = form && form.content && form.content.questions;
  const answers = response?.formResponse?.answers;
  if (!Array.isArray(questions) || (answers != null && !Array.isArray(answers))) {
    throw new AppError('LINKEDIN_RESPONSE_SCHEMA_INVALID', 'LinkedIn lead response is missing question data');
  }
  if (!response || typeof response !== 'object') {
    throw new AppError('LINKEDIN_RESPONSE_SCHEMA_INVALID', 'LinkedIn lead response is missing question data');
  }
  const fieldsByQuestionId = new Map();
  for (const question of questions) {
    if (question && question.questionId != null && typeof question.predefinedField === 'string') {
      fieldsByQuestionId.set(String(question.questionId), question.predefinedField);
    }
  }
  const mapped = new Map();
  for (const answer of answers || []) {
    if (!answer || answer.questionId == null) continue;
    const field = fieldsByQuestionId.get(String(answer.questionId));
    const value = textAnswer(answer);
    if (field && value) mapped.set(field, value);
  }
  return {
    firstName: mapped.get('FIRST_NAME') || '',
    lastName: mapped.get('LAST_NAME') || '',
    email: mapped.get('EMAIL') || mapped.get('WORK_EMAIL') || '',
    phone: mapped.get('PHONE_NUMBER') || mapped.get('WORK_PHONE_NUMBER') || '',
    city: mapped.get('CITY') || ''
  };
}

function mapLeadResponse(response, form) {
  const lead = mapNormalizedLeadResponse(response, form);
  return { name: `${lead.firstName} ${lead.lastName}`.trim(), email: lead.email, phone: lead.phone };
}

const formCache = new Map();
const formCacheTtlMs = 5 * 60 * 1000;
const formCacheMaxEntries = 100;

async function getVersionedForm(reference, token) {
  const key = `${crypto.createHash('sha256').update(token).digest('hex')}:${config.linkedin.apiVersion}:${reference.id}:${reference.version}`;
  const cached = formCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  formCache.delete(key);
  const promise = (async () => {
    const form = await linkedinGet(`https://api.linkedin.com/rest/leadForms/${reference.id}`, token);
    if (String(form?.versionId) !== reference.version) {
      throw new AppError('LINKEDIN_FORM_VERSION_MISMATCH', 'LinkedIn returned a different form version');
    }
    if (!Array.isArray(form?.content?.questions)) {
      throw new AppError('LINKEDIN_RESPONSE_SCHEMA_INVALID', 'LinkedIn form is missing question data');
    }
    return form;
  })();
  formCache.set(key, { promise, expiresAt: Date.now() + formCacheTtlMs });
  if (formCache.size > formCacheMaxEntries) formCache.delete(formCache.keys().next().value);
  try {
    return await promise;
  } catch (error) {
    if (formCache.get(key)?.promise === promise) formCache.delete(key);
    throw error;
  }
}

async function fetchNormalizedLead(leadUrn, formUrn, options = {}) {
  const token = await getAccessToken();
  const leadId = leadResponseIdFromUrn(leadUrn);
  const reference = versionedFormFromUrn(formUrn);
  const baseUrl = 'https://api.linkedin.com/rest';
  const [response, form] = await Promise.all([
    linkedinGet(`${baseUrl}/leadFormResponses/${encodeURIComponent(leadId)}`, token),
    getVersionedForm(reference, token)
  ]);
  if (options.requireTestLead && response?.testLead !== true) {
    throw new AppError('LINKEDIN_NOT_TEST_LEAD', 'LinkedIn did not identify this response as a test lead');
  }
  if (response?.versionedLeadGenFormUrn) {
    const actual = versionedFormFromUrn(response.versionedLeadGenFormUrn);
    if (actual.id !== reference.id || actual.version !== reference.version) {
      throw new AppError('LINKEDIN_FORM_VERSION_MISMATCH', 'LinkedIn response references a different form version');
    }
  }
  return mapNormalizedLeadResponse(response, form);
}

async function fetchLead(leadUrn, formUrn) {
  const lead = await fetchNormalizedLead(leadUrn, formUrn);
  return { name: `${lead.firstName} ${lead.lastName}`.trim(), email: lead.email, phone: lead.phone };
}

module.exports = {
  getAccessToken,
  linkedinGet,
  fetchLead,
  fetchNormalizedLead,
  leadFormIdFromUrn,
  leadResponseIdFromUrn,
  mapLeadResponse,
  mapNormalizedLeadResponse
};
