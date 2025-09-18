"use strict";

const { MongoClient } = require("mongodb");

// --- Connection setup: prefer env, fall back to demo URI if present ---
const MONGO_URI =
  process.env.MONGODB_URI || process.env.MONGO_URI;

const DB_NAME = process.env.DATABASE_NAME;       // you set this
const COL_NAME = process.env.COLLECTION_NAME || "meter_readings";        // you set this

let client;
let clientPromise;
async function getClient() {
  if (!clientPromise) {
    client = new MongoClient(MONGO_URI, { maxPoolSize: 5 });
    clientPromise = client.connect().catch((err) => {
      clientPromise = undefined;
      throw err;
    });
  }
  await clientPromise;
  return client;
}

// ---- helpers (simple + robust for demo) ----
const IGNORE_KEYS = new Set(["_id", "meterId", "ts", "timestamp", "t"]);

function toDate(x) { return x instanceof Date ? x : new Date(x); }

function basicStats(arr) {
  if (!arr.length) return { mean: null, min: null, max: null, p90: null, std: null };
  const n = arr.length;
  const sum = arr.reduce((a, b) => a + b, 0);
  const mean = sum / n;
  const sorted = [...arr].sort((a,b)=>a-b);
  const min = sorted[0];
  const max = sorted[n-1];
  const p90 = sorted[Math.max(0, Math.floor(0.9 * (n-1)))];
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(variance);
  return { mean, min, max, p90, std };
}

function slope(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return 0;
  const xbar = xs.reduce((a,b)=>a+b,0)/n;
  const ybar = ys.reduce((a,b)=>a+b,0)/n;
  let num = 0, den = 0;
  for (let i=0;i<n;i++){ num += (xs[i]-xbar)*(ys[i]-ybar); den += (xs[i]-xbar)**2; }
  return den === 0 ? 0 : num/den;
}

function band(r) {
  if (r <= 39) return "Low";
  if (r <= 69) return "Medium";
  if (r <= 84) return "High";
  return "Critical";
}

/**
 * Crude risk: combine |z|, recent slope, and % delta vs mean.
 * Tuned for demo (bounded 0..100).
 */
function riskScore({ z, pct, sl }) {
  // weights keep it readable in a demo
  const raw = Math.abs(z) * 28 + Math.max(0, pct) * 45 + Math.max(0, sl) * 12;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

module.exports = async function (context, req) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      }, body: ""
    };
    return;
  }

  try {
    const meterId = String(req.query.meterId || req.query.assetId || "").trim();
    const minutes = Math.max(15, Math.min(1440, Number(req.query.minutes || 120)));

    if (!meterId) {
      context.res = { status: 400, headers: { "Access-Control-Allow-Origin": "*" }, body: { error: "meterId is required" } };
      return;
    }

    const now = new Date();
    const start = new Date(now.getTime() - minutes * 60 * 1000);

    const mongo = await getClient();
    const col = mongo.db(DB_NAME).collection(COL_NAME);

    // Try multiple time field names (ts | timestamp | t)
    const docs = await col.find({
      meterId,
      $or: [
        { ts: { $gte: start } },
        { timestamp: { $gte: start } },
        { t: { $gte: start } }
      ]
    }, { projection: { _id: 0 } })
    .sort({ ts: 1, timestamp: 1, t: 1 })
    .limit(5000)
    .toArray();

    if (docs.length === 0) {
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: {
          meterId, window_min: minutes,
          overall_risk: 0, overall_level: "Low",
          metrics: [], stats: null, spikes: []
        }
      };
      return;
    }

    // Build per-metric series
    const timeValues = [];
    const series = {}; // metric -> { times:[], values:[] }
    for (const d of docs) {
      const ts = d.ts || d.timestamp || d.t || d.time || d.date;
      const t = toDate(ts);
      timeValues.push(t.getTime());
      for (const [k, v] of Object.entries(d)) {
        if (IGNORE_KEYS.has(k)) continue;
        if (typeof v !== "number" || Number.isNaN(v)) continue;
        if (!series[k]) series[k] = { times: [], values: [] };
        series[k].times.push(t.getTime());
        series[k].values.push(v);
      }
    }

    // Compute metrics
    const metricSummaries = [];
    for (const [name, s] of Object.entries(series)) {
      if (s.values.length < 3) continue;
      const { mean, min, max, p90, std } = basicStats(s.values);
      const last = s.values[s.values.length - 1];
      const z = std ? (last - mean) / std : 0;
      const pct = mean ? ((last - mean) / Math.abs(mean)) * 100 : 0;
      const sl = slope(s.times, s.values); // unit: value per ms
      const trend = sl > 0 ? "up" : (sl < 0 ? "down" : "flat");
      const risk = riskScore({ z, pct, sl: sl * 1000 * 60 }); // scale slope for display

      // pick a couple of simple drivers for readability
      const drivers = [
        { feature: "zscore", value: Number(z.toFixed(2)), delta_pct: Number(pct.toFixed(1)) },
        { feature: "slope_15m", value: Number((sl * 1000 * 60 * 15).toFixed(3)), delta_pct: null }
      ];

      metricSummaries.push({ name, risk, trend, drivers });
    }

    // overall
    metricSummaries.sort((a,b)=>b.risk-a.risk);
    const overall_risk = metricSummaries.length ? metricSummaries[0].risk : 0;
    const overall_level = band(overall_risk);

    // Pick a base metric for panel stats: kWh if present, else top metric
    const baseName = series.kWh ? "kWh" : (metricSummaries[0]?.name || Object.keys(series)[0]);
    const base = series[baseName] || { values: [] };
    const baseStats = basicStats(base.values);

    // Simple spike detection on base metric
    const spikes = [];
    const hi = baseStats.mean != null && baseStats.std != null
      ? baseStats.mean + 2.5 * baseStats.std
      : null;
    if (hi != null) {
      for (let i=0;i<base.values.length;i++) {
        if (base.values[i] > hi) {
          spikes.push({ metric: baseName, v: Number(base.values[i].toFixed(3)), ts: new Date(timeValues[i]).toISOString() });
          if (spikes.length >= 3) break;
        }
      }
    }

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: {
        meterId,
        window_min: minutes,
        overall_risk,
        overall_level,
        metrics: metricSummaries.slice(0, 10),   // cap for neat UI
        stats: baseStats,
        spikes
      }
    };
  } catch (err) {
    context.log.error("[PmFeatures] error:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { error: err.message }
    };
  }
};
