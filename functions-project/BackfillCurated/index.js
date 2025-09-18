"use strict";

/**
 * Timer job: every minute, rebuild curated for the last WINDOW_MINUTES (default 15)
 * Strategy (time-series safe):
 *   per meter in the window:
 *     - read RAW docs with all metrics
 *     - infer step (works at 5s)
 *     - build full series = RAW "ok" + interpolated "estimated" (short gaps only)
 *     - deleteMany(curated, window) + insertMany(merged)
 *
 * Curated doc schema per point:
 *   { meterId, timestamp, <all numeric metrics>, padId, assetType, quality:{ status:"ok"|"estimated", ... } }
 */

const { MongoClient } = require("mongodb");

// === CONFIG (use App Settings in prod) ===
const MONGO_URI = process.env.MONGO_URI;
const DB_NAME   = process.env.DATABASE_NAME;
const RAW_COLL  = process.env.RAW_COLL  || "meter_readings";
const CUR_COLL  = process.env.CUR_COLL  || "meter_readings_curated";

// Window length (minutes) & short-gap threshold (steps) — tuned for 5s sampling
const WINDOW_MINUTES   = Math.max(1, parseInt(process.env.WINDOW_MINUTES || "15", 10));  // rebuild last 15m
const MAX_SHORT_STEPS  = Math.max(1, parseInt(process.env.MAX_SHORT_STEPS || "12", 10)); // ≤1 min at 5s

let cli, p;
async function getClient() {
  if (!p) {
    cli = new MongoClient(MONGO_URI);
    p = cli.connect().catch(e => { p = undefined; throw e; });
  }
  await p; return cli;
}

// ---- helpers ----
function inferStepSec(dates) {
  if (!dates || dates.length < 2) return 60;
  const del = [];
  for (let i = 1; i < dates.length; i++) del.push((dates[i] - dates[i - 1]) / 1000);
  del.sort((a, b) => a - b);
  const mid = Math.floor(del.length / 2);
  const med = del.length % 2 ? del[mid] : (del[mid - 1] + del[mid]) / 2;
  return Math.min(300, Math.max(1, Math.round(med)));
}
function lerpFields(prevDoc, nextDoc, alpha, numericKeys) {
  const out = {};
  for (const k of numericKeys) {
    const a = prevDoc[k], b = nextDoc[k];
    if (typeof a === "number" && typeof b === "number" && isFinite(a) && isFinite(b)) {
      out[k] = Number((a + alpha * (b - a)).toFixed(3));
    }
  }
  return out;
}
function cleanRawForCurated(rawDoc) {
  // Drop ingestion metadata; keep metrics + context
  const drop = new Set(["_id","IoTHub","PartitionId","EventProcessedUtcTime","EventEnqueuedUtcTime"]);
  const out = {};
  for (const k of Object.keys(rawDoc)) {
    if (drop.has(k)) continue;
    out[k] = rawDoc[k];
  }
  return out;
}

module.exports = async function (context) {
  const started = Date.now();
  const now = new Date();
  const since = new Date(now.getTime() - WINDOW_MINUTES * 60 * 1000);

  try {
    const c = await getClient();
    const raw = c.db(DB_NAME).collection(RAW_COLL);
    const cur = c.db(DB_NAME).collection(CUR_COLL);

    // Pull only window rows (ALL fields, no _id)
    const rawRows = await raw.find({ timestamp: { $gte: since, $lte: now } })
      .project({ _id: 0 })
      .sort({ meterId: 1, timestamp: 1 })
      .toArray();

    // Group by meterId
    const byMeter = new Map();
    for (const r of rawRows) {
      const a = byMeter.get(r.meterId) || [];
      a.push(r);
      byMeter.set(r.meterId, a);
    }

    let metersProcessed = 0, inserted = 0;

    for (const [meterId, arr] of byMeter.entries()) {
      metersProcessed++;
      if (arr.length < 1) continue;

      // ascending & step
      arr.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
      const stepSec = inferStepSec(arr.map(d => new Date(d.timestamp)));

      // Collect numeric keys from first doc
      const first = arr[0];
      const numericKeys = Object.keys(first).filter(k =>
        typeof first[k] === "number" &&
        !["PartitionId"].includes(k)  // exclude non-metric numeric if needed
      );

      // Context keys to carry forward on fills
      const carryKeys = ["assetType","padId"];

      // Build merged for this window: RAW "ok" + fills "estimated"
      const merged = [];
      for (let i = 0; i < arr.length; i++) {
        const a = arr[i];
        const aTs = new Date(a.timestamp);

        // RAW as ok (copy full metrics minus ingestion envelope)
        const rawDoc = cleanRawForCurated(a);
        rawDoc.quality = { status: "ok" };
        merged.push(rawDoc);

        if (i === arr.length - 1) break;

        const b = arr[i + 1];
        const bTs = new Date(b.timestamp);
        const dtSec   = Math.round((bTs - aTs) / 1000);
        const missing = Math.round(dtSec / stepSec) - 1;

        if (missing <= 0 || missing > MAX_SHORT_STEPS) continue;

        for (let k = 1; k <= missing; k++) {
          const alpha = k / (missing + 1);
          const ts = new Date(aTs.getTime() + k * stepSec * 1000);

          // start from context + mandatory fields
          const fillDoc = {
            meterId, timestamp: ts,
            quality: { status: "estimated", method: "lininterp", confidence: 0.9 }
          };
          for (const ck of carryKeys) if (a[ck] !== undefined) fillDoc[ck] = a[ck];

          // interpolate numeric metrics
          Object.assign(fillDoc, lerpFields(a, b, alpha, numericKeys));

          // derive power if not present but kWh exists
          if (fillDoc.power_kW === undefined && typeof fillDoc.kilowattHour === "number") {
            fillDoc.power_kW = Number((fillDoc.kilowattHour * (3600 / stepSec)).toFixed(1));
          }

          merged.push(fillDoc);
        }
      }

      // Write curated window: delete + insert
      await cur.deleteMany({ meterId, timestamp: { $gte: since, $lte: now } });
      if (merged.length) {
        merged.sort((u, v) => new Date(u.timestamp) - new Date(v.timestamp));
        const r = await cur.insertMany(merged, { ordered: true });
        inserted += r.insertedCount || 0;
      }
    }

    context.log(`[CurateShortGaps] meters=${metersProcessed} inserted=${inserted} window=${WINDOW_MINUTES}m short<=${MAX_SHORT_STEPS} step`);
  } catch (e) {
    context.log.error("[CurateShortGaps] error:", e);
  } finally {
    context.log(`[CurateShortGaps] done in ${Date.now() - started}ms`);
  }
};
