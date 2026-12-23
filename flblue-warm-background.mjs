// Background worker for Florida Blue doctor lookups.
// Florida Blue's provider directory is free and open but very slow to respond —
// too slow to query while a shopper waits. This runs out-of-band (background
// functions get a long time budget), queries FL Blue with generous timeouts, and
// writes each result ("in"/"out") into the shared "flblue" cache that the live
// /api/providers/network route reads instantly.
//
// Invoked fire-and-forget by providers.mjs:
//   /.netlify/functions/flblue-warm-background?npi=123&plans=H5434-044-000,...
// If FL Blue is unreachable, nothing is written and the site keeps showing
// "Verify with plan" — no harm done.
import { getStore } from "@netlify/blobs";

const FLB = "https://api.bcbsfl.com/pd/R4";
const HDR = { Accept: "application/fhir+json", "X-IBM-Client-Id": "327c81009ea65818eab6ea58e5fddeac" };

async function ffhir(path, ms = 60000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(FLB + path, { headers: HDR, signal: c.signal });
    if (!r.ok) throw new Error("flb " + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

async function practitionerIds(npi) {
  const p = await ffhir("/Practitioner?identifier=" + encodeURIComponent(npi));
  return (p.entry && p.entry.length) ? p.entry.map((e) => e.resource && e.resource.id).filter(Boolean) : [];
}

async function planNetworks(planId) {
  for (const idv of [planId, planId.replace(/-/g, ""), planId + "-2027"]) {
    try {
      const ip = await ffhir("/InsurancePlan?identifier=" + encodeURIComponent(idv));
      if (ip.entry && ip.entry.length)
        return new Set((ip.entry[0].resource.network || []).map((n) => (n.reference || "").split("/").pop()));
    } catch (e) { /* try next id form */ }
  }
  return null;
}

async function inNetwork(pids, nets) {
  for (const pid of pids) for (const org of nets) {
    try {
      const rb = await ffhir("/PractitionerRole?practitioner=" + encodeURIComponent(pid) +
        "&network=Organization/" + encodeURIComponent(org) + "&_count=1");
      if (rb && typeof rb.total === "number" && rb.total > 0) return true;
    } catch (e) { /* miss */ }
  }
  return false;
}

export default async (req) => {
  const url = new URL(req.url);
  const npi = (url.searchParams.get("npi") || "").trim();
  const plans = (url.searchParams.get("plans") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!npi || !plans.length) return new Response("missing npi/plans", { status: 400 });

  let store;
  try { store = getStore("flblue"); } catch (e) { return new Response("no store", { status: 200 }); }

  try {
    const pids = await practitionerIds(npi); // throws if FL Blue is unreachable -> caught below
    for (const planId of plans) {
      try {
        let status;
        if (!pids.length) status = "out"; // doctor not in FL Blue's directory at all
        else {
          const nets = await planNetworks(planId);
          status = nets === null ? null : (await inNetwork(pids, [...nets]) ? "in" : "out");
        }
        if (status) await store.set(npi + ":" + planId, status);
      } catch (e) { /* leave this plan uncached; continue */ }
    }
    return new Response("ok", { status: 200 });
  } catch (e) {
    // FL Blue unreachable right now — write nothing; the site keeps showing "Verify with plan".
    return new Response("flb unreachable", { status: 200 });
  }
};
