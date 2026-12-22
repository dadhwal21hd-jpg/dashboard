"use client";

/**
 * Pick which groups / customers this browser's dashboard shows, so a customer
 * can be shown only their own stats. Opened from the dashboard's "Customers"
 * button; needs the master code (remembered for this tab only).
 * See src/lib/scope.ts and src/app/api/scope/route.ts.
 */
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { clearLocalDashboard } from "../local-copy";

type Customer = { name: string; qty: number };
type Options = {
  saved?: string[] | null;
  defaultMembers: string[];
  customers: Customer[];
  clusters: { name: string; members: string[] }[];
};

const key = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();
const pcs = (n: number) => `${n.toLocaleString("en-IN")} pcs`;
const CODE_KEY = "lens_setup_code";

/** "Frontier Raas Group (4 of 5 firms), Gullu Exclusive" — groups named, not listed. */
function describe(list: string[], clusters: Options["clusters"]): string {
  const left = new Set(list.map(key));
  const parts: string[] = [];
  for (const c of clusters) {
    const inIt = c.members.filter((m) => left.has(key(m)));
    if (!inIt.length || (inIt.length === 1 && c.members.length > 1)) continue;
    parts.push(inIt.length === c.members.length ? c.name : `${c.name} (${inIt.length} of ${c.members.length} firms)`);
    inIt.forEach((m) => left.delete(key(m)));
  }
  for (const n of list) if (left.has(key(n))) parts.push(n);
  return parts.join(", ");
}

export default function ScopeSetupPage() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [opts, setOpts] = useState<Options | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState("");

  async function call(c: string, body: object) {
    const res = await fetch("/api/scope", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: c, ...body }),
      cache: "no-store",
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(j?.error || `HTTP ${res.status}`), { status: res.status });
    return j;
  }

  function opened(o: Options, c: string) {
    setOpts(o);
    setCode(c);
    sessionStorage.setItem(CODE_KEY, c);
    setNeedCode(false);
    setBusy(false);
  }
  function failed(x: unknown, quiet: boolean) {
    const status = (x as { status?: number }).status;
    if (status === 401) { router.replace("/login"); return; }
    if (status === 403) { setNeedCode(true); sessionStorage.removeItem(CODE_KEY); }
    if (!quiet || status !== 403) setErr(x instanceof Error ? x.message : "Failed");
    setBusy(false);
  }
  function openWith(c: string) {
    setBusy(true); setErr("");
    call(c, {}).then((o) => opened(o, c), (x) => failed(x, false));
  }

  // Try the code this tab already gave (or none, if no code is set).
  useEffect(() => {
    const c = sessionStorage.getItem(CODE_KEY) ?? "";
    let live = true;
    call(c, {}).then((o) => live && opened(o, c), (x) => live && failed(x, true));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save(members: string[] | "*") {
    setBusy(true); setErr("");
    try { await call(code, { action: "save", members }); await clearLocalDashboard(); router.push("/dashboard"); }
    catch (x) { setErr(x instanceof Error ? x.message : "Failed"); setBusy(false); }
  }

  const pickedKeys = useMemo(() => new Set(picked.map(key)), [picked]);
  const toggle = (names: string[], on: boolean) =>
    setPicked((p) => {
      const ks = new Set(names.map(key));
      const rest = p.filter((n) => !ks.has(key(n)));
      return on ? [...rest, ...names] : rest;
    });

  const qtyOf = useMemo(() => new Map((opts?.customers ?? []).map((c) => [key(c.name), c.qty])), [opts]);
  const groupOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of opts?.clusters ?? []) for (const n of c.members) m.set(key(n), c.name);
    return m;
  }, [opts]);

  const q = search.trim().toUpperCase();
  const groups = useMemo(() => (opts?.clusters ?? [])
    .map((c) => ({ ...c, qty: c.members.reduce((s, m) => s + (qtyOf.get(key(m)) ?? 0), 0) }))
    .filter((c) => !q || c.name.toUpperCase().includes(q) || c.members.some((m) => m.toUpperCase().includes(q)))
    .sort((a, b) => b.qty - a.qty), [opts, q, qtyOf]);
  const customers = useMemo(() => (opts?.customers ?? []).filter((c) => !q || c.name.toUpperCase().includes(q)), [opts, q]);

  const nowShowing = !opts ? "" :
    opts.saved === null ? "Everyone" :
    describe(opts.saved ?? opts.defaultMembers, opts.clusters) + (opts.saved === undefined ? " (default)" : "");

  const btn = "rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50";
  const primary = `${btn} bg-[#b5622a] text-white hover:bg-[#9a5223]`;
  const plain = `${btn} border border-stone-300 bg-white text-stone-700 hover:border-[#b5622a] hover:text-[#b5622a]`;

  return (
    <main className="min-h-dvh bg-stone-100 px-4 pb-32 pt-5 sm:px-8">
      <div className="mx-auto max-w-2xl">
        <button onClick={() => router.push("/dashboard")} className="mb-3 text-xs text-stone-500 hover:text-stone-900">
          ← Back to dashboard
        </button>
        <h1 className="mb-1 text-lg font-semibold text-stone-900">Who this screen shows</h1>
        <p className="mb-5 text-xs text-stone-500">
          Saved on this browser only. Everyone else is left out of every page.
        </p>

        {!opts && needCode && (
          <form onSubmit={(e) => { e.preventDefault(); openWith(code); }} className="flex gap-2">
            <input
              type="password" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="Master code" autoFocus
              className="flex-1 rounded-md border border-stone-300 bg-white px-3 py-2 text-base sm:text-sm"
            />
            <button disabled={busy} className="rounded-md bg-[#b5622a] px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {busy ? "Opening…" : "Open"}
            </button>
          </form>
        )}
        {!opts && !needCode && busy && <p className="text-sm text-stone-500">Opening…</p>}

        {err && <p className="mt-3 text-sm text-red-700">{err}</p>}

        {opts && (
          <div className="space-y-6">
            <div className="rounded-lg border border-stone-200 bg-white p-4">
              <div className="text-[11px] uppercase tracking-wide text-stone-500">Showing now</div>
              <div className="mt-1 text-sm text-stone-900">{nowShowing}</div>
            </div>

            <input
              value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search a group or customer"
              className="w-full rounded-md border border-stone-300 bg-white px-3 py-2 text-base sm:text-sm"
            />

            <section>
              <h2 className="mb-2 text-sm font-semibold text-stone-800">Groups</h2>
              <div className="divide-y divide-stone-100 overflow-hidden rounded-lg border border-stone-200 bg-white">
                {!q && (
                  <div className="flex items-center gap-3 px-3 py-2.5">
                    <div className="flex-1 text-sm font-medium text-stone-900">Everyone</div>
                    <button disabled={busy} onClick={() => save("*")} className={plain}>Show</button>
                  </div>
                )}
                {groups.map((c) => {
                  const open = openGroup === c.name || (!!q && !c.name.toUpperCase().includes(q));
                  return (
                    <div key={c.name} className="px-3 py-2.5">
                      <div className="flex items-center gap-3">
                        <button onClick={() => setOpenGroup(openGroup === c.name ? null : c.name)} className="min-w-0 flex-1 text-left">
                          <div className="truncate text-sm font-medium text-stone-900">{c.name}</div>
                          <div className="text-xs text-stone-500">
                            {c.members.length} {c.members.length === 1 ? "firm" : "firms"} · {pcs(c.qty)} · {open ? "hide firms ▴" : "pick firms ▾"}
                          </div>
                        </button>
                        <button disabled={busy} onClick={() => save(c.members)} className={plain}>Show</button>
                      </div>
                      {open && (
                        <div className="mt-2 space-y-1.5 pl-1">
                          {c.members.map((m) => (
                            <label key={m} className="flex items-center gap-2 text-xs text-stone-700">
                              <input type="checkbox" className="h-4 w-4" checked={pickedKeys.has(key(m))} onChange={(e) => toggle([m], e.target.checked)} />
                              <span className="flex-1">{m}</span>
                              <span className="text-stone-400">{pcs(qtyOf.get(key(m)) ?? 0)}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
                {q && !groups.length && <div className="px-3 py-2.5 text-xs text-stone-400">No group matches</div>}
              </div>
            </section>

            <section>
              <h2 className="mb-1 text-sm font-semibold text-stone-800">Customers ({customers.length})</h2>
              <p className="mb-2 text-xs text-stone-500">Tick one or more, then press Show at the bottom. Pieces are dispatched, all years.</p>
              <div className="divide-y divide-stone-100 rounded-lg border border-stone-200 bg-white">
                {customers.map((c) => (
                  <label key={c.name} className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm text-stone-800 hover:bg-stone-50">
                    <input type="checkbox" className="h-4 w-4" checked={pickedKeys.has(key(c.name))} onChange={(e) => toggle([c.name], e.target.checked)} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{c.name}</span>
                      {groupOf.get(key(c.name)) && <span className="block truncate text-[11px] text-stone-400">{groupOf.get(key(c.name))}</span>}
                    </span>
                    <span className="shrink-0 text-xs text-stone-400">{pcs(c.qty)}</span>
                  </label>
                ))}
                {!customers.length && <div className="px-3 py-2.5 text-xs text-stone-400">No customer matches</div>}
              </div>
            </section>
          </div>
        )}
      </div>

      {opts && picked.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 border-t border-stone-200 bg-white/95 px-4 py-3 shadow-[0_-2px_8px_rgba(0,0,0,0.05)] sm:px-8">
          <div className="mx-auto max-w-2xl">
            <div className="mb-2 flex max-h-20 flex-wrap gap-1.5 overflow-y-auto">
              {picked.map((n) => (
                <button key={n} onClick={() => toggle([n], false)} className="rounded-full bg-stone-100 px-2.5 py-1 text-xs text-stone-700 hover:bg-stone-200">
                  {n} ×
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button disabled={busy} onClick={() => save(picked)} className={`${primary} px-4 py-2 text-sm`}>
                Show {picked.length === 1 ? "this customer" : `these ${picked.length}`}
              </button>
              <button disabled={busy} onClick={() => setPicked([])} className="px-3 py-2 text-sm text-stone-500 hover:text-stone-900">
                Clear
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
