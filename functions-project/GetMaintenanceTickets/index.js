// GetMaintenanceTickets/index.js — LIST endpoint (no id required)
"use strict";

const { MongoClient } = require("mongodb");
const { version: MONGODB_DRIVER_VERSION } = require("mongodb/package.json");

// ---- Environment -------------------------------------------------------------
const MONGODB_URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DATABASE_NAME = process.env.DATABASE_NAME;
const COLLECTION_NAME = "maintenance_tickets";

// ---- Singleton Mongo Client --------------------------------------------------
let mongoClientSingleton = null;
let mongoConnectPromise = null;

function redactUri(uri) {
  return uri ? uri.replace(/(mongodb(\+srv)?:\/\/)([^@]+)@/i, "$1***:***@") : uri;
}

function wireMongoDebug(client, context) {
  try {
    client.on("commandFailed", (e) => {
      context.log.error({
        msg: "Mongo commandFailed",
        command: e.commandName,
        failure: String(e.failure),
      });
    });
  } catch { /* optional hooks */ }
}

async function getMongoClient(context) {
  if (mongoClientSingleton) return mongoClientSingleton;
  if (!MONGODB_URI) throw new Error("MONGODB_URI is not configured");
  mongoClientSingleton = new MongoClient(MONGODB_URI, {
    monitorCommands: true,
    serverSelectionTimeoutMS: 6000,
    maxPoolSize: 6,
  });
  wireMongoDebug(mongoClientSingleton, context);

  if (!mongoConnectPromise) {
    mongoConnectPromise = mongoClientSingleton
      .connect()
      .then(async () => {
        context.log({
          msg: "MongoClient connected",
          driver: MONGODB_DRIVER_VERSION,
          node: process.version,
          uri: redactUri(MONGODB_URI),
        });
        try {
          await mongoClientSingleton.db(DATABASE_NAME).command({ ping: 1 });
        } catch (e) {
          context.log.warn?.({ msg: "Mongo ping failed after connect", error: e.message });
        }
      })
      .finally(() => (mongoConnectPromise = null));
  }
  await mongoConnectPromise;
  return mongoClientSingleton;
}

// ---- Handler -----------------------------------------------------------------
module.exports = async function GetMaintenanceTickets(context, req) {
  const requestStartedAt = Date.now();

  // CORS / preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, x-functions-key",
      },
      body: "",
    };
    return;
  }

  if (req.method !== "GET") {
    context.res = { status: 405, body: "Use GET." };
    return;
  }

  try {
    // ---- Read query params (NO id/ticket_id here) ---------------------------
    const query_viewParam = String(req.query.view || "full").toLowerCase(); // "min" | "full"
    const query_limitParam = Math.min(Math.max(parseInt(req.query.limit || "50", 10), 1), 200);
    const query_offsetParam = Math.max(parseInt(req.query.offset || "0", 10), 0);
    const query_sortParam = (req.query.sort || "desc").toLowerCase() === "asc" ? 1 : -1;

    const query_statusFilter = req.query.status ? String(req.query.status) : null;         // Open|InProgress|Closed
    const query_levelFilter  = req.query.level  ? String(req.query.level)  : null;         // Low|Medium|High|Critical
    const query_assetId      = req.query.assetId ? String(req.query.assetId) : null;       // legacy assetId or asset.id
    const query_padId        = req.query.padId ? String(req.query.padId) : null;           // asset.padId
    const query_sinceDate    = req.query.since ? new Date(req.query.since) : null;         // ISO string

    // ---- Build Mongo filter --------------------------------------------------
    const mongoFilter = {};
    if (query_statusFilter) mongoFilter.status = query_statusFilter;
    if (query_levelFilter)  mongoFilter["risk.level"] = query_levelFilter;
    if (query_assetId)      mongoFilter.$or = [{ assetId: query_assetId }, { "asset.id": query_assetId }];
    if (query_padId)        mongoFilter["asset.padId"] = query_padId;
    if (query_sinceDate && !isNaN(query_sinceDate.getTime())) {
      mongoFilter.createdAt = { $gte: query_sinceDate };
    }

    // ---- Projection for min view (badge + inline open needs) ----------------
    const mongoProjection =
      query_viewParam === "min"
        ? {
            _id: 1,
            ticket_id: 1,
            issue: 1,
            priority: 1,
            status: 1,
            createdAt: 1,
            "asset.id": 1,
            "asset.padId": 1,
            "risk.level": 1,
            "risk.score": 1,
            "risk.top_factors": { $slice: 1 },
            time_window: 1,
            "explanation.summary": 1
          }
        : undefined; // full document

    // ---- Query Mongo ---------------------------------------------------------
    const mongoClient = await getMongoClient(context);
    const ticketsCollection = mongoClient.db(DATABASE_NAME).collection(COLLECTION_NAME);

    const mongoCursor = ticketsCollection
      .find(mongoFilter, mongoProjection ? { projection: mongoProjection } : undefined)
      .sort({ createdAt: query_sortParam })
      .skip(query_offsetParam)
      .limit(query_limitParam);

    const ticketsArray = await mongoCursor.toArray();

    // ---- Return ARRAY of tickets --------------------------------------------
    context.res = {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: ticketsArray,
    };
  } catch (handlerError) {
    const selectionIssue =
      handlerError.name === "MongoServerSelectionError" || /ENOTFOUND|ETIMEDOUT/i.test(String(handlerError));
    const tip = selectionIssue
      ? " Tip: verify Atlas Network Access (Function App outbound IPs) or allow 0.0.0.0/0 temporarily for the demo."
      : "";
    context.res = {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" },
      body: `Failed to fetch tickets: ${handlerError.message}${tip}`,
    };
  } finally {
    context.log({
      msg: "GetMaintenanceTickets complete",
      durationMS: Date.now() - requestStartedAt,
    });
  }
};
