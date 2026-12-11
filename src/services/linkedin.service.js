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

function mapLeadResponse(response, form) {
  const questions = form && form.content && form.content.questions;
  const answers = response && response.formResponse && response.formResponse.answers;
  if (!Array.isArray(questions) || !Array.isArray(answers)) {
    throw new AppError('LINKEDIN_RESPONSE_SCHEMA_INVALID', 'LinkedIn lead response is missing question data');
  }

  const answerByQuestionId = new Map(
    answers.map((answer) => [String(answer.questionId), textAnswer(answer)])
  );
  const mapped = new Map();
  for (const question of questions) {
    if (!question || question.questionId === undefined || !question.predefinedField) continue;
    const value = answerByQuestionId.get(String(question.questionId));
    if (value) mapped.set(question.predefinedField, value);
  }

  const firstName = mapped.get('FIRST_NAME') || '';
  const lastName = mapped.get('LAST_NAME') || '';
  const email = mapped.get('EMAIL') || mapped.get('WORK_EMAIL') || '';
  const phone = mapped.get('PHONE_NUMBER') || mapped.get('WORK_PHONE_NUMBER') || '';
  return { name: `${firstName} ${lastName}`.trim(), email, phone };
}

async function fetchLead(leadUrn, formUrn) {
  const token = await getAccessToken();
  const leadId = leadResponseIdFromUrn(leadUrn);
  const formId = leadFormIdFromUrn(formUrn);
  const baseUrl = 'https://api.linkedin.com/rest';
  const [response, form] = await Promise.all([
    linkedinGet(`${baseUrl}/leadFormResponses/${encodeURIComponent(leadId)}`, token),
    linkedinGet(`${baseUrl}/leadForms/${encodeURIComponent(formId)}`, token)
  ]);
  return mapLeadResponse(response, form);
}

module.exports = {
  getAccessToken,
  linkedinGet,
  fetchLead,
  leadFormIdFromUrn,
  leadResponseIdFromUrn,
  mapLeadResponse
};
