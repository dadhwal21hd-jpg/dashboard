"use client";

/**
 * Hidden page — not linked from anywhere. Pick which clusters / customers this
 * browser's dashboard shows, so a customer can be shown only their own stats.
 * See src/lib/scope.ts and src/app/api/scope/route.ts.
 */
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";

type Options = {
  saved?: string[] | null;
  defaultMembers: string[];
  customers: { name: string; qty: number }[];
  clusters: { name: string; members: string[] }[];
};

const key = (s: string) => s.trim().replace(/\s+/g, " ").toUpperCase();

export default function ScopeSetupPage() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [opts, setOpts] = useState<Options | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function call(body: object) {
    const res = await fetch("/api/scope", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, ...body }),
      cache: "no-store",
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
    return j;
  }

  async function open(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    try {
      const o: Options = await call({});
      setOpts(o);
      const current = o.saved === undefined ? o.defaultMembers : o.saved;
      setPicked(current ?? []);
    } catch (x) { setErr(x instanceof Error ? x.message : "Failed"); }
    setBusy(false);
  }

  async function save(members: string[] | "*") {
    setBusy(true); setErr("");
    try { await call({ action: "save", members }); router.push("/dashboard"); }
    catch (x) { setErr(x instanceof Error ? x.message : "Failed"); setBusy(false); }
  }

  const pickedKeys = useMemo(() => new Set(picked.map(key)), [picked]);
  const toggle = (names: string[], on: boolean) =>
    setPicked((p) => {
      const ks = new Set(names.map(key));
      const rest = p.filter((n) => !ks.has(key(n)));
      return on ? [...rest, ...names] : rest;
    });

  const matches = useMemo(() => {
    if (!opts) return [];
    const q = search.trim().toUpperCase();
    return opts.customers.filter((c) => !q || c.name.toUpperCase().includes(q));
  }, [opts, search]);

  const nowShowing = !opts ? "" :
    opts.saved === null ? "Everyone" :
    (opts.saved ?? opts.defaultMembers).join(", ") + (opts.saved === undefined ? " (default)" : "");

  return (
    <main className="min-h-dvh bg-stone-100 px-4 py-6 sm:px-8">
      <div className="mx-auto max-w-2xl">
        <h1 className="mb-1 text-lg font-semibold text-stone-900">Who this screen shows</h1>
        <p className="mb-5 text-xs text-stone-500">
          Saved on this browser only. Everyone else is left out of every page.
        </p>

        {!opts && (
          <form onSubmit={open} className="flex gap-2">
            <input
              type="password" value={code} onChange={(e) => setCode(e.target.value)}
              placeholder="Master code" autoFocus
              className="flex-1 rounded-md border border-stone-300 bg-white px-3 py-2 text-base sm:text-sm"
            />
            <button disabled={busy} className="rounded-md bg-[#b5622a] px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {busy ? "Loading…" : "Open"}
            </button>
          </form>
        )}

        {err && <p className="mt-3 text-sm text-red-700">{err}</p>}

        {opts && (
          <div className="space-y-5">
            <div className="rounded-lg border border-stone-200 bg-white p-4 text-sm">
              <div className="text-xs uppercase tracking-wide text-stone-500">Showing now</div>
              <div className="mt-1 text-stone-900">{nowShowing}</div>
            </div>

            <section>
              <h2 className="mb-2 text-sm font-semibold text-stone-800">Groups</h2>
              <div className="space-y-2">
                {opts.clusters.map((c) => {
                  const all = c.members.every((m) => pickedKeys.has(key(m)));
                  return (
                    <div key={c.name} className="rounded-lg border border-stone-200 bg-white p-3">
                      <label className="flex items-center gap-2 text-sm font-medium text-stone-900">
                        <input type="checkbox" checked={all} onChange={(e) => toggle(c.members, e.target.checked)} />
                        {c.name}
                      </label>
                      <div className="mt-2 space-y-1 pl-6">
                        {c.members.map((m) => (
                          <label key={m} className="flex items-center gap-2 text-xs text-stone-700">
                            <input type="checkbox" checked={pickedKeys.has(key(m))} onChange={(e) => toggle([m], e.target.checked)} />
                            {m}
                          </label>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <section>
              <h2 className="mb-2 text-sm font-semibold text-stone-800">Customers ({opts.customers.length})</h2>
              <input
                value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search a customer"
                className="mb-2 w-full rounded-md border border-stone-300 bg-white px-3 py-2 text-base sm:text-sm"
              />
              <div className="max-h-72 space-y-1 overflow-y-auto rounded-lg border border-stone-200 bg-white p-3">
                {matches.map((c) => (
                  <label key={c.name} className="flex items-center gap-2 text-xs text-stone-700">
                    <input type="checkbox" checked={pickedKeys.has(key(c.name))} onChange={(e) => toggle([c.name], e.target.checked)} />
                    <span className="flex-1">{c.name}</span>
                    <span className="text-stone-400">{c.qty.toLocaleString("en-IN")} pcs</span>
                  </label>
                ))}
              </div>
            </section>

            <div className="sticky bottom-0 -mx-4 border-t border-stone-200 bg-stone-100/95 px-4 py-3 sm:-mx-8 sm:px-8">
              <div className="mb-2 text-xs text-stone-600">
                {picked.length ? `Picked (${picked.length}): ${picked.join(", ")}` : "Nothing picked"}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  disabled={busy || !picked.length} onClick={() => save(picked)}
                  className="rounded-md bg-[#b5622a] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  Show only these
                </button>
                <button
                  disabled={busy} onClick={() => save("*")}
                  className="rounded-md border border-stone-300 bg-white px-4 py-2 text-sm text-stone-700 disabled:opacity-50"
                >
                  Show everyone
                </button>
                <button
                  disabled={busy} onClick={() => setPicked([])}
                  className="rounded-md px-3 py-2 text-sm text-stone-500"
                >
                  Clear
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
