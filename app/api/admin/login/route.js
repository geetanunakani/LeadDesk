import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { makeToken, passwordMatches, COOKIE_NAME, SESSION_COOKIE_OPTIONS, TTL_MS } from "@/lib/auth";
import { getClientIp, hourBucket } from "@/lib/rules";

export const MAX_FAILED_ATTEMPTS = 10;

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

  try {
    const ip = getClientIp(req);
    const db = await getDb();
    const bucket = hourBucket();
    const key = `login:${ip}:${bucket}`;
    const rateLimits = db.collection("ratelimits");

    // Atomically reserve a slot BEFORE checking the password, strictly bounded to
    // [0, MAX_FAILED_ATTEMPTS]: if the doc already exists at the cap, upsert throws
    // E11000 so rejected 429 requests never inflate the counter.
    let reserved = false;
    try {
      const rl = await rateLimits.findOneAndUpdate(
        { _id: key, count: { $lt: MAX_FAILED_ATTEMPTS } },
        { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 2) * 3600000) } },
        { upsert: true, returnDocument: "after" }
      );
      reserved = Boolean(rl && rl.count <= MAX_FAILED_ATTEMPTS);
    } catch (err) {
      if (err?.code === 11000) {
        return NextResponse.json({ error: "Too many attempts" }, { status: 429 });
      }
      throw err;
    }
    if (!reserved) {
      return NextResponse.json({ error: "Too many attempts" }, { status: 429 });
    }

    if (typeof body.password !== "string" || !passwordMatches(body.password)) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }

    // Release only our own reserved slot; guard with count > 0 so it can never go negative.
    await rateLimits.updateOne({ _id: key, count: { $gt: 0 } }, { $inc: { count: -1 } });

    const res = NextResponse.json({ ok: true });
    res.cookies.set(COOKIE_NAME, makeToken(), {
      ...SESSION_COOKIE_OPTIONS,
      maxAge: TTL_MS / 1000,
    });
    return res;
  } catch (err) {
    console.error("POST /api/admin/login failed:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
