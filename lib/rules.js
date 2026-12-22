// Pure helper functions (easy to unit test).
export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const RATE_LIMIT = 5;

export function duplicateFilter(email, phone, now = Date.now()) {
  return {
    $or: [{ email }, { phone }],
    createdAt: { $gte: new Date(now - WINDOW_MS) },
  };
}

export function dedupLockIds(email, phone) {
  // Canonical sorted order prevents deadlocks when acquiring both locks.
  return [`email:${email}`, `phone:${phone}`].sort();
}

export function isRateLimited(count, limit = RATE_LIMIT) {
  return count > limit;
}

export function hourBucket(now = Date.now()) {
  return Math.floor(now / 3600000);
}

export function getClientIp(req) {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = req.headers.get("x-forwarded-for") || "";
  const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
  // Prefer the rightmost hop when behind a single trusted proxy (e.g. Vercel).
  if (parts.length > 0) return parts[parts.length - 1];
  return "unknown";
}
