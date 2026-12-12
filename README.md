# LinkedIn Lead Gen to Meritto

Local Node.js + Express + MySQL integration. The API process stores verified LinkedIn lead notifications in MySQL; a separate worker fetches the lead response from LinkedIn and sends a mapped request to Meritto.

The app is not deployed or claimed production-ready until real LinkedIn and Meritto credentials, account permissions, CRM field behavior, and HTTPS webhook validation are verified. Production deployment is intentionally out of scope.

## Requirements

- Node.js 20 or newer
- MySQL 8.0 or TiDB with transactions and `SELECT ... FOR UPDATE`
- LinkedIn app with the approved Lead Sync API product/permission
- Meritto API credentials for a test account

LinkedIn Lead Sync is separate from Advertising API access. The current documented permission is `r_marketing_leadgen_automation`; it must be approved and available to the app/member. This implementation does not request additional scopes. Lead Sync access, webhook subscriptions, roles, and API version must be confirmed in LinkedIn's developer portal.

In `NODE_ENV=production`, the app fails fast if required secrets/URLs are missing, the LinkedIn callback URL does not match the app base URL, HTTPS is not configured, or the encryption key is malformed. These guards prevent a process from appearing healthy while its core integration is misconfigured; they do not replace production deployment/security validation.

The MySQL client supports TLS with `DATABASE_SSL=true` and an optional trusted CA file via `DATABASE_SSL_CA_PATH`. For local non-TLS development, it can instead pin a trusted server RSA public key with `DATABASE_SERVER_PUBLIC_KEY_PATH`. Public-key retrieval is intentionally not enabled automatically. Production startup requires MySQL TLS.

## Local setup

1. Create a local MySQL database and tables:

   ```powershell
   Get-Content .\database\schema.sql | mysql -u root -p
   ```

2. Create `.env` from `.env.example`, then fill database and approved API credentials. Generate an AES-256 key:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

   Put the output in `LINKEDIN_ACCESS_TOKEN_ENCRYPTION_KEY`. Never commit `.env`.

3. Install packages and run the automated tests:

   ```powershell
   npm install
   npm test
   ```

4. Start the API:

   ```powershell
   npm start
   ```

5. Open `http://localhost:3000/auth/linkedin` to authorize the app. The redirect URI must exactly match the URI registered in LinkedIn. Token expiration is stored; expired tokens require a new authorization because no refresh flow is assumed.

The regular worker is disabled by default (`ENABLE_LEAD_WORKER=false`). Only after reviewing the entire eligible queue, set `ENABLE_LEAD_WORKER=true` in the worker's environment and run `npm run worker` to process it. The single-test-lead command below works with the regular worker disabled.

## Endpoints

- `GET /health` — process liveness.
- `GET /health/db` — database, queue counts, worker heartbeat, and last successful Meritto operation.
- `GET /auth/linkedin` — OAuth authorization-code flow with single-use, expiring state.
- `GET /auth/linkedin/callback` — exchanges the code and stores an AES-256-GCM encrypted token.
- `GET /webhooks/linkedin?challengeCode=...` — LinkedIn webhook challenge response.
- `POST /webhooks/linkedin` — validates `X-LI-Signature` against the exact raw body and durably stores/deduplicates notifications before responding.
- `POST /admin/leads/:id/retry` — manually retries a failed job with `x-admin-api-key`. Meritto outcomes marked ambiguous are blocked from automatic/manual requeue until reconciled.

New `CREATED` notifications are stored as `PENDING`; `DELETED` notifications remain `IGNORED`. Existing `IGNORED` records are not automatically replayed. A running worker can process any eligible pending lead, including older records. Keep regular workers stopped while testing.

## Meritto mapping

The POST request body is built dynamically from LinkedIn form answers and matches the confirmed shape:

```json
{
  "name": "Test LinkedIn Lead",
  "email": "test12345@gmail.com",
  "country_dial_code": "+91",
  "mobile": "9897223000",
  "city": "Delhi",
  "search_criteria": "email",
  "source": "LinkedIn",
  "campaign": "LinkedIn Test Campaign"
}
```

The sample values above are for documentation/tests only. The worker never uses them as production lead data. `source` and `campaign` are configurable through `MERITTO_SOURCE` and `MERITTO_CAMPAIGN`. The default dial code is configurable; international numbers not matching it are rejected rather than silently misattributed.

For an isolated test, after stopping all regular workers and confirming the selected queue ID is a `PENDING` LinkedIn test lead, run `node src/workers/lead.worker.js --test-lead-id <queue-id>`. This claims only that eligible record and checks LinkedIn's `testLead` flag before contacting Meritto. It does not select `IGNORED` records or retry other queue entries. Confirm the `city` field is available in the account's Meritto lead metadata before a live test.

For temporary testing where a shell is unavailable, configure `INTERNAL_TEST_SECRET` as 64 lowercase hexadecimal characters generated from 32 cryptographically random bytes. The endpoint rejects obvious low-diversity values, but this check does not establish randomness. Keep `ENABLE_LEAD_WORKER=false`. Send `POST /internal/test/process-lead` over HTTPS with the secret in `X-Internal-Test-Secret` and JSON `{ "queueId": "123" }` using the approved test lead's actual queue ID as a decimal string no larger than `9007199254740991`. The endpoint checks the lead before claiming it and checks again before Meritto; success means Meritto confirmed the lead. It separately limits authenticated requests (20/minute per process) and failed authentication (10/minute per observed socket address). It does not trust forwarded IP headers: on Render, socket addresses can represent shared proxies rather than individual clients. Limits are in memory, reset on restart, and are not shared across instances. Remove the secret from the deployed environment after testing to disable the endpoint. Do not automatically retry a failed or timed-out request; check the queue state and reconcile any `MERITTO_OUTCOME_UNKNOWN` before deciding what to do.

To verify concurrent claims without Render Shell, run the test locally with the Render-connected TiDB settings supplied privately in your environment or ignored `.env`, at least two pool connections, and permission to create and drop an isolated test table: `$env:RUN_DATABASE_RELIABILITY_TESTS='false'; $env:RUN_TIDB_RELIABILITY_TESTS='true'; node --test test/database-reliability.test.js`. The test checks that the server is TiDB before creating a uniquely named table copied from the queue schema, inserts one synthetic row there, and drops that table afterward. It synchronizes two transactions immediately before their claim queries. Use the same database target and transaction settings as the deployment; a MySQL connection is skipped and does not verify TiDB. Check for and remove the uniquely named test table if the process is interrupted before cleanup.

A Meritto `429`, timeout, network failure, or `5xx` after sending is marked `MERITTO_OUTCOME_UNKNOWN` and is not retried automatically: the CRM may have accepted the lead. Reconcile this record in Meritto before deciding how to proceed.

Meritto matches existing leads by primary email. Workers sharing a MySQL server serialize writes for the same normalized email so concurrent submissions do not race to create a record. A completed sync requires Meritto to confirm a lead ID. A phone number shared across different emails does not identify a duplicate under this matching rule.

## Webhook test payload

Use the LinkedIn Lead Sync payload format, with a matching signature calculated using the app's client secret. The integration tests cover signature verification, deduplication identity, LinkedIn question-to-answer mapping, request body shape, input validation, and backoff. External APIs are not called in the automated tests.

LinkedIn requires a publicly reachable HTTPS webhook for registration; plain localhost is not sufficient. For local-only validation, test the challenge and signature handlers with a local HTTP client or a controlled test fixture. Do not send live lead data to Meritto while testing.

## Reliability and operational notes

- MySQL is the source of truth; webhook requests do no external API calls.
- Each process uses up to `DATABASE_CONNECTION_LIMIT` connections (default 10), with at most `DATABASE_QUEUE_LIMIT` waiting requests (default 1500). `HTTP_LISTEN_BACKLOG` defaults to 2048; the operating system may impose a lower limit. Size these against MySQL capacity and measured load; overload can still produce a non-2xx response, so monitor it and verify the sender's retry behavior. A larger queue absorbs short bursts but cannot solve a sustained overload or a database outage.
- MySQL unique event keys follow LinkedIn's documented `leadGenFormResponse` + `occurredAt` deduplication scheme.
- The worker claims jobs with short transactions, leases, bounded concurrency, and lease-token guarded updates. Expired claims can be recovered by another worker. A durable marker prevents recovery from automatically resending a job if a worker crashed after starting a Meritto request.
- The worker processes individual leads, up to `WORKER_CONCURRENCY` at once (default 3 per worker process). It does not send a batch request to Meritto; additional jobs wait in MySQL.
- Retryable LinkedIn network and throttling failures use capped exponential backoff with jitter; uncertain Meritto outcomes require reconciliation.
- Logs intentionally omit request bodies, secrets, and lead PII. Database error logs contain only error codes.
- Keep MySQL and host clocks synchronized; database timestamps use UTC.
- Before any deployment, configure HTTPS, secrets management, database backups, process supervision, resource limits, monitoring/alerts, and a tested recovery procedure. Do not expose the admin retry key over plain HTTP.
- Verify that Meritto accepts and persists `source` and `campaign` for this account, and confirm the exact CRM result with test data. API success alone does not prove attribution was saved.
- LinkedIn's current documentation: [Lead Sync API](https://learn.microsoft.com/en-us/linkedin/marketing/lead-sync/leadsync), [Lead Sync schema](https://learn.microsoft.com/en-us/linkedin/marketing/lead-sync/lead-sync-schema), [Webhook validation](https://learn.microsoft.com/en-us/linkedin/shared/api-guide/webhook-validation), [OAuth authorization code flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow).
