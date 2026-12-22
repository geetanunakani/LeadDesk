import { NextResponse } from "next/server";
import crypto from "crypto";
import { getDb } from "@/lib/db";
import { retryFailedWebhooks } from "@/lib/webhook";

export const dynamic = "force-dynamic";

const IST_MS = 5.5 * 3600 * 1000;
const DAY_MS = 86400000;

function safeEqual(a, b) {
  const x = Buffer.from(a || "");
  const y = Buffer.from(b || "");
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function extractBearer(authHeader) {
  if (typeof authHeader !== "string") return "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

export async function GET(req) {
  const secret = process.env.CRON_SECRET || "";
  const header = req.headers.get("x-cron-secret") || "";
  // Vercel's built-in cron sends: Authorization: Bearer <CRON_SECRET>
  const bearer = extractBearer(req.headers.get("authorization") || "");
  if (!safeEqual(header, secret) && !safeEqual(bearer, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // "Yesterday" in Indian Standard Time (UTC+05:30)
    const todayStartIst = Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS - IST_MS;
    const start = new Date(todayStartIst - DAY_MS);
    const end = new Date(todayStartIst);
    const dateIst = new Date(start.getTime() + IST_MS).toISOString().slice(0, 10);

    const db = await getDb();
    const [r] = await db.collection("leads").aggregate([
      { $match: { createdAt: { $gte: start, $lt: end } } },
      {
        $facet: {
          total: [{ $count: "n" }],
          byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
          byBudget: [{ $group: { _id: "$budget", count: { $sum: 1 } } }],
        },
      },
    ]).toArray();

    const toObj = (arr) => Object.fromEntries(arr.map((x) => [x._id, x.count]));
    const webhookRetry = await retryFailedWebhooks();

    return NextResponse.json(
      {
        date: start.toISOString(),
        dateIst,
        total: r?.total[0]?.n || 0,
        byStatus: toObj(r?.byStatus || []),
        byBudget: toObj(r?.byBudget || []),
        webhookRetry,
      },
      { headers: { "Cache-Control": "no-store, private" } }
    );
  } catch (err) {
    console.error("GET /api/cron/daily failed:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
