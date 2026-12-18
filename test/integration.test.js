const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const config = require('../src/config/env');
const {
  parseNotification,
  receive,
  verifySignature
} = require('../src/controllers/linkedin.controller');
const {
  matchesStateCookie,
  readStateCookie
} = require('../src/controllers/auth.controller');
const {
  fetchLead,
  fetchNormalizedLead,
  leadFormIdFromUrn,
  leadResponseIdFromUrn,
  mapLeadResponse,
  mapNormalizedLeadResponse
} = require('../src/services/linkedin.service');
const {
  createMerittoBody,
  normalizePhone,
  sanitizeText,
  sendToMeritto
} = require('../src/services/meritto.service');
const {
  claimNextJob,
  markFailure,
  processJob,
  retryDelayMs
} = require('../src/workers/worker.service');
const { pool } = require('../src/config/database');
const { executeWithDeadlockRetry } = require('../src/config/database');
const { encrypt } = require('../src/utils/encryption');
const { AppError } = require('../src/utils/errors');
const logger = require('../src/utils/logger');

function signedRequest(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from('hmacsha256='), body]))
    .digest('hex');
  return { body, signature };
}

function responseCapture() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    }
  };
}

test('deadlocked database statements are retried, other errors are not', async () => {
  const original = pool.execute;
  let calls = 0;
  try {
    pool.execute = async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
      return [{ affectedRows: 1 }, []];
    };
    const [result] = await executeWithDeadlockRetry('UPDATE example SET value = ?', [1]);
    assert.equal(result.affectedRows, 1);
    assert.equal(calls, 3);
    calls = 0;
    pool.execute = async () => { calls += 1; throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }); };
    await assert.rejects(executeWithDeadlockRetry('UPDATE example SET value = ?', [1]), { code: 'ECONNRESET' });
    assert.equal(calls, 1);
  } finally {
    pool.execute = original;
  }
});

test('LinkedIn webhook signature uses the original body bytes', () => {
  const secret = 'test-client-secret';
  const body = Buffer.from('{"type":"LEAD_ACTION","occurredAt":123}');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from('hmacsha256='), body]))
    .digest('hex');

  assert.equal(verifySignature(body, signature, secret), true);
  assert.equal(verifySignature(Buffer.from(`${body.toString()} `), signature, secret), false);
  assert.equal(verifySignature(body, 'not-a-signature', secret), false);
});

test('webhook HTTP route handles GET challenge and signed POST notifications separately', async () => {
  const app = require('../src/app');
  const oldSecret = config.linkedin.clientSecret;
  const oldExecute = pool.execute;
  const secret = 'http-webhook-test-secret';
  config.linkedin.clientSecret = secret;
  let inserts = 0;
  pool.execute = async (query, params) => {
    if (query.startsWith('SELECT event_id')) return [[{ event_id: params[0] }], []];
    assert.equal(params[5], 'PENDING');
    inserts += 1;
    if (inserts > 1) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
    return [{ affectedRows: 1 }, []];
  };
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/webhooks/linkedin`;
    const challenge = await fetch(`${url}?challengeCode=test-123`);
    assert.deepEqual(await challenge.json(), {
      challengeCode: 'test-123',
      challengeResponse: crypto.createHmac('sha256', secret).update('test-123').digest('hex')
    });
    const signed = signedRequest({
      type: 'LEAD_ACTION', leadGenFormResponse: 'urn:li:leadGenFormResponse:test-123',
      leadGenForm: 'urn:li:leadGenForm:1', leadType: 'SPONSORED',
      leadAction: 'CREATED', occurredAt: 123456789
    }, secret);
    const send = (body, signature) => fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-li-signature': signature }, body
    });
    assert.equal((await send(Buffer.concat([signed.body, Buffer.from(' ')]), signed.signature)).status, 401);
    const first = await send(signed.body, signed.signature);
    assert.equal(first.status, 202);
    assert.equal((await first.json()).duplicate, false);
    const duplicate = await send(signed.body, signed.signature);
    assert.equal(duplicate.status, 202);
    assert.equal((await duplicate.json()).duplicate, true);
    assert.equal(inserts, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.linkedin.clientSecret = oldSecret;
    pool.execute = oldExecute;
  }
});

test('OAuth state is bound to a same-browser, single-use cookie value', () => {
  const state = crypto.randomBytes(32).toString('base64url');
  assert.equal(readStateCookie(`other=value; linkedin_oauth_state=${state}`), state);
  assert.equal(matchesStateCookie(state, state), true);
  assert.equal(matchesStateCookie(state, `${state}x`), false);
  assert.equal(readStateCookie('other=value'), '');
});

test('LinkedIn lead notifications use the documented composite deduplication key', () => {
  const notice = parseNotification({
    type: 'LEAD_ACTION',
    leadGenFormResponse: 'urn:li:leadGenFormResponse:abc-123',
    leadGenForm: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)',
    owner: { sponsoredAccount: 'urn:li:sponsoredAccount:123' },
    leadType: 'SPONSORED',
    leadAction: 'CREATED',
    occurredAt: 123456789
  });

  assert.equal(
    notice.eventId,
    'urn:li:leadGenFormResponse:abc-123_123456789'
  );
  assert.throws(() => parseNotification({ ...notice, type: 'OTHER' }), {
    code: 'WEBHOOK_PAYLOAD_INVALID'
  });
});

test('verified LinkedIn notification is persisted and duplicate events are acknowledged', async () => {
    const oldSecret = config.linkedin.clientSecret;
    const oldExecute = pool.execute;
    const secret = 'webhook-test-secret';
    const payload = {
      type: 'LEAD_ACTION',
      leadGenFormResponse: 'urn:li:leadGenFormResponse:abc-123',
      leadGenForm: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)',
      leadType: 'SPONSORED',
      leadAction: 'CREATED',
      occurredAt: 123456789
    };
    const signed = signedRequest(payload, secret);
    let insertCount = 0;
    config.linkedin.clientSecret = secret;
    pool.execute = async (query, params) => {
      if (query.startsWith('SELECT event_id')) return [[{ event_id: `${payload.leadGenFormResponse}_${payload.occurredAt}` }], []];
      assert.equal(params[5], 'PENDING');
      insertCount += 1;
      if (insertCount > 1) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      return [{ affectedRows: 1 }, []];
    };

    try {
      const first = responseCapture();
      await receive({ body: signed.body, get: () => signed.signature }, first);
      const duplicate = responseCapture();
      await receive({ body: signed.body, get: () => signed.signature }, duplicate);
      assert.equal(first.statusCode, 202);
      assert.deepEqual(first.body, { accepted: true, duplicate: false });
      assert.equal(duplicate.statusCode, 202);
      assert.deepEqual(duplicate.body, { accepted: true, duplicate: true });
      assert.equal(insertCount, 2);
    } finally {
      config.linkedin.clientSecret = oldSecret;
      pool.execute = oldExecute;
    }
  });

test('a duplicate-key error for a different event is not acknowledged', async () => {
  const oldSecret = config.linkedin.clientSecret;
  const oldExecute = pool.execute;
  config.linkedin.clientSecret = 'test-secret';
  const signed = signedRequest({ type: 'LEAD_ACTION',
    leadGenFormResponse: 'urn:li:leadGenFormResponse:ABC',
    leadGenForm: 'urn:li:leadGenForm:1', leadType: 'SPONSORED',
    leadAction: 'CREATED', occurredAt: 123 }, config.linkedin.clientSecret);
  pool.execute = async (query) => {
    if (query.startsWith('SELECT event_id')) return [[{ event_id: 'urn:li:leadGenFormResponse:abc_123' }], []];
    throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
  };
  try {
    await assert.rejects(receive({ body: signed.body, get: () => signed.signature }, responseCapture()), { code: 'ER_DUP_ENTRY' });
  } finally {
    config.linkedin.clientSecret = oldSecret;
    pool.execute = oldExecute;
  }
});

test('manual retry refuses a job whose state changed before the update', async () => {
  const app = require('../src/app');
  const oldExecute = pool.execute;
  const oldKey = config.adminApiKey;
  config.adminApiKey = 'test-admin-key';
  pool.execute = async (query) => {
    if (query.startsWith('SELECT status')) return [[{ status: 'FAILED', last_error: 'LINKEDIN_HTTP_429' }], []];
    assert.match(query, /COALESCE\(last_error, ''\) NOT LIKE 'MERITTO_OUTCOME_UNKNOWN:%'/);
    return [{ affectedRows: 0 }, []];
  };
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/admin/leads/1/retry`, {
      method: 'POST', headers: { 'x-admin-api-key': 'test-admin-key' }
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'lead_state_changed' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.adminApiKey = oldKey;
    pool.execute = oldExecute;
  }
});

test('invalid signatures and MySQL insert errors are not acknowledged as successful deliveries', async () => {
    const oldSecret = config.linkedin.clientSecret;
    const oldExecute = pool.execute;
    const secret = 'webhook-test-secret';
    const payload = {
      type: 'LEAD_ACTION',
      leadGenFormResponse: 'urn:li:leadGenFormResponse:abc-123',
      leadGenForm: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)',
      leadType: 'SPONSORED',
      leadAction: 'CREATED',
      occurredAt: 123456789
    };
    const signed = signedRequest(payload, secret);
    config.linkedin.clientSecret = secret;
    let inserts = 0;
    pool.execute = async () => {
      inserts += 1;
      throw new Error('database unavailable');
    };

    try {
      const invalid = responseCapture();
      await receive({ body: signed.body, get: () => '0'.repeat(64) }, invalid);
      assert.equal(invalid.statusCode, 401);
      assert.equal(inserts, 0);
      await assert.rejects(
        receive({ body: signed.body, get: () => signed.signature }, responseCapture()),
        /database unavailable/
      );
      assert.equal(inserts, 1);
    } finally {
      config.linkedin.clientSecret = oldSecret;
      pool.execute = oldExecute;
    }
  });

test('LinkedIn response/form references are parsed without conflating their identifiers', () => {
  assert.equal(
    leadResponseIdFromUrn('urn:li:leadGenFormResponse:abc-123'),
    'abc-123'
  );
  assert.equal(
    leadFormIdFromUrn('urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)'),
    '3162'
  );
  assert.throws(() => leadResponseIdFromUrn('urn:li:leadGenFormResponse:bad/path'));
});

test('LinkedIn answers map to Meritto fields using LinkedIn predefined field IDs', () => {
  const lead = mapLeadResponse(
    {
      formResponse: {
        answers: [
          { questionId: 1, answerDetails: { textQuestionAnswer: { answer: 'Test' } } },
          { questionId: 2, answerDetails: { textQuestionAnswer: { answer: 'Person' } } },
          { questionId: 3, answerDetails: { textQuestionAnswer: { answer: 'test@example.com' } } },
          { questionId: 4, answerDetails: { textQuestionAnswer: { answer: '+919897223000' } } }
        ]
      }
    },
    {
      content: {
        questions: [
          { questionId: 1, predefinedField: 'FIRST_NAME' },
          { questionId: 2, predefinedField: 'LAST_NAME' },
          { questionId: 3, predefinedField: 'EMAIL' },
          { questionId: 4, predefinedField: 'PHONE_NUMBER' }
        ]
      }
    }
  );

  assert.deepEqual(lead, {
    name: 'Test Person',
    email: 'test@example.com',
    phone: '+919897223000'
  });
});

test('normalized answers use question IDs regardless of order and ignore missing or unknown answers', () => {
  const form = { content: { questions: [
    { questionId: 101, predefinedField: 'CITY' },
    { questionId: 102, predefinedField: 'FIRST_NAME' },
    { questionId: 103, predefinedField: 'LAST_NAME' },
    { questionId: 104, predefinedField: 'EMAIL' },
    { questionId: 105, predefinedField: 'PHONE_NUMBER' }
  ] } };
  const answer = (questionId, value) => ({ questionId, answerDetails: { textQuestionAnswer: { answer: value } } });
  const result = mapNormalizedLeadResponse({ formResponse: { answers: [
    answer(105, ' 9871000000 '), answer(999, 'ignored'), answer(104, 'test@example.com'),
    answer(103, 'Ali'), null, answer(102, 'Aman'), answer(101, 'Delhi')
  ] } }, form);
  assert.deepEqual(result, { firstName: 'Aman', lastName: 'Ali', email: 'test@example.com', phone: '9871000000', city: 'Delhi' });
  assert.deepEqual(mapNormalizedLeadResponse({ formResponse: { answers: [
    answer(102, null), { questionId: 104 }, answer(999, 'unknown')
  ] } }, form), { firstName: '', lastName: '', email: '', phone: '', city: '' });
  assert.deepEqual(mapNormalizedLeadResponse({ formResponse: null }, form),
    { firstName: '', lastName: '', email: '', phone: '', city: '' });
  assert.equal(mapNormalizedLeadResponse({ formResponse: { answers: [answer(302, 'Another')] } },
    { content: { questions: [{ questionId: 302, predefinedField: 'FIRST_NAME' }] } }).firstName, 'Another');
});

test('Meritto request body matches the confirmed request shape and configurable attribution', () => {
  const body = createMerittoBody({
    name: 'Test LinkedIn Lead',
    email: 'test12345@gmail.com',
    phone: '9897223000'
  });

  assert.deepEqual(body, {
    name: 'Test LinkedIn Lead',
    email: 'test12345@gmail.com',
    country_dial_code: '+91',
    mobile: '9897223000',
    search_criteria: 'email',
    source: config.meritto.source,
    campaign: config.meritto.campaign
  });
});

test('Meritto success sends the exact mapped body and expected credential headers', async () => {
    const oldFetch = global.fetch;
    const oldSecretKey = config.meritto.secretKey;
    const oldAccessKey = config.meritto.accessKey;
    const oldApiUrl = config.meritto.apiUrl;
    config.meritto.secretKey = 'test-secret';
    config.meritto.accessKey = 'test-access';
    config.meritto.apiUrl = 'https://api.nopaperforms.io/lead/v1/createOrUpdate';
    global.fetch = async (url, options) => {
      assert.equal(String(url), 'https://api.nopaperforms.io/lead/v1/createOrUpdate');
      assert.equal(options.method, 'POST');
      assert.ok(options.headers instanceof Headers);
      assert.equal(options.headers.get('secret-key'), 'test-secret');
      assert.equal(options.headers.get('access-key'), 'test-access');
      assert.equal(options.headers.get('content-type'), 'application/json');
      assert.equal(options.headers.get('accept'), 'application/json');
      assert.deepEqual(JSON.parse(options.body), {
        name: 'Test LinkedIn Lead',
        email: 'test12345@gmail.com',
        country_dial_code: '+91',
        mobile: '9897223000',
        search_criteria: 'email',
        source: config.meritto.source,
        campaign: config.meritto.campaign
      });
      return Response.json({ status: true, data: { lead_id: 'synthetic-lead-id' } });
    };
    try {
      const result = await sendToMeritto({
        name: 'Test LinkedIn Lead',
        email: 'test12345@gmail.com',
        phone: '9897223000'
      });
      assert.deepEqual(result, { status: 200, leadId: 'synthetic-lead-id' });
    } finally {
      global.fetch = oldFetch;
      config.meritto.secretKey = oldSecretKey;
      config.meritto.accessKey = oldAccessKey;
      config.meritto.apiUrl = oldApiUrl;
    }
  });

test('Meritto header diagnostics log short fingerprints without logging credentials', async () => {
  const original = { fetch: global.fetch, info: logger.info,
    secret: config.meritto.secretKey, access: config.meritto.accessKey };
  const secret = '  synthetic-header-secret  ';
  const access = 'synthetic-header-access';
  const logs = [];
  config.meritto.secretKey = secret;
  config.meritto.accessKey = access;
  logger.info = (entry) => logs.push(entry);
  const lead = { name: 'Test Lead', email: 'lead@example.com', phone: '9876543210' };
  global.fetch = async (_url, options) => {
    assert.equal(options.headers.get('secret-key'), secret.trim());
    assert.equal(options.headers.get('access-key'), access);
    return Response.json({ status: true, data: { lead_id: 'synthetic-lead-id' } });
  };
  try {
    await sendToMeritto(lead);
    const short = (value) => crypto.createHash('sha256').update(value.trim(), 'utf8').digest('hex').slice(0, 12);
    const full = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    assert.deepEqual(logs, [{
      operation: 'meritto_request_header_diagnostics',
      headers: {
        secret: { present: true, length: secret.trim().length, fingerprint: short(secret) },
        access: { present: true, length: access.length, fingerprint: short(access) }
      }
    }]);
    const serialized = JSON.stringify(logs);
    for (const forbidden of [secret.trim(), access, lead.email, lead.phone, full(secret.trim()), full(access)]) {
      assert.equal(serialized.includes(forbidden), false);
    }
    logger.info = () => { throw new Error('logging unavailable'); };
    assert.deepEqual(await sendToMeritto(lead), { status: 200, leadId: 'synthetic-lead-id' });
  } finally {
    global.fetch = original.fetch;
    logger.info = original.info;
    config.meritto.secretKey = original.secret;
    config.meritto.accessKey = original.access;
  }
});

async function withMerittoMock(fn) {
  const original = { fetch: global.fetch, error: logger.error, info: logger.info,
    secret: config.meritto.secretKey, access: config.meritto.accessKey };
  const logs = [];
  const secret = '  synthetic-secret-value-123  ';
  const access = 'synthetic-access-value-456';
  config.meritto.secretKey = secret;
  config.meritto.accessKey = access;
  logger.error = (entry) => logs.push(entry);
  logger.info = () => {};
  const lead = { name: 'Priya Testcase', email: 'private-lead@example.com', phone: '9876543210' };
  try {
    await fn({ logs, secret, access, lead });
  } finally {
    global.fetch = original.fetch;
    logger.error = original.error;
    logger.info = original.info;
    config.meritto.secretKey = original.secret;
    config.meritto.accessKey = original.access;
  }
}

function assertNoSensitive(value, { secret, access, lead }) {
  const serialized = JSON.stringify(value);
  const full = (v) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');
  for (const forbidden of [secret, secret.trim(), access, lead.email, lead.phone, lead.name,
    full(secret), full(secret.trim()), full(access), 'Bearer synthetic-authorization-token']) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
}

test('Meritto 401 with JSON response logs safe fields, context and short credential fingerprints', async () => {
  await withMerittoMock(async (ctx) => {
    const { logs, secret, access, lead } = ctx;
    global.fetch = async () => new Response(JSON.stringify({
      status: false, code: 'E401', type: 'AUTH', message: 'Invalid secret key'
    }), { status: 401, headers: {
      'content-type': 'application/json; charset=utf-8', server: 'nginx', 'x-amzn-requestid': 'req-123'
    } });
    await assert.rejects(sendToMeritto(lead), (error) => {
      assert.equal(error.code, 'MERITTO_HTTP_401');
      assert.equal(error.retryable, false);
      assert.equal(error.ambiguous, false);
      assert.equal(error.message,
        'Meritto rejected the lead with HTTP 401 (reason: invalid_secret_key; body: json; redirected: false)');
      return true;
    });
    assert.equal(logs.length, 1);
    const short = (value) => crypto.createHash('sha256').update(value.trim(), 'utf8').digest('hex').slice(0, 12);
    assert.deepEqual(logs[0], {
      operation: 'meritto_response_diagnostics',
      httpStatus: 401,
      contentType: 'application/json; charset=utf-8',
      server: 'nginx',
      requestIds: { 'x-amzn-requestid': 'req-123' },
      url: null,
      redirected: false,
      app: { hostname: os.hostname(), pid: process.pid },
      classification: 'invalid_secret_key',
      responseBody: { kind: 'json', status: false, code: 'E401', type: 'AUTH', message: 'Invalid secret key' },
      credentials: {
        secret: { present: true, length: secret.length, trimmedLength: secret.trim().length, fingerprint: short(secret) },
        access: { present: true, length: access.length, trimmedLength: access.length, fingerprint: short(access) }
      }
    });
    assertNoSensitive(logs, ctx);
  });
});

test('Meritto 401 with plain-text response keeps a short sanitized message', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => new Response('Your IP 18.207.30.61 is not whitelisted', {
      status: 401, headers: { 'content-type': 'text/plain' } });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: ip_not_allowed; body: text; redirected: false)'
    });
    assert.deepEqual(ctx.logs[0].responseBody,
      { kind: 'text', message: 'Your IP 18.207.30.61 is not whitelisted' });
    assert.equal(ctx.logs[0].classification, 'ip_not_allowed');
  });
});

test('Meritto 401 with HTML response logs only the page title and heading', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => new Response(
      `<!DOCTYPE html><html><head><title>401 Authorization Required</title></head>` +
      `<body><h1>401 Authorization Required</h1><p>${ctx.lead.email} ${ctx.secret}</p></body></html>`,
      { status: 401, headers: { 'content-type': 'text/html' } });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: html_error_page; body: html; redirected: false)'
    });
    assert.deepEqual(ctx.logs[0].responseBody, {
      kind: 'html', title: '401 Authorization Required', heading: '401 Authorization Required'
    });
    assertNoSensitive(ctx.logs, ctx);
  });
});

test('Meritto empty and invalid JSON responses are handled safely', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => new Response(null, { status: 401 });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: empty_body; body: empty; redirected: false)'
    });
    assert.deepEqual(ctx.logs[0].responseBody, { kind: 'empty' });

    global.fetch = async () => new Response(`{"status":false,"message":"Unauthorized ${ctx.access}`,
      { status: 401, headers: { 'content-type': 'application/json' } });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: unauthorized; body: invalid_json; redirected: false)'
    });
    assert.equal(ctx.logs[1].responseBody.kind, 'invalid_json');
    assert.ok(ctx.logs[1].responseBody.snippet.length <= 200);

    global.fetch = async () => new Response('error '.repeat(1000), { status: 401 });
    await assert.rejects(sendToMeritto(ctx.lead), { code: 'MERITTO_HTTP_401' });
    assert.equal(ctx.logs[2].responseBody.kind, 'text');
    assert.equal(ctx.logs[2].responseBody.truncated, true);
    assert.equal(ctx.logs[2].responseBody.message.length, 200);

    global.fetch = async () => new Response(new ReadableStream({
      pull(controller) { controller.error(new Error('synthetic read failure')); }
    }), { status: 401 });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: http_401_unclassified; body: unavailable; redirected: false)',
      retryable: false,
      ambiguous: false
    });
    assert.deepEqual(ctx.logs[3].responseBody, { kind: 'unavailable' });

    logger.error = () => { throw new Error('logging unavailable'); };
    global.fetch = async () => Response.json({ message: 'Invalid credentials' }, { status: 401 });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: invalid_credentials; body: json; redirected: false)'
    });
    assertNoSensitive(ctx.logs, ctx);
  });
});

test('Meritto diagnostics redact credentials, contact details and tokens', async () => {
  await withMerittoMock(async (ctx) => {
    const { secret, access, lead } = ctx;
    const auth = 'Bearer synthetic-authorization-token';
    global.fetch = async () => Response.json({
      status: false,
      message: `Failure: ${secret} ${access} ${lead.email} ${lead.phone} +91 98765 43210 ${auth} ` +
        `${lead.name} other@example.org token=abc123 ${'A'.repeat(40)} ${'y'.repeat(300)}`,
      headers: { authorization: auth, 'secret-key': secret, 'access-key': access },
      email: lead.email, phone: lead.phone
    }, { status: 401 });
    await assert.rejects(sendToMeritto(lead), { code: 'MERITTO_HTTP_401' });
    const summary = ctx.logs[0].responseBody;
    assert.deepEqual(Object.keys(summary).sort(), ['kind', 'message', 'status']);
    assert.ok(summary.message.length <= 200);
    for (const marker of ['[REDACTED]', '[REDACTED_EMAIL]', '[REDACTED_NUMBER]', '[REDACTED_TOKEN]']) {
      assert.ok(summary.message.includes(marker), `missing ${marker}`);
    }
    for (const forbidden of ['other@example.org', 'abc123', '98765 43210', 'A'.repeat(40)]) {
      assert.equal(summary.message.includes(forbidden), false);
    }
    assertNoSensitive(ctx.logs, ctx);
    assert.equal(sanitizeText('denied '.repeat(50)).length, 200);
  });
});

test('Meritto diagnostics redact a short lead name without touching other words', async () => {
  await withMerittoMock(async (ctx) => {
    const lead = { ...ctx.lead, name: 'Ali' };
    global.fetch = async () => Response.json({
      status: false, message: 'Lead Ali rejected (ALI, ali): Invalid secret key; check alignment'
    }, { status: 401 });
    await assert.rejects(sendToMeritto(lead), {
      code: 'MERITTO_HTTP_401',
      message: 'Meritto rejected the lead with HTTP 401 (reason: invalid_secret_key; body: json; redirected: false)'
    });
    assert.equal(ctx.logs[0].responseBody.message,
      'Lead [REDACTED] rejected ([REDACTED], [REDACTED]): Invalid secret key; check alignment');
    assert.equal(sanitizeText('Invalid credentials for Alibaba', ['Ali']), 'Invalid credentials for Alibaba');
    assert.equal(sanitizeText('Duplicate lead: Al', ['Al']), 'Duplicate lead: [REDACTED]');
  });
});

test('Meritto 403 keeps its error code and records diagnostics', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => Response.json({ status: false, message: 'Access denied' },
      { status: 403, headers: { 'x-request-id': 'abc-403' } });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_HTTP_403',
      retryable: false,
      ambiguous: false,
      message: 'Meritto rejected the lead with HTTP 403 (reason: permission_denied; body: json; redirected: false)'
    });
    assert.equal(ctx.logs[0].httpStatus, 403);
    assert.deepEqual(ctx.logs[0].requestIds, { 'x-request-id': 'abc-403' });
  });
});

test('Meritto 500 stays an unknown outcome and records diagnostics', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => new Response('<html><title>502 Bad Gateway</title></html>',
      { status: 500, headers: { 'content-type': 'text/html' } });
    await assert.rejects(sendToMeritto(ctx.lead), {
      code: 'MERITTO_OUTCOME_UNKNOWN',
      ambiguous: true,
      message: 'Meritto returned HTTP 500; CRM outcome requires reconciliation'
    });
    assert.equal(ctx.logs[0].httpStatus, 500);
    assert.deepEqual(ctx.logs[0].responseBody, { kind: 'html', title: '502 Bad Gateway' });
  });
});

test('Meritto 200 success writes no error diagnostics', async () => {
  await withMerittoMock(async (ctx) => {
    global.fetch = async () => Response.json({ status: true, data: { lead_id: 'synthetic-lead-id' } });
    assert.deepEqual(await sendToMeritto(ctx.lead), { status: 200, leadId: 'synthetic-lead-id' });
    assert.equal(ctx.logs.length, 0);
  });
});

test('Meritto throttling, timeouts and unconfirmed responses require reconciliation', async () => {
    const oldFetch = global.fetch;
    const oldSecretKey = config.meritto.secretKey;
    const oldAccessKey = config.meritto.accessKey;
    config.meritto.secretKey = 'test-secret';
    config.meritto.accessKey = 'test-access';
    const lead = {
      name: 'Test LinkedIn Lead',
      email: 'test12345@gmail.com',
      phone: '9897223000'
    };
    try {
      global.fetch = async () => new Response('', { status: 429 });
      await assert.rejects(sendToMeritto(lead), (error) => {
        assert.equal(error.code, 'MERITTO_OUTCOME_UNKNOWN');
        assert.equal(error.ambiguous, true);
        assert.equal(error.retryable, false);
        return true;
      });
      global.fetch = async () => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        throw error;
      };
      await assert.rejects(sendToMeritto(lead), (error) => {
        assert.equal(error.code, 'MERITTO_OUTCOME_UNKNOWN');
        assert.equal(error.ambiguous, true);
        return true;
      });
      global.fetch = async () => Response.json({ status: false, message: 'Lead rejected' });
      await assert.rejects(sendToMeritto(lead), {
        code: 'MERITTO_OUTCOME_UNKNOWN', ambiguous: true
      });
    } finally {
      global.fetch = oldFetch;
      config.meritto.secretKey = oldSecretKey;
      config.meritto.accessKey = oldAccessKey;
    }
  });

test('regular worker without arguments exits disabled before connecting to the database', () => {
  const result = spawnSync(process.execPath, ['src/workers/lead.worker.js'], {
    cwd: require('node:path').resolve(__dirname, '..'),
    env: { ...process.env, ENABLE_LEAD_WORKER: '', NODE_ENV: 'development', DATABASE_HOST: 'invalid.invalid' },
    encoding: 'utf8', timeout: 5000
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /worker_disabled/);
});

test('targeted CLI works while regular worker is disabled and requires a test lead', () => {
  const source = `
    const Module = require('node:module');
    const original = Module._load;
    const config = { worker: { enabled: false }, nodeEnv: 'development', validateProductionConfig() {} };
    const pool = { async query() {}, async end() {} };
    Module._load = function(request, parent, isMain) {
      if (request === '../config/env') return config;
      if (request === '../config/database') return { pool };
      if (request === '../utils/encryption') return { assertEncryptionKey() {} };
      if (request === '../utils/logger') return { info() {}, warn() {}, fatal() {} };
      if (request === './worker.service') return {
        runWorker() { throw new Error('regular worker must not start'); },
        async claimNextJob(id) { if (id !== '42') throw new Error('wrong ID'); return { id }; },
        async processJob(job, options) {
          if (job.id !== '42' || options.requireTestLead !== true) throw new Error('test guard missing');
          process.stdout.write('targeted-ok'); return true;
        }
      };
      return original.apply(this, arguments);
    };
    process.argv = [process.execPath, 'lead.worker.js', '--test-lead-id', '42'];
    require('./src/workers/lead.worker.js');
  `;
  const result = spawnSync(process.execPath, ['-e', source], {
    cwd: require('node:path').resolve(__dirname, '..'), encoding: 'utf8', timeout: 5000
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'targeted-ok');
});

test('worker records that Meritto outcome is unknown without scheduling a blind retry', async () => {
    const oldExecute = pool.execute;
    let queryParameters;
    pool.execute = async (_query, parameters) => {
      queryParameters = parameters;
      return [{ affectedRows: 1 }, []];
    };
    try {
      await markFailure(
        { id: 17, leaseToken: 'lease-token', attempt: 1 },
        new AppError('MERITTO_OUTCOME_UNKNOWN', 'requires reconciliation', { ambiguous: true })
      );
      assert.equal(queryParameters[0], 'FAILED');
      assert.equal(queryParameters[3], 1);
      assert.match(queryParameters[4], /^MERITTO_OUTCOME_UNKNOWN:/);
    } finally {
      pool.execute = oldExecute;
    }
  });

  test('worker lease recovery does not claim jobs after a Meritto request may have started', async () => {
    const oldGetConnection = pool.getConnection;
    const statements = [];
    const connection = {
      async query() {},
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async execute(query, parameters) {
        statements.push({ query, parameters });
        if (query.includes('SELECT id, linkedin_lead_id, lead_gen_form')) {
          assert.match(query, /lead_gen_form, retry_count/);
          return [[{
            id: 21,
            linkedin_lead_id: 'urn:li:leadGenFormResponse:abc-123',
            lead_gen_form: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)',
            retry_count: 1
          }], []];
        }
        return [{ affectedRows: 1 }, []];
      }
    };
    pool.getConnection = async () => connection;
    try {
      const job = await claimNextJob();
      assert.equal(job.id, 21);
      assert.equal(job.attempt, 2);
      assert.match(statements[0].query, /meritto_request_started_at IS NOT NULL/);
      assert.match(statements[0].query, /MERITTO_OUTCOME_UNKNOWN/);
      assert.match(statements[2].query, /meritto_request_started_at IS NULL/);
      assert.match(statements[3].query, /meritto_request_started_at = NULL/);
    } finally {
      pool.getConnection = oldGetConnection;
    }
  });

test('retryable worker errors schedule a retry until the configured attempt limit', async () => {
  const oldExecute = pool.execute;
  const updates = [];
  pool.execute = async (_query, parameters) => {
    updates.push(parameters);
    return [{ affectedRows: 1 }, []];
  };
  try {
    const error = new AppError('LINKEDIN_HTTP_429', 'rate limited', { retryable: true });
    await markFailure({ id: 1, leaseToken: 'lease', attempt: 1 }, error);
    await markFailure({ id: 1, leaseToken: 'lease', attempt: config.worker.maxAttempts }, error);
    await markFailure({ id: 1, leaseToken: 'lease', attempt: config.worker.maxAttempts },
      new AppError('MERITTO_EMAIL_BUSY', 'Another worker is syncing this email'));
    assert.equal(updates[0][0], 'PENDING');
    assert.ok(updates[0][2] > 0);
    assert.equal(updates[1][0], 'FAILED');
    assert.equal(updates[2][0], 'PENDING');
    assert.equal(updates[2][5], 1);
  } finally {
    pool.execute = oldExecute;
  }
});

test('CRM success followed by database failure requires reconciliation', async () => {
  const oldExecute = pool.execute;
  const oldGetConnection = pool.getConnection;
  const oldFetch = global.fetch;
  const previous = {
    key: config.linkedin.tokenEncryptionKey,
    version: config.linkedin.apiVersion,
    secret: config.meritto.secretKey,
    access: config.meritto.accessKey
  };
  config.linkedin.tokenEncryptionKey = crypto.randomBytes(32).toString('base64');
  config.linkedin.apiVersion = '202611';
  config.meritto.secretKey = 'test-secret';
  config.meritto.accessKey = 'test-access';
  const token = encrypt('test-token');
  let failureParameters;
  pool.getConnection = async () => ({
    async execute(query) {
      if (query.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
      if (query.includes('RELEASE_LOCK')) return [[{ released: 1 }], []];
      return [{ affectedRows: 1 }, []];
    },
    release() {}
  });
  pool.execute = async (query, parameters) => {
    if (query.includes('FROM linkedin_oauth_tokens')) return [[{
      encrypted_access_token: token,
      access_token_expires_at: new Date(Date.now() + 3600000)
    }], []];
    if (query.includes("SET status = 'SUCCESS'")) throw new Error('database unavailable');
    if (query.includes('SET status = ?')) failureParameters = parameters;
    return [{ affectedRows: 1 }, []];
  };
  global.fetch = async (url) => {
    if (String(url).includes('leadFormResponses')) return new Response(JSON.stringify({
      formResponse: { answers: [
        { questionId: 1, answerDetails: { textQuestionAnswer: { answer: 'Test' } } },
        { questionId: 2, answerDetails: { textQuestionAnswer: { answer: 'test@example.com' } } },
        { questionId: 3, answerDetails: { textQuestionAnswer: { answer: '9897223000' } } }
      ] }
    }));
    if (String(url).includes('leadForms')) return new Response(JSON.stringify({
      versionId: 1,
      content: { questions: [
        { questionId: 1, predefinedField: 'FIRST_NAME' },
        { questionId: 2, predefinedField: 'EMAIL' },
        { questionId: 3, predefinedField: 'PHONE_NUMBER' }
      ] }
    }));
    return Response.json({ status: true, data: { lead_id: 'synthetic-lead-id' } });
  };
  try {
    await processJob({ id: 17, leaseToken: 'lease', attempt: 1,
      leadUrn: 'urn:li:leadGenFormResponse:abc-123',
      formUrn: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)' });
    assert.equal(failureParameters[0], 'FAILED');
    assert.equal(failureParameters[3], 1);
    assert.match(failureParameters[4], /^MERITTO_OUTCOME_UNKNOWN:/);
  } finally {
    pool.execute = oldExecute;
    pool.getConnection = oldGetConnection;
    global.fetch = oldFetch;
    config.linkedin.tokenEncryptionKey = previous.key;
    config.linkedin.apiVersion = previous.version;
    config.meritto.secretKey = previous.secret;
    config.meritto.accessKey = previous.access;
  }
});

test('LinkedIn response fetching calls documented API paths and maps lead attributes', async () => {
    const oldFetch = global.fetch;
    const oldExecute = pool.execute;
    const oldKey = config.linkedin.tokenEncryptionKey;
    const oldVersion = config.linkedin.apiVersion;
    config.linkedin.tokenEncryptionKey = crypto.randomBytes(32).toString('base64');
    config.linkedin.apiVersion = '202611';
    const encryptedToken = encrypt('test-access-token');
    pool.execute = async () => [[{
      encrypted_access_token: encryptedToken,
      access_token_expires_at: new Date(Date.now() + 3600000)
    }], []];
    const requested = [];
    global.fetch = async (url, options) => {
      requested.push(String(url));
      assert.equal(options.headers.authorization, 'Bearer test-access-token');
      if (String(url).includes('/leadFormResponses/')) {
        return new Response(JSON.stringify({
          formResponse: {
            answers: [
              { questionId: 1, answerDetails: { textQuestionAnswer: { answer: 'Sam' } } },
              { questionId: 2, answerDetails: { textQuestionAnswer: { answer: 'Lead' } } },
              { questionId: 3, answerDetails: { textQuestionAnswer: { answer: 'sam@example.com' } } },
              { questionId: 4, answerDetails: { textQuestionAnswer: { answer: '9897223000' } } }
            ]
          }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        versionId: 1,
        content: {
          questions: [
            { questionId: 1, predefinedField: 'FIRST_NAME' },
            { questionId: 2, predefinedField: 'LAST_NAME' },
            { questionId: 3, predefinedField: 'EMAIL' },
            { questionId: 4, predefinedField: 'PHONE_NUMBER' }
          ]
        }
      }), { status: 200 });
    };
    try {
      const result = await fetchLead(
        'urn:li:leadGenFormResponse:abc-123',
        'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:3162,1)'
      );
      assert.deepEqual(result, {
        name: 'Sam Lead',
        email: 'sam@example.com',
        phone: '9897223000'
      });
      assert.deepEqual(requested.sort(), [
        'https://api.linkedin.com/rest/leadFormResponses/abc-123',
        'https://api.linkedin.com/rest/leadForms/3162'
      ]);
    } finally {
      global.fetch = oldFetch;
      pool.execute = oldExecute;
      config.linkedin.tokenEncryptionKey = oldKey;
      config.linkedin.apiVersion = oldVersion;
    }
  });

test('normalized retrieval caches by form and version and rejects a mismatched version', async () => {
  const oldFetch = global.fetch;
  const oldExecute = pool.execute;
  const oldKey = config.linkedin.tokenEncryptionKey;
  const oldVersion = config.linkedin.apiVersion;
  config.linkedin.tokenEncryptionKey = crypto.randomBytes(32).toString('base64');
  config.linkedin.apiVersion = '202611';
  const encryptedToken = encrypt(crypto.randomUUID());
  pool.execute = async () => [[{ encrypted_access_token: encryptedToken,
    access_token_expires_at: new Date(Date.now() + 3600000) }], []];
  let formRequests = 0;
  let version = 1;
  global.fetch = async (url) => {
    if (String(url).includes('/leadFormResponses/')) {
      return Response.json({ formResponse: { answers: [
        { questionId: 200, answerDetails: { textQuestionAnswer: { answer: 'Delhi' } } }
      ] } });
    }
    formRequests += 1;
    return Response.json({ versionId: version, content: { questions: [
      { questionId: 200, predefinedField: 'CITY' }
    ] } });
  };
  const leadUrn = 'urn:li:leadGenFormResponse:cache-test';
  const form = (v) => `urn:li:versionedLeadGenForm:(urn:li:leadGenForm:7389,${v})`;
  try {
    const results = await Promise.all([fetchNormalizedLead(leadUrn, form(1)), fetchNormalizedLead(leadUrn, form(1))]);
    assert.equal(results[0].city, 'Delhi');
    assert.equal(results[1].city, 'Delhi');
    assert.equal(formRequests, 1);
    await assert.rejects(fetchNormalizedLead(leadUrn, form(2)), { code: 'LINKEDIN_FORM_VERSION_MISMATCH' });
    assert.equal(formRequests, 2);
    version = 2;
    assert.equal((await fetchNormalizedLead(leadUrn, form(2))).city, 'Delhi');
    assert.equal(formRequests, 3);
    await assert.rejects(fetchNormalizedLead(leadUrn, 'urn:li:leadGenForm:7389'), { code: 'LINKEDIN_FORM_REFERENCE_INVALID' });
  } finally {
    global.fetch = oldFetch;
    pool.execute = oldExecute;
    config.linkedin.tokenEncryptionKey = oldKey;
    config.linkedin.apiVersion = oldVersion;
  }
});

test('internal test endpoint authenticates, limits requests, and processes only a verified test lead', async () => {
  const app = require('../src/app');
  const original = { fetch: global.fetch, execute: pool.execute, getConnection: pool.getConnection,
    internal: config.internalTestSecret, key: config.linkedin.tokenEncryptionKey,
    version: config.linkedin.apiVersion, secret: config.meritto.secretKey, access: config.meritto.accessKey };
  config.internalTestSecret = '0123456789abcdef'.repeat(4);
  config.linkedin.tokenEncryptionKey = crypto.randomBytes(32).toString('base64');
  config.linkedin.apiVersion = '202611';
  config.meritto.secretKey = 'mock-secret';
  config.meritto.accessKey = 'mock-access';
  const encryptedToken = encrypt(crypto.randomUUID());
  let testLead = false;
  let testLeadSequence = [];
  let status = 'PENDING';
  let claims = 0;
  let claimed = false;
  let crmCalls = 0;
  let lastLookup;
  const leadUrn = 'urn:li:leadGenFormResponse:internal-test';
  const formUrn = 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:88888,1)';
  pool.execute = async (query, params) => {
    if (query.startsWith('SELECT status, linkedin_lead_id')) {
      lastLookup = params[0];
      if (params[0] === Number.MAX_SAFE_INTEGER) return [[], []];
      return [[{ status, linkedin_lead_id: leadUrn, lead_gen_form: formUrn }], []];
    }
    if (query.includes('FROM linkedin_oauth_tokens')) return [[{ encrypted_access_token: encryptedToken,
      access_token_expires_at: new Date(Date.now() + 3600000) }], []];
    return [{ affectedRows: 1 }, []];
  };
  pool.getConnection = async () => ({
    async query() {}, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, destroy() {},
    async execute(query, params) {
      if (query.includes('SELECT id, linkedin_lead_id')) {
        assert.equal(params[1], 42);
        claims += 1;
        if (claimed) return [[], []];
        claimed = true;
        return [[{ id: 42, linkedin_lead_id: leadUrn, lead_gen_form: formUrn, retry_count: 0 }], []];
      }
      if (query.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
      if (query.includes('RELEASE_LOCK')) return [[{ released: 1 }], []];
      return [{ affectedRows: 1 }, []];
    }
  });
  global.fetch = async (url) => {
    if (String(url).includes('/leadFormResponses/')) return Response.json({ testLead: testLeadSequence.length ? testLeadSequence.shift() : testLead, formResponse: { answers: [
      { questionId: 1, answerDetails: { textQuestionAnswer: { answer: 'Example' } } },
      { questionId: 2, answerDetails: { textQuestionAnswer: { answer: 'test@example.com' } } },
      { questionId: 3, answerDetails: { textQuestionAnswer: { answer: '9897223000' } } }
    ] } });
    if (String(url).includes('/leadForms/')) return Response.json({ versionId: 1, content: { questions: [
      { questionId: 1, predefinedField: 'FIRST_NAME' }, { questionId: 2, predefinedField: 'EMAIL' },
      { questionId: 3, predefinedField: 'PHONE_NUMBER' }
    ] } });
    crmCalls += 1;
    return Response.json({ status: true, data: { lead_id: 'mock-lead-id' } });
  };
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const post = (body, secret = config.internalTestSecret) => original.fetch(
    `http://127.0.0.1:${server.address().port}/internal/test/process-lead`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-test-secret': secret }, body: JSON.stringify(body) }
  );
  const postRaw = (raw) => original.fetch(`http://127.0.0.1:${server.address().port}/internal/test/process-lead`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-test-secret': config.internalTestSecret }, body: raw });
  try {
    config.internalTestSecret = '';
    assert.equal((await post({ queueId: '42' }, 'wrong')).status, 503);
    config.internalTestSecret = 'a'.repeat(64);
    assert.equal((await post({ queueId: '42' }, 'wrong')).status, 503);
    config.internalTestSecret = '0123456789abcdef'.repeat(4);
    for (let i = 0; i < 10; i += 1) assert.equal((await post({ queueId: '42' }, 'wrong')).status, 401);
    assert.equal((await post({ queueId: '42' }, 'wrong')).status, 429);
    assert.equal((await postRaw('{')).status, 400);
    for (const id of ['-1', '1.0', 42, '9007199254740992']) {
      assert.equal((await post({ queueId: id })).status, 400);
    }
    assert.equal((await post({ queueId: '9007199254740991' })).status, 409);
    assert.equal(lastLookup, Number.MAX_SAFE_INTEGER);
    status = 'IGNORED';
    assert.equal((await post({ queueId: '42' })).status, 409);
    status = 'PENDING';
    const nonTest = await post({ queueId: '42' });
    assert.equal(nonTest.status, 409);
    assert.deepEqual(await nonTest.json(), { error: 'not_test_lead' });
    assert.equal(claims, 0);
    assert.equal(crmCalls, 0);
    testLeadSequence = [true, false];
    assert.equal((await post({ queueId: '42' })).status, 502);
    assert.equal(claims, 1);
    assert.equal(crmCalls, 0);
    claimed = false;
    testLead = true;
    const concurrent = await Promise.all([post({ queueId: '42' }), post({ queueId: '42' })]);
    assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
    assert.equal(claims, 3);
    assert.equal(crmCalls, 1);
    for (let i = 0; i < 9; i += 1) assert.equal((await post({ queueId: '0' })).status, 400);
    assert.equal((await post({ queueId: '42' })).status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    global.fetch = original.fetch; pool.execute = original.execute; pool.getConnection = original.getConnection;
    config.internalTestSecret = original.internal; config.linkedin.tokenEncryptionKey = original.key;
    config.linkedin.apiVersion = original.version; config.meritto.secretKey = original.secret; config.meritto.accessKey = original.access;
  }
});

test('targeted claim selects only the requested pending row and performs no queue-wide recovery', async () => {
  const oldGetConnection = pool.getConnection;
  const statements = [];
  const connection = {
    async query() {}, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async execute(query, params) {
      statements.push({ query, params });
      if (query.includes('SELECT id, linkedin_lead_id')) return [[], []];
      throw new Error('unexpected queue mutation');
    }
  };
  pool.getConnection = async () => connection;
  try {
    assert.equal(await claimNextJob('123'), null);
    assert.equal(statements.length, 1);
    assert.match(statements[0].query, /AND id = \? AND status = 'PENDING'/);
    assert.equal(statements[0].params[1], '123');
    assert.doesNotMatch(statements[0].query, /SKIP LOCKED/);
  } finally { pool.getConnection = oldGetConnection; }
});

test('test lead processing sends normalized fields and records success only after CRM confirmation', async () => {
  const previous = { fetch: global.fetch, execute: pool.execute, getConnection: pool.getConnection,
    key: config.linkedin.tokenEncryptionKey, version: config.linkedin.apiVersion,
    secret: config.meritto.secretKey, access: config.meritto.accessKey };
  config.linkedin.tokenEncryptionKey = crypto.randomBytes(32).toString('base64');
  config.linkedin.apiVersion = '202611';
  config.meritto.secretKey = 'mock-secret';
  config.meritto.accessKey = 'mock-access';
  const encryptedToken = encrypt(crypto.randomUUID());
  let confirmed = false;
  let crmCalls = 0;
  let testLead = true;
  let status;
  pool.execute = async (query, params) => {
    if (query.includes('FROM linkedin_oauth_tokens')) return [[{ encrypted_access_token: encryptedToken,
      access_token_expires_at: new Date(Date.now() + 3600000) }], []];
    if (query.includes("SET status = 'SUCCESS'")) { assert.equal(confirmed, true); status = 'SUCCESS'; }
    if (query.includes('SET status = ?')) status = params[0];
    return [{ affectedRows: 1 }, []];
  };
  pool.getConnection = async () => ({
    async execute(query) {
      if (query.includes('GET_LOCK')) return [[{ acquired: 1 }], []];
      if (query.includes('RELEASE_LOCK')) return [[{ released: 1 }], []];
      return [{ affectedRows: 1 }, []];
    }, release() {}, destroy() {}
  });
  global.fetch = async (url, options) => {
    if (String(url).includes('/leadFormResponses/')) return Response.json({ testLead, formResponse: { answers: [
      { questionId: 1, answerDetails: { textQuestionAnswer: { answer: 'Test' } } },
      { questionId: 2, answerDetails: { textQuestionAnswer: { answer: 'User' } } },
      { questionId: 3, answerDetails: { textQuestionAnswer: { answer: 'test@example.com' } } },
      { questionId: 4, answerDetails: { textQuestionAnswer: { answer: '9897223000' } } },
      { questionId: 5, answerDetails: { textQuestionAnswer: { answer: 'Delhi' } } }
    ] } });
    if (String(url).includes('/leadForms/')) return Response.json({ versionId: 1, content: { questions: [
      { questionId: 1, predefinedField: 'FIRST_NAME' }, { questionId: 2, predefinedField: 'LAST_NAME' },
      { questionId: 3, predefinedField: 'EMAIL' }, { questionId: 4, predefinedField: 'PHONE_NUMBER' },
      { questionId: 5, predefinedField: 'CITY' }
    ] } });
    crmCalls += 1;
    assert.deepEqual(JSON.parse(options.body), { name: 'Test User', email: 'test@example.com',
      country_dial_code: '+91', mobile: '9897223000', search_criteria: 'email',
      source: config.meritto.source, campaign: config.meritto.campaign, city: 'Delhi' });
    confirmed = true;
    return Response.json({ status: true, data: { lead_id: 'mock-lead-id' } });
  };
  const job = { id: 42, leaseToken: 'test-lease', attempt: 1,
    leadUrn: 'urn:li:leadGenFormResponse:test-one',
    formUrn: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:9898,1)' };
  try {
    assert.equal(await processJob(job, { requireTestLead: true }), true);
    assert.equal(status, 'SUCCESS');
    assert.equal(crmCalls, 1);
    testLead = false;
    status = undefined;
    assert.equal(await processJob(job, { requireTestLead: true }), false);
    assert.equal(status, 'FAILED');
    assert.equal(crmCalls, 1);
  } finally {
    global.fetch = previous.fetch; pool.execute = previous.execute; pool.getConnection = previous.getConnection;
    config.linkedin.tokenEncryptionKey = previous.key; config.linkedin.apiVersion = previous.version;
    config.meritto.secretKey = previous.secret; config.meritto.accessKey = previous.access;
  }
});

test('Meritto mapping rejects international numbers for a different configured country', () => {
  assert.throws(() => normalizePhone('+14155552671', '+91'), {
    code: 'LEAD_PHONE_COUNTRY_MISMATCH'
  });
  assert.throws(() => createMerittoBody({
    name: 'Test',
    email: 'invalid',
    phone: '9897223000'
  }), { code: 'LEAD_EMAIL_INVALID' });
});

test('worker retry delay uses bounded exponential backoff with jitter', () => {
  assert.ok(retryDelayMs(1) >= 500 && retryDelayMs(1) <= 1000);
  assert.ok(retryDelayMs(20) <= 15 * 60 * 1000);
});
