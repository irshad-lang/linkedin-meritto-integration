const crypto = require('node:crypto');
const config = require('../config/env');
const { enqueueLead } = require('../services/lead-queue');
const logger = require('../utils/logger');
const { AppError } = require('../utils/errors');

function verifySignature(rawBody, signature, clientSecret) {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(signature) || !clientSecret) {
    return false;
  }
  const stringToSign = Buffer.concat([
    Buffer.from('hmacsha256=', 'utf8'),
    rawBody
  ]);
  const expected = crypto.createHmac('sha256', clientSecret).update(stringToSign).digest();
  const actual = Buffer.from(signature, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function parseNotification(payload) {
  if (!payload || payload.type !== 'LEAD_ACTION') {
    throw new AppError('WEBHOOK_PAYLOAD_INVALID', 'Unsupported LinkedIn notification type');
  }
  const leadUrn = payload.leadGenFormResponse;
  const formUrn = payload.leadGenForm;
  const occurredAt = payload.occurredAt;
  if (typeof leadUrn !== 'string' ||
      !/^urn:li:leadGenFormResponse:[A-Za-z0-9-]+$/.test(leadUrn)) {
    throw new AppError('WEBHOOK_LEAD_REFERENCE_INVALID', 'LinkedIn lead reference is invalid');
  }
  if (typeof formUrn !== 'string' || !formUrn.includes('urn:li:leadGenForm:')) {
    throw new AppError('WEBHOOK_FORM_REFERENCE_INVALID', 'LinkedIn form reference is invalid');
  }
  if (!Number.isSafeInteger(occurredAt) || occurredAt <= 0) {
    throw new AppError('WEBHOOK_EVENT_TIME_INVALID', 'LinkedIn notification timestamp is invalid');
  }
  if (!['SPONSORED', 'EVENT', 'COMPANY', 'ORGANIZATION_PRODUCT'].includes(payload.leadType)) {
    throw new AppError('WEBHOOK_LEAD_TYPE_INVALID', 'LinkedIn lead type is invalid');
  }
  if (!['CREATED', 'DELETED'].includes(payload.leadAction)) {
    throw new AppError('WEBHOOK_LEAD_ACTION_INVALID', 'LinkedIn lead action is invalid');
  }

  const eventId = `${leadUrn}_${occurredAt}`;
  if (eventId.length > 512 || leadUrn.length > 255 || formUrn.length > 255) {
    throw new AppError('WEBHOOK_REFERENCE_TOO_LONG', 'LinkedIn notification reference is too long');
  }
  return {
    eventId,
    leadUrn,
    formUrn,
    leadType: payload.leadType,
    leadAction: payload.leadAction,
    occurredAt
  };
}

async function challenge(req, res) {
  const challengeCode = req.query.challengeCode;
  if (typeof challengeCode !== 'string' || challengeCode.length < 1 || challengeCode.length > 256) {
    return res.status(400).json({ error: 'invalid_challenge' });
  }
  if (!config.linkedin.clientSecret) {
    return res.status(503).json({ error: 'webhook_not_configured' });
  }
  const challengeResponse = crypto
    .createHmac('sha256', config.linkedin.clientSecret)
    .update(challengeCode, 'utf8')
    .digest('hex');
  return res.status(200).json({ challengeCode, challengeResponse });
}

async function receive(req, res) {
  if (!config.linkedin.clientSecret) {
    return res.status(503).json({ error: 'webhook_not_configured' });
  }
  const signature = req.get('x-li-signature');
  if (!verifySignature(req.body, signature, config.linkedin.clientSecret)) {
    logger.warn({ operation: 'webhook_signature_rejected' });
    return res.status(401).json({ error: 'invalid_signature' });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid_json' });
  }
  let notification;
  try {
    notification = parseNotification(payload);
  } catch (error) {
    if (error instanceof AppError) {
      return res.status(400).json({ error: error.code.toLowerCase() });
    }
    throw error;
  }

  const inserted = await enqueueLead(notification);
  if (inserted) {
    logger.info({
      operation: 'webhook_notification_stored',
      eventId: notification.eventId,
      leadAction: notification.leadAction
    });
  }
  return res.status(202).json({ accepted: true, duplicate: !inserted });
}

module.exports = { challenge, parseNotification, receive, verifySignature };
