/**
 * Which customers the dashboard may show — chosen per browser on the hidden
 * page /dashboard/setup (owner, 10 Dec 2026: "show the customer only their own
 * stats"). Saved in a signed cookie (scope-cookie.ts); the route passes the
 * members to process() (sales + returns) and runs stock-hold names through
 * scopeNamer(). A browser that was never set up gets DEFAULT_MEMBERS.
 * Tested in tests/scope.test.mjs.
 */
import { CLUSTERS } from "./clusters";

export const OTHER_CUSTOMER = "Other customer";

export const scopeKey = (s: string) => String(s ?? "").trim().replace(/\s+/g, " ").toUpperCase();

/** null = every customer. */
export type ScopeMembers = string[] | null;

/** Default — owner, 9 Dec 2026: Frontier Raas group, minus Frontier Clotth House. */
const group = CLUSTERS.find((c) => c.name === "Frontier Raas Group");
export const DEFAULT_MEMBERS: string[] = (group?.members ?? []).filter((m) => !/CLOTTH HOUSE/i.test(m));
/** Kept for older callers/tests. */
export const ONLY_MEMBERS = DEFAULT_MEMBERS;

/** Returns a function giving the name itself if in scope, otherwise "Other customer". */
export function scopeNamer(members: ScopeMembers): (name: string) => string {
  if (!members) return (n) => n;
  const keys = new Set(members.map(scopeKey));
  return (n) => (keys.has(scopeKey(n)) ? n : OTHER_CUSTOMER);
}

export const scopeName = scopeNamer(DEFAULT_MEMBERS);
