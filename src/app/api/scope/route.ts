/**
 * Backs the hidden page /dashboard/setup: lists customers/clusters and saves
 * which ones this browser's dashboard may show (see src/lib/scope.ts).
 * Needs Google sign-in and, when MASTER_UNLOCK_CODE is set, that code.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { fetchSheetRows, fetchReturnsRows } from "@/lib/sheets";
import { foldPartyAliases, fetchBrandedSales, salesFromSupabase } from "@/lib/oracle";
import { process as runProcessor, viewBrandNames, type Brand } from "@/lib/processor";
import { CLUSTERS } from "@/lib/clusters";
import { scopeKey, DEFAULT_MEMBERS } from "@/lib/scope";
import { SCOPE_COOKIE, SCOPE_COOKIE_MAX, encodeScope, readScope } from "@/lib/scope-cookie";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const noStore = { "Cache-Control": "no-store" };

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

  // Default action: the choices.
  // Same sales source and brands as the dashboard route, so every customer it
  // could show is listed here.
  const dropBrands: Brand[] = []; // all brands shown — owner, 14 Dec 2026
  const [{ rows: s }, { rows: r }] = await Promise.all([
    salesFromSupabase() ? fetchBrandedSales(false, viewBrandNames(dropBrands)) : fetchSheetRows(false),
    fetchReturnsRows(false),
  ]);
  const [rows, returnRows] = await Promise.all([foldPartyAliases(s, false), foldPartyAliases(r, false)]);
  const data = runProcessor(rows, returnRows, { dropBrands });
  const customers = data.customers
    .map((c) => ({ name: c.name, qty: c.qty }))
    .sort((a, b) => b.qty - a.qty);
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
