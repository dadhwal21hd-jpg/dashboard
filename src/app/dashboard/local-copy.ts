/**
 * The last dashboard this browser was served, kept in its Cache Storage so the
 * next visit shows it at once, before any network (owner, 22 Dec 2026: slow
 * first open annoyed customers). The page then fetches fresh numbers behind
 * it. Cleared on sign-out, on a 401, and when /dashboard/setup changes who
 * this screen shows — so it never shows another scope's customers.
 * Every failure just means "no local copy".
 */
export type Copy = { html: string; at: string; stored: boolean };

const BOX = "lens-dashboard-v1";
const KEY = "/__lens_last_dashboard";

export async function readLocal(): Promise<Copy | null> {
  try {
    if (typeof caches === "undefined") return null;
    const r = await (await caches.open(BOX)).match(KEY);
    if (!r) return null;
    return { html: await r.text(), at: r.headers.get("X-Data-At") ?? "", stored: r.headers.get("X-Data-Stored") !== "0" };
  } catch { return null; }
}

export async function writeLocal(c: Copy): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    await (await caches.open(BOX)).put(KEY, new Response(c.html, {
      headers: { "Content-Type": "text/html; charset=utf-8", "X-Data-At": c.at, "X-Data-Stored": c.stored ? "1" : "0" },
    }));
  } catch { /* storage full or blocked: fine */ }
}

export async function clearLocalDashboard(): Promise<void> {
  try { if (typeof caches !== "undefined") await caches.delete(BOX); } catch { /* ignore */ }
}
