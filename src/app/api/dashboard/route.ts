import { NextRequest, NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { designsConfigured } from "@/lib/designs";
import { getStableDesignToken } from "@/lib/signing";
import { clearDriveCache } from "@/lib/drive";
import { getDashboardData, getDashboardAt } from "@/lib/dashboard-data";
import { SCOPE_COOKIE, decodeScope } from "@/lib/scope-cookie";

export const dynamic = "force-dynamic";
export const maxDuration = 60; 

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

async function encodeFor(req: NextRequest, body: string): Promise<{ data: Uint8Array<ArrayBuffer> | string; encoding?: string }> {
  const accept = req.headers.get("accept-encoding") ?? "";
  const buf = Buffer.from(body);
  if (/\bbr\b/.test(accept)) {
    const data = await brotli(buf, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
    return { data: new Uint8Array(data), encoding: "br" };
  }
  if (/\bgzip\b/.test(accept)) return { data: new Uint8Array(await gz(buf, { level: 6 })), encoding: "gzip" };
  return { data: body };
}

export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const t0 = performance.now();
  const force = req.nextUrl.searchParams.get("refresh") === "1";
  if (req.nextUrl.searchParams.get("refreshImages") === "1") {
    clearDriveCache();
  }

  try {
    // Only the customers this browser was set up to show (/dashboard/setup) —
    // see src/lib/scope.ts. null = everyone.
    const members = decodeScope(req.cookies.get(SCOPE_COOKIE)?.value);

    // The page's "newer numbers?" check: just when the stored copy was read.
    if (req.nextUrl.searchParams.get("meta") === "1") {
      return NextResponse.json({ at: await getDashboardAt(members) }, { headers: { "Cache-Control": "no-store" } });
    }

    // Stored copy, at once (see src/lib/dashboard-data.ts).
    const { json, at, stored } = await getDashboardData(members, force);
    const tData = performance.now();

    const origin = req.nextUrl.origin;
    const templatePath = path.join(process.cwd(), "public", "dashboard_template.html");
    const template = await readFile(templatePath, "utf-8");

    // Per viewer, so never stored with the numbers.
    const viewer = {
      _user: session.user.email,
      _master_code:   process.env.MASTER_UNLOCK_CODE   || "",
      _customer_code: process.env.CUSTOMER_UNLOCK_CODE || "",
      _design_base:   designsConfigured() ? `${origin}/api/design` : "",
      _design_token:  designsConfigured() ? await getStableDesignToken(session.user.email) : "",
    };

    // The numbers go in as a JSON string for JSON.parse: a phone reads that
    // several times faster than the same data written as a JS object (2.8 MB:
    // ~0.5 s less on a slow phone). "<" is escaped so no "</script>" in a name
    // can end the script. A function replacement, so "$&" in a name is never
    // read as a replace pattern.
    const literal = JSON.stringify(json).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const injected = template.replace(
      "/*__DATA__*/",
      () => `const DATA = Object.assign(JSON.parse(${literal}), ${JSON.stringify(viewer).replace(/</g, "\\u003c")});`,
    );

    const { data: payload, encoding } = await encodeFor(req, injected);
    return new NextResponse(payload, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        Vary: "Accept-Encoding",
        "X-Data-At": at,
        // Shown on the page with ?timing=1: ms for the numbers, and for the whole reply.
        "X-Timing": `${Math.round(tData - t0)},${Math.round(performance.now() - t0)}`,
        "X-Data-Stored": stored ? "1" : "0", // "0": read fresh every time, nothing newer to wait for
        ...(encoding ? { "Content-Encoding": encoding } : {}),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("Dashboard fetch failed:", message);
    return NextResponse.json(
      { error: message },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}