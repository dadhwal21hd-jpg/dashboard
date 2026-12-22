/**
 * Supabase reads: sales from the Oracle ledger, Goods Returns (dormant), and
 * buyer-name merging.
 *
 *   SALES    `oracle_bill_lines_branded` (what Oracle sends today)
 *          + `oracle_gone_lines_branded` (lines Oracle removed, and the DASH
 *            lines — source 'dash' — that never reached its API). Together they
 *            cover 1 Apr 2021 to today. Owner, 14 Dec 2026.
 *   RETURNS  `oracle_gr_report`  (dormant — returns stay on the sheet until its
 *            uploader refreshes it daily)
 *   NAMES    `party_aliases`
 *
 * Rows are handed back in the sheet's header-keyed shape ("Item Description",
 * "Design", "Buyer Name", "Bill Dt.", …) so processor.ts has one input path.
 * Rules: see CLAUDE.md §2.
 */
import type { SheetRow } from "./types";

export function oracleConfigured(): boolean {
  return !!(process.env.PROJECT_URL && process.env.ANON_KEY);
}

const PAGE = 1000;          // PostgREST's max-rows cap on this project
// Pages fetched at once after the first. 20 covers the whole sales table
// (~18 pages) in one round; at 6 it took three rounds. Same requests either
// way — measured median 1.65 s -> 1.1 s for a cold read.
const CONCURRENCY = 20;
const CACHE_TTL_MS = 5 * 60 * 1000;

// Below this many return rows (or under half of the last good read) the table
// is treated as "mid-reload", not as "no returns".
const MIN_PLAUSIBLE_RETURNS = 300;

function creds() {
  const base = (process.env.PROJECT_URL || "").replace(/\/+$/, "");
  const key = process.env.ANON_KEY || "";
  return { base, headers: { apikey: key, Authorization: `Bearer ${key}` } };
}

/** Every row of a table. First request learns the exact total from
 *  Content-Range; the remaining pages go out in parallel batches. `order` must
 *  be a unique column — limit/offset over an unordered query can double-count
 *  or drop rows. Throws on any failure (never returns a partial table). */
async function readAll<T>(
  table: string, select: string, order: string,
  { filter = "", concurrency = CONCURRENCY }: { filter?: string; concurrency?: number } = {},
): Promise<T[]> {
  const { base, headers } = creds();
  // Only the first page asks for the row total: counting re-reads the whole
  // table/view, and on every page it doubled the database's work.
  const page = async (offset: number) => {
    const url = `${base}/rest/v1/${table}?select=${select}${filter}&order=${order}&limit=${PAGE}&offset=${offset}`;
    const init = { headers: offset === 0 ? { ...headers, Prefer: "count=exact" } : headers, cache: "no-store" as const };
    let res = await fetch(url, init);
    if (res.status >= 500) {
      // Usually a statement timeout while the database is busy — one more try.
      await new Promise((r) => setTimeout(r, 1500));
      res = await fetch(url, init);
    }
    if (!res.ok) throw new Error(`${table} read failed: ${res.status} ${await res.text()}`);
    const total = Number((res.headers.get("content-range") || "").split("/")[1]);
    return { rows: (await res.json()) as T[], total };
  };

  const first = await page(0);
  if (!Number.isFinite(first.total)) throw new Error(`${table}: no row total from Supabase`);
  const out: T[] = [...first.rows];

  const offsets: number[] = [];
  for (let o = first.rows.length; o < first.total; o += PAGE) offsets.push(o);
  for (let i = 0; i < offsets.length; i += concurrency) {
    const batch = await Promise.all(offsets.slice(i, i + concurrency).map(page));
    for (const b of batch) out.push(...b.rows);
  }
  // Rows can be added between the first and last page; a SHORT read is the bug.
  if (out.length < first.total) throw new Error(`${table}: read ${out.length} of ${first.total} rows`);
  return out;
}

// ── Party names ─────────────────────────────────────────────────────────────

/** Own-people accounts. The alias table folds a few of these into customers
 *  (e.g. "prakash ji" → "Dimple Fashion"), which would bury internal
 *  dispatches inside a real customer's revenue. They stay under their own
 *  names so they remain visible as internal. */
const INTERNAL_PARTIES = new Set([
  "PRAKASH JI", "ANKUR JI", "PATHAK JI", "KRITI MADAM HOUSE", "KRITI MAM",
  "JYOTI MAM HOUSE", "KRITI MAM FRIENDS", "MANOJ JI", "RAJA SIR",
]);

/** Same comparison key as WIP_HEART's party_alias._norm: trim, collapse
 *  whitespace, lowercase. */
const aliasKey = (n: string) => n.split(/\s+/).filter(Boolean).join(" ").toLowerCase();

async function loadAliases(): Promise<Map<string, string>> {
  const rows = await readAll<{ alias_normalized: string; canonical_name: string }>(
    "party_aliases", "alias_normalized,canonical_name", "alias_normalized",
  );
  const m = new Map<string, string>();
  for (const r of rows) {
    if (!r.canonical_name) continue;
    if (INTERNAL_PARTIES.has(r.alias_normalized.trim().toUpperCase())) continue;
    m.set(aliasKey(r.alias_normalized), r.canonical_name);
  }
  return m;
}

let aliasCache: { m: Map<string, string>; at: number } | null = null;

/** Renames "Buyer Name" through `party_aliases` on sales/return rows (sheet or
 *  Supabase). Never throws: with Supabase unset or unreachable the names stay
 *  as the source spells them (last good alias list is reused if there is one). */
export async function foldPartyAliases(rows: SheetRow[], force = false): Promise<SheetRow[]> {
  if (!rows.length) return rows;
  const fold = await partyNameFolder(force);
  return rows.map((r) => {
    const buyer = s(r["Buyer Name"]);
    const to = fold(buyer);
    return to !== buyer ? { ...r, "Buyer Name": to } : r;
  });
}

/** name → its party_aliases canonical name (or itself). Never throws. Used for
 *  sheet rows above and for the stock tables' "held for" customer names. */
export async function partyNameFolder(force = false): Promise<(name: string) => string> {
  if (!oracleConfigured()) return (n) => n;
  let m = aliasCache?.m;
  if (force || !aliasCache || Date.now() - aliasCache.at > CACHE_TTL_MS) {
    try {
      m = await loadAliases();
      aliasCache = { m, at: Date.now() };
    } catch (err) {
      console.error("party_aliases read failed:", err instanceof Error ? err.message : err);
    }
  }
  if (!m?.size) return (n) => n;
  const map = m;
  return (n) => map.get(aliasKey(n)) || n;
}

// ── Row shaping ─────────────────────────────────────────────────────────────

interface BillLine {
  line_key: string;
  Item_Description: string | null; Design: string | null; Buyer_Name: string | null;
  Bill_No: string | null; Bill_Dt: string | null; Remarks: string | null;
  Quantity: number | string | null; SP: number | string | null; brand: string | null;
}
interface GrLine {
  Item_Description: string | null; Design: string | null; Buyer_Name: string | null;
  Bill_No: string | null; Bill_Dt: string | null;
  Quantity: number | string | null; Rate: number | string | null;
}

const s = (v: unknown) => String(v ?? "").trim();

// ── Cache ───────────────────────────────────────────────────────────────────

interface Entry { rows: SheetRow[]; fetchedAt: number }
/** One copy per customer scope (+ brand switch-offs) — each browser's pick reads only its own customers. */
const salesCache = new Map<string, Entry>();
const SALES_CACHE_MAX = 12;
let returnsCache: Entry | null = null;
/** Last returns read that looked complete — what to keep showing while the
 *  table is mid-reload. */
let lastGoodReturns: Entry | null = null;

const fresh = (e: Entry | null) => !!e && Date.now() - e.fetchedAt < CACHE_TTL_MS;

// How the two views are read (measured 14 Dec 2026, 80k lines): "skip N rows"
// paging got slower the deeper it went (~1 s a page at 60k, timeouts with
// several at once) — 26-29 s for a full read. Instead each view is cut into
// date windows, and each window is read "after the last line_key seen", which
// costs ~0.35 s a page at any depth. One window per quarter, 10 at a time
// (21 Dec 2026: one per financial year left the current year's ~30 pages in a
// single queue; quarters read 131k narrow lines in ~3.7 s instead of 7.5 s).
const WINDOW_CONCURRENCY = 10;
const SALES_COLS = "line_key,Item_Description,Design,Buyer_Name,Bill_No,Bill_Dt,Remarks,Quantity,SP,brand";

async function getJSON<T>(url: string, init: RequestInit): Promise<{ rows: T[]; res: Response }> {
  let res = await fetch(url, init);
  if (res.status >= 500) {
    // Usually a statement timeout while the database is busy — one more try.
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(url, init);
  }
  if (!res.ok) throw new Error(`${url.split("?")[0].split("/").pop()} read failed: ${res.status} ${await res.text()}`);
  return { rows: (await res.json()) as T[], res };
}

/** All rows of a view matching `conds` (PostgREST conditions, ANDed), read in
 *  one window per quarter, each window paged by line_key. Checks each window
 *  against its own count, so a short read throws. */
async function readViewByYear<T extends { line_key: string } = BillLine>(
  view: string, conds: string[], cols = SALES_COLS,
): Promise<T[]> {
  const { base, headers } = creds();
  const init = { headers, cache: "no-store" as const };
  const where = (extra: string[]) => {
    const all = [...conds, ...extra].filter(Boolean);
    return all.length ? `&and=(${all.join(",")})` : "";
  };

  const fyStart = (y: number) => `${y}-04-01`;
  const now = new Date();
  const lastFy = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  // Quarters: Apr, Jul, Oct, Jan. The last one is open-ended.
  const qStart = (y: number, q: number) => (q < 3 ? `${y}-${String(4 + q * 3).padStart(2, "0")}-01` : `${y + 1}-01-01`);
  const windows: string[][] = [["or(Bill_Dt.is.null,Bill_Dt.lt.2021-04-01)"]];
  for (let y = 2021; y <= lastFy; y++) {
    for (let q = 0; q < 4; q++) {
      if (y === lastFy && q === 3) { windows.push([`Bill_Dt.gte.${qStart(y, q)}`]); break; }
      windows.push([`Bill_Dt.gte.${qStart(y, q)}`, `Bill_Dt.lt.${q < 3 ? qStart(y, q + 1) : fyStart(y + 1)}`]);
    }
  }

  // Each window's first page also asks for that window's count, so a short
  // read throws. (One count over the whole view with the buyer filter took
  // ~2.9 s — right at Supabase's 3 s limit for this key, so under load it was
  // cancelled and the whole read failed or took 8-12 s; 22 Dec 2026.)
  const readWindow = async (w: string[]) => {
    const out: T[] = [];
    let after = "";
    let total = NaN;
    for (;;) {
      const key = after ? `&line_key=gt.${encodeURIComponent(after)}` : "";
      const { rows, res } = await getJSON<T>(
        `${base}/rest/v1/${view}?select=${cols}${where(w)}${key}&order=line_key&limit=${PAGE}`,
        after ? init : { ...init, headers: { ...headers, Prefer: "count=exact" } });
      if (!after) total = Number((res.headers.get("content-range") || "").split("/")[1]);
      out.push(...rows);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].line_key;
    }
    // Lines can be added during the read; FEWER than the count is the bug.
    if (!Number.isFinite(total) || out.length < total) throw new Error(`${view}: read ${out.length} of ${total} rows (${w.join(" ")})`);
    return out;
  };

  const parts: T[][] = new Array(windows.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(WINDOW_CONCURRENCY, windows.length) }, async () => {
    while (next < windows.length) { const i = next++; parts[i] = await readWindow(windows[i]); }
  }));
  return parts.flat();
}

// Longest buyer condition sent to Supabase; a longer customer list reads
// everyone instead (the URL would get too long).
const MAX_BUYER_COND = 4000;

/** PostgREST condition matching every raw spelling of `members` — the names
 *  themselves, any capitals/spacing, and every party_aliases spelling that
 *  folds to one of them. Loose on purpose (contains-match, words joined by
 *  wildcards): reading a few extra lines is harmless, process() keeps only
 *  the members; missing one would lose sales. "" = read everyone. */
async function buyerCond(members: string[] | null | undefined, force: boolean): Promise<string> {
  if (!members?.length) return "";
  const key = (n: string) => n.trim().replace(/\s+/g, " ").toUpperCase();
  const want = new Set(members.map(key));
  const spellings = [...members];
  await partyNameFolder(force); // loads the alias list
  for (const [alias, canon] of aliasCache?.m ?? []) if (want.has(key(canon))) spellings.push(alias);
  const pats = new Set<string>();
  for (const n of spellings) {
    const words = n.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) pats.add(`*${words.join("*")}*`);
  }
  const quote = (p: string) => encodeURIComponent(`"${p.replace(/[\\"]/g, (c) => `\\${c}`)}"`);
  const cond = `or(${[...pats].map((p) => `Buyer_Name.ilike.${quote(p)}`).join(",")})`;
  return cond.length > MAX_BUYER_COND ? "" : cond;
}

/** Every sales line: the live ledger plus the removed-lines table (which holds
 *  the DASH history). Names are NOT folded here — the route folds them, same
 *  as sheet rows. `skipBrands` are view brand names ("RAAS-2", …) left out in
 *  the database to keep the read short; lines with no brand are always read.
 *  `onlyBuyers` (the dashboard's customer scope) reads just those customers'
 *  lines — 16k instead of 150k for the default Frontier view (15 Dec 2026).
 *  Throws if the read fails and there is no earlier copy to fall back on. */
export async function fetchBrandedSales(
  force = false, skipBrands: string[] = [], onlyBuyers?: string[] | null,
): Promise<{ rows: SheetRow[]; fetchedAt: number; fromCache: boolean }> {
  const brandCond = skipBrands.length
    ? `or(brand.is.null,brand.not.in.(${skipBrands.map((b) => `"${b}"`).join(",")}))`
    : "";
  const custCond = await buyerCond(onlyBuyers, force);
  const cacheKey = `${brandCond}|${custCond}`;
  const cached = salesCache.get(cacheKey) ?? null;
  if (!force && cached && fresh(cached)) return { ...cached, fromCache: true };

  try {
    // replaced_at: a DASH line whose bill later came from the API — the API
    // copy counts, this one doesn't (WIP_HEART's rule).
    const [live, gone] = await Promise.all([
      readViewByYear("oracle_bill_lines_branded", [brandCond, custCond]),
      readViewByYear("oracle_gone_lines_branded", [brandCond, custCond, "replaced_at.is.null"]),
    ]);
    const rows: SheetRow[] = [...live, ...gone].map((l) => ({
      "Item Description": s(l.Item_Description),
      "Design": s(l.Design),
      "Buyer Name": s(l.Buyer_Name),
      "Bill No.": s(l.Bill_No),
      "Bill Dt.": s(l.Bill_Dt),
      "Remarks": s(l.Remarks),
      "Quantity": s(l.Quantity),
      "BP": s(l.SP), // the column the processor reads as price; the value is SP
      "Brand": s(l.brand),
    }));
    if (!rows.length && !custCond) throw new Error("Supabase sales views returned no rows.");
    const entry = { rows, fetchedAt: Date.now() };
    salesCache.delete(cacheKey);
    salesCache.set(cacheKey, entry);
    while (salesCache.size > SALES_CACHE_MAX) salesCache.delete(salesCache.keys().next().value!);
    return { ...entry, fromCache: false };
  } catch (err) {
    if (!cached) throw err;
    console.error("Sales read failed, showing the previous copy:", err instanceof Error ? err.message : err);
    return { ...cached, fromCache: true };
  }
}

let buyersCache: { key: string; rows: SheetRow[]; fetchedAt: number } | null = null;

/** Every sales line's buyer and quantity only — for the setup page's customer
 *  list, which needs no more (about 4 s for 151k lines instead of ~18 s for
 *  the full lines, 21 Dec 2026). Same lines as fetchBrandedSales with everyone
 *  in scope. Names are NOT folded here. */
export async function fetchSalesBuyers(
  force = false, skipBrands: string[] = [],
): Promise<{ rows: SheetRow[]; fetchedAt: number }> {
  const brandCond = skipBrands.length
    ? `or(brand.is.null,brand.not.in.(${skipBrands.map((b) => `"${b}"`).join(",")}))`
    : "";
  if (!force && buyersCache?.key === brandCond && Date.now() - buyersCache.fetchedAt < CACHE_TTL_MS) return buyersCache;
  type Line = { line_key: string; Buyer_Name: string | null; Quantity: number | string | null };
  const cols = "line_key,Buyer_Name,Quantity";
  const [live, gone] = await Promise.all([
    readViewByYear<Line>("oracle_bill_lines_branded", [brandCond], cols),
    readViewByYear<Line>("oracle_gone_lines_branded", [brandCond, "replaced_at.is.null"], cols),
  ]);
  const rows: SheetRow[] = [...live, ...gone].map((l) => ({ "Buyer Name": s(l.Buyer_Name), "Quantity": s(l.Quantity) }));
  buyersCache = { key: brandCond, rows, fetchedAt: Date.now() };
  return buyersCache;
}

/** Where sales come from: "sheet" (DASH tab) unless SALES_SOURCE=supabase. */
export function salesFromSupabase(): boolean {
  return (process.env.SALES_SOURCE ?? "sheet").trim().toLowerCase() === "supabase";
}

async function readReturns(): Promise<SheetRow[]> {
  const [lines, aliases] = await Promise.all([
    readAll<GrLine>(
      "oracle_gr_report",
      "Item_Description,Design,Buyer_Name,Bill_No,Bill_Dt,Quantity,Rate",
      "id",
    ),
    loadAliases(),
  ]);
  return lines.map((l) => {
    const buyer = s(l.Buyer_Name);
    return {
      "Item Description": s(l.Item_Description),
      "Design": s(l.Design),
      "Buyer Name": aliases.get(aliasKey(buyer)) ?? buyer,
      "Bill No.": s(l.Bill_No),
      "Bill Dt.": s(l.Bill_Dt),
      "Quantity": s(l.Quantity),
      "Rate": s(l.Rate),
    };
  });
}

/** Goods Returns. Never throws: a returns problem must not take sales down. A
 *  read that is empty or far smaller than the last good one is the table being
 *  reloaded, so the previous figures stay on screen. */
export async function fetchOracleReturns(force = false): Promise<{ rows: SheetRow[]; fetchedAt: number; fromCache: boolean }> {
  if (!force && returnsCache && fresh(returnsCache)) return { ...returnsCache, fromCache: true };

  const floor = Math.max(MIN_PLAUSIBLE_RETURNS, lastGoodReturns ? lastGoodReturns.rows.length * 0.5 : 0);
  try {
    let rows = await readReturns();
    if (rows.length < floor) {
      // Mid-reload: give the loader a moment, then look once more.
      await new Promise((r) => setTimeout(r, 2000));
      rows = await readReturns();
    }
    if (rows.length < floor) {
      console.error(`Goods Return table looks mid-reload (${rows.length} rows, expected ≥ ${Math.round(floor)}); keeping previous figures.`);
      const keep = lastGoodReturns ?? { rows, fetchedAt: Date.now() };
      return { ...keep, fromCache: true };
    }
    returnsCache = lastGoodReturns = { rows, fetchedAt: Date.now() };
    return { ...returnsCache, fromCache: false };
  } catch (err) {
    console.error("Goods Return read failed:", err instanceof Error ? err.message : err);
    const keep = lastGoodReturns ?? { rows: [], fetchedAt: Date.now() };
    return { ...keep, fromCache: true };
  }
}
