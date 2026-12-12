const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
  leadFormIdFromUrn,
  leadResponseIdFromUrn,
  mapLeadResponse
} = require('../src/services/linkedin.service');
const {
  createMerittoBody,
  normalizePhone,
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
    assert.equal(params[5], 'IGNORED');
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
      assert.equal(params[5], 'IGNORED');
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
    config.meritto.secretKey = 'test-secret';
    config.meritto.accessKey = 'test-access';
    global.fetch = async (url, options) => {
      assert.equal(String(url), config.meritto.apiUrl);
      assert.equal(options.headers['secret-key'], 'test-secret');
      assert.equal(options.headers['access-key'], 'test-access');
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
    }
  });

test('Meritto throttling is retryable; timeouts and unconfirmed responses are ambiguous', async () => {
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
        assert.equal(error.code, 'MERITTO_HTTP_429');
        assert.equal(error.retryable, true);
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
