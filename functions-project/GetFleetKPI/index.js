// CommonJS — Summarize today's impact (USD & CO2e) + action count
// Reads the "maintenance_impacts" collection (one doc per execution)
// Env: MONGODB_URI (or MONGO_URI), DATABASE_NAME
const { MongoClient } = require("mongodb");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB  = process.env.DATABASE_NAME || "leafy_smart_meters";
const COLL = "maintenance_impacts";

let client;

module.exports = async function (context, req) {
  try {
    if (!client) {
      if (!URI) throw new Error("MONGODB_URI (or MONGO_URI) not set");
      client = new MongoClient(URI, { maxPoolSize: 8 });
      await client.connect();
    }
    const db = client.db(DB);

    // Today (UTC)
    const start = new Date(); start.setUTCHours(0,0,0,0);
    const end   = new Date(); end.setUTCHours(23,59,59,999);

    const [agg] = await db.collection(COLL).aggregate([
      { $match: { ts: { $gte: start, $lte: end } } },
      { $group: {
          _id: null,
          actions: { $sum: 1 },
          usd_protected: { $sum: { $ifNull: ["$impact.usd_avoided", 0] } },
          co2e_avoided_t: { $sum: { $ifNull: ["$impact.co2e_avoided_t", 0] } }
      } }
    ]).toArray();

    const out = agg || { actions: 0, usd_protected: 0, co2e_avoided_t: 0 };
    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: {
        date: new Date().toISOString().slice(0,10),
        actions: out.actions,
        usd_protected: Math.round(out.usd_protected || 0),
        co2e_avoided_t: +Number(out.co2e_avoided_t || 0).toFixed(2)
      }
    };
  } catch (e) {
    context.log.error("GetFleetKPI error:", e?.stack || e);
    context.res = { status: 500, body: { error: "GetFleetKPI failed", detail: String(e?.message||e) } };
  }
};
