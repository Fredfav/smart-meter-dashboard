"use strict";

const { MongoClient } = require("mongodb");

const BASE = process.env.FUNCTION_BASE_URL || "https://leafy-smart-meters-ff.azurewebsites.net";
const URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB   = process.env.DATABASE_NAME;
const COL  = "maintenance_tickets";  // same collection for alerts + tickets

let mongo;
async function getDb() {
  if (!mongo) { mongo = new MongoClient(URI, { maxPoolSize: 5 }); await mongo.connect(); }
  return mongo.db(DB);
}
async function getJSON(url){ const r=await fetch(url); if(!r.ok) throw new Error(`${url} -> ${r.status}`); return r.json(); }
function levelFromRisk(r){ if(r<=39) return "Low"; if(r<=69) return "Medium"; if(r<=84) return "High"; return "Critical"; }

async function getTroubleshootUrl(meterId, startISO, endISO){
  try {
    const a = await getJSON(`${BASE}/api/fabric/opsreportlink`); // warmup Fabric app
    // prefer /fabric/troubleshootlink if present
    const t1 = await getJSON(`${BASE}/api/fabric/troubleshootlink?meterId=${encodeURIComponent(meterId)}&start=${encodeURIComponent(startISO)}&end=${encodeURIComponent(endISO)}`);
    if (t1?.report_url) return t1.report_url;
  } catch {}
  try {
    const t2 = await getJSON(`${BASE}/api/troubleshootlink?meterId=${encodeURIComponent(meterId)}&start=${encodeURIComponent(startISO)}&end=${encodeURIComponent(endISO)}`);
    if (t2?.report_url) return t2.report_url;
  } catch {}
  return null;
}

module.exports = async function (context, myTimer) {
  try {
    const db = await getDb();
    const col = db.collection(COL);

    // 1) meters
    const meters = await getJSON(`${BASE}/api/getmeterlist`);
    const meterIds = (Array.isArray(meters)?meters:[])
      .map(m => typeof m === "string" ? m : (m.meterId || m.id || m.name))
      .filter(Boolean);

    const minutes = 120;
    const now = new Date();
    const start = new Date(now.getTime() - minutes*60*1000).toISOString();
    const end   = now.toISOString();

    for (const meterId of meterIds) {
      // 2) features
      let feat;
      try {
        feat = await getJSON(`${BASE}/api/pmfeatures?meterId=${encodeURIComponent(meterId)}&minutes=${minutes}`);
      } catch (e) {
        context.log.warn(`[PmAlertScan] pmfeatures failed for ${meterId}: ${e.message}`);
        continue;
      }
      const risk  = Number(feat.overall_risk || 0);
      const level = feat.overall_level || levelFromRisk(risk);
      if (!["High","Critical"].includes(level)) continue;

      // 3) de-dupe: open alert in last 30 min?
      const recentOpen = await col.findOne({
        kind:"alert", assetId: meterId, status:"Open",
        createdAt: { $gte: new Date(Date.now() - 30*60*1000).toISOString() }
      });
      if (recentOpen) continue;

      // 4) troubleshoot link
      const link = await getTroubleshootUrl(meterId, start, end);

      // 5) top metrics for drawer chips
      const tops = Array.isArray(feat.metrics) ? feat.metrics.slice(0,3) : [];

      // 6) raise alert (NOTE: route is lowercase)
      const r = await fetch(`${BASE}/api/createmaintenancealert`, {
        method:"POST", headers:{ "Content-Type":"application/json" },
        body: JSON.stringify({
          assetId: meterId,
          overall_risk: risk,
          overall_level: level,
          metric_toplist: tops,
          troubleshooting_report_url: link,
          window_min: minutes
        })
      });
      context.log(`[PmAlertScan] ${meterId} level=${level} risk=${risk} => ${r.status}`);
    }
  } catch (err) {
    context.log.error("[PmAlertScan] error:", err);
  }
};
