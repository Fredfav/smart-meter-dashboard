"use strict";
const { MongoClient } = require("mongodb");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB = process.env.DATABASE_NAME || "leafy_smart_meters";
const COL = "maintenance_tickets";

let client;
async function getDb() {
  if (!client) { client = new MongoClient(URI, { maxPoolSize: 5 }); await client.connect(); }
  return client.db(DB);
}

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"GET, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" } };
    return;
  }
  try {
    const since = req.query.since ? new Date(req.query.since) : new Date(Date.now() - 60 * 60 * 1000);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const assetId = req.query.assetId ? String(req.query.assetId) : null;

    const q = {
      kind: "alert",
      status: "Open",
      createdAt: { $gte: since.toISOString() }
    };
    if (assetId) q.assetId = assetId;

    const db = await getDb();
    const items = await db.collection(COL).find(q).sort({ createdAt: -1 }).limit(limit).toArray();

    context.res = { status: 200, headers: { "Content-Type":"application/json", "Access-Control-Allow-Origin":"*" }, body: items };
  } catch (err) {
    context.log.error("[GetAlerts] error:", err);
    context.res = { status: 500, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: err.message } };
  }
};
