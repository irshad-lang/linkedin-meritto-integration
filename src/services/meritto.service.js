const config = require('../config/env');
const { AppError } = require('../utils/errors');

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
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'secret-key': config.meritto.secretKey,
        'access-key': config.meritto.accessKey,
        'content-type': 'application/json',
        accept: 'application/json'
      },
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
