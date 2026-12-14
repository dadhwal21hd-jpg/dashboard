import { NextRequest, NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { fetchSheetRows, fetchReturnsRows } from "@/lib/sheets";
import { foldPartyAliases, partyNameFolder, fetchBrandedSales, salesFromSupabase } from "@/lib/oracle";
import { process as runProcessor, viewBrandNames, type Brand } from "@/lib/processor";
import { fetchDesignMap, designsConfigured } from "@/lib/designs";
import { getStableDesignToken } from "@/lib/signing";
import { clearDriveCache } from "@/lib/drive";
import { fetchStockMap } from "@/lib/stock";
import { scopeNamer } from "@/lib/scope";
import { SCOPE_COOKIE, decodeScope } from "@/lib/scope-cookie";

export const dynamic = "force-dynamic";
export const maxDuration = 60; 

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

type Encoded = { data: Uint8Array<ArrayBuffer> | string; encoding?: string };

function encodingFor(req: NextRequest): "br" | "gzip" | "" {
  const accept = req.headers.get("accept-encoding") ?? "";
  return /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : "";
}

async function encodeFor(req: NextRequest, body: string): Promise<Encoded> {
  const enc = encodingFor(req);
  const buf = Buffer.from(body);
  if (enc === "br") {
    const data = await brotli(buf, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
    return { data: new Uint8Array(data), encoding: "br" };
  }
  if (enc === "gzip") return { data: new Uint8Array(await gz(buf, { level: 6 })), encoding: "gzip" };
  return { data: body };
}

// Finished pages, kept so a reload doesn't redo the alias merge, process(),
// JSON and compression (all of it, every request, before). Reused only for the
// same user + scope cookie + encoding while the sales and returns copies are
// the same ones, and never past 5 minutes (stock and aliases move too).
const PAGE_TTL_MS = 5 * 60 * 1000;
const PAGE_CACHE_MAX = 6;
const pageCache = new Map<string, { at: number; out: Encoded }>();
const rowsIds = new WeakMap<object, number>();
let nextRowsId = 1;
const rowsId = (rows: unknown[]) => {
  if (!rows.length) return 0;
  let id = rowsIds.get(rows);
  if (!id) rowsIds.set(rows, (id = nextRowsId++));
  return id;
};

function respond({ data, encoding }: Encoded): NextResponse {
  return new NextResponse(data, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      Vary: "Accept-Encoding",
      ...(encoding ? { "Content-Encoding": encoding } : {}),
    },
  });
}

export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const force = req.nextUrl.searchParams.get("refresh") === "1";
  const refreshImages = req.nextUrl.searchParams.get("refreshImages") === "1";
  if (refreshImages) {
    clearDriveCache();
  }

  try {
    // Fabric (Labotanica) and suits (Unstitched) were off 11 Nov – 14 Dec 2026; list a brand here to switch it off again.
    // It is dropped from sales and returns, and left out of the Supabase read.
    const dropBrands: Brand[] = []; // all brands shown — owner, 14 Dec 2026

    // Sales: the DASH sheet tab, or — with SALES_SOURCE=supabase — the Oracle
    // ledger views in Supabase (owner, 14 Dec 2026). Returns stay on the sheet
    // either way. Buyer spellings are merged through party_aliases.
    const [{ rows: salesRows, fetchedAt, fromCache }, { rows: retRows }] = await Promise.all([
      salesFromSupabase() ? fetchBrandedSales(force, viewBrandNames(dropBrands)) : fetchSheetRows(force),
      fetchReturnsRows(force),
    ]);

    const scopeCookie = req.cookies.get(SCOPE_COOKIE)?.value ?? "";
    const pageKey = [session.user.email, scopeCookie, encodingFor(req), rowsId(salesRows), rowsId(retRows)].join("|");
    const kept = pageCache.get(pageKey);
    if (!force && !refreshImages && kept && Date.now() - kept.at < PAGE_TTL_MS) return respond(kept.out);

    const [rows, returnRows] = await Promise.all([
      foldPartyAliases(salesRows, force),
      foldPartyAliases(retRows, force),
    ]);

    // Only the customers this browser was set up to show (/dashboard/setup) —
    // see src/lib/scope.ts. null = everyone.
    const members = decodeScope(scopeCookie || undefined);
    const scopeName = scopeNamer(members);
    const data = runProcessor(rows, returnRows, {
      dropBrands,
      ...(members ? { onlyCustomers: members } : {}),
    });

    const [designMap, { stock: stockMap, held: heldMap }, foldName] = await Promise.all([
      fetchDesignMap(force),
      fetchStockMap(force),
      partyNameFolder(),
    ]);
    const ordered = new Set(data.raw.map((r) => r.sn));
    const designStyles = Object.keys(designMap).filter((sn) => ordered.has(sn));
    const stock: Record<string, number> = {};
    for (const [sn, qty] of Object.entries(stockMap)) {
      if (ordered.has(sn)) stock[sn] = qty;
    }
    // Who each style's stock is held for (open orders), names spelled as in sales.
    const held: Record<string, [string, number][]> = {};
    for (const [sn, list] of Object.entries(heldMap)) {
      if (ordered.has(sn)) held[sn] = list.map(([c, q]) => [scopeName(foldName(c)), q]);
    }

    const origin = req.nextUrl.origin;
    const templatePath = path.join(process.cwd(), "public", "dashboard_template.html");
    const template = await readFile(templatePath, "utf-8");

    const meta = {
      ...data,
      _fetched_at: new Date(fetchedAt).toISOString(),
      _from_cache: fromCache,
      _user: session.user.email,
      _master_code:   process.env.MASTER_UNLOCK_CODE   || "",
      _customer_code: process.env.CUSTOMER_UNLOCK_CODE || "",
      _designs:       designStyles,
      _design_base:   designsConfigured() ? `${origin}/api/design` : "",
      _design_token:  designsConfigured() ? await getStableDesignToken(session.user.email) : "",
      _stock:         stock,
      _stock_held:    held,
    };

    const injected = template.replace(
      "/*__DATA__*/",
      `const DATA = ${JSON.stringify(meta)};`,
    );

    const out = await encodeFor(req, injected);
    for (const [k, v] of pageCache) if (Date.now() - v.at >= PAGE_TTL_MS) pageCache.delete(k);
    while (pageCache.size >= PAGE_CACHE_MAX) pageCache.delete(pageCache.keys().next().value!);
    pageCache.set(pageKey, { at: Date.now(), out });
    return respond(out);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("Dashboard fetch failed:", message);
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}