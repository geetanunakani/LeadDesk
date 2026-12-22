import { MongoClient } from "mongodb";

let cached = global._mongo;
if (!cached) cached = global._mongo = { promise: null, indexPromise: null };

export async function getDb() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not configured");

  if (!cached.promise) {
    cached.promise = new MongoClient(uri).connect().catch((err) => {
      cached.promise = null;
      throw err;
    });
  }
  const client = await cached.promise;
  // Respect database name in MONGODB_URI if provided, otherwise default to "leaddesk".
  const dbName = client.options?.dbName || "leaddesk";
  const db = client.db(dbName);

  if (!cached.indexPromise) {
    cached.indexPromise = Promise.all([
      db.collection("leads").createIndex({ email: 1, createdAt: -1 }),
      db.collection("leads").createIndex({ phone: 1, createdAt: -1 }),
      db.collection("leads").createIndex({ createdAt: -1 }),
      db.collection("leads").createIndex({ status: 1, createdAt: -1 }),
      db.collection("leads").createIndex({ status: 1, qualifiedWebhookPending: 1, updatedAt: 1 }),
      db.collection("leads").createIndex({ budget: 1, createdAt: -1 }),
      db.collection("ratelimits").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("lead_dedup_locks").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("webhook_outbox").createIndex({ status: 1, processingUntil: 1, createdAt: 1 }),
      db.collection("webhook_failures").createIndex({ resolved: 1, deadLetter: 1, createdAt: 1 }),
    ]).catch((err) => {
      cached.indexPromise = null;
      throw err;
    });
  }
  await cached.indexPromise;
  return db;
}
