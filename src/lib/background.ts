import { after } from "next/server";

/** Keep `p` running after the response is sent (Vercel waits for it via
 *  `after`). Outside a request (scripts, tests) `after` throws — the promise
 *  then simply runs on its own. Never rejects: errors are logged. */
export function inBackground(p: Promise<unknown>, what: string): void {
  const safe = p.catch((err) => {
    console.error(`${what} (background refresh) failed:`, err instanceof Error ? err.message : err);
  });
  try {
    after(() => safe);
  } catch {
    /* not in a request scope */
  }
}

/** How old a cached copy may be and still be served at once while a fresh
 *  read runs behind it. Older than this, the request waits for the read. */
export const STALE_SERVE_MS = 30 * 60 * 1000;
