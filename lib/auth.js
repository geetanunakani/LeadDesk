import crypto from "crypto";
import { cookies } from "next/headers";

export const COOKIE_NAME = "ld_session";
export const TTL_MS = 8 * 60 * 60 * 1000;

export const MIN_SESSION_SECRET_LENGTH = 32;

function getSessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(`SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters`);
  }
  return secret;
}

function sign(value) {
  return crypto.createHmac("sha256", getSessionSecret()).update(value).digest("hex");
}

export function makeToken() {
  const exp = String(Date.now() + TTL_MS);
  return `${exp}.${sign(exp)}`;
}

export function verifyToken(token) {
  if (typeof token !== "string" || !token) return false;
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < MIN_SESSION_SECRET_LENGTH) {
    return false;
  }
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [exp, sig] = parts;
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(exp));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return Number(exp) > Date.now();
}

// Fail closed if ADMIN_PASSWORD is unset/empty; hash both sides for constant-time compare.
export function passwordMatches(input) {
  const expected = process.env.ADMIN_PASSWORD;
  if (typeof input !== "string" || typeof expected !== "string" || expected.length === 0) {
    return false;
  }
  const h = (s) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(input), h(expected));
}

export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict",
  path: "/",
};

export async function isAuthed() {
  const c = await cookies();
  return verifyToken(c.get(COOKIE_NAME)?.value);
}
