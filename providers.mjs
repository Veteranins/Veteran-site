// Doctor search + network check for the Veteran Insurance Solutions site.
//   GET /api/providers/search?name=John%20Smith&zip=32827  -> list of doctors (CMS NPI Registry, free, no key)
//   GET /api/providers/network?npi=123&plans=H7617-108-000,...  -> {planId:"in"|"out"|"unknown"}
// Network checks need carrier directory access (Humana key goes in Netlify "Keys and secrets" as HUMANA_API_KEY).
export const config = { path: "/api/providers/*" };

const NPPES = "https://npiregistry.cms.hhs.gov/api/";
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });

function stateForZip(zip) {
  const z = parseInt(String(zip).slice(0, 3), 10);
  if (z >= 320 && z <= 349) return "FL";
  return "";
}

function clean(s) { return String(s || "").trim(); }
function title(s) { return clean(s).toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()); }

async function search(url) {
  const raw = clean(url.searchParams.get("name")).replace(/^dr\.?\s+/i, "").replace(/[,.]/g, " ");
  const zip = clean(url.searchParams.get("zip")).replace(/\D/g, "").slice(0, 5);
  const toks = raw.toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return json([]);
  const last = toks[toks.length - 1];
  const first = toks.length > 1 ? toks[0] : "";
  const st = stateForZip(zip);
  const base = { version: "2.1", enumeration_type: "NPI-1", limit: "200", address_purpose: "LOCATION" };
  base.last_name = last.length >= 2 ? last + "*" : last;
  if (first.length >= 2) base.first_name = first + "*";
  if (st) base.state = st;
  // Three searches at once: the client's ZIP, nearby ZIPs (same first 3 digits), then the whole state.
  const tries = [];
  if (zip.length === 5) tries.push({ ...base, postal_code: zip + "*" }, { ...base, postal_code: zip.slice(0, 3) + "*" });
  tries.push(base);
  const lists = await Promise.all(tries.map(async (p) => {
    try { const r = await fetch(NPPES + "?" + new URLSearchParams(p)); if (!r.ok) return []; const d = await r.json(); return d.results || []; }
    catch { return []; }
  }));
  const seen = new Set(), rows = [];
  for (const x of lists.flat()) {
    const n = String(x.number || "");
    if (!n || seen.has(n)) continue;
    const b = x.basic || {};
    // The registry also matches former/other names; keep only doctors whose current name matches what was typed.
    if (!String(b.last_name || "").toLowerCase().startsWith(last)) continue;
    if (first && !String(b.first_name || "").toLowerCase().startsWith(first)) continue;
    seen.add(n);
    const loc = (x.addresses || []).find((a) => a.address_purpose === "LOCATION") || (x.addresses || [])[0] || {};
    const tax = (x.taxonomies || []).find((t) => t.primary) || (x.taxonomies || [])[0] || {};
    const cred = clean(b.credential).replace(/\./g, "");
    rows.push({
      npi: n,
      name: [title(b.first_name), title(b.last_name)].filter(Boolean).join(" ") + (cred ? ", " + cred : ""),
      last: title(b.last_name), first: title(b.first_name),
      specialty: clean(tax.desc),
      address: title(loc.address_1), city: title(loc.city), state: clean(loc.state),
      zip: clean(loc.postal_code).slice(0, 5),
    });
  }
  const score = (d) => (d.zip === zip ? 0 : d.zip.slice(0, 3) === zip.slice(0, 3) ? 1 : 2);
  rows.sort((a, b) => score(a) - score(b) || a.last.localeCompare(b.last) || a.first.localeCompare(b.first));
  return json(rows.slice(0, 25));
}

// --- Humana public provider directory (free, no key, works nationally) -------
const HUMANA = "https://fhir.humana.com/api";
const FHIR = { headers: { Accept: "application/fhir+json" } };
const PLAN_CACHE = {}; // plan contract id -> Set(network org ids) | null (= not a Humana plan). Persists across warm invocations.

async function fhir(path, ms = 1800) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(HUMANA + path + (path.includes("?") ? "&" : "?") + "_format=json", { headers: FHIR.headers, signal: c.signal });
    if (!r.ok) throw new Error("humana " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

// Medical Medicare networks a doctor (by NPI) belongs to. null = not in Humana.
async function doctorNetworks(npi) {
  const p = await fhir("/Practitioner?identifier=" + encodeURIComponent(npi));
  if (!p.entry || !p.entry.length) return null;
  const rb = await fhir("/PractitionerRole?practitioner=" + p.entry[0].resource.id + "&_count=50");
  const nets = new Set();
  for (const e of (rb.entry || [])) {
    const R = e.resource;
    if (!R || R.resourceType !== "PractitionerRole") continue;
    for (const x of (R.extension || [])) {
      if (x.url && x.url.includes("network-reference") && x.valueReference) {
        const disp = (x.valueReference.display || "").toLowerCase();
        if (/eyemed|vision|vsp|dental/.test(disp)) continue; // medical networks only
        nets.add((x.valueReference.reference || "").split("/").pop());
      }
    }
  }
  return nets;
}

// Network org ids on a Humana plan (by contract id). null = not a Humana plan.
async function planNetworks(planId) {
  if (planId in PLAN_CACHE) return PLAN_CACHE[planId];
  let result = null;
  try {
    const ip = await fhir("/InsurancePlan?identifier=" + encodeURIComponent(planId + "-2027"));
    if (ip.entry && ip.entry.length) {
      result = new Set((ip.entry[0].resource.network || []).map((n) => (n.reference || "").split("/").pop()));
    }
  } catch (e) { /* leave null */ }
  if (result !== null) PLAN_CACHE[planId] = result; // only cache a successful lookup; retry next time on error
  return result;
}

// --- UnitedHealthcare / Optum public provider directory (free, no key) -----
const UHC = "https://flex.optum.com/fhirpublic/R4";
const UHC_PLAN_CACHE = {};
async function ufhir(path, ms = 2500) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(UHC + path, { headers: { Accept: "application/fhir+json" }, signal: c.signal });
    if (!r.ok) throw new Error("uhc " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
// All UHC practitioner resource ids for an NPI (a doctor can have several records).
// undefined = lookup error; null = not found in UHC's directory; else array of ids.
const UHC_PID_CACHE = {};
async function uhcPractitionerIds(npi) {
  if (npi in UHC_PID_CACHE) return UHC_PID_CACHE[npi];
  let ids;
  try {
    const p = await ufhir("/Practitioner?identifier=" + encodeURIComponent(npi));
    ids = (p.entry && p.entry.length) ? p.entry.map((e) => e.resource && e.resource.id).filter(Boolean) : null;
  } catch (e) { ids = undefined; }
  if (ids !== undefined) UHC_PID_CACHE[npi] = ids; // cache only real results (found or genuinely-not-found); never cache a transient error
  return ids;
}
// Is the doctor (any of their records) in any of the plan's network orgs?
// UHC assigns different org ids on the plan side vs the doctor side, so ids can't
// be compared directly — we ask UHC's server to resolve it, one network at a time.
async function uhcInNetwork(pracIds, planNets) {
  const combos = [];
  for (const org of planNets) for (const pid of pracIds) combos.push({ org, pid });
  if (!combos.length) return false;
  // Resolve true as soon as any combo matches; false once all have finished.
  // The matching query is noticeably slower from the server, so allow more time.
  return await new Promise((resolve) => {
    let pending = combos.length;
    combos.forEach(async ({ org, pid }) => {
      try {
        const rb = await ufhir("/PractitionerRole?practitioner=" + encodeURIComponent(pid) +
          "&network=Organization/" + encodeURIComponent(org) + "&_count=1", 6000);
        if (rb && typeof rb.total === "number" && rb.total > 0) return resolve(true);
      } catch (e) { /* timeout or error -> treat as miss */ }
      if (--pending === 0) resolve(false);
    });
  });
}
// Network org ids on a UHC plan. UHC's InsurancePlan identifier is the contract id with dashes removed.
async function uhcPlanNetworks(planId) {
  if (planId in UHC_PLAN_CACHE) return UHC_PLAN_CACHE[planId];
  let result = null;
  try {
    const ip = await ufhir("/InsurancePlan?identifier=" + encodeURIComponent(planId.replace(/-/g, "")));
    if (ip.entry && ip.entry.length)
      result = new Set((ip.entry[0].resource.network || []).map((n) => (n.reference || "").split("/").pop()));
  } catch (e) { /* leave null */ }
  if (result !== null) UHC_PLAN_CACHE[planId] = result; // only cache a successful lookup; retry next time on error
  return result;
}

// --- Florida Blue public provider directory (free, open; Da Vinci PDex Plan-Net) ---
// Their gateway is slow from a browser; test whether it answers from the server.
const FLB = "https://api.bcbsfl.com/pd/R4";
const FLB_HDR = { Accept: "application/fhir+json", "X-IBM-Client-Id": "327c81009ea65818eab6ea58e5fddeac" };
async function ffhir(path, ms = 7000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(FLB + path, { headers: FLB_HDR, signal: c.signal });
    if (!r.ok) throw new Error("flb " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
// Florida Blue is too slow to query while the shopper waits, so the live path only
// READS a cache (filled by the flblue-warm background function) and never blocks on
// FL Blue's API. A cache miss returns "unknown" instantly and quietly asks the
// background job to resolve that doctor. Everything is wrapped so a cache failure
// can never affect Humana/UHC results.
let flbStorePromise;
async function flbStore() {
  if (flbStorePromise === undefined) {
    flbStorePromise = (async () => {
      try { const { getStore } = await import("@netlify/blobs"); return getStore("flblue"); }
      catch (e) { return null; }
    })();
  }
  return flbStorePromise;
}
const flbTriggered = new Set(); // per warm-instance guard so we trigger each NPI's warm at most once
async function flbReadCache(npi, planId) {
  try {
    const s = await flbStore(); if (!s) return "unknown";
    // Cap the cache read so FL Blue can never add latency to the shopper's results.
    const v = await Promise.race([
      s.get(npi + ":" + planId),
      new Promise((r) => setTimeout(() => r("__timeout__"), 1200)),
    ]);
    return (v === "in" || v === "out") ? v : "unknown";
  } catch (e) { return "unknown"; }
}
function flbWarm(npi, planIds, origin) {
  if (!npi || !planIds.length || flbTriggered.has(npi) || !origin) return;
  flbTriggered.add(npi);
  const u = origin + "/.netlify/functions/flblue-warm-background?npi=" + encodeURIComponent(npi) +
    "&plans=" + encodeURIComponent(planIds.join(","));
  fetch(u).catch(() => {}); // fire-and-forget; background returns 202 immediately
}

// Decide in/out/unknown from a doctor's network set and a plan's network set.
function resolveStatus(docNets, planNets) {
  if (planNets === null) return "unknown";       // plan not found in this carrier's directory
  if (docNets === undefined) return "unknown";   // lookup error/timeout
  if (docNets === null) return "out";            // doctor not in this carrier's directory
  return [...docNets].some((n) => planNets.has(n)) ? "in" : "out";
}

// Run async tasks with limited concurrency so we never burst Humana's directory.
async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx]); }
  });
  await Promise.all(workers);
}

async function network(url) {
  const npi = clean(url.searchParams.get("npi"));
  const items = clean(url.searchParams.get("plans")).split(",").filter(Boolean).map((seg) => {
    const i = seg.indexOf("~");
    return i === -1 ? { id: seg, carrier: "humana" } : { id: seg.slice(0, i), carrier: seg.slice(i + 1).toLowerCase() };
  });
  const out = {};
  for (const it of items) out[it.id] = "unknown";
  const isUHC = (c) => c.includes("united") || c.includes("uhc") || c.includes("aarp");
  const isHum = (c) => c.includes("humana");
  const isFLB = (c) => c.includes("florida") || c.includes("blue") || c.includes("fblue") || c.includes("bcbs");
  // Florida Blue: instant cache reads only (no live FL Blue call in the request path).
  const flbMisses = [];
  const run = (async () => {
    const [humNets, uhcPids] = await Promise.all([
      items.some((it) => isHum(it.carrier)) ? doctorNetworks(npi).catch(() => undefined) : Promise.resolve(undefined),
      items.some((it) => isUHC(it.carrier)) ? uhcPractitionerIds(npi).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    await pool(items, 6, async (it) => {
      try {
        if (isHum(it.carrier)) out[it.id] = resolveStatus(humNets, await planNetworks(it.id));
        else if (isUHC(it.carrier)) {
          const planNets = await uhcPlanNetworks(it.id);
          if (planNets === null) out[it.id] = "unknown";
          else if (uhcPids === undefined) out[it.id] = "unknown";
          else if (!uhcPids || uhcPids.length === 0) out[it.id] = "out";
          else out[it.id] = (await uhcInNetwork(uhcPids, [...planNets])) ? "in" : "out";
        }
        else if (isFLB(it.carrier)) {
          out[it.id] = await flbReadCache(npi, it.id);
          if (out[it.id] === "unknown") flbMisses.push(it.id);
        }
        else out[it.id] = "unknown";
      } catch (e) { out[it.id] = "unknown"; }
    });
  })();
  // Safety net: always return within budget, even if a carrier's directory is slow.
  let to;
  const deadline = new Promise((r) => { to = setTimeout(r, 9000); });
  await Promise.race([run, deadline]);
  clearTimeout(to);
  flbWarm(npi, flbMisses, url.origin); // ask the background job to resolve any uncached FL Blue plans
  return json(out);
}

export default async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/version")) return json({ v: "v34-humdiag-2026-12-23" });
    if (url.pathname.endsWith("/humtest")) {
      // Server-side diagnostic: see how Humana responds to different request headers.
      const npi = clean(url.searchParams.get("npi")) || "1104316256";
      const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
      const base = "https://fhir.humana.com/api/Practitioner?identifier=" + encodeURIComponent(npi);
      const probe = async (label, u, headers) => {
        const t0 = Date.now();
        try {
          const r = await fetch(u, { headers, redirect: "manual" });
          let body = ""; try { body = (await r.text()).slice(0, 50).replace(/\s+/g, " "); } catch (e) {}
          return { label, status: r.status, ct: r.headers.get("content-type"), loc: r.headers.get("location"), body, ms: Date.now() - t0 };
        } catch (e) { return { label, err: String(e), ms: Date.now() - t0 }; }
      };
      const H = { Accept: "application/fhir+json", "User-Agent": UA };
      const follow = async (label, u) => {
        const t0 = Date.now();
        try {
          const r = await fetch(u, { headers: H });
          let body = ""; try { body = (await r.text()).slice(0, 60).replace(/\s+/g, " "); } catch (e) {}
          return { label, status: r.status, ct: r.headers.get("content-type"), finalUrl: r.url, body, ms: Date.now() - t0 };
        } catch (e) { return { label, err: String(e), ms: Date.now() - t0 }; }
      };
      const q = "?identifier=" + encodeURIComponent(npi);
      const out = [];
      out.push(await follow("fhir.humana", "https://fhir.humana.com/api/Practitioner" + q));
      out.push(await follow("developers.humana", "https://developers.humana.com/api/Practitioner" + q));
      out.push(await follow("metadata", "https://fhir.humana.com/api/metadata"));
      out.push(await follow("sandbox", "https://sandbox-fhir.humana.com/api/Practitioner" + q));
      return json(out);
    }
    if (url.pathname.endsWith("/flbtest")) {
      // Server-side reachability probe for Florida Blue. ?npi=... optional.
      const npi = clean(url.searchParams.get("npi")) || "1104316256";
      const t0 = Date.now();
      try {
        const p = await ffhir("/Practitioner?identifier=" + encodeURIComponent(npi), 9000);
        return json({ ok: true, ms: Date.now() - t0, entries: (p.entry || []).length, total: p.total });
      } catch (e) { return json({ ok: false, ms: Date.now() - t0, err: String(e) }); }
    }
    if (url.pathname.endsWith("/search")) return await search(url);
    if (url.pathname.endsWith("/network")) return await network(url);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
};
