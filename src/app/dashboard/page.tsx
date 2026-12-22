"use client";

import { useEffect, useRef, useState } from "react";
import { signOut, useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { readLocal, writeLocal, clearLocalDashboard, type Copy } from "./local-copy";

type Status = "loading" | "ready" | "error";

/** "22 Dec, 10:42" in the viewer's own clock. */
function asOf(iso: string): string {
  const d = new Date(iso);
  if (isNaN(+d)) return "";
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}

// A copy older than this was served while fresh numbers load behind it
// (src/lib/dashboard-data.ts); the page then checks back a few times.
const OLD_AFTER_MS = 2 * 60 * 1000;
const CHECKS_MS = [20_000, 40_000, 70_000, 120_000];

export default function DashboardPage() {
  const { data: session, status: authStatus } = useSession();
  const router = useRouter();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [load, setLoad] = useState<{ n: number; force: boolean }>({ n: 0, force: false });
  const [dataAt, setDataAt] = useState<string>("");
  const [newer, setNewer] = useState(false);
  const [stored, setStored] = useState(true);
  // ?timing=1: where the opening time goes (server, download, drawing).
  const [timing, setTiming] = useState("");

  // Redirect to /login if not signed in
  useEffect(() => {
    if (authStatus === "unauthenticated") router.replace("/login");
  }, [authStatus, router]);

  // The page shown now and a newer one waiting for "Show", as blob URLs.
  const shownUrl = useRef<string | null>(null);
  const pending = useRef<Copy | null>(null);

  function show(c: Copy, onDrawn?: () => void) {
    const url = URL.createObjectURL(new Blob([c.html], { type: "text/html" }));
    if (iframeRef.current) {
      iframeRef.current.onload = onDrawn ?? null;
      iframeRef.current.src = url;
    }
    if (shownUrl.current) URL.revokeObjectURL(shownUrl.current);
    shownUrl.current = url;
    setDataAt(c.at);
    setStored(c.stored);
    setNewer(false);
    setStatus("ready");
  }

  // Load: first this phone's own last copy (instant, no network), then the
  // server's. Starts at once — the middleware already let only signed-in
  // users in; a 401 goes to /login.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      setErrorMsg("");
      const t0 = performance.now();
      const local = load.force ? null : await readLocal();
      if (cancelled) return;
      const tLocal = performance.now();
      if (local) show(local); else setStatus("loading");
      try {
        const res = await fetch(`/api/dashboard?t=${Date.now()}${load.force ? "&refresh=1" : ""}`, { cache: "no-store" });
        if (res.status === 401) { await clearLocalDashboard(); router.replace("/login"); return; }
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try {
            const j = await res.json();
            if (j?.error) msg = j.error;
          } catch { /* ignore */ }
          throw new Error(msg);
        }
        const tHead = performance.now();
        const html = await res.text();
        if (cancelled) return;
        const tBody = performance.now();
        const copy: Copy = {
          html,
          at: res.headers.get("X-Data-At") ?? "",
          // Only a stored copy can be behind; an unstored one ("everyone") is read fresh.
          stored: res.headers.get("X-Data-Stored") !== "0",
        };
        void writeLocal(copy);

        let onDrawn: (() => void) | undefined;
        if (new URLSearchParams(window.location.search).get("timing") === "1") {
          const [srvData, srvAll] = (res.headers.get("X-Timing") ?? "").split(",");
          const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
          const page = sec(t0);
          const phone = local ? `phone copy ${sec(tLocal - t0)} · ` : "";
          onDrawn = () => {
            const tDrawn = performance.now();
            setTiming(`page ${page} · ${phone}numbers ${srvData} ms · server ${srvAll} ms · reply ${sec(tHead - t0)} · download ${sec(tBody - tHead)} (${(html.length / 1e6).toFixed(1)} MB) · draw ${sec(tDrawn - tBody)} · total ${sec(tDrawn)}`);
          };
        }

        if (!local) show(copy, onDrawn);
        else if (copy.at !== local.at || copy.stored !== local.stored) {
          // Swap quietly if it came almost at once; otherwise don't pull the
          // page from under someone already using it — offer it.
          if (performance.now() - tLocal < 2500) show(copy, onDrawn);
          else { pending.current = copy; setNewer(true); }
        }
      } catch (err) {
        if (cancelled || local) return; // the phone's copy stays up
        setErrorMsg(err instanceof Error ? err.message : "Failed to load dashboard");
        setStatus("error");
      }
    })();

    return () => { cancelled = true; };
  }, [load, router]);

  useEffect(() => () => { if (shownUrl.current) URL.revokeObjectURL(shownUrl.current); }, []);

  // An old copy was shown: check back until fresher numbers are stored.
  useEffect(() => {
    if (status !== "ready" || !dataAt || !stored || newer) return;
    if (Date.now() - new Date(dataAt).getTime() < OLD_AFTER_MS) return;
    let stop = false;
    const timers = CHECKS_MS.map((ms) => setTimeout(async () => {
      if (stop) return;
      try {
        const r = await fetch(`/api/dashboard?meta=1&t=${Date.now()}`, { cache: "no-store" });
        const j = r.ok ? await r.json() : null;
        if (!stop && j?.at && new Date(j.at) > new Date(dataAt)) { stop = true; setNewer(true); }
      } catch { /* try again at the next check */ }
    }, ms));
    return () => { stop = true; timers.forEach(clearTimeout); };
  }, [status, dataAt, stored, newer]);

  const handleRefresh = () => setLoad((l) => ({ n: l.n + 1, force: true }));
  const showNewer = () => {
    if (pending.current) { show(pending.current); pending.current = null; }
    else setLoad((l) => ({ n: l.n + 1, force: false }));
  };

  // h-dvh, not h-screen: on a phone 100vh is the height with the browser's
  // toolbars hidden, so the bottom of the dashboard sat behind them.
  return (
    <div className="flex h-dvh flex-col bg-stone-100">
      {/* Top bar */}
      <header className="flex items-center justify-between gap-3 border-b border-stone-200 bg-white px-3 py-2 shadow-sm sm:px-5 sm:py-3">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <div className="h-7 w-7 shrink-0 rounded bg-[#b5622a] sm:h-8 sm:w-8" />
          <div className="min-w-0">
            <h1 className="text-sm font-semibold tracking-wide text-stone-900">
              SDWL AI LENS
            </h1>
            <p className="truncate text-[11px] text-stone-500">
              {dataAt ? `Numbers as of ${asOf(dataAt)}` : session?.user?.email ? `Signed in as ${session.user.email}` : "\u00a0"}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {newer && status === "ready" && (
            <button
              onClick={showNewer}
              className="rounded-md bg-[#b5622a] px-3 py-2 text-xs font-medium text-white transition hover:bg-[#9a5223] sm:py-1.5"
            >
              Newer numbers · Show
            </button>
          )}
          <button
            onClick={() => router.push("/dashboard/setup")}
            title="Choose which customers this screen shows (master code needed)"
            className="rounded-md px-2.5 py-2 text-xs font-medium text-stone-500 transition hover:text-stone-900 sm:px-3 sm:py-1.5"
          >
            Customers
          </button>
          <button
            onClick={handleRefresh}
            disabled={status === "loading"}
            className="rounded-md border border-stone-300 bg-white px-3 py-2 text-xs font-medium text-stone-700 transition hover:border-[#b5622a] hover:text-[#b5622a] disabled:cursor-not-allowed disabled:opacity-50 sm:py-1.5"
          >
            {status === "loading" ? (
              "Refreshing…"
            ) : (
              <>
                ↻ Refresh<span className="hidden sm:inline"> data</span>
              </>
            )}
          </button>
          <button
            onClick={async () => { await clearLocalDashboard(); signOut({ callbackUrl: "/login" }); }}
            className="rounded-md px-2.5 py-2 text-xs font-medium text-stone-500 transition hover:text-stone-900 sm:px-3 sm:py-1.5"
          >
            Sign out
          </button>
        </div>
      </header>

      {timing && <div className="bg-amber-50 px-3 py-1 text-[11px] text-amber-900">{timing}</div>}

      {/* Body */}
      <main className="relative flex-1 overflow-hidden">
        {status === "loading" && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-stone-100">
            <Spinner />
            <p className="text-xs font-medium uppercase tracking-wider text-stone-500">
              Syncing with the SDWL data core…
            </p>
          </div>
        )}
        {status === "error" && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-stone-100 px-6">
            <div className="max-w-md rounded-lg border border-red-200 bg-red-50 p-6 text-center">
              <h2 className="mb-2 text-base font-semibold text-red-900">
                Could not load dashboard
              </h2>
              <p className="mb-4 text-sm text-red-700">{errorMsg}</p>
              <button
                onClick={handleRefresh}
                className="rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700"
              >
                Try again
              </button>
            </div>
          </div>
        )}
        <iframe
          ref={iframeRef}
          title="KK Dashboard"
          className="h-full w-full border-0"
        />
      </main>
    </div>
  );
}

function Spinner() {
  return (
    <div className="h-10 w-10 animate-spin rounded-full border-2 border-stone-300 border-t-[#b5622a]" />
  );
}
