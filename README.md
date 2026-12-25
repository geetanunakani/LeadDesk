# LeadDesk

A full-stack lead management application with a public enquiry form, validation, duplicate and spam protection, a secured admin dashboard, CSV export, a persistent webhook outbox, and a daily IST summary cron job.

- Live: `https://lead-desk-one-snowy.vercel.app/`
- Repo: `https://github.com/geetanunakani/LeadDesk`

## Features
- Public enquiry form with shared browser and server validation (`lib/validation.js`), including 10-digit Indian mobile number validation (`+91` / `91` / leading `0` normalized).
- Duplicate protection: same email OR phone within 24 hours updates the existing lead; conflicting matches across two different recent leads return `409 Conflict` (`DUPLICATE_CONFLICT`).
- Spam protection: hidden honeypot field plus 5 submissions per IP per hour (MongoDB-backed).
- Admin dashboard (`/admin`): password login (`ADMIN_PASSWORD`), signed `httpOnly` cookie (`ld_session`, 8h expiry, `SESSION_SECRET` ≥ 32 chars), logout, leads sorted newest first, search by name/email/phone, filter by budget and status, status transitions (`new`, `contacted`, `qualified`, `lost`) with timestamped `statusHistory`, and streaming CSV export of the current filter with formula-injection protection.
- Automation: `lead.qualified` POST webhook via a persistent outbox (`webhook_outbox`) with idempotency keys, lease tokens, crash-safe attempt accounting, bounded retries, dead-lettering, and `GET /api/cron/daily` summary + retry/reconciliation endpoint.

## Technology Stack
- **Framework:** Next.js 15 (App Router), React 19
- **Database:** MongoDB (`mongodb` v6 driver)
- **Testing:** Vitest 2
- **Hosting / Cron:** Vercel (`vercel.json` schedules `/api/cron/daily` at `30 20 * * *` UTC / 02:00 IST)

## Run Locally
1. `npm install`
2. Copy `.env.example` to `.env.local` and fill in your values (never commit `.env.local`)
3. `npm run dev` and open `http://localhost:3000` (admin at `/admin`)
4. `npm test` runs the automated tests
5. `npm run build` creates the production build

## Environment Variables
| Name | Example Placeholder | Purpose |
|---|---|---|
| `MONGODB_URI` | `mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/` | MongoDB Atlas connection string |
| `ADMIN_PASSWORD` | `choose-a-strong-password` | Admin login password (fails closed if unset) |
| `SESSION_SECRET` | `long-random-string-at-least-32-chars` | HMAC signing secret (minimum 32 characters) |
| `CRON_SECRET` | `another-long-random-string` | Secret for `/api/cron/daily` (`x-cron-secret` or `Authorization: Bearer`) |
| `QUALIFIED_WEBHOOK_URL` | `https://webhook.site/your-unique-id` | HTTPS URL receiving `lead.qualified` POST payloads |

## Testing
```bash
npm test
```
Covers: shared validation (email, Indian phone normalization, bounds), duplicate rule & lock ordering, rate limiting & IP resolution, search query escaping, auth token/password security (including 32-char `SESSION_SECRET`), webhook outbox persistence/idempotency/lease ownership/crash-safe attempt accounting/dead-lettering/reconciliation, concurrent duplicate submissions, email/phone conflict (`409`), honeypot rejection, unauthenticated admin API access (`401`), concurrent login rate limiting, status update history timestamps, cron authentication, and CSV formula-injection neutralization/streaming.

## Deployment (Vercel)
1. Confirm `.env.local` is ignored by Git (`.gitignore` excludes `.env`, `.env.local`, `.env*.local`).
2. Push the repository to GitHub (without secrets).
3. Import the repo into Vercel.
4. Add the 5 environment variables from `.env.example` in Vercel Project Settings.
5. Deploy. `vercel.json` configures the daily cron at `30 20 * * *` (02:00 IST); Vercel automatically sends `Authorization: Bearer <CRON_SECRET>`.
6. In MongoDB Atlas Network Access, allow Vercel outbound connections (e.g. `0.0.0.0/0` for dynamic serverless IPs) and use a strong URL-encoded database password.

## How It Works
- **Validation:** one shared file `lib/validation.js` is used by the browser form and by the server API.
- **Duplicates:** same email or phone within 24 hours updates the existing lead (replacing name, email, phone, company, budget, and message while keeping `status` and `statusHistory`). Concurrency is handled with short-lived lease locks in `lead_dedup_locks` (sorted lock IDs `email:<email>` and `phone:<phone>` to avoid deadlocks). Cleanup deletes only locks matching the caller's `ownerToken`, so a slow worker cannot delete a lock stolen by another worker after expiry. If `email` and `phone` match **two different** recent leads, the API returns `409 Conflict` (`DUPLICATE_CONFLICT`) rather than silently merging unrelated records.
  - *Database tradeoff/limitation:* lease locks work on standalone MongoDB and Atlas M0 without multi-document transactions. Remaining limitation: if a worker pauses longer than the 10-second lease and another worker steals the expired lock, both could briefly execute the lead write path concurrently. At higher scale, use replica-set transactions or a deterministic dedup collection.
- **Spam protection:** hidden honeypot field plus 5 submissions per IP per hour (counter stored in MongoDB, so it works on serverless).
- **Admin & session behavior:** password from env var (fails closed if unset), `SESSION_SECRET` required to be **at least 32 characters**, signed stateless `httpOnly` cookie (`ld_session`, 8-hour expiry, `sameSite: "strict"`, `secure` in production). Failed-login limiting (10 attempts/IP/hour) atomically reserves a slot bounded to `[0, 10]` before checking the password and releases only its own slot on valid login (`count > 0` guard), so concurrent brute-force bursts cannot bypass the cap and counters cannot go negative or inflate on `429`. Logout clears the browser cookie with matching flags; because sessions are stateless, a previously copied token cannot be revoked server-side until its 8-hour expiry.
- **Webhook outbox & delivery guarantee:** when a lead transitions to `"qualified"`, the lead atomically records `qualifiedWebhookPending: true` and a deterministic `qualifiedWebhookEventId` (`lead.qualified:<leadId>:<transitionTimestamp>`). The event is persisted to `webhook_outbox` before delivery, then claimed with a unique `leaseToken` (`processingUntil` lease). Attempts are durably incremented **before** each HTTP POST (including immediate retries), and only the worker holding the current `leaseToken` may finalize the event (`sent`, `pending`, or `dead_letter`). If outbox insertion fails right after the status change, retrying `PATCH { status: "qualified" }` or running the daily cron (`reconcileQualifiedWebhooks()`) recreates the same outbox event. Retries are bounded (`MAX_WEBHOOK_ATTEMPTS = 8`).
  - *Delivery guarantee:* **at-least-once**, not exactly-once. If a timeout or crash happens after the receiver accepts the request but before the DB update completes, the event will be retried. Receiving endpoints **must deduplicate** using the `Idempotency-Key` header (or payload `idempotencyKey`).
- **CSV export:** `GET /api/admin/export` streams all matching records via a MongoDB cursor + `ReadableStream` (no silent 10,000-row truncation), sets `X-Export-Total`, and neutralises spreadsheet formulas.
- **Daily summary:** `GET /api/cron/daily` returns yesterday's counts by status and budget (`date` in UTC ISO and `dateIst` in `YYYY-MM-DD`) and retries up to 10 pending outbox events.
- Operations guide: see [OPERATIONS.md](OPERATIONS.md).

## API Endpoints
| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/leads` | Public (honeypot + 5/hr IP limit) | Validate and insert/update a lead (`409` on email/phone conflict) |
| `POST` | `/api/admin/login` | Public (10 failed/hr IP limit, atomic) | Verify `ADMIN_PASSWORD` and set `ld_session` cookie |
| `POST` | `/api/admin/logout` | Public | Clear `ld_session` cookie (client-side; stateless token expires after 8h) |
| `GET` | `/api/admin/leads` | Admin cookie | Filtered lead list (`q`, `budget`, `status`, `page`, `limit`) |
| `PATCH` | `/api/admin/leads/[id]` | Admin cookie | Atomically update status, append history, enqueue/send outbox webhook on `qualified` |
| `GET` | `/api/admin/export` | Admin cookie | Stream all filtered leads as CSV (`X-Export-Total` header) |
| `GET` | `/api/cron/daily` | `x-cron-secret` or `Authorization: Bearer` | Yesterday's IST summary + reconciliation + batched outbox webhook retry |

## Part 3 - Bug Hunt
See [docs/PART3_BUGHUNT.md](docs/PART3_BUGHUNT.md).

## Part 4 - Design Question (max 200 words)
At 50,000 leads a day (~0.6 writes/sec average, with bursts), MongoDB handles writes comfortably. What breaks first is the admin list and search: unanchored regex queries over name, email, and phone perform full collection scans once millions of rows accumulate, and large CSV exports can hit serverless memory or timeout limits. Second, duplicate checks and rate-limit counters contend on hot keys without targeted indexing and atomic constraints.

I would add compound indexes on `email`, `phone`, `status`, and `createdAt`; replace regex search with MongoDB Atlas Search or a text index; switch from `skip` to cursor-based pagination; keep CSV exports streamed or move huge exports to background jobs; move duplicate enforcement to replica-set transactions or a deterministic dedup collection; move hot rate-limit counters to Redis; and offload webhook delivery from the request path into a dedicated queue/worker. With 20 staff, I would replace the shared `ADMIN_PASSWORD` with per-user accounts, role-based access control, revocable server-side sessions, and a full audit log.

## With 2 More Days I Would
- Add per-user logins, roles, revocable MongoDB/Redis sessions, and an audit log
- Switch to cursor-based pagination and Atlas Search for scalable admin search
- Replace lease-based dedup locks with replica-set transactions or a deterministic dedup collection
- Move rate limiting to Redis and run webhook delivery on a dedicated background queue worker
- Add Playwright end-to-end tests covering the full form-to-admin-to-export workflow

## AI Usage Disclosure
Initial LeadDesk scaffolding was generated with Claude. Subsequent code auditing, security hardening, race-condition fixes (dedup lease locks, persistent webhook outbox with lease tokens and crash-safe attempt accounting, concurrency-safe login rate limiting, streaming CSV export), automated tests, and documentation updates were completed with AI coding assistance (Antigravity) and verified via `npm test` and `npm run build`. Final manual review, live deployment, and personal submission fields (live/repo links, X1 actual hours) are completed by me.
