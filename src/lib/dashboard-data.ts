/**
 * The dashboard's numbers for one customer scope, kept in Vercel's Data Cache
 * so the page opens at once (owner, 22 Dec 2026: "always instant" — show the
 * last copy straight away, fetch fresh numbers behind it). Shared by every
 * server instance, unlike the 5-minute memory caches in oracle.ts / sheets.ts.
 *
 * - A copy older than STALE_AFTER is still served at once; Next rebuilds it in
 *   the background (unstable_cache's stale-while-revalidate), so the next open
 *   is fresh. The page shows "Numbers as of …" and offers newer ones.
 * - `force` (↻ Refresh) throws the copy away and waits for a fresh read.
 * - A failed read never replaces a good copy (the build throws; Next keeps the
 *   old one).
 * - Keyed by VERSION, bumped by hand when the data's shape changes, so a
 *   deploy keeps every stored copy.
 * - A copy over MAX_B64 (the "everyone" scope, ~1.5 MB compressed) is not
 *   stored — Vercel's Data Cache takes at most 2 MB an item. It is read fresh,
 *   as before.
 */
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress, constants as Z } from "node:zlib";
import { unstable_cache, revalidateTag } from "next/cache";
import { fetchSheetRows, fetchReturnsRows } from "./sheets";
import { foldPartyAliases, partyNameFolder, fetchBrandedSales, salesFromSupabase } from "./oracle";
import { process as runProcessor, viewBrandNames, type Brand } from "./processor";
import { fetchDesignMap, clearDesignCache } from "./designs";
import { fetchStockMap } from "./stock";
import { scopeKey, scopeNamer, type ScopeMembers } from "./scope";

const br = promisify(brotliCompress);
const unbr = promisify(brotliDecompress);

/** Seconds before a stored copy counts as old and is rebuilt in the background. */
const STALE_AFTER = 60;
const MAX_B64 = 1_900_000;
/** Bump when the shape of the stored data changes (processor.ts / types.ts output,
 *  or the setup list): stored copies of an older shape are then never served.
 *  Not keyed by deployment — that wiped every customer's copy on each deploy
 *  and made their next open wait for a full read (22 Dec 2026). */
export const VERSION = "data-2"; // data-2: raw rows drop `d` when it equals `dt`

// Fabric (Labotanica) and suits (Unstitched) were off 11 Nov – 14 Dec 2026; list a brand here to switch it off again.
// It is dropped from sales and returns, and left out of the Supabase read.
export const DROP_BRANDS: Brand[] = []; // all brands shown — owner, 14 Dec 2026

type Stored = { at: string; b64: string };
class TooBig extends Error { constructor(public value: Stored) { super("dashboard copy too big to cache"); } }

/** The returns sheet, shared by every instance and scope (Data Cache, rebuilt
 *  behind a 5-minute-old copy) — read whole from Google it took 1.8-4.4 s of
 *  every cold build. An empty read is never stored (fetchReturnsRows never
 *  throws; empty = failed). */
const cachedReturns = unstable_cache(async () => {
  const r = await fetchReturnsRows(true);
  if (!r.rows.length) throw new Error("returns read came back empty");
  return r;
}, ["returns-sheet", VERSION], { revalidate: 300, tags: ["returns-sheet"] });

async function sharedReturns(force: boolean) {
  if (force) return fetchReturnsRows(true); // ↻ Refresh: the tag was expired outside the build
  try { return await cachedReturns(); } catch { return fetchReturnsRows(false); }
}

/** Scopes whose next build must skip every memory cache (↻ Refresh). */
const forceNext = new Set<string>();

/** Everything on the page that is the same for every viewer of this scope, as JSON. */
async function build(members: ScopeMembers, force: boolean): Promise<{ json: string; at: string }> {
  const scopeName = scopeNamer(members);
  // Sales: the DASH sheet tab, or — with SALES_SOURCE=supabase — the Oracle
  // ledger views in Supabase (owner, 14 Dec 2026), reading only the scope's
  // customers. Returns stay on the sheet either way. Buyer spellings are
  // merged through party_aliases.
  const [{ rows: salesRows, fetchedAt, fromCache }, { rows: retRows }, designMap, { stock: stockMap, held: heldMap }] = await Promise.all([
    salesFromSupabase() ? fetchBrandedSales(force, viewBrandNames(DROP_BRANDS), members) : fetchSheetRows(force),
    sharedReturns(force),
    fetchDesignMap(false), // never force here: revalidateTag can't run inside a cached build
    fetchStockMap(force),
  ]);
  const [rows, returnRows, foldName] = await Promise.all([
    foldPartyAliases(salesRows, force),
    foldPartyAliases(retRows, force),
    partyNameFolder(),
  ]);
  const data = runProcessor(rows, returnRows, {
    dropBrands: DROP_BRANDS,
    ...(members ? { onlyCustomers: members } : {}),
  });

  const ordered = new Set(data.raw.map((r) => r.sn));
  const stock: Record<string, number> = {};
  for (const [sn, qty] of Object.entries(stockMap)) if (ordered.has(sn)) stock[sn] = qty;
  // Who each style's stock is held for (open orders), names spelled as in sales.
  const held: Record<string, [string, number][]> = {};
  for (const [sn, list] of Object.entries(heldMap)) {
    if (ordered.has(sn)) held[sn] = list.map(([c, q]) => [scopeName(foldName(c)), q]);
  }
  const at = new Date(fetchedAt).toISOString();
  const json = JSON.stringify({
    ...data,
    _fetched_at: at,
    _from_cache: fromCache,
    _designs: Object.keys(designMap).filter((sn) => ordered.has(sn)),
    _stock: stock,
    _stock_held: held,
  });
  return { json, at };
}

function hashOf(members: ScopeMembers): string {
  const k = members ? [...new Set(members.map(scopeKey))].sort().join("\n") : "*";
  return createHash("sha1").update(k).digest("hex").slice(0, 16);
}

function cachedFor(members: ScopeMembers, h: string) {
  return unstable_cache(async (): Promise<Stored> => {
    const { json, at } = await build(members, forceNext.delete(h));
    const b64 = (await br(Buffer.from(json), { params: { [Z.BROTLI_PARAM_QUALITY]: 5 } })).toString("base64");
    if (b64.length > MAX_B64) throw new TooBig({ at, b64 });
    return { at, b64 };
  }, ["dash-copy", VERSION, h], { revalidate: STALE_AFTER, tags: [`dash-${h}`] });
}

/** The scope's page data (JSON text) and when its sales were read. */
export async function getDashboardData(members: ScopeMembers, force = false): Promise<{ json: string; at: string; stored: boolean }> {
  const h = hashOf(members);
  if (force) {
    forceNext.add(h);
    clearDesignCache();
    revalidateTag("returns-sheet", { expire: 0 });
    revalidateTag(`dash-${h}`, { expire: 0 });
  }
  let s: Stored;
  let stored = true;
  try {
    s = await cachedFor(members, h)();
  } catch (e) {
    if (!(e instanceof TooBig)) throw e;
    s = e.value;
    stored = false;
  } finally {
    forceNext.delete(h);
  }
  return { at: s.at, stored, json: (await unbr(Buffer.from(s.b64, "base64"))).toString() };
}

/** Only when the scope's stored copy was read — for the page's "newer numbers" check. */
export async function getDashboardAt(members: ScopeMembers): Promise<string> {
  const h = hashOf(members);
  try { return (await cachedFor(members, h)()).at; }
  catch (e) { if (e instanceof TooBig) return e.value.at; throw e; }
}
