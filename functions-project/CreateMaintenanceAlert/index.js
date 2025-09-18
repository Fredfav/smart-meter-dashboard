"use strict";
const { MongoClient } = require("mongodb");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB = process.env.DATABASE_NAME;
const COL = "maintenance_tickets";

let client;
async function getDb() {
  if (!client) { client = new MongoClient(URI, { maxPoolSize: 5 }); await client.connect(); }
  return client.db(DB);
}

module.exports = async function (context, req) {
  // CORS
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"POST, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" } };
    return;
  }
  try {
    const {
      assetId, overall_risk, overall_level, metric_toplist = [],
      troubleshooting_report_url = null, window_min = 120, priority
    } = req.body || {};

    if (!assetId || overall_risk == null || !overall_level) {
      context.res = { status: 400, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: "assetId, overall_risk, overall_level are required" } };
      return;
    }

    const doc = {
      kind: "alert",
      source: "PMSupervisor",
      status: "Open",
      assetId,
      issue: `PM alert: ${overall_level} risk (${overall_risk}/100)`,
      priority: priority || (overall_level === "Critical" ? "Critical" : "High"),
      attachments: metric_toplist.map(m => m.name),
      evidence: {
        analyzer: "PMSupervisor",
        raw: { window_min, overall_risk, overall_level, metric_toplist, troubleshooting_report_url }
      },
      createdAt: new Date().toISOString()
    };

    const db = await getDb();
    const { insertedId } = await db.collection(COL).insertOne(doc);
    context.res = { status: 200, headers: { "Access-Control-Allow-Origin":"*" }, body: { _id: insertedId.toString(), ...doc } };
  } catch (err) {
    context.log.error("[CreateMaintenanceAlert] error:", err);
    context.res = { status: 500, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: err.message } };
  }
};
