import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/db";
import { isAuthed } from "@/lib/auth";
import { STATUSES } from "@/lib/query";
import { buildQualifiedIdempotencyKey, sendQualifiedWebhook } from "@/lib/webhook";

export const dynamic = "force-dynamic";

export async function PATCH(req, { params }) {
  if (!(await isAuthed())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!ObjectId.isValid(id)) return NextResponse.json({ error: "Bad id" }, { status: 400 });

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  if (!STATUSES.includes(body.status)) return NextResponse.json({ error: "Bad status" }, { status: 400 });

  let statusUpdated = false;
  try {
    const db = await getDb();
    const leads = db.collection("leads");
    const objectId = new ObjectId(id);
    const now = new Date();
    const isQualifying = body.status === "qualified";
    const eventId = isQualifying ? buildQualifiedIdempotencyKey({ _id: objectId }, now) : null;

    // Atomic transition guard prevents duplicate statusHistory entries.
    // For "qualified", record qualifiedWebhookPending=true and qualifiedWebhookEventId on the
    // lead itself so a retry or cron reconciliation can recreate a missing outbox event.
    const setFields = isQualifying
      ? {
          status: body.status,
          updatedAt: now,
          qualifiedWebhookPending: true,
          qualifiedWebhookEventId: eventId,
        }
      : {
          status: body.status,
          updatedAt: now,
          qualifiedWebhookPending: false,
        };

    const updated = await leads.findOneAndUpdate(
      { _id: objectId, status: { $ne: body.status } },
      {
        $set: setFields,
        $push: { statusHistory: { status: body.status, at: now } },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      const existing = await leads.findOne({ _id: objectId });
      if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

      // Recovery path: if the lead is already "qualified" but its outbox insert previously
      // failed (qualifiedWebhookPending=true), retry enqueuing and sending the SAME event ID.
      if (isQualifying && existing.qualifiedWebhookPending) {
        statusUpdated = true;
        const webhook = await sendQualifiedWebhook(existing);
        return NextResponse.json({ ok: true, recovered: true, webhook });
      }
      return NextResponse.json({ ok: true, unchanged: true });
    }

    statusUpdated = true;
    let webhook;
    if (isQualifying) {
      webhook = await sendQualifiedWebhook(updated, now);
    }
    return NextResponse.json({ ok: true, ...(webhook ? { webhook } : {}) });
  } catch (err) {
    console.error("PATCH /api/admin/leads/[id] failed:", err?.message || err);
    if (statusUpdated) {
      return NextResponse.json(
        {
          error: "Status updated, but failed to persist webhook outbox event. Retry this update or wait for daily reconciliation.",
          statusUpdated: true,
        },
        { status: 500 }
      );
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
