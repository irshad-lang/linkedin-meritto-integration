// Explicit local load test. External API calls are replaced with synthetic responses.
process.env.LOG_LEVEL = 'silent'
const crypto = require('node:crypto')
const http = require('node:http')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const config = require('../src/config/env')
const { pool } = require('../src/config/database')
const app = require('../src/app')
const { claimNextJob, processJob } = require('../src/workers/worker.service')

async function main () {
  if (
    config.nodeEnv !== 'development' ||
    !['localhost', '127.0.0.1', '::1'].includes(config.database.host)
  ) {
    throw new Error(
      'Load test requires NODE_ENV=development and a local MySQL server'
    )
  }
  const table = `reliability_test_${crypto.randomBytes(8).toString('hex')}`
  const bounded = process.argv.includes('--bounded')
  const spread = process.argv.includes('--spread')
  const originalExecute = pool.execute.bind(pool)
  const originalGetConnection = pool.getConnection.bind(pool)
  const originalFetch = global.fetch
  const server = http.createServer(app)
  let created = false
  let sentToMockMeritto = 0
  const sharedEmailBatch = crypto.randomBytes(8).toString('hex')
  const sharedEmail = `${sharedEmailBatch}@example.com`
  const sharedCrmLeadIds = []
  let sharedCrmLeadId
  const rewrite = sql => sql.replace(/\blinkedin_leads\b/g, table)
  try {
    await pool.query(`CREATE TABLE \`${table}\` LIKE linkedin_leads`)
    created = true
    config.linkedin.clientSecret = 'local-synthetic-secret'
    config.meritto.secretKey = 'synthetic'
    config.meritto.accessKey = 'synthetic'
    config.linkedin.apiVersion = '202611'
    const { encrypt } = require('../src/utils/encryption')
    config.linkedin.tokenEncryptionKey = crypto
      .randomBytes(32)
      .toString('base64')
    const token = encrypt('synthetic-token')
    pool.execute = async (sql, params) => {
      if (sql.includes('FROM linkedin_oauth_tokens'))
        return [
          [
            {
              encrypted_access_token: token,
              access_token_expires_at: new Date(Date.now() + 3600000)
            }
          ],
          []
        ]
      if (sql.includes('integration_metrics')) return [{ affectedRows: 1 }, []]
      return originalExecute(rewrite(sql), params)
    }
    pool.getConnection = async () => {
      const connection = await originalGetConnection()
      return {
        beginTransaction: () => connection.beginTransaction(),
        commit: () => connection.commit(),
        rollback: () => connection.rollback(),
        release: () => connection.release(),
        destroy: () => connection.destroy(),
        query: (sql, params) => connection.query(rewrite(sql), params),
        execute: (sql, params) => connection.execute(rewrite(sql), params)
      }
    }
    global.fetch = async (url, options) => {
      const target = String(url)
      if (
        target.startsWith('https://api.linkedin.com/rest/leadFormResponses/')
      ) {
        const leadRef = target.split('/').pop()
        const email = leadRef.startsWith(sharedEmailBatch)
          ? leadRef.endsWith('-0')
            ? sharedEmail
            : ` ${sharedEmail.toUpperCase()} `
          : `${leadRef}@example.com`
        return new Response(
          JSON.stringify({
            formResponse: {
              answers: [
                {
                  questionId: 1,
                  answerDetails: {
                    textQuestionAnswer: { answer: 'Synthetic Test' }
                  }
                },
                {
                  questionId: 2,
                  answerDetails: { textQuestionAnswer: { answer: email } }
                },
                {
                  questionId: 3,
                  answerDetails: {
                    textQuestionAnswer: { answer: '9897223000' }
                  }
                }
              ]
            }
          })
        )
      }
      if (target.startsWith('https://api.linkedin.com/rest/leadForms/')) {
        return new Response(
          JSON.stringify({
            content: {
              questions: [
                { questionId: 1, predefinedField: 'FIRST_NAME' },
                { questionId: 2, predefinedField: 'EMAIL' },
                { questionId: 3, predefinedField: 'PHONE_NUMBER' }
              ]
            }
          })
        )
      }
      if (target === config.meritto.apiUrl) {
        sentToMockMeritto += 1
        const body = JSON.parse(options.body)
        assert.equal(body.search_criteria, 'email')
        let leadId = crypto.randomBytes(16).toString('hex')
        if (body.email === sharedEmail) {
          // Model a CRM that checks for an existing lead before writing.
          // If the requests overlap, both can observe a missing record.
          leadId = sharedCrmLeadId || leadId
          await delay(100)
          sharedCrmLeadId = leadId
          sharedCrmLeadIds.push(leadId)
        }
        return Response.json({ status: true, data: { lead_id: leadId } })
      }
      throw new Error('Unexpected outbound request blocked')
    }
    await new Promise((resolve, reject) =>
      server
        .listen(
          { port: 0, host: '127.0.0.1', backlog: config.listenBacklog },
          resolve
        )
        .once('error', reject)
    )
    const port = server.address().port

    let connectionErrors = {}
    function send (item) {
      const raw = Buffer.from(JSON.stringify(item))
      const signature = crypto
        .createHmac('sha256', config.linkedin.clientSecret)
        .update(Buffer.concat([Buffer.from('hmacsha256='), raw]))
        .digest('hex')
      return new Promise(resolve => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/webhooks/linkedin',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': raw.length,
              'x-li-signature': signature
            }
          },
          res => {
            res.resume()
            res.on('end', () => resolve(res.statusCode))
          }
        )
        req.on('error', error => {
          const code = error.code || 'UNKNOWN'
          connectionErrors[code] = (connectionErrors[code] || 0) + 1
          resolve(0)
        })
        req.setTimeout(30000, () => req.destroy())
        req.end(raw)
      })
    }

    function buildNotifications (batch, size) {
      return Array.from({ length: size }, (_, i) => ({
        type: 'LEAD_ACTION',
        leadGenFormResponse: `urn:li:leadGenFormResponse:${batch}-${i}`,
        leadGenForm: 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:1,1)',
        leadType: 'SPONSORED',
        leadAction: 'CREATED',
        occurredAt: Date.now()
      }))
    }

    const sharedEmailJobs = buildNotifications(sharedEmailBatch, 2)
    assert.deepEqual(await Promise.all(sharedEmailJobs.map(send)), [202, 202])
    const first = await claimNextJob()
    const second = await claimNextJob()
    await Promise.all([processJob(first), processJob(second)])
    const [sharedRows] = await pool.query(`SELECT status FROM \`${table}\``)
    assert.deepEqual(
      sharedRows.map(({ status }) => status),
      ['SUCCESS', 'SUCCESS']
    )
    assert.equal(
      sharedCrmLeadIds.length,
      2,
      'both events must reach the simulated CRM'
    )
    assert.equal(
      new Set(sharedCrmLeadIds).size,
      1,
      'same email created a second CRM record'
    )
    console.log(
      JSON.stringify({ scenario: 'same_email', events: 2, crmLeadIds: 1 })
    )

    let initialFailureCount = 0
    const scenarios = spread
      ? [
          { size: 1000, label: 'simulated_day', period: 24 * 60 * 60 * 1000 },
          {
            size: 1000,
            label: 'simulated_30_days',
            period: 30 * 24 * 60 * 60 * 1000
          }
        ]
      : [10, 100, 500, 1000].map(size => ({ size }))
    for (const scenario of scenarios) {
      const { size } = scenario
      connectionErrors = {}
      const batch = crypto.randomBytes(5).toString('hex')
      const items = buildNotifications(batch, size)
      if (spread) {
        const beginning = Date.now() - scenario.period
        items.forEach((item, index) => {
          item.occurredAt = Math.floor(
            beginning + (scenario.period * index) / size
          )
        })
      }
      const started = Date.now()
      const statuses = []
      if (spread) {
        // Compress a day or month into sequential groups; this is not a
        // real-duration soak test and does not exercise actual waiting time.
        for (let i = 0; i < items.length; i += 10) {
          statuses.push(
            ...(await Promise.all(items.slice(i, i + 10).map(send)))
          )
        }
      } else if (bounded) {
        // A fixed connection window models a sender that queues locally.
        for (let i = 0; i < items.length; i += 100) {
          statuses.push(
            ...(await Promise.all(items.slice(i, i + 100).map(send)))
          )
        }
      } else {
        statuses.push(...(await Promise.all(items.map(send))))
      }
      const initialAccepted = statuses.filter(status => status === 202).length
      const failureCounts = {}
      statuses
        .filter(status => status !== 202)
        .forEach(status => {
          failureCounts[status] = (failureCounts[status] || 0) + 1
        })
      const failed = items.filter((_, i) => statuses[i] !== 202)
      initialFailureCount += failed.length
      let retryAccepted = 0
      for (let i = 0; i < failed.length; i += 25) {
        const retryStatuses = await Promise.all(
          failed.slice(i, i + 25).map(send)
        )
        retryAccepted += retryStatuses.filter(status => status === 202).length
      }
      const [before] = await pool.query(
        `SELECT status, COUNT(*) AS n FROM \`${table}\` WHERE linkedin_lead_id LIKE ? GROUP BY status`,
        [`%${batch}-%`]
      )
      const stored = before.reduce((sum, row) => sum + Number(row.n), 0)
      const priorMockCalls = sentToMockMeritto
      let errors = 0
      const workerErrorCodes = {}
      await Promise.all(
        Array.from({ length: config.worker.concurrency }, async () => {
          for (;;) {
            const job = await claimNextJob()
            if (!job) break
            try {
              await processJob(job)
            } catch (error) {
              errors += 1
              const code = error.code || error.message || 'UNKNOWN'
              workerErrorCodes[code] = (workerErrorCodes[code] || 0) + 1
            }
          }
        })
      )
      const [after] = await pool.query(
        `SELECT status, COUNT(*) AS n FROM \`${table}\` WHERE linkedin_lead_id LIKE ? GROUP BY status`,
        [`%${batch}-%`]
      )
      const states = Object.fromEntries(
        after.map(row => [row.status, Number(row.n)])
      )
      const [problemRows] = await pool.query(
        `SELECT status, last_error FROM \`${table}\` WHERE linkedin_lead_id LIKE ? AND status <> 'SUCCESS'`,
        [`%${batch}-%`]
      )
      const duplicateResponses = await Promise.all(
        Array.from({ length: 64 }, () => send(items[0]))
      )
      const [duplicateRows] = await pool.execute(
        `SELECT COUNT(*) AS n FROM \`${table}\` WHERE linkedin_lead_id = ?`,
        [items[0].leadGenFormResponse]
      )
      const result = {
        leads: size,
        mode: spread
          ? scenario.label
          : bounded
          ? '100_connection_window'
          : 'simultaneous',
        initialAccepted,
        initialFailures: failureCounts,
        connectionErrors,
        retryAccepted,
        stored,
        states,
        simulatedMerittoCalls: sentToMockMeritto - priorMockCalls,
        duplicatesAccepted: duplicateResponses.filter(status => status === 202)
          .length,
        duplicateEventRows: Number(duplicateRows[0].n),
        workerErrors: errors,
        workerErrorCodes,
        problemRows,
        elapsedMs: Date.now() - started
      }
      console.log(JSON.stringify(result))
      assert.equal(stored, size, 'not all synthetic notifications were stored')
      assert.equal(states.SUCCESS, size, 'not all stored leads completed')
      assert.equal(
        result.simulatedMerittoCalls,
        size,
        'unexpected simulated CRM call count'
      )
      assert.equal(
        result.duplicatesAccepted,
        64,
        'duplicate notifications were not acknowledged'
      )
      assert.equal(
        result.duplicateEventRows,
        1,
        'duplicate notification created another job'
      )
    }
    assert.equal(initialFailureCount, 0, 'initial burst had failed requests')
  } finally {
    global.fetch = originalFetch
    if (server.listening) await new Promise(resolve => server.close(resolve))
    if (created) await pool.query(`DROP TABLE \`${table}\``)
    await pool.end()
  }
}

main().catch(error => {
  console.error(error.stack || error)
  process.exitCode = 1
})
