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
  const plans = clean(url.searchParams.get("plans")).split(",").filter(Boolean);
  const out = {};
  for (const p of plans) out[p] = "unknown"; // default: never return an empty object
  let docNets;
  try { docNets = await doctorNetworks(npi); } catch (e) { docNets = undefined; }
  // All plan lookups run together, each self-capped by fhir()'s AbortController, and we
  // await them all so nothing is left pending when we return.
  await pool(plans, 5, async (p) => {
    try {
      const pn = await planNetworks(p);
      if (pn === null) { out[p] = "unknown"; return; }   // not a Humana plan (other carrier)
      if (docNets === undefined) { out[p] = "unknown"; return; }
      if (docNets === null) { out[p] = "out"; return; }  // not found in Humana directory = treat as not in network
      out[p] = [...docNets].some((n) => pn.has(n)) ? "in" : "out";
    } catch (e) { out[p] = "unknown"; }
  });
  return json(out);
}

export default async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/version")) return json({ v: "v22-uhc-plans-2026-12-21T1615" });
    if (url.pathname.endsWith("/uhcexplore")) {
      const UB = "https://flex.optum.com/fhirpublic/R4";
      const what = clean(url.searchParams.get("what")) || "plans";
      const H = { headers: { Accept: "application/fhir+json" } };
      const g = async (u) => { const c=new AbortController(); const t=setTimeout(()=>c.abort(),12000); try { const r = await fetch(UB + u, {...H, signal:c.signal}); const ok=r.ok; const j= ok?await r.json():{_status:r.status}; return j; } finally { clearTimeout(t); } };
      try {
        if (what === "plans") {
          const ipl = await g("/InsurancePlan?_count=3");
          return json({ total: ipl.total, plans: (ipl.entry||[]).map(e=>({ name:e.resource.name, ids:(e.resource.identifier||[]).map(i=>({sys:i.system,val:i.value})), net0:((e.resource.network||[])[0]||{}).reference, netcount:(e.resource.network||[]).length })) });
        }
        if (what === "planbyname") {
          const nm = clean(url.searchParams.get("name")) || "AARP";
          const ipl = await g("/InsurancePlan?name=" + encodeURIComponent(nm) + "&_count=3");
          return json({ total: ipl.total, plans: (ipl.entry||[]).map(e=>({ name:e.resource.name, ids:(e.resource.identifier||[]).map(i=>i.value), netcount:(e.resource.network||[]).length, net0:((e.resource.network||[])[0]||{}).reference })) });
        }
        if (what === "pract") {
          const fam = clean(url.searchParams.get("family")) || "Patel";
          const ps = await g("/Practitioner?family=" + encodeURIComponent(fam) + "&_count=2");
          const e0 = ps.entry && ps.entry[0] && ps.entry[0].resource;
          return json({ total: ps.total, id: e0&&e0.id, npi:(e0&&e0.identifier||[]).map(i=>i.value), name:e0&&e0.name });
        }
        if (what === "roles") {
          const pid = clean(url.searchParams.get("pid"));
          const rb = await g("/PractitionerRole?practitioner=" + encodeURIComponent(pid) + "&_count=10");
          const nets=[]; for (const e of (rb.entry||[])){const R=e.resource; if(!R||R.resourceType!=="PractitionerRole")continue;
            for (const x of (R.extension||[])) if(x.url&&x.url.toLowerCase().includes("network")&&x.valueReference) nets.push({d:x.valueReference.display,r:x.valueReference.reference});
            for (const n of (R.network||[])) nets.push({d:n.display,r:n.reference,nf:1}); }
          return json({ role_entries:(rb.entry||[]).length, networks:nets.slice(0,15) });
        }
        if (what === "plan") {
          const pid = clean(url.searchParams.get("plan"));
          const ip = await g("/InsurancePlan?identifier=" + encodeURIComponent(pid));
          return json({ total: ip.total, networks:(ip.entry&&ip.entry[0]?ip.entry[0].resource.network:[]||[]).map(n=>({d:n.display,r:n.reference})) });
        }
        return json({ error: "unknown what" });
      } catch (e) { return json({ error: String(e).slice(0,100) }, 200); }
    }
    if (url.pathname.endsWith("/uhcprobe")) {
      const npi = clean(url.searchParams.get("npi")) || "1376886614";
      const cands = [
        "https://flex.optum.com/fhirpublic/R4/Practitioner?identifier=" + npi,
        "https://flex.optum.com/fhirpublic2025/R4/Practitioner?identifier=" + npi,
        "https://flex.optum.com/fhirpublic/uhc/R4/Practitioner?identifier=" + npi,
        "https://flexinterop.optum.com/uhc/fhirpublic/R4/Practitioner?identifier=" + npi,
        "https://flexinterop.optum.com/fhirpublic/uhc/R4/Practitioner?identifier=" + npi,
        "https://uhc.fhir.flex.optum.com/R4/Practitioner?identifier=" + npi,
        "https://flex.optum.com/fhirpublic/R4/metadata",
      ];
      const out = {};
      await Promise.all(cands.map(async (u) => {
        try {
          const c = new AbortController(); const t = setTimeout(() => c.abort(), 5000);
          const r = await fetch(u, { headers: { Accept: "application/fhir+json" }, signal: c.signal });
          clearTimeout(t);
          const txt = (await r.text()).slice(0, 120);
          out[u] = { status: r.status, body: txt };
        } catch (e) { out[u] = { status: "ERR", body: String(e).slice(0, 80) }; }
      }));
      return json(out);
    }
    if (url.pathname.endsWith("/search")) return await search(url);
    if (url.pathname.endsWith("/network")) return await network(url);
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
};
