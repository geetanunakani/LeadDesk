import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { validateLead, normalizePhone } from "../lib/validation";
import { duplicateFilter, dedupLockIds, isRateLimited, hourBucket, getClientIp, WINDOW_MS } from "../lib/rules";
import { makeToken, verifyToken, passwordMatches, MIN_SESSION_SECRET_LENGTH } from "../lib/auth";
import { buildLeadQuery } from "../lib/query";
import { sendQualifiedWebhook, retryFailedWebhooks, reconcileQualifiedWebhooks, finalizeOutboxEvent, MAX_WEBHOOK_ATTEMPTS } from "../lib/webhook";

vi.mock("../lib/db", () => ({
  getDb: vi.fn(),
}));

import { getDb } from "../lib/db";

const good = {
  name: "Geeta", email: "Geeta@Example.com", phone: "9876543210",
  company: "Acme", budget: "50k - 2L", message: "Need a website",
};

describe("validation", () => {
  it("accepts a good lead and lowercases email", () => {
    const r = validateLead(good);
    expect(r.ok).toBe(true);
    expect(r.data.email).toBe("geeta@example.com");
  });
  it("rejects bad email", () => {
    expect(validateLead({ ...good, email: "abc" }).errors.email).toBeTruthy();
  });
  it("rejects non-Indian / short phone", () => {
    expect(validateLead({ ...good, phone: "12345" }).errors.phone).toBeTruthy();
    expect(validateLead({ ...good, phone: "1234567890" }).errors.phone).toBeTruthy();
  });
  it("accepts +91, 91, leading 0, parentheses, and dots", () => {
    expect(validateLead({ ...good, phone: "+91 98765 43210" }).ok).toBe(true);
    expect(normalizePhone("919876543210")).toBe("9876543210");
    expect(normalizePhone("09876543210")).toBe("9876543210");
    expect(normalizePhone("(98765) 432.10")).toBe("9876543210");
  });
  it("rejects budget outside the list", () => {
    expect(validateLead({ ...good, budget: "hack" }).errors.budget).toBeTruthy();
  });
  it("validates name, company, and message length bounds", () => {
    expect(validateLead({ ...good, name: "A" }).errors.name).toBeTruthy();
    expect(validateLead({ ...good, name: "A".repeat(81) }).errors.name).toBeTruthy();
    expect(validateLead({ ...good, company: "   " }).errors.company).toBeTruthy();
    expect(validateLead({ ...good, company: "C".repeat(101) }).errors.company).toBeTruthy();
    expect(validateLead({ ...good, message: "Hi" }).errors.message).toBeTruthy();
    expect(validateLead({ ...good, message: "M".repeat(1001) }).errors.message).toBeTruthy();
  });
  it("handles empty/missing input safely", () => {
    const r = validateLead({});
    expect(r.ok).toBe(false);
    expect(Object.keys(r.errors).length).toBe(6);
  });
});

describe("duplicate rule & lock ordering", () => {
  it("matches email OR phone within 24h", () => {
    const now = Date.now();
    const f = duplicateFilter("a@b.com", "9876543210", now);
    expect(f.$or).toEqual([{ email: "a@b.com" }, { phone: "9876543210" }]);
    expect(f.createdAt.$gte.getTime()).toBe(now - WINDOW_MS);
  });
  it("returns deterministically sorted lock IDs", () => {
    const ids = dedupLockIds("a@b.com", "9876543210");
    expect(ids).toEqual(["email:a@b.com", "phone:9876543210"]);
  });
});

describe("rate limit & client IP", () => {
  it("allows 5, blocks the 6th", () => {
    expect(isRateLimited(5)).toBe(false);
    expect(isRateLimited(6)).toBe(true);
  });
  it("changes bucket every hour", () => {
    expect(hourBucket(0)).not.toBe(hourBucket(3600000));
  });
  it("prefers x-real-ip, then rightmost x-forwarded-for", () => {
    const req1 = { headers: new Headers({ "x-real-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9, 1.2.3.4" }) };
    expect(getClientIp(req1)).toBe("1.2.3.4");
    const req2 = { headers: new Headers({ "x-forwarded-for": "spoofed, 5.6.7.8" }) };
    expect(getClientIp(req2)).toBe("5.6.7.8");
    const req3 = { headers: new Headers() };
    expect(getClientIp(req3)).toBe("unknown");
  });
});

describe("search query", () => {
  it("escapes regex characters", () => {
    const q = buildLeadQuery({ q: ".*(" });
    expect(q.$or[0].name.source).toBe("\\.\\*\\(");
  });
  it("ignores unknown budget and status values", () => {
    const q = buildLeadQuery({ budget: "hack", status: "admin" });
    expect(q.budget).toBeUndefined();
    expect(q.status).toBeUndefined();
  });
  it("supports valid combined filters and caps search length at 100", () => {
    const q = buildLeadQuery({ q: "a".repeat(150), budget: "50k - 2L", status: "qualified" });
    expect(q.budget).toBe("50k - 2L");
    expect(q.status).toBe("qualified");
    expect(q.$or[0].name.source.length).toBe(100);
  });
});

describe("auth", () => {
  const origSecret = process.env.SESSION_SECRET;
  const origPassword = process.env.ADMIN_PASSWORD;

  beforeEach(() => {
    process.env.SESSION_SECRET = "a".repeat(MIN_SESSION_SECRET_LENGTH);
    process.env.ADMIN_PASSWORD = "s3cret-password";
  });

  afterEach(() => {
    process.env.SESSION_SECRET = origSecret;
    process.env.ADMIN_PASSWORD = origPassword;
  });

  it("creates and verifies a valid token", () => {
    const token = makeToken();
    expect(verifyToken(token)).toBe(true);
  });

  it("rejects tampered, malformed, and expired tokens", () => {
    const token = makeToken();
    expect(verifyToken(token + "x")).toBe(false);
    expect(verifyToken("not-a-token")).toBe(false);
    expect(verifyToken("1.abc.def")).toBe(false);
    expect(verifyToken("")).toBe(false);
    expect(verifyToken(null)).toBe(false);

    const past = Date.now() - 1000;
    const expired = `${past}.${token.split(".")[1]}`;
    expect(verifyToken(expired)).toBe(false);
  });

  it("enforces documented 32-character minimum for SESSION_SECRET", () => {
    const token = makeToken();
    process.env.SESSION_SECRET = "a".repeat(31);
    expect(() => makeToken()).toThrow(/32/);
    expect(verifyToken(token)).toBe(false);

    delete process.env.SESSION_SECRET;
    expect(() => makeToken()).toThrow();
    expect(verifyToken(token)).toBe(false);
  });

  it("matches valid password and fails closed when ADMIN_PASSWORD is unset/empty", () => {
    expect(passwordMatches("s3cret-password")).toBe(true);
    expect(passwordMatches("wrong")).toBe(false);
    expect(passwordMatches(null)).toBe(false);

    process.env.ADMIN_PASSWORD = "";
    expect(passwordMatches("")).toBe(false);
    delete process.env.ADMIN_PASSWORD;
    expect(passwordMatches("")).toBe(false);
  });
});

describe("webhook outbox", () => {
  const origUrl = process.env.QUALIFIED_WEBHOOK_URL;
  const origFetch = global.fetch;

  beforeEach(() => {
    process.env.QUALIFIED_WEBHOOK_URL = "https://example.com/hook";
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.QUALIFIED_WEBHOOK_URL = origUrl;
    global.fetch = origFetch;
  });

  function makeOutboxDb() {
    const outbox = new Map();
    const leads = new Map();
    const updateOne = vi.fn(async (filter, update, opts) => {
      const key = filter._id;
      if (opts?.upsert && !outbox.has(key)) {
        outbox.set(key, { ...update.$setOnInsert });
        return { matchedCount: 0, upsertedCount: 1 };
      }
      const existing = outbox.get(key);
      if (!existing) return { matchedCount: 0 };
      if (filter.leaseToken && existing.leaseToken !== filter.leaseToken) {
        return { matchedCount: 0 };
      }
      outbox.set(key, { ...existing, ...(update.$set || {}) });
      return { matchedCount: 1 };
    });
    const findOneAndUpdate = vi.fn(async (filter, update) => {
      for (const [key, doc] of outbox.entries()) {
        if (filter._id && key !== filter._id) continue;
        if (filter.leaseToken && doc.leaseToken !== filter.leaseToken) continue;
        if (filter.status && doc.status !== filter.status) continue;
        if (filter.attempts?.$lt !== undefined && !(doc.attempts < filter.attempts.$lt)) continue;
        const next = { ...doc, ...(update.$set || {}) };
        if (update.$inc?.attempts) next.attempts = (next.attempts || 0) + update.$inc.attempts;
        outbox.set(key, next);
        return { ...next };
      }
      return null;
    });
    const leadsCol = {
      find: () => ({
        sort: () => ({
          limit: () => ({
            toArray: async () => [...leads.values()].filter((l) => l.status === "qualified" && l.qualifiedWebhookPending),
          }),
        }),
      }),
      updateOne: vi.fn(async (filter, update) => {
        const l = leads.get(String(filter._id));
        if (l && update.$set) leads.set(String(filter._id), { ...l, ...update.$set });
        return { matchedCount: l ? 1 : 0 };
      }),
    };
    const db = {
      collection: (name) => (name === "leads" ? leadsCol : { updateOne, findOneAndUpdate }),
    };
    return { db, outbox, leads, updateOne, findOneAndUpdate };
  }

  it("persists outbox event before sending and sends Idempotency-Key header", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true });
    const { db, outbox } = makeOutboxDb();
    getDb.mockResolvedValue(db);

    const transitionAt = new Date("2026-12-22T09:00:00.000Z");
    const res = await sendQualifiedWebhook(
      { _id: "123", name: "Geeta", email: "a@b.com", phone: "9876543210", company: "Acme", budget: "50k - 2L" },
      transitionAt
    );

    expect(res.sent).toBe(true);
    expect(res.idempotencyKey).toBe(`lead.qualified:123:${transitionAt.getTime()}`);
    expect(outbox.get(res.idempotencyKey).status).toBe("sent");
    expect(outbox.get(res.idempotencyKey).attempts).toBe(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [, fetchOpts] = global.fetch.mock.calls[0];
    expect(fetchOpts.headers["Idempotency-Key"]).toBe(res.idempotencyKey);
    expect(JSON.parse(fetchOpts.body).idempotencyKey).toBe(res.idempotencyKey);
  });

  it("keeps outbox event pending and preserves same idempotencyKey across retries", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    const { db, outbox } = makeOutboxDb();
    getDb.mockResolvedValue(db);

    const res = await sendQualifiedWebhook(
      { _id: "123", name: "Geeta", email: "a@b.com", phone: "9876543210", company: "Acme", budget: "50k - 2L" },
      new Date("2026-12-22T09:00:00.000Z")
    );

    const stored = outbox.get(res.idempotencyKey);
    expect(res.sent).toBe(false);
    expect(res.queuedForRetry).toBe(true);
    expect(stored.status).toBe("pending");
    expect(stored.deadLetter).toBe(false);
    expect(stored.attempts).toBe(3);

    const keys = global.fetch.mock.calls.map(([, opts]) => opts.headers["Idempotency-Key"]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe(res.idempotencyKey);
  });

  it("records attempt durably BEFORE fetch (crash-safe attempt accounting)", async () => {
    const { db, outbox } = makeOutboxDb();
    getDb.mockResolvedValue(db);

    let attemptsAtFetchTime = -1;
    global.fetch = vi.fn().mockImplementation(async (_url, opts) => {
      const key = opts.headers["Idempotency-Key"];
      attemptsAtFetchTime = outbox.get(key).attempts;
      throw new Error("simulated crash / network abort");
    });

    const transitionAt = new Date("2026-12-22T10:00:00.000Z");
    await sendQualifiedWebhook(
      { _id: "c1", name: "CrashTest", email: "c@b.com", phone: "9876543210", company: "Acme", budget: "50k - 2L" },
      transitionAt
    );

    expect(attemptsAtFetchTime).toBe(3); // 3rd immediate retry already incremented before fetch ran
    expect(outbox.get(`lead.qualified:c1:${transitionAt.getTime()}`).attempts).toBe(3);
  });

  it("prevents a stale webhook worker from overwriting a newer worker's result", async () => {
    const { db, outbox } = makeOutboxDb();
    outbox.set("evt-1", {
      _id: "evt-1",
      status: "sent",
      resolved: true,
      leaseToken: "worker-B-token",
      attempts: 2,
    });
    const col = db.collection("webhook_outbox");
    const staleWriteOk = await finalizeOutboxEvent(col, "evt-1", "worker-A-stale-token", {
      status: "pending",
      resolved: false,
      lastError: "late timeout",
    });

    expect(staleWriteOk).toBe(false);
    expect(outbox.get("evt-1").status).toBe("sent");
    expect(outbox.get("evt-1").resolved).toBe(true);
    expect(outbox.get("evt-1").leaseToken).toBe("worker-B-token");
  });

  it("reconciles qualified leads missing their outbox event", async () => {
    const { db, outbox, leads } = makeOutboxDb();
    const transitionAt = new Date("2026-12-22T08:00:00.000Z");
    leads.set("lead-99", {
      _id: "lead-99",
      name: "Stranded",
      email: "s@b.com",
      phone: "9876543210",
      company: "Acme",
      budget: "50k - 2L",
      status: "qualified",
      qualifiedWebhookPending: true,
      qualifiedWebhookEventId: `lead.qualified:lead-99:${transitionAt.getTime()}`,
      statusHistory: [{ status: "qualified", at: transitionAt }],
      updatedAt: transitionAt,
    });
    getDb.mockResolvedValue(db);

    const res = await reconcileQualifiedWebhooks();
    expect(res).toEqual({ reconciled: 1 });
    expect(outbox.has(`lead.qualified:lead-99:${transitionAt.getTime()}`)).toBe(true);
    expect(leads.get("lead-99").qualifiedWebhookPending).toBe(false);
  });

  it("dead-letters outbox event after MAX_WEBHOOK_ATTEMPTS", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const { db, outbox } = makeOutboxDb();
    outbox.set("lead.qualified:123:1", {
      _id: "lead.qualified:123:1",
      idempotencyKey: "lead.qualified:123:1",
      status: "pending",
      resolved: false,
      deadLetter: false,
      attempts: MAX_WEBHOOK_ATTEMPTS - 1,
      processingUntil: null,
      leaseToken: null,
      payload: { event: "lead.qualified", idempotencyKey: "lead.qualified:123:1" },
    });
    getDb.mockResolvedValue(db);

    const summary = await retryFailedWebhooks();
    expect(summary).toEqual({ reconciled: 0, tried: 1, succeeded: 0, deadLettered: 1 });
    const finalDoc = outbox.get("lead.qualified:123:1");
    expect(finalDoc.status).toBe("dead_letter");
    expect(finalDoc.deadLetter).toBe(true);
    expect(finalDoc.attempts).toBe(MAX_WEBHOOK_ATTEMPTS);
  });
});
