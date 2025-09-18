"use strict";

const { MongoClient } = require("mongodb");

// === Settings (kept as in your app) ===
const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
const dbName = process.env.DATABASE_NAME;
const RAW_COLL = "meter_readings";
const CURATED_COLL = "meter_readings_curated";

// One client reused
let client = null;
async function getClient() {
  if (!client) {
    client = new MongoClient(uri);
    await client.connect();
  }
  return client;
}

const asISO = (d) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());
const asNum = (x) => (typeof x === "number" && isFinite(x) ? x : null);

module.exports = async function (context, req) {
  context.log("GetMeterData invoked");

  // CORS preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      },
      body: ""
    };
    return;
  }

  try {
    const dbClient = await getClient();
    const db = dbClient.db(dbName);
    const rawCol = db.collection(RAW_COLL);
    const curatedCol = db.collection(CURATED_COLL);

    const meterId = req.query.meterId || null;
    const range = (req.query.range || "realtime").toLowerCase();

    // Build time window
    const now = new Date();
    let start = null;
    if (range === "day")      start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    else if (range === "hour")     start = new Date(now.getTime() - 60 * 60 * 1000);
    else if (range === "realtime") start = new Date(now.getTime() - 5 * 60 * 1000);
    // range === "latest" => no start filter

    // ---------- RAW ----------
    let rawDocs = [];
    if (range === "latest") {
      const filter = meterId ? { meterId } : {};
      rawDocs = await rawCol.find(filter).sort({ timestamp: -1 }).limit(meterId ? 1 : 1000).toArray();
    } else {
      const filter = { timestamp: { $gte: start } };
      if (meterId) filter.meterId = meterId;
      rawDocs = await rawCol.find(filter).sort({ meterId: 1, timestamp: 1 }).toArray();
    }

    const raw = rawDocs
      .map(doc => ({
        meter_id: doc.meterId,
        timestamp: asISO(doc.timestamp),
        kilowatt_hours: asNum(doc.kilowattHour)
      }))
      .filter(d => d.kilowatt_hours !== null);

    // ---------- CURATED ----------
    // Only return the "estimated" (filled) points for the dotted overlay.
    let curDocs = [];
    if (range === "latest") {
      const filter = meterId ? { meterId } : {};
      curDocs = await curatedCol.find(filter).sort({ timestamp: -1 }).limit(meterId ? 1 : 2000).toArray();
    } else {
      const filter = { timestamp: { $gte: start } };
      if (meterId) filter.meterId = meterId;
      curDocs = await curatedCol.find(filter).sort({ meterId: 1, timestamp: 1 }).toArray();
    }

    const curated = curDocs
      .map(doc => {
        // Only fields shown in your curated example
        const v = asNum(doc.kilowattHour);
        if (v === null) return null;

        const q = doc.quality;
        const isEstimated = q && String(q.status || "").toLowerCase() === "estimated";
        if (!isEstimated) return null; // omit "ok" to avoid duplicating raw

        return {
          meter_id: doc.meterId,
          timestamp: asISO(doc.timestamp),
          kilowatt_hours: v,
          quality: q
        };
      })
      .filter(Boolean);

    context.res = {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: { raw, curated }
    };
  } catch (err) {
    context.log.error("GetMeterData error:", err);
    context.res = { status: 500, body: `Internal Server Error: ${err.message}` };
  }
};
