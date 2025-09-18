"use strict";
const { MongoClient, ObjectId } = require("mongodb");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB  = process.env.DATABASE_NAME ;
const COL = "maintenance_tickets";
const BASE = process.env.FUNCTION_BASE_URL;

let client;
async function getDb() { if (!client) { client = new MongoClient(URI, { maxPoolSize: 5 }); await client.connect(); } return client.db(DB); }

async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
  return { status: r.status, body: json };
}

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"POST, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" } };
    return;
  }
  try {
    const { id } = req.body || {};
    if (!id) { context.res = { status: 400, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: "id is required" } }; return; }

    const db = await getDb();
    const col = db.collection(COL);
    const alert = await col.findOne({ _id: new ObjectId(String(id)), kind: "alert" });
    if (!alert) { context.res = { status: 404, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: "alert not found" } }; return; }

    const meterId = alert.assetId;
    const tops = (alert.evidence?.raw?.metric_toplist || []).map(t => t.name);
    const risk = alert.evidence?.raw?.overall_risk;

    // 1) control simulator
    const ctrlRes = await post(`${BASE}/api/controlsimulator`, { action:"reduce_load", meterId, value:0.25 });

    // 2) create ticket (reuses your existing function)
    const ticketBody = {
      assetId: meterId,
      priority: alert.priority || "High",
      issue: alert.issue?.replace(/^PM alert:/, "PM ticket:") || `PM ticket for ${meterId}`,
      attachments: tops,
      evidence: {
        analyzer: "PMSupervisor",
        raw: alert.evidence?.raw || {},
        fromAlertId: alert._id.toString()
      }
    };
    const ticketRes = await post(`${BASE}/api/createmaintenanceticket`, ticketBody);
    const ticketId = ticketRes.body?._id;

    // 3) update alert status + link to ticket
    await col.updateOne({ _id: alert._id }, {
      $set: {
        status: "Executed",
        executedAt: new Date().toISOString(),
        converted_ticket_id: ticketId || null,
        executed_actions: [
          { function: "control_simulator", args: { action:"reduce_load", meterId, value:0.25 }, response: ctrlRes },
          { function: "create_maintenance_ticket", args: ticketBody, response: ticketRes }
        ]
      }
    });

    context.res = {
      status: 200,
      headers: { "Content-Type":"application/json", "Access-Control-Allow-Origin":"*" },
      body: { ok: true, alertId: alert._id.toString(), ticketId, executed_actions: [ "control_simulator", "create_maintenance_ticket" ] }
    };
  } catch (err) {
    context.log.error("[ExecuteAlertPlan] error:", err);
    context.res = { status: 500, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: err.message } };
  }
};
