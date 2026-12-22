import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isAuthed } from "@/lib/auth";
import { buildLeadQuery } from "@/lib/query";

export const dynamic = "force-dynamic";

const CSV_HEADER = ["Name", "Email", "Phone", "Company", "Budget", "Message", "Status", "Created", "Updated"];

// Escape quotes, and neutralise spreadsheet formulas (=, +, -, @, tab, CR, leading whitespace)
export function csvCell(v) {
  let s = v instanceof Date ? v.toISOString() : String(v ?? "");
  if (/^\s*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

export async function GET(req) {
  if (!(await isAuthed())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store, private" } });
  }
  try {
    const sp = new URL(req.url).searchParams;
    const query = buildLeadQuery({ q: sp.get("q") || "", budget: sp.get("budget") || "", status: sp.get("status") || "" });
    const db = await getDb();
    const col = db.collection("leads");

    const total = await col.countDocuments(query);
    const cursor = col.find(query).sort({ createdAt: -1 }).batchSize(200);
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode(CSV_HEADER.map(csvCell).join(",") + "\r\n"));
          for await (const l of cursor) {
            const row = [l.name, l.email, l.phone, l.company, l.budget, l.message, l.status, l.createdAt, l.updatedAt]
              .map(csvCell)
              .join(",");
            controller.enqueue(encoder.encode(row + "\r\n"));
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        } finally {
          await cursor.close?.().catch(() => {});
        }
      },
      async cancel() {
        await cursor.close?.().catch(() => {});
      },
    });

    return new NextResponse(stream, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="leads.csv"',
        "Cache-Control": "no-store, private",
        "X-Export-Total": String(total),
      },
    });
  } catch (err) {
    console.error("GET /api/admin/export failed:", err?.message || err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: { "Cache-Control": "no-store, private" } });
  }
}
