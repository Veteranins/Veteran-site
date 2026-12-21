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
  PLAN_CACHE[planId] = result;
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
  UHC_PID_CACHE[npi] = ids;
  return ids;
}
// Is the doctor (any of their records) in any of the plan's network orgs?
// UHC assigns different org ids on the plan side vs the doctor side, so ids can't
// be compared directly — we ask UHC's server to resolve it, one network at a time.
async function uhcInNetwork(pracIds, planNets) {
  const combos = [];
  for (const org of planNets) for (const pid of pracIds) combos.push({ org, pid });
  const hits = await Promise.all(combos.map(async ({ org, pid }) => {
    try {
      const rb = await ufhir("/PractitionerRole?practitioner=" + encodeURIComponent(pid) +
        "&network=Organization/" + encodeURIComponent(org) + "&_count=1");
      return rb && typeof rb.total === "number" && rb.total > 0;
    } catch (e) { return false; }
  }));
  return hits.some(Boolean);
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
  UHC_PLAN_CACHE[planId] = result;
  return result;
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
        else out[it.id] = "unknown";
      } catch (e) { out[it.id] = "unknown"; }
    });
  })();
  // Safety net: always return within budget, even if a carrier's directory is slow.
  let to;
  const deadline = new Promise((r) => { to = setTimeout(r, 8000); });
  await Promise.race([run, deadline]);
  clearTimeout(to);
  return json(out);
}

async function uhcDebug(url) {
  const npi = clean(url.searchParams.get("npi"));
  const planId = clean(url.searchParams.get("plan")) || "H2406-130-000";
  const t0 = Date.now();
  const out = { npi, planId };
  try {
    const pids = await uhcPractitionerIds(npi);
    out.pids = pids;
    const planNets = await uhcPlanNetworks(planId);
    out.planNets = planNets ? [...planNets] : planNets;
    if (pids && planNets) {
      const combos = [];
      for (const org of [...planNets]) for (const pid of pids) combos.push({ org, pid });
      out.combos = await Promise.all(combos.map(async ({ org, pid }) => {
        const s = Date.now();
        try {
          const rb = await ufhir("/PractitionerRole?practitioner=" + encodeURIComponent(pid) +
            "&network=Organization/" + encodeURIComponent(org) + "&_count=1");
          return { pid: pid.slice(0, 8), org: org.slice(0, 8), total: rb && rb.total, rt: rb && rb.resourceType, ms: Date.now() - s };
        } catch (e) { return { pid: pid.slice(0, 8), org: org.slice(0, 8), err: String(e).slice(0, 70), ms: Date.now() - s }; }
      }));
    }
  } catch (e) { out.err = String(e).slice(0, 140); }
  out.totalMs = Date.now() - t0;
  return json(out);
}

export default async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/version")) return json({ v: "v30-uhc-debug-2026-12-21T1820" });
    if (url.pathname.endsWith("/search")) return await search(url);
    if (url.pathname.endsWith("/network")) return await network(url);
    if (url.pathname.endsWith("/uhcdebug")) return await uhcDebug(url);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
};
