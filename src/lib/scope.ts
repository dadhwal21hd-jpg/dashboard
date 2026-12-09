/**
 * Which customers the dashboard may show at all — owner, 9 Dec 2026: the
 * Frontier Raas group only, minus Frontier Clotth House. "No other party name
 * should appear." The route passes ONLY_MEMBERS to process() (sales + returns)
 * and runs stock-hold names through scopeName(). Tested in tests/scope.test.mjs.
 * Full version: git branch backup/all-customers-2026-12-09.
 */
import { CLUSTERS } from "./clusters";

export const OTHER_CUSTOMER = "Other customer";

export const scopeKey = (s: string) => String(s ?? "").trim().replace(/\s+/g, " ").toUpperCase();

const group = CLUSTERS.find((c) => c.name === "Frontier Raas Group");
export const ONLY_MEMBERS: string[] = (group?.members ?? []).filter((m) => !/CLOTTH HOUSE/i.test(m));
const ONLY_NAMES = new Set(ONLY_MEMBERS.map(scopeKey));

/** The name itself if the customer is in scope, otherwise "Other customer". */
export function scopeName(name: string): string {
  return ONLY_NAMES.has(scopeKey(name)) ? name : OTHER_CUSTOMER;
}
