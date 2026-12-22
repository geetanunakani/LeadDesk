import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isAuthed } from "@/lib/auth";
import { buildLeadQuery } from "@/lib/query";

export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 500;

export async function GET(req) {
  if (!(await isAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store, private" } });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const query = buildLeadQuery({ q: sp.get("q") || "", budget: sp.get("budget") || "", status: sp.get("status") || "" });
    const rawLimit = Number(sp.get("limit"));
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT;
    const rawPage = Number(sp.get("page"));
    const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const skip = (page - 1) * limit;

    const db = await getDb();
    const col = db.collection("leads");
    const [leads, total] = await Promise.all([
      col.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      col.countDocuments(query),
    ]);

    return NextResponse.json(
      {
        leads: leads.map((l) => ({ ...l, _id: String(l._id) })),
        total,
        page,
        limit,
        hasMore: skip + leads.length < total,
      },
      { headers: { "Cache-Control": "no-store, private" } }
    );
  } catch (err) {
    console.error("GET /api/admin/leads failed:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: { "Cache-Control": "no-store, private" } });
  }
}
