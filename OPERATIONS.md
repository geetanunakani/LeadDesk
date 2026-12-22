# LeadDesk Operations Guide

(For non-developers. No coding needed.)

## What runs automatically
1. **Daily summary** - once a day a scheduler calls `/api/cron/daily`. It counts yesterday's new leads by status and by budget (Indian time) and retries any pending "qualified" webhook outbox events.
2. **Qualified notification (persistent outbox)** - when staff mark a lead as "qualified", LeadDesk first saves the event in `webhook_outbox` with a unique idempotency key, then sends it to `QUALIFIED_WEBHOOK_URL`. If it fails or times out, the saved event stays `status: "pending"` so the daily run retries it safely (up to 8 total attempts, then marked `dead_letter`).

## How to tell if something failed
- In the hosting dashboard (Vercel > Cron Jobs / Logs), red or failed runs mean the daily job did not run.
- To check the daily summary manually, ask a developer to call `/api/cron/daily` with the `x-cron-secret` (or `Authorization: Bearer`) header — opening it directly in a browser will always return `"Unauthorized"` because browsers do not send secret headers.
- In the summary response, if `webhookRetry.tried` is bigger than `webhookRetry.succeeded`, the notification tool is still failing; if `webhookRetry.deadLettered` is above 0, some notifications hit the maximum retry limit.
- In MongoDB Atlas, open the collection `webhook_outbox`. Rows with `status: "pending"` are queued for retry; rows with `status: "dead_letter"` (`deadLetter: true`) have stopped retrying and need developer review.

## How to recover failed operations
- **Stranded qualified notification:** if a status changed to `qualified` while the database briefly failed, retry changing/saving the same lead status to `qualified` (or let the next `/api/cron/daily` run execute `reconcileQualifiedWebhooks()`).
- **Pending webhook outbox event:** once the receiving endpoint (`QUALIFIED_WEBHOOK_URL`) is healthy, ask a developer to trigger `GET /api/cron/daily` with the secret header to retry up to 10 pending events per run.
- **Dead-lettered event (`deadLetter: true`):** after investigating why all 8 attempts failed, a developer can reset `status: "pending"`, `deadLetter: false`, and `attempts: 0` on that document in `webhook_outbox`, then trigger `/api/cron/daily`.

## Session & logout note
- Admin login uses a signed `httpOnly` cookie that expires after 8 hours. Clicking **Logout** clears the cookie from that browser immediately, but because sessions are stateless, a cookie value copied before logout would remain valid until its 8-hour expiry.

## What to do
| Problem | Action |
|---|---|
| Daily summary says Unauthorized | Check that `CRON_SECRET` in the hosting settings matches the one used by the scheduler |
| Notifications keep failing | Check the receiving tool is online and `QUALIFIED_WEBHOOK_URL` is an HTTPS URL, then ask a developer to trigger `/api/cron/daily` once to retry |
| Admin cannot log in | Check `ADMIN_PASSWORD` and `SESSION_SECRET` (minimum 32 chars) in the hosting settings. After 10 wrong tries in an hour from the same IP, wait up to 1 hour |
| Site shows errors | Check MongoDB Atlas is running and `MONGODB_URI` is correct, then redeploy |
| Still stuck | Contact the developer with the time of the problem and a screenshot |
