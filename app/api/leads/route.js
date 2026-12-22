import crypto from "crypto";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { validateLead } from "@/lib/validation";
import { duplicateFilter, dedupLockIds, isRateLimited, hourBucket, getClientIp } from "@/lib/rules";

const LOCK_TTL_MS = 10_000;
const LOCK_RETRIES = 6;
const LOCK_RETRY_DELAY_MS = 40;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function acquireDedupLocks(locksCol, lockIds, ownerToken) {
  const acquired = [];
  try {
    for (const id of lockIds) {
      let locked = false;
      for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + LOCK_TTL_MS);
        try {
          await locksCol.insertOne({ _id: id, ownerToken, expiresAt, createdAt: now });
          locked = true;
          break;
        } catch (err) {
          if (err?.code !== 11000) throw err;
          // Attempt to steal an expired lease atomically and verify ownership.
          const stolen = await locksCol.findOneAndUpdate(
            { _id: id, expiresAt: { $lt: now } },
            { $set: { ownerToken, expiresAt, createdAt: now } },
            { returnDocument: "after" }
          );
          if (stolen && stolen.ownerToken === ownerToken) {
            locked = true;
            break;
          }
          if (attempt < LOCK_RETRIES - 1) {
            await sleep(LOCK_RETRY_DELAY_MS * (attempt + 1));
          }
        }
      }
      if (!locked) {
        if (acquired.length > 0) {
          await locksCol.deleteMany({ _id: { $in: acquired }, ownerToken });
        }
        return null;
      }
      acquired.push(id);
    }
    return acquired;
  } catch (err) {
    if (acquired.length > 0) {
      await locksCol.deleteMany({ _id: { $in: acquired }, ownerToken }).catch(() => {});
    }
    throw err;
  }
}

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  // Honeypot: bots fill the hidden field. Pretend success, save nothing.
  if (typeof body.website === "string" && body.website.trim().length > 0) {
    return NextResponse.json({ ok: true });
  }

  // Server-side validation (never trust the browser)
  const { ok, errors, data } = validateLead(body);
  if (!ok) return NextResponse.json({ errors }, { status: 400 });

  let locksCol = null;
  let acquiredLocks = null;
  const ownerToken = crypto.randomUUID();

  try {
    const ip = getClientIp(req);
    const db = await getDb();

    // Rate limit: 5 per IP per hour (stored in Mongo so it works on serverless)
    const bucket = hourBucket();
    const rl = await db.collection("ratelimits").findOneAndUpdate(
      { _id: `${ip}:${bucket}` },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 2) * 3600000) } },
      { upsert: true, returnDocument: "after" }
    );
    if (isRateLimited(rl?.count ?? 0)) {
      return NextResponse.json({ error: "Too many submissions. Try again later." }, { status: 429 });
    }

    locksCol = db.collection("lead_dedup_locks");
    const lockIds = dedupLockIds(data.email, data.phone);
    acquiredLocks = await acquireDedupLocks(locksCol, lockIds, ownerToken);
    if (!acquiredLocks) {
      return NextResponse.json(
        { error: "A similar submission is currently being processed. Please retry in a moment." },
        { status: 409 }
      );
    }

    const now = new Date();
    const leads = db.collection("leads");
    const matches = await leads
      .find(duplicateFilter(data.email, data.phone, now.getTime()))
      .sort({ createdAt: -1 })
      .toArray();

    const emailMatch = matches.find((m) => m.email === data.email);
    const phoneMatch = matches.find((m) => m.phone === data.phone);

    // Never silently merge two different existing leads when email and phone collide.
    if (emailMatch && phoneMatch && String(emailMatch._id) !== String(phoneMatch._id)) {
      return NextResponse.json(
        {
          error: "Submitted email and phone match two different recent leads. Please contact us directly.",
          code: "DUPLICATE_CONFLICT",
        },
        { status: 409 }
      );
    }

    const existing = emailMatch || phoneMatch || null;
    if (existing) {
      await leads.updateOne({ _id: existing._id }, { $set: { ...data, updatedAt: now } });
      return NextResponse.json({ ok: true, updated: true });
    }

    await leads.insertOne({
      ...data,
      status: "new",
      statusHistory: [{ status: "new", at: now }],
      createdAt: now,
      updatedAt: now,
    });
    return NextResponse.json({ ok: true, updated: false }, { status: 201 });
  } catch (err) {
    console.error("POST /api/leads failed:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    if (locksCol && acquiredLocks && acquiredLocks.length > 0) {
      await locksCol.deleteMany({ _id: { $in: acquiredLocks }, ownerToken }).catch(() => {});
    }
  }
}
