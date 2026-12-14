// "No other party name should appear" — owner, 9 Dec 2026.
// Runs the real TypeScript (Node strips the types) on sample sheet rows from
// several buyers and checks that only the Frontier Raas group survives.
// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

// The lib files import "./clusters" without an extension (bundler style).
registerHooks({
  resolve(spec, ctx, next) {
    try { return next(spec, ctx); }
    catch (e) { if (/^\.\.?\//.test(spec) && !/\.\w+$/.test(spec)) return next(spec + ".ts", ctx); throw e; }
  },
});
const { ONLY_MEMBERS, scopeName, OTHER_CUSTOMER } = await import("../src/lib/scope.ts");
const { process } = await import("../src/lib/processor.ts");
const { CLUSTERS } = await import("../src/lib/clusters.ts");

const ALLOWED = ["FRONTIER RAAS (P) LTD", "GNE EXPORTS"];
const OUTSIDERS = [
  "FRONTIER CLOTTH HOUSE PVT.LTD (Front Phg)", // in the group, left out by the owner
  "SEASONS ENTERPRISES PVT LTD",
  "ROOP KALA",
  "SEEMA CHHABRA JI [C/O NITTU SIR]",
];

const sale = (buyer, design, bill, date) => ({
  "Item Description": "KK GOWN", Design: design, ArtSize: "L", "Buyer Name": buyer,
  "Bill No.": bill, "Bill Dt.": date, "": "", Quantity: "1", BP: "9,999.00", "MFG Lot": "",
});
const ret = (buyer, design, bill, date) => ({
  "Item Description": "KK GOWN", Design: design, "Buyer Name": buyer,
  "Bill No.": bill, "Bill Dt.": date, Quantity: "1", Rate: "9,999.00",
});

function run() {
  const buyers = [...ALLOWED, "frontier  raas (p) ltd", ...OUTSIDERS];
  const sales = buyers.flatMap((b, i) => [
    sale(b, "G-SG.10026", String(100 + i), "8/Aug/2026"),
    sale(b, "G-AK.40175", String(200 + i), "16/Nov/2026"),
  ]);
  const returns = buyers.map((b, i) => ret(b, "G-SG.10026", String(300 + i), "20/Aug/2026"));
  return process(sales, returns, { dropBrands: ["labotanica", "unstitched"], onlyCustomers: ONLY_MEMBERS });
}

test("the allowed list is Frontier Raas + GNE, without Frontier Clotth House", () => {
  const keys = ONLY_MEMBERS.map((m) => m.toUpperCase());
  for (const n of ALLOWED) assert.ok(keys.includes(n), `${n} missing`);
  assert.ok(!keys.some((m) => m.includes("CLOTTH HOUSE")), "Clotth House must be left out");
});

test("no other buyer survives in sales, returns or any summary", () => {
  const data = run();
  const names = new Set([...data.raw, ...data.returns_raw].map((r) => r.c));
  assert.deepEqual([...names].sort(), [...ALLOWED].sort());
  const blob = JSON.stringify(data).toUpperCase();
  for (const o of OUTSIDERS) assert.ok(!blob.includes(o.toUpperCase()), `${o} leaked into the data`);
  // every other group's name stays out too
  for (const c of CLUSTERS) if (c.name !== "Frontier Raas Group")
    assert.ok(!blob.includes(c.name.toUpperCase()), `group ${c.name} leaked`);
  // the allowed customers' sales are all still there (2 each, the lower-case spelling folded in)
  const fr = data.raw.filter((r) => r.c === "FRONTIER RAAS (P) LTD").reduce((t, r) => t + r.q, 0);
  assert.equal(fr, 4);
});

test("stock holds: allowed names kept, everyone else is 'Other customer'", () => {
  assert.equal(scopeName("FRONTIER RAAS (P) LTD"), "FRONTIER RAAS (P) LTD");
  assert.equal(scopeName("  gne   exports "), "  gne   exports ");
  for (const o of [...OUTSIDERS, "Ria Boutique", "Shopify", ""]) assert.equal(scopeName(o), OTHER_CUSTOMER);
});

test("the page itself has no customer or group name written into it", () => {
  const page = readFileSync(new URL("../public/dashboard_template.html", import.meta.url), "utf8").toUpperCase();
  const others = CLUSTERS.flatMap((c) => [c.name, ...c.members])
    .filter((n) => !ALLOWED.includes(n.toUpperCase()) && n !== "Frontier Raas Group" && n.length > 3);
  const found = others.filter((n) => page.includes(n.toUpperCase()));
  assert.deepEqual(found, []);
});

// Per-browser scope picked on /dashboard/setup — owner, 10 Dec 2026.
globalThis.process.env.NEXTAUTH_SECRET ||= "test-secret";
const { scopeNamer, DEFAULT_MEMBERS } = await import("../src/lib/scope.ts");
const { encodeScope, decodeScope, readScope } = await import("../src/lib/scope-cookie.ts");

test("a different pick shows only that customer", () => {
  const buyers = [...ALLOWED, ...OUTSIDERS];
  const sales = buyers.map((b, i) => sale(b, "G-SG.10026", String(100 + i), "8/Aug/2026"));
  const returns = buyers.map((b, i) => ret(b, "G-SG.10026", String(300 + i), "20/Aug/2026"));
  const data = process(sales, returns, { onlyCustomers: ["roop  kala"] });
  const names = new Set([...data.raw, ...data.returns_raw].map((r) => r.c));
  assert.deepEqual([...names], ["ROOP KALA"]);
  const blob = JSON.stringify(data).toUpperCase();
  for (const o of [...ALLOWED, ...OUTSIDERS.filter((o) => o !== "ROOP KALA")]) {
    assert.ok(!blob.includes(o.toUpperCase()), `${o} leaked`);
  }
  const name = scopeNamer(["Roop Kala"]);
  assert.equal(name("ROOP KALA"), "ROOP KALA");
  assert.equal(name("FRONTIER RAAS (P) LTD"), OTHER_CUSTOMER);
});

test("saved scope: round trip, everyone, and a tampered or missing cookie falls back to the default", () => {
  assert.deepEqual(decodeScope(encodeScope(["ROOP KALA"])), ["ROOP KALA"]);
  assert.equal(decodeScope(encodeScope(null)), null);
  assert.equal(scopeNamer(null)("ANYONE"), "ANYONE");
  assert.deepEqual(decodeScope(undefined), DEFAULT_MEMBERS);
  const good = encodeScope(["ROOP KALA"]);
  const forged = Buffer.from(JSON.stringify("*")).toString("base64url") + good.slice(good.lastIndexOf("."));
  assert.equal(readScope(forged), null);
  assert.deepEqual(decodeScope(forged), DEFAULT_MEMBERS);
  assert.deepEqual(decodeScope("garbage"), DEFAULT_MEMBERS);
});
