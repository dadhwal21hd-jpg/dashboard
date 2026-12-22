/**
 * Backs the hidden page /dashboard/setup: lists customers/clusters and saves
 * which ones this browser's dashboard may show (see src/lib/scope.ts).
 * Needs Google sign-in and, when MASTER_UNLOCK_CODE is set, that code.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { fetchSheetRows, fetchReturnsRows } from "@/lib/sheets";
import { foldPartyAliases, fetchSalesBuyers, salesFromSupabase } from "@/lib/oracle";
import { unstable_cache } from "next/cache";
import { process as runProcessor, viewBrandNames, isExcludedBuyer } from "@/lib/processor";
import { DROP_BRANDS, VERSION } from "@/lib/dashboard-data";
import { CLUSTERS } from "@/lib/clusters";
import { scopeKey, DEFAULT_MEMBERS } from "@/lib/scope";
import { SCOPE_COOKIE, SCOPE_COOKIE_MAX, encodeScope, readScope } from "@/lib/scope-cookie";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const noStore = { "Cache-Control": "no-store" };

/** Every customer with sales, pieces dispatched — same sales source and brands
 *  as the dashboard, so every customer it could show is listed. */
async function computeCustomers(): Promise<{ name: string; qty: number }[]> {
  let customers: { name: string; qty: number }[];
  if (salesFromSupabase()) {
    // Buyer + quantity only (~4 s, vs ~18 s for full lines). Pieces are
    // dispatched, not net of returns — the list is only for picking.
    const rows = await foldPartyAliases((await fetchSalesBuyers(false, viewBrandNames(DROP_BRANDS))).rows, false);
    const byName = new Map<string, { spellings: Map<string, number>; qty: number }>();
    for (const r of rows) {
      const name = String(r["Buyer Name"] ?? "").trim();
      if (!name || isExcludedBuyer(name)) continue;
      const e = byName.get(scopeKey(name)) ?? { spellings: new Map<string, number>(), qty: 0 };
      e.spellings.set(name, (e.spellings.get(name) ?? 0) + 1);
      e.qty += Number(r["Quantity"]) || 0;
      byName.set(scopeKey(name), e);
    }
    // Same spelling the dashboard uses: the one on the most lines.
    customers = [...byName.values()].map((e) => ({
      name: [...e.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0],
      qty: Math.round(e.qty),
    }));
  } else {
    const [{ rows: s }, { rows: r }] = await Promise.all([fetchSheetRows(false), fetchReturnsRows(false)]);
    const [rows, returnRows] = await Promise.all([foldPartyAliases(s, false), foldPartyAliases(r, false)]);
    customers = runProcessor(rows, returnRows, { dropBrands: DROP_BRANDS }).customers.map((c) => ({ name: c.name, qty: c.qty }));
  }
  if (!customers.length) throw new Error("No customers read"); // never store an empty list
  return customers.sort((a, b) => b.qty - a.qty);
}

/** Kept in Vercel's Data Cache; an hour-old list is served at once and rebuilt behind it. */
const customerList = unstable_cache(computeCustomers, ["setup-customers", VERSION], { revalidate: 3600 });

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: noStore });

  const body = await req.json().catch(() => ({}));
  const need = process.env.MASTER_UNLOCK_CODE || "";
  if (need && String(body?.code ?? "") !== need) {
    return NextResponse.json({ error: "Wrong code" }, { status: 403, headers: noStore });
  }

  if (body?.action === "save") {
    let members: string[] | null;
    if (body.members === "*") members = null;
    else if (Array.isArray(body.members)) {
      const seen = new Set<string>();
      members = body.members
        .map((m: unknown) => String(m ?? "").trim())
        .filter((m: string) => m && !seen.has(scopeKey(m)) && seen.add(scopeKey(m)));
      if (!members!.length) return NextResponse.json({ error: "Pick at least one customer" }, { status: 400, headers: noStore });
    } else return NextResponse.json({ error: "Nothing picked" }, { status: 400, headers: noStore });

    const value = encodeScope(members);
    if (value.length > SCOPE_COOKIE_MAX) {
      return NextResponse.json({ error: "Too many customers picked — pick fewer, or choose Everyone" }, { status: 400, headers: noStore });
    }
    const res = NextResponse.json({ ok: true, members }, { headers: noStore });
    res.cookies.set(SCOPE_COOKIE, value, {
      httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
      path: "/", maxAge: 365 * 24 * 60 * 60,
    });
    return res;
  }

  // Default action: the choices (stored, so the page opens at once).
  const customers = await customerList();
  const byKey = new Map(customers.map((c) => [scopeKey(c.name), c.name]));
  const clusters = CLUSTERS
    .map((c) => ({ name: c.name, members: c.members.map((m) => byKey.get(scopeKey(m))).filter((m): m is string => !!m) }))
    .filter((c) => c.members.length);

  const saved = readScope(req.cookies.get(SCOPE_COOKIE)?.value);
  return NextResponse.json({
    saved: saved ? saved.members : undefined, // undefined = never set up
    defaultMembers: DEFAULT_MEMBERS,
    customers,
    clusters,
  }, { headers: noStore });
}
