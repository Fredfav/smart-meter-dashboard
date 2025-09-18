"use strict";
const { MongoClient, ObjectId } = require("mongodb");
const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB = process.env.DATABASE_NAME || "leafy_smart_meters";
const COL = "maintenance_tickets";

let client;
async function getDb() { if (!client) { client = new MongoClient(URI, { maxPoolSize: 5 }); await client.connect(); } return client.db(DB); }

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"POST, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" } };
    return;
  }
  try {
    const { id } = req.body || {};
    if (!id) { context.res = { status: 400, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: "id is required" } }; return; }
    const db = await getDb();
    const r = await db.collection(COL).updateOne({ _id: new ObjectId(String(id)), kind: "alert" }, { $set: { status: "Acked", ackedAt: new Date().toISOString() } });
    context.res = { status: 200, headers: { "Access-Control-Allow-Origin":"*" }, body: { ok: r.modifiedCount === 1 } };
  } catch (err) {
    context.log.error("[AckAlert] error:", err);
    context.res = { status: 500, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: err.message } };
  }
};
