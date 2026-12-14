/**
 * The per-browser customer scope (see scope.ts), kept in an httpOnly cookie
 * signed with NEXTAUTH_SECRET so it can't be edited by hand. Missing or
 * tampered cookie → DEFAULT_MEMBERS, never "everyone".
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { DEFAULT_MEMBERS, type ScopeMembers } from "./scope";

export const SCOPE_COOKIE = "lens_scope";
/** Browsers drop cookies over ~4 KB. */
export const SCOPE_COOKIE_MAX = 3800;

function mac(payload: string): string {
  const s = process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("NEXTAUTH_SECRET is required to sign the customer scope");
  return createHmac("sha256", s).update(`scope:${payload}`).digest("base64url");
}

export function encodeScope(members: ScopeMembers): string {
  const payload = Buffer.from(JSON.stringify(members ?? "*")).toString("base64url");
  return `${payload}.${mac(payload)}`;
}

/** The saved scope, or null for a missing/invalid cookie. */
export function readScope(value: string | undefined | null): { members: ScopeMembers } | null {
  if (!value) return null;
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = value.slice(0, dot);
  let expected: string;
  try { expected = mac(payload); } catch { return null; }
  const a = Buffer.from(value.slice(dot + 1));
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const v = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (v === "*") return { members: null };
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return { members: v };
  } catch { /* fall through */ }
  return null;
}

/** Members for this browser: the saved scope, else the default. */
export function decodeScope(value: string | undefined | null): ScopeMembers {
  const s = readScope(value);
  return s ? s.members : DEFAULT_MEMBERS;
}
