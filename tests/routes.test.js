import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual("@/lib/auth");
  return {
    ...actual,
    isAuthed: vi.fn(() => Promise.resolve(true)),
  };
});

import { getDb } from "@/lib/db";
import { isAuthed } from "@/lib/auth";
import { POST as postLead } from "@/app/api/leads/route";
import { POST as postLogin, MAX_FAILED_ATTEMPTS } from "@/app/api/admin/login/route";
import { PATCH as patchLead } from "@/app/api/admin/leads/[id]/route";
import { GET as getCronDaily } from "@/app/api/cron/daily/route";
import { GET as getAdminLeads } from "@/app/api/admin/leads/route";
import { GET as getExport, csvCell } from "@/app/api/admin/export/route";

function createInMemoryDb() {
  const store = {
    leads: [],
    ratelimits: new Map(),
    lead_dedup_locks: new Map(),
    webhook_outbox: new Map(),
  };

  const makeLeadsCol = () => ({
    find: (query) => {
      let rows = store.leads.filter((doc) => {
        if (query.$or) {
          const matchOr = query.$or.some((cond) =>
            Object.entries(cond).every(([k, v]) => doc[k] === v)
          );
          if (!matchOr) return false;
        }
        if (query.createdAt?.$gte && doc.createdAt < query.createdAt.$gte) return false;
        return true;
      });
      const chain = {
        sort: () => {
          rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
          return chain;
        },
        limit: (n) => {
          rows = rows.slice(0, n);
          return chain;
        },
        batchSize: () => chain,
        toArray: async () => rows.map((r) => ({ ...r })),
        [Symbol.asyncIterator]: async function* () {
          for (const r of rows) yield { ...r };
        },
      };
      return chain;
    },
    countDocuments: async () => store.leads.length,
    findOne: async (query) => {
      const id = query._id ? String(query._id) : null;
      return store.leads.find((d) => (!id || String(d._id) === id)) || null;
    },
    insertOne: async (doc) => {
      const _id = doc._id || new ObjectId();
      store.leads.push({ ...doc, _id });
      return { insertedId: _id };
    },
    updateOne: async (filter, update) => {
      const idx = store.leads.findIndex((d) => String(d._id) === String(filter._id));
      if (idx >= 0 && update.$set) {
        store.leads[idx] = { ...store.leads[idx], ...update.$set };
      }
      return { modifiedCount: idx >= 0 ? 1 : 0 };
    },
    findOneAndUpdate: async (filter, update) => {
      const idx = store.leads.findIndex(
        (d) => String(d._id) === String(filter._id) && (!filter.status?.$ne || d.status !== filter.status.$ne)
      );
      if (idx < 0) return null;
      const next = { ...store.leads[idx], ...(update.$set || {}) };
      if (update.$push?.statusHistory) {
        next.statusHistory = [...(next.statusHistory || []), update.$push.statusHistory];
      }
      store.leads[idx] = next;
      return { ...next };
    },
    aggregate: () => ({
      toArray: async () => [{ total: [{ n: store.leads.length }], byStatus: [], byBudget: [] }],
    }),
  });

  const makeRateLimitsCol = () => ({
    findOneAndUpdate: async (filter, update, opts) => {
      const key = filter._id;
      const existing = store.ratelimits.get(key);
      if (existing) {
        if (filter.count?.$lt !== undefined && !(existing.count < filter.count.$lt)) {
          if (opts?.upsert) {
            const err = new Error("duplicate key");
            err.code = 11000;
            throw err;
          }
          return null;
        }
        const next = { ...existing, count: existing.count + (update.$inc?.count || 0) };
        store.ratelimits.set(key, next);
        return { ...next };
      }
      const next = { _id: key, count: update.$inc?.count || 0, ...update.$setOnInsert };
      store.ratelimits.set(key, next);
      return { ...next };
    },
    updateOne: async (filter, update) => {
      const key = filter._id;
      const existing = store.ratelimits.get(key);
      if (!existing) return { modifiedCount: 0 };
      if (filter.count?.$gt !== undefined && !(existing.count > filter.count.$gt)) {
        return { modifiedCount: 0 };
      }
      store.ratelimits.set(key, { ...existing, count: existing.count + (update.$inc?.count || 0) });
      return { modifiedCount: 1 };
    },
  });

  const makeLocksCol = () => ({
    insertOne: async (doc) => {
      if (store.lead_dedup_locks.has(doc._id)) {
        const err = new Error("duplicate key");
        err.code = 11000;
        throw err;
      }
      store.lead_dedup_locks.set(doc._id, { ...doc });
      return { insertedId: doc._id };
    },
    findOneAndUpdate: async (filter, update) => {
      const existing = store.lead_dedup_locks.get(filter._id);
      if (!existing) return null;
      if (filter.expiresAt?.$lt && !(existing.expiresAt < filter.expiresAt.$lt)) return null;
      const next = { ...existing, ...update.$set };
      store.lead_dedup_locks.set(filter._id, next);
      return { ...next };
    },
    deleteMany: async (filter) => {
      for (const id of filter._id.$in) {
        const existing = store.lead_dedup_locks.get(id);
        if (existing && existing.ownerToken === filter.ownerToken) {
          store.lead_dedup_locks.delete(id);
        }
      }
    },
  });

  const makeOutboxCol = () => ({
    updateOne: async (filter, update, opts) => {
      const key = filter._id;
      if (opts?.upsert && !store.webhook_outbox.has(key)) {
        store.webhook_outbox.set(key, { ...update.$setOnInsert });
        return { matchedCount: 0, upsertedCount: 1 };
      }
      const existing = store.webhook_outbox.get(key);
      if (!existing) return { matchedCount: 0 };
      if (filter.leaseToken && existing.leaseToken !== filter.leaseToken) {
        return { matchedCount: 0 };
      }
      if (update.$set) {
        store.webhook_outbox.set(key, { ...existing, ...update.$set });
      }
      return { matchedCount: 1 };
    },
    findOneAndUpdate: async (filter, update) => {
      const now = new Date();
      for (const [key, doc] of store.webhook_outbox.entries()) {
        if (filter._id && key !== filter._id) continue;
        if (filter.leaseToken && doc.leaseToken !== filter.leaseToken) continue;
        if (filter.status && doc.status !== filter.status) continue;
        if (filter.attempts?.$lt !== undefined && !(doc.attempts < filter.attempts.$lt)) continue;
        if (filter.$or && doc.processingUntil && doc.processingUntil >= now) continue;
        const next = { ...doc, ...(update.$set || {}) };
        if (update.$inc?.attempts) next.attempts = (next.attempts || 0) + update.$inc.attempts;
        store.webhook_outbox.set(key, next);
        return { ...next };
      }
      return null;
    },
  });

  const db = {
    collection: (name) => {
      if (name === "leads") return makeLeadsCol();
      if (name === "ratelimits") return makeRateLimitsCol();
      if (name === "lead_dedup_locks") return makeLocksCol();
      if (name === "webhook_outbox") return makeOutboxCol();
      throw new Error(`Unexpected collection: ${name}`);
    },
  };

  return { db, store };
}

const jsonReq = (body, headers = {}) =>
  new Request("http://localhost:3000/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("route handler reliability & security", () => {
  const origPassword = process.env.ADMIN_PASSWORD;
  const origSecret = process.env.SESSION_SECRET;
  const origCron = process.env.CRON_SECRET;
  const origWebhook = process.env.QUALIFIED_WEBHOOK_URL;
  const origFetch = global.fetch;

  beforeEach(() => {
    process.env.ADMIN_PASSWORD = "correct-password";
    process.env.SESSION_SECRET = "s".repeat(32);
    process.env.CRON_SECRET = "cron-secret-123";
    process.env.QUALIFIED_WEBHOOK_URL = "https://example.com/hook";
    isAuthed.mockResolvedValue(true);
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env.ADMIN_PASSWORD = origPassword;
    process.env.SESSION_SECRET = origSecret;
    process.env.CRON_SECRET = origCron;
    process.env.QUALIFIED_WEBHOOK_URL = origWebhook;
    global.fetch = origFetch;
  });

  it("serializes concurrent duplicate submissions into 1 insert + 1 update", async () => {
    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);
    const payload = {
      name: "Geeta",
      email: "geeta@example.com",
      phone: "9876543210",
      company: "Acme",
      budget: "50k - 2L",
      message: "Need a website",
    };

    const [r1, r2] = await Promise.all([
      postLead(jsonReq(payload, { "x-real-ip": "1.1.1.1" })),
      postLead(jsonReq(payload, { "x-real-ip": "1.1.1.1" })),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 201]);
    expect(store.leads.length).toBe(1);
    expect(store.lead_dedup_locks.size).toBe(0);
  });

  it("returns 409 Conflict when email and phone match two different recent leads", async () => {
    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);
    const now = new Date();
    store.leads.push(
      { _id: new ObjectId(), email: "a@example.com", phone: "9000000001", name: "Alice", company: "A", budget: "Under 50k", message: "hello", status: "new", createdAt: now, updatedAt: now },
      { _id: new ObjectId(), email: "b@example.com", phone: "9000000002", name: "Bob", company: "B", budget: "Under 50k", message: "world", status: "new", createdAt: now, updatedAt: now }
    );

    const res = await postLead(
      jsonReq({
        name: "Mallory",
        email: "a@example.com",
        phone: "9000000002",
        company: "M Corp",
        budget: "50k - 2L",
        message: "Trying to merge",
      })
    );
    const json = await res.json();
    expect(res.status).toBe(409);
    expect(json.code).toBe("DUPLICATE_CONFLICT");
    expect(store.leads.length).toBe(2);
    expect(store.leads[0].name).toBe("Alice");
    expect(store.leads[1].name).toBe("Bob");
  });

  it("enforces login rate limit strictly under concurrent failed attempts", async () => {
    const { db } = createInMemoryDb();
    getDb.mockResolvedValue(db);

    const attempts = Array.from({ length: 15 }, () =>
      postLogin(jsonReq({ password: "wrong" }, { "x-real-ip": "2.2.2.2" }))
    );
    const responses = await Promise.all(attempts);
    const count401 = responses.filter((r) => r.status === 401).length;
    const count429 = responses.filter((r) => r.status === 429).length;

    expect(count401).toBe(MAX_FAILED_ATTEMPTS);
    expect(count429).toBe(5);
  });

  it("surfaces error when qualified webhook outbox persistence fails", async () => {
    const { db, store } = createInMemoryDb();
    const id = new ObjectId();
    store.leads.push({
      _id: id,
      name: "Geeta",
      email: "geeta@example.com",
      phone: "9876543210",
      company: "Acme",
      budget: "50k - 2L",
      message: "Need a site",
      status: "new",
      statusHistory: [{ status: "new", at: new Date() }],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const origCollection = db.collection.bind(db);
    db.collection = (name) => {
      if (name === "webhook_outbox") {
        return {
          updateOne: async () => {
            throw new Error("outbox write failed");
          },
        };
      }
      return origCollection(name);
    };
    getDb.mockResolvedValue(db);

    const req = new Request(`http://localhost:3000/api/admin/leads/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "qualified" }),
    });
    const res = await patchLead(req, { params: Promise.resolve({ id: String(id) }) });
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.statusUpdated).toBe(true);
    expect(store.leads[0].status).toBe("qualified");
    expect(store.leads[0].qualifiedWebhookPending).toBe(true);

    // Retry the same PATCH after outbox recovers -> recreates the missing event and clears pending flag.
    db.collection = origCollection;
    global.fetch = vi.fn().mockResolvedValue({ ok: true });
    const retryReq = new Request(`http://localhost:3000/api/admin/leads/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "qualified" }),
    });
    const retryRes = await patchLead(retryReq, { params: Promise.resolve({ id: String(id) }) });
    const retryJson = await retryRes.json();

    expect(retryRes.status).toBe(200);
    expect(retryJson.recovered).toBe(true);
    expect(retryJson.webhook.sent).toBe(true);
    expect(store.leads[0].qualifiedWebhookPending).toBe(false);
    expect(store.webhook_outbox.size).toBe(1);
    const [onlyEvent] = [...store.webhook_outbox.values()];
    expect(onlyEvent.status).toBe("sent");
    expect(onlyEvent.idempotencyKey).toBe(store.leads[0].qualifiedWebhookEventId);
  });

  it("handles concurrent successful logins without negative counters or permanent lockouts", async () => {
    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);

    // A simultaneous burst of 15 valid logins reserves at most MAX_FAILED_ATTEMPTS (10)
    // in-flight slots, rejects the excess with 429, and rolls back cleanly to 0 (never negative).
    const burst = await Promise.all(
      Array.from({ length: 15 }, () =>
        postLogin(jsonReq({ password: "correct-password" }, { "x-real-ip": "3.3.3.3" }))
      )
    );
    expect(burst.filter((r) => r.status === 200).length).toBe(MAX_FAILED_ATTEMPTS);
    expect(burst.filter((r) => r.status === 429).length).toBe(5);

    const bucketEntries = [...store.ratelimits.values()];
    expect(bucketEntries.length).toBe(1);
    expect(bucketEntries[0].count).toBe(0);

    // A subsequent wave of valid logins all succeed and keep the counter at 0.
    const followUp = await Promise.all(
      Array.from({ length: 5 }, () =>
        postLogin(jsonReq({ password: "correct-password" }, { "x-real-ip": "3.3.3.3" }))
      )
    );
    expect(followUp.filter((r) => r.status === 200).length).toBe(5);
    expect([...store.ratelimits.values()][0].count).toBe(0);
  });

  it("prevents an expired dedup lock owner from deleting a newer worker's lock", async () => {
    const { db, store } = createInMemoryDb();
    const locks = db.collection("lead_dedup_locks");

    // Worker A acquires a lock that immediately expires.
    await locks.insertOne({
      _id: "email:race@example.com",
      ownerToken: "worker-A",
      expiresAt: new Date(Date.now() - 1000),
    });

    // Worker B atomically steals the expired lock.
    const stolen = await locks.findOneAndUpdate(
      { _id: "email:race@example.com", expiresAt: { $lt: new Date() } },
      { $set: { ownerToken: "worker-B", expiresAt: new Date(Date.now() + 10_000) } }
    );
    expect(stolen.ownerToken).toBe("worker-B");

    // Worker A's finally cleanup runs with ownerToken "worker-A".
    await locks.deleteMany({ _id: { $in: ["email:race@example.com"] }, ownerToken: "worker-A" });

    // Worker B's lock must still exist untouched.
    expect(store.lead_dedup_locks.get("email:race@example.com")?.ownerToken).toBe("worker-B");
  });

  it("validates cron auth strictly (requires x-cron-secret or Bearer prefix)", async () => {
    const { db } = createInMemoryDb();
    getDb.mockResolvedValue(db);

    const noAuth = await getCronDaily(new Request("http://localhost:3000/api/cron/daily"));
    expect(noAuth.status).toBe(401);

    const rawAuth = await getCronDaily(
      new Request("http://localhost:3000/api/cron/daily", {
        headers: { authorization: "cron-secret-123" },
      })
    );
    expect(rawAuth.status).toBe(401);

    const badSecret = await getCronDaily(
      new Request("http://localhost:3000/api/cron/daily", {
        headers: { "x-cron-secret": "wrong" },
      })
    );
    expect(badSecret.status).toBe(401);

    const goodHeader = await getCronDaily(
      new Request("http://localhost:3000/api/cron/daily", {
        headers: { "x-cron-secret": "cron-secret-123" },
      })
    );
    expect(goodHeader.status).toBe(200);
    const body = await goodHeader.json();
    expect(body.dateIst).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const goodBearer = await getCronDaily(
      new Request("http://localhost:3000/api/cron/daily", {
        headers: { authorization: "Bearer cron-secret-123" },
      })
    );
    expect(goodBearer.status).toBe(200);
  });

  it("neutralizes CSV formula injection and streams all records with X-Export-Total", async () => {
    expect(csvCell("=CMD|' /C calc'!A0")).toBe(`"'=CMD|' /C calc'!A0"`);
    expect(csvCell("+1+1")).toBe(`"'+1+1"`);
    expect(csvCell("-2+3")).toBe(`"'-2+3"`);
    expect(csvCell("@SUM(A1:A2)")).toBe(`"'@SUM(A1:A2)"`);
    expect(csvCell("  =1+1")).toBe(`"'  =1+1"`);
    expect(csvCell("\t=1+1")).toBe(`"'\t=1+1"`);
    expect(csvCell('He said "hi"')).toBe(`"He said ""hi"""`);

    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);
    const now = new Date("2026-12-22T09:00:00.000Z");
    store.leads.push({
      _id: new ObjectId(),
      name: "=SUM(1,1)",
      email: "a@example.com",
      phone: "9876543210",
      company: "Acme",
      budget: "50k - 2L",
      message: "Test",
      status: "new",
      createdAt: now,
      updatedAt: now,
    });

    const res = await getExport(new Request("http://localhost:3000/api/admin/export"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Export-Total")).toBe("1");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const text = await res.text();
    expect(text).toContain(`"'=SUM(1,1)"`);
  });

  it("rejects honeypot submissions silently without persisting a lead", async () => {
    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);

    const res = await postLead(
      jsonReq({
        name: "SpamBot",
        email: "bot@example.com",
        phone: "9876543210",
        company: "BotCorp",
        budget: "Under 50k",
        message: "Buy cheap links now",
        website: "https://spam.example.com",
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(store.leads.length).toBe(0);
  });

  it("blocks unauthenticated requests to all admin APIs with 401", async () => {
    isAuthed.mockResolvedValue(false);
    const id = String(new ObjectId());

    const listRes = await getAdminLeads(new Request("http://localhost:3000/api/admin/leads"));
    expect(listRes.status).toBe(401);

    const patchRes = await patchLead(
      new Request(`http://localhost:3000/api/admin/leads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "contacted" }),
      }),
      { params: Promise.resolve({ id }) }
    );
    expect(patchRes.status).toBe(401);

    const exportRes = await getExport(new Request("http://localhost:3000/api/admin/export"));
    expect(exportRes.status).toBe(401);
  });

  it("appends a timestamped entry to statusHistory on status change", async () => {
    const { db, store } = createInMemoryDb();
    getDb.mockResolvedValue(db);
    const id = new ObjectId();
    const createdAt = new Date("2026-12-22T08:00:00.000Z");
    store.leads.push({
      _id: id,
      name: "Geeta",
      email: "geeta@example.com",
      phone: "9876543210",
      company: "Acme",
      budget: "50k - 2L",
      message: "Need a site",
      status: "new",
      statusHistory: [{ status: "new", at: createdAt }],
      createdAt,
      updatedAt: createdAt,
    });

    const res = await patchLead(
      new Request(`http://localhost:3000/api/admin/leads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "contacted" }),
      }),
      { params: Promise.resolve({ id: String(id) }) }
    );
    expect(res.status).toBe(200);
    expect(store.leads[0].status).toBe("contacted");
    expect(store.leads[0].statusHistory.length).toBe(2);
    expect(store.leads[0].statusHistory[1].status).toBe("contacted");
    expect(store.leads[0].statusHistory[1].at).toBeInstanceOf(Date);
  });
});
