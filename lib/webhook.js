import crypto from "crypto";
import { getDb } from "./db";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const MAX_WEBHOOK_ATTEMPTS = 8;
const RETRY_BATCH_LIMIT = 10;
const RECONCILE_BATCH_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 3000;
const LEASE_MS = 5 * 60 * 1000;
const OUTBOX_COLLECTION = "webhook_outbox";

function getWebhookUrl() {
  const url = process.env.QUALIFIED_WEBHOOK_URL;
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (process.env.NODE_ENV === "production" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function buildQualifiedIdempotencyKey(lead, transitionAt = new Date()) {
  if (lead?.qualifiedWebhookEventId) return lead.qualifiedWebhookEventId;
  const ts = transitionAt instanceof Date ? transitionAt.getTime() : Number(transitionAt);
  return `lead.qualified:${String(lead._id)}:${ts}`;
}

function getQualifiedTransitionTime(lead) {
  const history = Array.isArray(lead?.statusHistory) ? lead.statusHistory : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.status === "qualified" && history[i]?.at) {
      return history[i].at instanceof Date ? history[i].at : new Date(history[i].at);
    }
  }
  return lead?.updatedAt instanceof Date ? lead.updatedAt : new Date(lead?.updatedAt || Date.now());
}

async function postOnce(url, payload, idempotencyKey) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// Persist an outbox event BEFORE attempting HTTP delivery.
// Uses upsert with $setOnInsert so repeated calls for the same transition are idempotent.
export async function enqueueQualifiedWebhook(lead, transitionAt = getQualifiedTransitionTime(lead)) {
  const idempotencyKey = buildQualifiedIdempotencyKey(lead, transitionAt);
  const now = new Date();
  const payload = {
    event: "lead.qualified",
    idempotencyKey,
    lead: {
      id: String(lead._id),
      name: lead.name,
      email: lead.email,
      phone: lead.phone,
      company: lead.company,
      budget: lead.budget,
      status: "qualified",
    },
    sentAt: now.toISOString(),
  };

  const doc = {
    _id: idempotencyKey,
    idempotencyKey,
    event: "lead.qualified",
    leadId: String(lead._id),
    payload,
    status: "pending",
    attempts: 0,
    resolved: false,
    deadLetter: false,
    processingUntil: null,
    leaseToken: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };

  const db = await getDb();
  await db.collection(OUTBOX_COLLECTION).updateOne(
    { _id: idempotencyKey },
    { $setOnInsert: doc },
    { upsert: true }
  );
  return doc;
}

// Reconcile qualified leads marked qualifiedWebhookPending=true whose outbox event
// was never persisted (e.g., transient DB failure right after status transition).
export async function reconcileQualifiedWebhooks(limit = RECONCILE_BATCH_LIMIT) {
  const db = await getDb();
  const leadsCol = db.collection("leads");
  const pendingLeads = await leadsCol
    .find({ status: "qualified", qualifiedWebhookPending: true })
    .sort({ updatedAt: 1 })
    .limit(limit)
    .toArray();

  let reconciled = 0;
  for (const lead of pendingLeads) {
    const transitionAt = getQualifiedTransitionTime(lead);
    await enqueueQualifiedWebhook(lead, transitionAt);
    await leadsCol.updateOne(
      { _id: lead._id },
      { $set: { qualifiedWebhookPending: false, qualifiedWebhookEventId: buildQualifiedIdempotencyKey(lead, transitionAt) } }
    );
    reconciled++;
  }
  return { reconciled };
}

// Claim a specific pending outbox event atomically with a unique leaseToken.
export async function claimOutboxEventById(col, id, leaseToken = crypto.randomUUID()) {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  const claimed = await col.findOneAndUpdate(
    {
      _id: id,
      status: "pending",
      deadLetter: { $ne: true },
      $or: [{ processingUntil: null }, { processingUntil: { $lt: now } }, { processingUntil: { $exists: false } }],
    },
    { $set: { processingUntil: leaseUntil, leaseToken, updatedAt: now } },
    { returnDocument: "after" }
  );
  if (!claimed || (claimed.leaseToken && claimed.leaseToken !== leaseToken)) return null;
  return { ...claimed, leaseToken };
}

// Durably reserve an attempt BEFORE sending the HTTP request.
// Guarded by leaseToken so a stale worker cannot increment after losing its lease.
async function reserveAttempt(col, id, leaseToken) {
  const now = new Date();
  const reserved = await col.findOneAndUpdate(
    {
      _id: id,
      leaseToken,
      status: "pending",
      deadLetter: { $ne: true },
      attempts: { $lt: MAX_WEBHOOK_ATTEMPTS },
    },
    { $inc: { attempts: 1 }, $set: { lastAttemptAt: now, updatedAt: now } },
    { returnDocument: "after" }
  );
  return reserved || null;
}

// Only the worker currently holding leaseToken may transition the event state.
export async function finalizeOutboxEvent(col, id, leaseToken, fields) {
  const now = new Date();
  const res = await col.updateOne(
    { _id: id, leaseToken },
    {
      $set: {
        ...fields,
        processingUntil: null,
        leaseToken: null,
        updatedAt: now,
      },
    }
  );
  return (res?.matchedCount ?? 0) > 0;
}

// Immediate best-effort delivery after the outbox record is already persisted.
// Delivery guarantee: at-least-once (receivers must deduplicate using Idempotency-Key).
export async function sendQualifiedWebhook(lead, transitionAt = getQualifiedTransitionTime(lead)) {
  const outboxDoc = await enqueueQualifiedWebhook(lead, transitionAt);
  const db = await getDb();
  await db.collection("leads").updateOne(
    { _id: lead._id },
    {
      $set: {
        qualifiedWebhookPending: false,
        qualifiedWebhookEventId: outboxDoc.idempotencyKey,
      },
    }
  );

  const url = getWebhookUrl();
  if (!url) {
    return {
      sent: false,
      skipped: true,
      queuedForRetry: true,
      idempotencyKey: outboxDoc.idempotencyKey,
    };
  }

  const col = db.collection(OUTBOX_COLLECTION);
  const leaseToken = crypto.randomUUID();
  const claimed = await claimOutboxEventById(col, outboxDoc._id, leaseToken);
  if (!claimed) {
    return {
      sent: false,
      queuedForRetry: true,
      idempotencyKey: outboxDoc.idempotencyKey,
    };
  }

  let lastError;
  let attemptsRecorded = claimed.attempts || 0;
  for (let i = 0; i < 3; i++) {
    const reserved = await reserveAttempt(col, claimed._id, leaseToken);
    if (!reserved) {
      return {
        sent: false,
        queuedForRetry: true,
        leaseLost: true,
        idempotencyKey: claimed.idempotencyKey,
      };
    }
    attemptsRecorded = reserved.attempts;

    try {
      await postOnce(url, reserved.payload, reserved.idempotencyKey);
      const finalized = await finalizeOutboxEvent(col, claimed._id, leaseToken, {
        status: "sent",
        resolved: true,
        sentAt: new Date(),
        lastError: null,
      });
      return {
        sent: finalized,
        staleWorker: !finalized,
        idempotencyKey: reserved.idempotencyKey,
      };
    } catch (e) {
      lastError = e;
      if (attemptsRecorded >= MAX_WEBHOOK_ATTEMPTS) break;
      if (i < 2) await sleep(500 * 2 ** i);
    }
  }

  const isDead = attemptsRecorded >= MAX_WEBHOOK_ATTEMPTS;
  await finalizeOutboxEvent(col, claimed._id, leaseToken, {
    status: isDead ? "dead_letter" : "pending",
    resolved: false,
    deadLetter: isDead,
    lastError: String(lastError),
  });
  return {
    sent: false,
    queuedForRetry: !isDead,
    deadLettered: isDead,
    idempotencyKey: claimed.idempotencyKey,
  };
}

// Called by the daily cron: reconcile any stranded qualified leads first, then
// atomically claim and retry up to RETRY_BATCH_LIMIT pending outbox items.
export async function retryFailedWebhooks() {
  const { reconciled } = await reconcileQualifiedWebhooks();
  const url = getWebhookUrl();
  if (!url) {
    return {
      reconciled,
      tried: 0,
      succeeded: 0,
      deadLettered: 0,
      note: "QUALIFIED_WEBHOOK_URL not set or invalid",
    };
  }
  const db = await getDb();
  const col = db.collection(OUTBOX_COLLECTION);
  let tried = 0;
  let ok = 0;
  let deadLettered = 0;

  for (let i = 0; i < RETRY_BATCH_LIMIT; i++) {
    const now = new Date();
    const leaseToken = crypto.randomUUID();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const event = await col.findOneAndUpdate(
      {
        status: "pending",
        resolved: false,
        deadLetter: { $ne: true },
        $or: [{ processingUntil: null }, { processingUntil: { $lt: now } }, { processingUntil: { $exists: false } }],
      },
      { $set: { processingUntil: leaseUntil, leaseToken, updatedAt: now } },
      { sort: { createdAt: 1 }, returnDocument: "after" }
    );
    if (!event) break;
    if (event.leaseToken && event.leaseToken !== leaseToken) continue;

    // If attempts already hit the cap (e.g. crashed right after reserving last attempt), dead-letter it.
    if ((event.attempts || 0) >= MAX_WEBHOOK_ATTEMPTS) {
      const dead = await finalizeOutboxEvent(col, event._id, leaseToken, {
        status: "dead_letter",
        deadLetter: true,
        lastError: event.lastError || "Max attempts reached",
      });
      if (dead) deadLettered++;
      continue;
    }

    const reserved = await reserveAttempt(col, event._id, leaseToken);
    if (!reserved) continue;

    tried++;
    const key = reserved.idempotencyKey || reserved.payload?.idempotencyKey || String(reserved._id);
    try {
      await postOnce(url, reserved.payload, key);
      const finalized = await finalizeOutboxEvent(col, reserved._id, leaseToken, {
        status: "sent",
        resolved: true,
        sentAt: new Date(),
        lastError: null,
      });
      if (finalized) ok++;
    } catch (e) {
      const isDead = (reserved.attempts || 0) >= MAX_WEBHOOK_ATTEMPTS;
      const finalized = await finalizeOutboxEvent(col, reserved._id, leaseToken, {
        status: isDead ? "dead_letter" : "pending",
        deadLetter: isDead,
        lastError: String(e),
      });
      if (finalized && isDead) deadLettered++;
    }
  }
  return { reconciled, tried, succeeded: ok, deadLettered };
}
