# kk-dashboard — CLAUDE.md

Internal sales dashboard ("SDWL AI LENS") for a garment manufacturer. Reads
sales and Goods Return rows from a Google Sheet, aggregates them server-side,
and serves one self-contained HTML dashboard behind Google sign-in. Hosted on
Vercel (env vars live there; full list in [SETUP.md](SETUP.md)).

Everything a session needs to know is in this file — rules, business decisions
and the reasons behind them. Code comments are deliberately thin; **when you
change a rule, change it here.** Every rule marked "user-confirmed" came from the
owner; don't undo one without asking.

---

## 1. Architecture — read first

**Two codebases in one repo:**

1. **Next.js App Router (TypeScript)** — auth, data fetching, aggregation. Ends at
   [src/app/api/dashboard/route.ts](src/app/api/dashboard/route.ts).
2. **[public/dashboard_template.html](public/dashboard_template.html)** — ~4,400
   lines, all dashboard UI/CSS/JS inline. **Every dashboard feature lives here.**
   Not React, not TypeScript, not bundled, not linted.

The seam: the route reads the template as a string and replaces the literal
`/*__DATA__*/` with `const DATA = {...};`. The page
([src/app/dashboard/page.tsx](src/app/dashboard/page.tsx)) fetches that HTML and
shows it in an **iframe via a blob URL** — template JS can't reach the Next app
and vice versa. Debug the dashboard in the iframe's devtools context.

**Request is about a tab, chart, table, drill-down, filter, export or the lock →
edit the template.** Touch `src/lib/` only when the *shape of the data* changes.

```
Google Sheet  DASH (sales) + GOODS_RETURN (returns)
  → src/lib/sheets.ts       service-account read, 5-min in-memory cache
  → src/lib/oracle.ts       foldPartyAliases(): buyer names via Supabase party_aliases
  → src/lib/processor.ts    rows → DashboardData (aggregation, netting, clusters)
  → src/app/api/dashboard/  auth gate, + designs + stock, inject DATA, compress
  → src/app/dashboard/      blob-URL iframe
```

- **The page opens from a stored copy** (owner, 22 Dec 2026: "always instant") —
  [src/lib/dashboard-data.ts](src/lib/dashboard-data.ts) keeps each scope's
  numbers in Vercel's Data Cache (`unstable_cache`, shared by every instance,
  keyed by `VERSION` — **bump it when processor/types output changes**; keying
  by deployment wiped every customer's copy on each deploy). A copy over 60 s old is still served at once and
  rebuilt in the background (Vercel `waitUntil`; locally `next start` holds
  the reply until the rebuild ends — don't read that as slow). The top bar
  shows "Numbers as of …" (`X-Data-At`); when the copy was old the page asks
  `?meta=1` a few times and offers "Newer numbers · Show". A failed read never
  replaces a good copy. "Everyone" (~1.9 MB compressed, over the 2 MB item
  limit once base64) is not stored and reads fresh (`X-Data-Stored: 0`).
  Measured locally 22 Dec: stored open 10-25 ms vs 3-12 s; refresh 3.7 s.
  Per-viewer fields (`_user`, codes, design token) are added per request,
  never stored. Never call `revalidateTag` inside the cached build.
  The returns sheet is shared the same way (5 min, 633 KB; it was 1.8-4.4 s of
  every cold build).
- **The browser keeps the last dashboard too** (22 Dec 2026, customers found
  the first open slow): [src/app/dashboard/local-copy.ts](src/app/dashboard/local-copy.ts)
  stores it in Cache Storage; the next visit shows it before any network,
  then the server's copy replaces it (quietly if within 2.5 s, else "Newer
  numbers · Show"). Cleared on sign-out, 401, and when the setup page changes
  the scope — it must never show another scope's customers.
- DATA is injected as a JSON string for `JSON.parse` (`<` escaped), not a JS
  object literal — phones parse it faster (best of 3, headless Chrome: 257 →
  120 ms; 4× slow CPU 711 → 594; 6× 1,259 → 1,082). Fonts load without
  blocking paint; the chart doesn't animate on the first draw (`_animReady`).
- `?timing=1` on /dashboard shows where the opening time went.
- `?refresh=1` throws the stored copy away and busts the sheet / alias / design
  caches (the "↻ Refresh data" button) — it waits for fresh numbers.
- `?refreshImages=1` additionally clears cached design **photos** — deliberately
  separate, see §8.
- Auth: NextAuth + Google OAuth, allowlist `ALLOWED_EMAILS`
  ([src/lib/auth.ts](src/lib/auth.ts)); `src/middleware.ts` guards routes.
- The route **compresses its own response** (`encodeFor()`: brotli q5, else gzip).
  Next doesn't compress route-handler responses: 3.67 MB → ~267 KB, ~18 ms CPU;
  on weak 4G the page went 23.6 s → 4.6 s.
- `maxDuration = 60`.

---

## 2. Where the data comes from (as of 14 Dec 2026)

**Owner's decision (14 Dec 2026): sales move to Supabase; returns stay on the
sheet.** The switch is `SALES_SOURCE` — `supabase` reads the views below,
anything else (the default) still reads the DASH tab. The switch only exists
in code deployed after 14 Dec 2026 (the route before that never read it).
**Live since 14 Dec 2026**: Vercel already had `SALES_SOURCE=supabase`, and
WIP_HEART loaded FY23-24 → FY25-26 (106,594 lines) the same afternoon.
Internal bills Oracle never held were copied in from DASH (218 pcs), and every
DASH-filled line carries DASH's real design code (no `DASH.<style>`).
Returns move to `oracle_gr_report` only once its uploader refreshes it daily
(it stopped at 8 Dec 2026).

| What | Source | Setting |
|---|---|---|
| Sales | Supabase **`oracle_bill_lines_branded` + `oracle_gone_lines_branded`** (`SALES_SOURCE=supabase`), else sheet tab **`DASH`** | `PROJECT_URL`, `ANON_KEY` / `GOOGLE_SHEET_ID`, `GOOGLE_SHEET_RANGE=DASH` |
| Goods Returns | Sheet tab **`GOODS_RETURN`** | `GOOGLE_RETURNS_RANGE=GOODS_RETURN` |
| Buyer-name merging | Supabase `party_aliases` | `PROJECT_URL`, `ANON_KEY` |
| Stock on hand | Supabase `stock_available`, `kk_stock_available` | same |
| Design photos | separate catalogue sheets + Drive | `GOOGLE_DESIGNS_*` |

- **All brands are shown** — owner, 14 Dec 2026 (Labotanica fabric and
  Unstitched suits were switched off 11 Nov – 14 Dec). `dropBrands` in the
  dashboard route and the setup route is `[]`; list a brand there to switch it
  off again (it is dropped from sales and returns, and left out of the
  Supabase read). Measured 14 Dec with everyone in scope: 150,375 lines, read
  13 s; DATA 24 MB (1.44 MB brotli) — the Frontier default is 2.8 MB / 167 KB.
  On brand "All", units add fabric metres (570,767) to pieces — expected.
- **Who the screen shows is picked per browser** — owner, 10 Dec 2026: "show
  the customer only their own stats". Page **`/dashboard/setup`**, opened by the
  dashboard's small "Customers" button (owner, 22 Dec 2026; Google sign-in +
  `MASTER_UNLOCK_CODE` if set, remembered for that tab only) lists groups
  (one-click "Show", or pick firms) and customers (tick, then "Show these N");
  the customer list is stored in the Data Cache for an hour; the pick is saved in an httpOnly cookie `lens_scope`, signed
  with `NEXTAUTH_SECRET` ([src/lib/scope-cookie.ts](src/lib/scope-cookie.ts),
  API [src/app/api/scope/route.ts](src/app/api/scope/route.ts)). The dashboard
  route passes the members to `process()` as `onlyCustomers` (everyone else
  dropped from sales and returns, so their names never reach the page) and
  stock holds for anyone else read "Other customer". **A browser never set up,
  or with a tampered cookie, gets the default: Frontier Raas group minus
  Frontier Clotth House** (owner, 9 Dec 2026) — never "everyone". "Show
  everyone" is an explicit choice on the setup page. Rules in
  [src/lib/scope.ts](src/lib/scope.ts); tested in `tests/scope.test.mjs`.
  All-customers version before this: branch `backup/all-customers-2026-12-09`.
- **`ORACLE_UPDATED` is ignored** — owner's instruction. It only covers ~Jul 2026
  onward; pointed at it, every return since 2021 was netted against four months
  of sales and 19 customers went negative (measured 11 Nov 2026).
- **DASH** (owner-maintained, cleaned history): 1 Apr 2021 – 7 Nov 2026, 78,651
  rows on 11 Nov 2026 (plus ~14k fully blank rows at the bottom — harmless).
  Columns: Item Description · Design · ArtSize · Buyer Name · Bill No. · Bill Dt.
  · (blank header) · Quantity · BP · MFG Lot. Price column is **`BP`**, which **is the MRP** (owner, 17 Nov 2026 — the "Min/Max
  MRP ₹" filter on BP is correct; it checks each bill line, inclusive). **`ArtSize`**
  (L ~80%, XL, XXL, M, …; 99% filled) is not read yet; GOODS_RETURN has no size. Gowns
  plus ~570 fabric lines. Cold read ~3.5 s.
- **GOODS_RETURN**: 6 Apr 2021 onward, ~4,100 rows. Columns: Item Description ·
  Design · Buyer Name · Bill No. · Bill Dt. · Quantity · Rate. No reason column.
  **Its description column is headed just "F"** (seen 14 Dec 2026), so "f" is
  an Item Description alias. Until then the returns had no description: brand
  came from the style-number fallback (colourways like 56424B → Unclassified,
  −116 pcs; kurti returns never netted — Seasons Enterprises NR001 −67).
- If a returns read fails, sales still render (returns read never throws).
- `src/lib/sheets.ts` matches columns by fuzzy header (`NEEDED` alias map in
  processor.ts) — add an alias rather than asking for a sheet rename.

**Supabase sales** (`fetchBrandedSales()` in [src/lib/oracle.ts](src/lib/oracle.ts)):
- `oracle_bill_lines_branded` = what Oracle's API sends today;
  `oracle_gone_lines_branded` = lines Oracle removed (`source` api / gown_sheet)
  plus the DASH history (`source` dash). Together: 1 Apr 2021 → today. The
  FY23-24 → FY25-26 lines are copied into `oracle_bill_lines` by WIP_HEART's
  feed (first load 14 Dec 2026 23:15 IST, then every Monday night) — before
  that load those three years are empty.
- A line is never in both views (WIP_HEART bug fixed 14 Dec, commit 9e9d337) —
  the owner said the dashboard needs no dedupe of its own.
- Skip removed lines with `replaced_at` set: their bill later arrived from the
  API and that copy counts (40 such lines on 14 Dec).
- Price is `SP` (fed to the processor as "BP"); `BP` is empty on API lines.
  Never drop a line because `gone_since` is set — it left the building, it's sold.
- Brand comes from the views' `brand` column (Om's item-code list in
  `item_code_brands` — change brands there, never in code), mapped in
  `VIEW_BRAND` (processor.ts). **SAFAA is its own brand** (suits, labelled like
  Unstitched — owner, 14 Dec 2026). Brands not in that map (ESPANA, blank)
  fall back to `classifyBrand()`.
- The switched-off brands (RAAS-2, SAARR, LA BOTANICA-T) are filtered out in the
  database (`viewBrandNames(dropBrands)`) to keep the read short.
- **Speed:** the views first re-derived the item-code lookup on every request;
  WIP_HEART fixed that 14 Dec (backend e2cc2ab). With 80k lines, "skip N rows"
  paging still took 26-29 s (pages slow down with depth, timeouts when several
  ran at once) — so `readViewByYear()` reads one window per **quarter**,
  each paged "after the last line_key", 10 windows at a time, and checks the
  total against each window's own count, asked on its first page (a short
  read throws). One count over the whole view with the buyer filter took
  ~2.9 s, at the 3 s statement limit for the anon key, so under load it was
  cancelled and reads failed or took 8-12 s (22 Dec 2026). Measured 21 Dec:
  all 151,326 lines in 6.5 s (yearly windows, 6 at a time: 13-18 s — the
  current year's ~30 pages sat in one queue). Never ask for `count=exact` on
  every page.
- **The setup page reads only buyer + quantity** (`fetchSalesBuyers()`, 21
  Dec 2026 — it hung on "Loading…" with the full ~18 s read plus the returns
  sheet): 4.2 s. It no longer runs `process()`; the list folds names the same
  way (aliases, capitals/spacing → spelling on most lines, void buyers out),
  and pieces are dispatched, not net of returns. Only difference from before:
  MADHURAAG IMPEX (returns only, no sales) is no longer listed.
- **Only the scope's customers are read** (15 Dec 2026): the dashboard route
  passes the browser's scope to `fetchBrandedSales()`, which asks Supabase for
  every spelling of those names (`buyerCond()`: the names plus their
  party_aliases spellings, matched loosely — extra lines are harmless,
  `process()` keeps only the members). Measured 15 Dec: Frontier default
  16,432 lines in 4.1 s vs all 150,803 in 12.6-18 s (3.1 s with quarterly
  windows, 21 Dec); the dashboard data came
  out identical to a full read for the default and for a 5-customer pick.
  "Show everyone", the setup page, or a list too long for the URL (>4,000
  chars) read everything. The cache holds one copy per scope.
- **Differences vs the DASH sheet (measured 14 Dec 2026, gown brands):**
  FY23-24 +633 pcs, FY24-25 +268 — Oracle's item-code list files
  "CRAPE/ S KURTI H/W" (kurtis) and "FABRIC UNSTICHED SAARI" under R STUDIO,
  while the sheet path's description rules call them fabric and drop them.
  FY25-26 −141 — about 195 pcs on internal bills (Ankur Ji 156, Kriti Madam
  House 24, …) are in DASH but not in Oracle's copy.
- Small known differences vs the sheet: FY21-23 has no DUPATTA / BELT GOWN /
  ONLY GOWN SHIRT / SAMPLE / kurti / potli lines (owner copied gowns only, on
  purpose). Bill 215, 24 Sep 2026, Prakash Ji had SP 0 on 6 gowns — filled
  from DASH at source 14 Dec (₹1,88,994). The ~25 lines still at ₹0 are
  internal bills (Kriti Madam House, Jyoti Mam House, Raja Sir, Change
  Barcode) — ₹0 is correct there.

**Dormant Supabase returns path:** `fetchOracleReturns()` reads
`oracle_gr_report`, which is emptied and reloaded twice a day — a read under
300 rows or under half the last good one keeps the previous figures. A bill is
Bill_No + Bill_Dt + buyer; bill numbers repeat across Oracle's books.

---

## 3. Data rules (all user-confirmed unless noted)

### Rows that never count
- **`EXCLUDED_BUYERS`** = `CHANGE BARCODE`, `CANCEL` — void/cancellation markers
  filed under a fake party name. Dropped from sales and returns at ingestion,
  before anything else (CHANGE BARCODE was 967 rows / ₹2.2 Cr of fake revenue at
  normal-looking prices). Add new confirmed void markers to this set, never
  filter per view.
- **Sanity-check outliers before trusting a big number.** A "26k pieces" report
  traced to two rows (qty 5,609 and 20,449) with every other field blank — a
  paste into the wrong column, fixed at source by the user. A real bulk order
  looks different: several rows, real customer, real styles, real prices.

### Buyer names
- **Spellings that differ only in capitals/spacing are one buyer.** `process()`
  folds them to the spelling with the most sales lines, sales and returns alike
  ("Roop Kala" → "ROOP KALA").
- **`party_aliases` (Supabase) merges real spelling variants** — applied to the
  sheet rows by `foldPartyAliases()` before `process()`. 38 aliases; 12 hit DASH
  / GOODS_RETURN names, e.g. GULLU EXCLUSIVE OLD + GULLU EXCLUSIVE INTERNATIONAL
  → Gullu Exclusive, SHAKUNTLAM XCLUSIF(.) → SHAKUNTLAM (RAJOURI), ROOP KALA OLD
  → Roop Kala, FRONTIER RAAS [P] LTD. → FRONTIER RAAS (P) LTD. Never throws: with
  Supabase unset/down names stay as the sheet spells them. Key = trimmed,
  whitespace-collapsed, lowercase (same as WIP_HEART's `party_alias._norm`).
- **Own-people accounts are never aliased** (`INTERNAL_PARTIES` in oracle.ts:
  Prakash Ji, Ankur Ji, Pathak Ji, Kriti Madam House / Kriti Mam / Kriti Mam
  Friends, Jyoti Mam House, Manoj Ji, Raja Sir). The alias table maps some onto
  real customers ("prakash ji" → "Dimple Fashion"), which would bury internal
  dispatches in a customer's revenue.
- **Customer clusters** ([src/lib/clusters.ts](src/lib/clusters.ts)) are a
  separate, display-level grouping of sister firms / related buyers (19
  clusters). Matching is case-insensitive and trimmed; members must match names
  *after* alias folding. Edit the array, commit, push. Don't merge on generic
  shared words ("fashion", "house") without confirmation — a wrong merge
  misrepresents a real business relationship.

### Design → sub cut + style
- Gown `Design` packs sub cut + style: `G-SGONC.84752` → sub cut `SGONC`, style
  `84752` (`parseDesign()`). The leading `<letters>-` is discarded.
- **Colourway suffixes are separate items**: `G-SG.16944C` → style `16944C`,
  `G-SG.53211[CH224]` → `53211[CH224]`. Kept verbatim, not collapsed.
- **Sub cuts AKE = AK, SGO = SG, LCO = LC** (`SUBCUT_SAME`). Longer variants
  (SGOB, AKEBO, LCOV, …) are NOT merged.

### Brands — `classifyBrand()` in processor.ts, stored as `RawRow.br`
Item Description is ground truth; checked in this order:
1. Contains `GOWN` → **Raani by Raja** if it contains "RAANI BY RAJA" (the
   website brand's own bill series — owner, 14 Dec 2026; its pieces still come
   off R-Studio's stock), else **KK** if it starts "KK", else **R-Studio**.
   (Supabase sales carry their own brand column — see §2 — this rule still
   brands the returns sheet and the DASH tab.)
2. `DUPATTA…` → `other` (shown as Unclassified, deliberately not guessed).
3. Starts `SAAR`/`RAAS`, or design prefix **`E-`** → **Unstitched** (suits). "E- is
   all RAAS". Checked before the remarks test: RAAS lines carry "FABRIC …"
   remarks.
4. Any other `<letter>-` prefix (**`P-`** is all Labotanica), any Remarks, or
   "FABRIC" in the description → **Labotanica** (fabric). `O-` (brocade, not
   specified by the user) stays here as fabric.
5. Plain 4–5 digit design number (1360, "DENVER 1290") → **Unstitched** ("4-digit
   is SAAR").
6. Anything else → Labotanica. Blank description → `unknown`.

Only when there's **no Item Description column at all** (old sheet shape): style
< 50,000 → KK; ≥ 50,000 or `NR-`/`CH-` → R-Studio. This numeric rule was once
primary and was wrong for ~3.9% of 79k rows (plain "GOWN" items under 50,000) —
a small clean window is not proof a rule is right.

- **SAAR and RAAS are deliberately not split** (owners want them together as
  Unstitched). SAAR = plain 4-digit / "SAARR" description; RAAS = `E-` designs.
- **Fabric/suit labelling** (`extractRow`): sub cut = cloth name = first two
  words of Item Description, skipping numbers, minus the SAARR/RAAS word
  ("CRAPE PURE"). Style keeps the **full design code** (`E-19551G`, `1360`) —
  stripping the prefix would make 3 fabric codes (9033, 9101, 9124) equal real
  gown styles and mix up stock and photos.
- **R-Studio kurtis** (Item Description contains KURTI, brand R-Studio — item
  code 7 "CRAPE/ S KURTI H/W"): sub cut **KURTI**, style = full design code
  (`K-NR109`, `G-R1.K057`) — owner, 14 Dec 2026. Parsed like gowns they'd
  clash with gown styles (`K-NR001` → NR001 = G-TSH.NR001) and most landed in
  sub cut "Unknown". La Botanica kurtis (codes 2581, 226) stay fabric.
- **Returns take their brand from sales**: the returns sheet has no brand
  column, so with Supabase sales each return gets the brand its Item
  Description carries in sales (`descBrand` in `process()`; one item code per
  description). Checked 14 Dec 2026: 4,260 of 4,288 return pcs match a sales
  description; the rest (GOWN RAJAN 20, POTLI BAG 4, …) fall back to
  `classifyBrand()`. The returns sheet holds only gowns, kurtis and saaris —
  suits and fabric show no returns.
- **Trailing `SOLO`, `[NK]`, `[WN]` tags are dropped** from suit/fabric codes
  (`E-21311B [SOLO]` → `E-21311B`), tolerating typos (`[NK[`, `NK]`). Gown codes
  untouched.
- **Units are not comparable across brands**: PRINTED FABRIC is metres (~₹75),
  gowns and suits are pieces/sets. On brand "All" they're simply added.
- Client code reads brand via `rowBrand(r)` / `styleBrand(sn)` (lookup built once
  from `D.raw`). There is no client re-derivation from the style number —
  don't recreate the removed `brandOf(sn)`.

### Dates — `parseDate()`
Accepts, in order:
- Google Sheets serial numbers (5 digits, e.g. 45397 → 15 Apr 2024).
- A trailing time is stripped ("2026-11-10 10:00").
- Oracle `DD/Mon/YY` and `DD-Mon-YY` (both separators occur in one sheet), and
  months spelled out ("13/October/26", "4/Sept/21") — before this was handled,
  5,340 pcs / ₹7.02 Cr sat in totals but in no month.
- Numeric `d/m/y` with `/ - .` and 2- or 4-digit year — **day first**, unless the
  middle number is > 12 (then month first). `yyyy-mm-dd`.
- **Nothing else.** No `new Date(s)` catch-all: it turned junk like "1" or
  "N/A 3" into 2001 dates (removed 11 Nov 2026). An unparseable cell stays
  undated.

### Goods Returns — netted dashboard-wide (user-confirmed)
- **Aggregate netting by (customer, style), not bill matching** — most return
  bills don't resolve to a sale in the loaded window. Netted in two places that
  must stay in sync: server (`process()`, second pass over the same
  accumulators) and client (`getFA()` over `FILTERED_RETURNS`, and
  `openDrillByName()`'s filtered path).
- `returns_raw` is a separate array with **positive** quantities — never mix
  negative rows into `raw` (`parseQty()` clamps ≤0 to 0, and the template assumes
  `r.q > 0` everywhere).
- **Net can go negative** for a customer/style with no matching sale; left as-is
  so the data gap is visible. On 11 Nov 2026 only one: MADHURAAG IMPEX −6 (6
  returns on bills 11–12, Jul 2021, no sale anywhere in DASH).
- Returns never touch `.dates`/`freq`, monthly dispatch totals, or Reorder
  Radar's cadence — a return isn't an order.
- Returns before DASH starts: 25 of FY21-22's 200 returns have no earlier sale,
  all Apr–Sep 2021, 19 for styles nobody bought in DASH — pieces sold before
  1 Apr 2021. Expected, not missing data. May 2021 is genuinely low (145 pcs) —
  seasonal, per the owner.

### Financial year
Every "year" is the Indian FY, 1 Apr – 31 Mar, keyed `FY25-26` (`fyKey()`,
`fyRange()`, `FY_MONTHS` = Apr→Mar).

---

## 4. Data model — `DashboardData` in [src/lib/types.ts](src/lib/types.ts)

The contract between the halves; the template consumes it verbatim as `DATA`
(`D`). Renaming a field means grepping the template.

- `raw: RawRow[]` — every sales row, compact keys: `c` customer · `sc` sub cut ·
  `sn` style · `q` qty · `p` price · `d` raw date **only when it differs from
  `dt`** (read it as `r.d || r.dt`; 22 Dec 2026, −280 KB on Frontier) · `dt` ISO
  date or null · `br` brand. **Most client features compute from `raw`**, so the filter bar can
  re-derive everything.
- `returns_raw: RawRow[]` — same shape, positive quantities.
- `subcuts` / `customers` / `style_groups` / `monthly` — pre-aggregated, net of
  returns. All styles are sent; the client applies the threshold.
- `drill` / `clustered_drill` — customer → top 10 sub cuts → all styles, net.
- `clustered_customers`, `cluster_membership` (name → cluster).
- Added by the route: `_fetched_at`, `_from_cache`, `_user`, `_master_code`,
  `_customer_code`, `_designs` (style numbers with a photo), `_design_base`,
  `_design_token`, `_stock` (style → units).

---

## 5. Template conventions

- **`getFA()`** is the filter-aware aggregator (subcuts, customers, styles,
  monthly, netted) from `FILTERED_RAW`/`FILTERED_RETURNS`, memoised in `_FA`.
  New features that must respect the filter bar go through it.
  `applyGlobalFilter()` sets the filtered arrays and clears `_FA`; anything
  cached *on* `_FA` (`returnsGross()`, `getCMP()`) is invalidated for free.
  `passesGlobalFilter()` / `passesNonDateFilter()` / `anyGlobalFilterActive()`.
- Tab renderers (`TAB_RENDERERS`): `renderOverview`, `renderSubcuts`, `renderSG`,
  `renderCusts`, `renderReorderRadar`, `renderReturns`, `renderClusters`,
  `renderInsights`. **`renderAll()` draws only the visible tab** and marks the
  rest stale (`_staleTabs`); `switchTab()` draws a stale tab when opened. Never
  read another tab's DOM expecting it current — read `getFA()` / `D`. (Drawing
  all eight per filter tap cost ~2 s on a mid-range phone.)
- **Style Numbers builds a group's rows only when opened** (`sgFill()` /
  `sgSetOpen()`, `_SG_BODIES`, `_SG_STYLES` for search) — building all ~4,700
  rows up front was 108k of 129k page elements. `renderSG()` keeps expanded
  groups open and re-applies the Sub Cut dropdown + search. The Returns style
  table draws 60 rows then appends in batches.
- Helpers: `fmt()` ₹ short form (L / Cr above 1e5 / 1e7), `fN()` en-IN number,
  `esc()` HTML escape, `scColor()` per-sub-cut colour, `freqBadge()`, `rn()`.
- **Never embed JSON in an `onclick`.** Stash data on a global map
  (`window._drillMap`, `window._scMap`) or a `data-*` attribute.
- Styling: `--accent: #b5622a` (terracotta), warm stone palette, `Syne` /
  `IBM Plex Mono`. No framework.

---

## 6. The lock UI (easy to break)

`LOCK_MODE` is `'locked' | 'unlocked' | 'customer'`:
- **locked** (default) — customer names and most numbers redacted via
  `body.locked` CSS.
- **customer** — one customer revealed (`UNLOCKED_CUSTOMER`), others redacted
  (`.cust-redacted` / `.cust-revealed`).
- **unlocked** — everything visible, gated by `_master_code`.

**Any UI that shows customer names must mask them** unless
`LOCK_MODE === 'unlocked'` or the name is `UNLOCKED_CUSTOMER` — use
`buyerLabel()`. Redaction CSS is specificity-sensitive (hide rules contain
`#cust-tbody`, so reveal rules must too); read the stylesheet comments first.
The locked-mode CSS hides every `.bar-track`, which is why Compare drill cards
use `.cmp-track`.

**The lock is visual only** — all data and both unlock codes are in the client
payload. Never present it as security.

---

## 7. Features

**Global filter bar** — date From/To, brand, qty, price. Brand narrows
`FILTERED_RAW`, so every `getFA()` tab inherits it. **Brand is a multi-select**
(tick boxes in a `<details>` dropdown — owner, 15 Dec 2026): `BRAND_SET` holds
the ticked brands (empty = all; ticking every brand also means all);
`BRAND_FILTER` is its short form for labels and file names (`'all'`, `'kk'`, or
`'kk+rstudio'`). Brand badges on style rows show unless exactly one brand is
ticked. `openDrillByName()`
recomputes a customer's breakdown from filtered rows when any filter is active.
On phones it folds behind `#gf-toggle` with `#gf-summary`
(`renderFilterSummary()`); on desktop its wrappers are `display:contents` — keep
that or the desktop bar changes.

**Customer drill** — "By brand" strip (units · revenue · share, net) above the
sub-cut cards; cards carry a brand tag; style rows show a brand badge on "All".
Strip hidden in Compare mode. **Month on month** panel (`renderDrillMonths()` /
shared `renderFyMonths()`, picks in `_fyMM`): the customer's FYs side by side
Apr→Mar, default latest two, Revenue/Units; dispatched (gross of returns);
From/To ignored; a month with no data yet shows "—", and an unfinished FY is
compared on the same months only. The same panel opens for a sub cut (in the
drill — that customer only, with a style picker — and on the Sub Cuts tab — all
customers, hidden when locked).

**Overview chart** — `drawBarLine()`: HTML bars (units) + SVG revenue line on its
own right scale; gross of returns; `animateGrow()`; labels thinned to width;
redrawn on `switchTab('overview')` and width-only resize (a chart drawn hidden
has no width).

**Compare mode** (`⇄ Compare`, `CMP`, `#cmp-bar`) — full FYs side by side, or
picked months across picked FYs. Works on Overview, Style Numbers and the
Customers drill; other tabs show a `.cmp-na` banner. The picks are the dates
(From/To ignored, `getCMP()` uses `passesNonDateFilter()`); net of returns.
Partial years are flagged with `*` plus a one-click "same months only"
(`cmpCoverage()`). Rank by total across compared years; a style qualifies for
min-units in *any* year (so a collapse shows as a drop). No click-through from
compare style rows (that drill reads date-filtered rows and would disagree).
Quick FY buttons: `renderFyQuick()`.
**"Same days to date"** (`CMP.mode = 'sameday'`, owner's ask, 12 Nov 2026): every
picked FY is cut at 1 Apr → the day of the **latest bill in the data**
(`cmpLastBill()`, unfiltered), not today's date — days the sheet hasn't caught up
on would count as zero. Compares like-for-like days, not whole months (cutting by
month would set 11 days of this Nov against all of last Nov). `fyDayPos()` places
a date inside its FY; `cmpScopeLabel()` gives the "1 Apr – 11 Nov" text. The
month-on-month panels follow it too (`fyMonthly()` drops days past the cut-off
via `cmpCutPos()`, the table shows only Apr → the cut-off month, last month
marked "1–11") — only while Compare is on. No full-year projection — not asked for.
Under the Total row, a **curved arrow** runs from each year's total to the next
with the % change beneath it (`.fyarr`, owner's sketch 12 Nov 2026). An
unfinished newest year is set against the previous year's *same months*
(labelled "same months"), never its full-year total.

**Reorder Radar** — flags customers overdue against **their own** rhythm (median
gap between distinct order dates vs days silent). `reorderRadarRows()`,
`daysBetween()`, `reorderStatus()` (Critical / Watch / On Track). Respects brand,
**ignores the date filter** (always full history vs today — said in the tab
header). Always individual customers, never clusters (cluster membership is a
badge) — the point is catching one account gone quiet inside a healthy cluster.
Row click → `jumpToCustomer()` → `handleCustClick()` (needs `data-cust` on
customer rows).

**Returns tab** (`renderReturns()`, `returnsAnalysis()`, `returnsGross()`,
`exportReturnsCSV()`) — respects the date filter. **Rate-first**: every row is
`returned ÷ (gross sold + returned)` on its own matched denominator. `retRate()`
returns null (shown "—") when nothing was dispatched. Min-units guard
(`returns-minvol`, default 25) demotes and greys, never hides. Clustered view
maps both sides of the ratio (`retCustKeyFn()`). KPIs ignore the search box;
tables obey it. Inline drills (`retOpenDrill()`): customer → their returned
styles; style → who returned it + concentration read. Lock-gated, names via
`buyerLabel()`, styles carry `designThumb()`. No reason breakdown (no column).

**Stock on hand** ([src/lib/stock.ts](src/lib/stock.ts), template `stockOf()` /
`stockCell()`) — R-Studio from `stock_available` filtered to `brand = R_STUDIO`
(that view also lists KK styles in production with 0 on hand — 41 styles showed
wrongly as 0 in Oct 2026), KK from `kk_stock_available`. Missing = "—", never 0.
Only styles that appear in orders are sent. Off without Supabase env; never
breaks the page.
- **Held for customers** (owner's ask, 16 Nov 2026): both tables have a
  `customers` column — "FRONTIER RAAS (P) LTD (2), Ria Boutique (1)" — the
  pieces set aside for open orders. `parseHeld()` reads it (only a trailing
  "(digits)" is the count; names contain brackets); the route folds the names
  through `partyNameFolder()` (party_aliases) and sends `DATA._stock_held`
  (style → [[customer, pcs]]). Those pieces are **included** in the In Stock
  number. `stockHeldHTML()` lists them under it; names obey the lock
  ("another customer" when masked); in a customer drill, holds for that
  customer read "this customer". `canonCustomer()` matches stock spellings to
  sales spellings case/space-insensitively. On 16 Nov 2026: 183 styles, 273 pcs
  held; 57 pcs under names with no sales match (Shiva Tex, SHAKUNTLAM LEGACY
  CLOTHING PVT.LTD (Lajpat Nagar), Ganpati Shop, SHABAD RAJOURI, KL, Dimple
  Fashion, Petal Creations, Shopify) — they still show by name, just never as
  "this customer". Fix by adding aliases in Supabase, not here.

**Mobile** — all in the template's "SMALL SCREENS" block; nothing applies above
900px. ≤900px the tab strip is the sticky bar; ≤640px phone layout. Every wide
table scrolls sideways (`.tbl-scroll`; `#drill-style-table` scrolls itself) —
never `overflow:hidden` around a table. Touch screens get 16px inputs (iOS
zoom). The Next page is `h-dvh`, not `h-screen`.

---

## 8. Design thumbnails

Off unless `GOOGLE_DESIGNS_SHEET_ID` is set (comma-separated list — **one
catalogue per branch**, merged first-source-wins, each detected independently;
together they cover 97% of ordered styles / 99% of units, either alone a third to
two thirds). Catalogue `Item Code` joins orders' style number; links are direct
file links. Column detection is evidence-based (sheets have a populated `Image`
column *and* an empty `Photo` column with duplicate/blank headers). Designs may
live under a different service account (`buildDesignsAuth()` falls back to the
main one).

- **Opaque-origin iframe**: relative URLs don't resolve and the session cookie
  isn't sent, so `/api/design` is authorised by an HMAC token
  ([src/lib/signing.ts](src/lib/signing.ts)) in `DATA._design_token`, with the
  absolute origin in `DATA._design_base`. Any future in-template URL hits this.
- `DATA._designs` is only the list of styles that have an image.
- Client: `designThumb(sn, 'sm'|'md')`, `openDesign(sn)` (lightbox `#dz`, shows
  cached thumb at once, fades in the w1200 photo, then checks `?list=1` for
  siblings). `resolveDesignStyle()` falls back to the **base style's** photo for
  an unphotographed colourway (`56078[CH284]` → `56078`), always marked as
  approximate (dashed border, "~" badge, lightbox subtitle). Designs are **not**
  redacted by the lock (see stylesheet note).
- Every failure degrades to "no thumbnail", never an error. A one-off "Could not
  load this design" that clears on retry is a Drive blip; `dzFail()` auto-retries
  once (800 ms, cache-busted) then offers Retry. The *same* style failing
  repeatedly = a real sharing problem.

**Speed decisions (don't regress):**
- `fetchImageBytes()` tries Drive's public thumbnail endpoint first — every
  sampled image is shared "anyone with the link" (the catalogues feed a public
  storefront); non-public files reliably fail there, so falling through to the
  authenticated path is safe.
- `fetchDesignMap()`, image bytes and folder listings use `unstable_cache` (Vercel
  Data Cache, cluster-wide), not module variables. Bytes stored base64 (verified
  byte-identical). Compute functions **throw** on failure so a failure is never
  cached; the exported wrappers catch.
- **`googleapis` loads on demand only** (`loadGoogleApis()`; JWT from
  `google-auth-library`). Bundled it was 11.5 MB of a 14 MB cold start. **Never add
  a top-level `import { google } from "googleapis"`.**
- Design token is **stable**: `getStableDesignToken()` lives 30 days, reused 25
  days; `/api/design` sends `private, max-age=2160000, immutable`. A fresh token
  per page load made every image URL new and defeated the browser cache.
  Long-lived is fine — the images are already link-shared.
- Drive caches use `revalidate: false` (photos never change in place; a new photo
  = new file ID). `?refreshImages=1` → `clearDriveCache()` is the escape hatch,
  deliberately not tied to `?refresh=1`.
- Token-signed image responses get `Vercel-CDN-Cache-Control` (`cdnHeaders()`);
  cookie-authorised ones are never edge-cached.
- Measured: 60 concurrent thumbnails ~8 s / 3 failures → ~2.7 s / 0; a warm
  repeat of a 30-image burst 94 ms.

---

## 9. Known gaps / deliberately not built

- **Clusters tab** (`renderClusters()`) reads `D.*` directly, not `getFA()` — it
  ignores every global filter. Making it filter-aware means re-deriving its
  clustering/heatmap from `fa`.
- Style Numbers' sub-cut dropdown lists all sub cuts from `D.style_groups`
  regardless of brand — harmless, deliberate.
- Clustered drill `freq` is a sum across members (approximate); clustered price
  is the max seen.
- Not built: return **lag** (no link from return to original bill), monthly
  returns **trend**, discount/margin (one price column), low-stock flags from the
  catalogue's "Current available" (likely web-store stock, unconfirmed).

---

## 10. Working notes

- `npm run dev` / `npm run build` / `npm run lint` / `npm test`. `npm test` runs
  `tests/template.test.mjs`, which extracts template functions by name (FY / month
  panel logic) and tests them.
- Lint doesn't cover the template — syntax-check inline scripts after editing
  (extract `<script>` bodies, run through `new Function(...)` in node).
- **Checking live data**: write a throwaway `.mts` script in the scratchpad that
  loads `.env.local`, imports `src/lib/sheets.ts` / `oracle.ts` / `processor.ts`
  via `file:///C:/...` URLs, and run it with `npx -y tsx`. Only summaries come
  back — the sheet itself never enters the conversation.
- `.env.local` is git-ignored; Vercel's env must be changed separately (the owner
  does that).
- Windows Git Bash has no tz database: `TZ=Asia/Kolkata date` prints UTC labelled
  GMT — add 5:30.
- Measure before claiming; report with a real bill / style / customer the owner
  can look up.
