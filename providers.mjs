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
// Network org ids a doctor (by NPI) belongs to in UHC's directory. null = not in UHC.
async function uhcDoctorNetworks(npi) {
  const p = await ufhir("/Practitioner?identifier=" + encodeURIComponent(npi));
  if (!p.entry || !p.entry.length) return null;
  const rb = await ufhir("/PractitionerRole?practitioner=" + p.entry[0].resource.id + "&_count=50");
  const nets = new Set();
  for (const e of (rb.entry || [])) {
    const R = e.resource;
    if (!R || R.resourceType !== "PractitionerRole") continue;
    for (const n of (R.network || [])) nets.add((n.reference || "").split("/").pop());
    for (const x of (R.extension || [])) {
      if (x.url && x.url.toLowerCase().includes("network") && x.valueReference)
        nets.add((x.valueReference.reference || "").split("/").pop());
    }
  }
  return nets;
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
    const [humNets, uhcNets] = await Promise.all([
      items.some((it) => isHum(it.carrier)) ? doctorNetworks(npi).catch(() => undefined) : Promise.resolve(undefined),
      items.some((it) => isUHC(it.carrier)) ? uhcDoctorNetworks(npi).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    await pool(items, 6, async (it) => {
      try {
        if (isHum(it.carrier)) out[it.id] = resolveStatus(humNets, await planNetworks(it.id));
        else if (isUHC(it.carrier)) out[it.id] = resolveStatus(uhcNets, await uhcPlanNetworks(it.id));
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

export default async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/probe")) {
      const target = clean(url.searchParams.get("url"));
      const cid = clean(url.searchParams.get("cid"));
      const okHost = /^https:\/\/[a-z0-9.-]*(bcbsfl\.com|floridablue\.com|aetna\.com|cvshealth\.com|optum\.com|humana\.com)\//i.test(target);
      if (!okHost) return json({ error: "host not allowed" });
      try {
        const c = new AbortController(); const t = setTimeout(() => c.abort(), 15000);
        const h = { Accept: "application/fhir+json" };
        if (cid) h["X-IBM-Client-Id"] = cid;
        const r = await fetch(target, { headers: h, signal: c.signal });
        clearTimeout(t);
        const txt = (await r.text()).slice(0, 200);
        return json({ status: r.status, body: txt });
      } catch (e) { return json({ status: "ERR", body: String(e).slice(0, 120) }); }
    }
    if (url.pathname.endsWith("/version")) return json({ v: "v27-probe15-2026-12-21T1700" });
    if (url.pathname.endsWith("/search")) return await search(url);
    if (url.pathname.endsWith("/network")) return await network(url);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
};
