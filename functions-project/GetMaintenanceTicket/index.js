// GetMaintenanceTicket/index.js
"use strict";

const { MongoClient, ObjectId } = require("mongodb");
const { version: MONGODB_DRIVER_VERSION } = require("mongodb/package.json");

// --- Env ---
const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB_NAME = process.env.DATABASE_NAME;
const COLLECTION_NAME = "maintenance_tickets";

// --- Singleton client ---
let client = null;
let connectPromise = null;

function redactUri(u) {
  return u ? u.replace(/(mongodb(\+srv)?:\/\/)([^@]+)@/i, "$1***:***@") : u;
}

function wireMongoDebug(c, context) {
  try {
    c.on("commandStarted", (e) => {
      if (e.commandName === "find" || e.commandName === "ping") {
        context.log.verbose?.({
          msg: "Mongo commandStarted",
          name: e.commandName,
          db: e.databaseName,
          coll: e.command?.find,
        });
      }
    });
    c.on("commandFailed", (e) => {
      context.log.error({
        msg: "Mongo commandFailed",
        name: e.commandName,
        failure: String(e.failure),
      });
    });
  } catch {
    /* debug hooks optional */
  }
}

async function getClient(context) {
  if (client) return client;
  if (!URI) throw new Error("MONGODB_URI is not configured");
  client = new MongoClient(URI, {
    monitorCommands: true,
    serverSelectionTimeoutMS: 6000,
    maxPoolSize: 5,
  });
  wireMongoDebug(client, context);
  if (!connectPromise) {
    connectPromise = client
      .connect()
      .then(async () => {
        context.log({
          msg: "MongoClient connected",
          driver: MONGODB_DRIVER_VERSION,
          node: process.version,
          uri: redactUri(URI),
        });
        try {
          await client.db(DB_NAME).command({ ping: 1 });
        } catch (e) {
          context.log.warn?.({ msg: "Ping failed post-connect", error: e.message });
        }
      })
      .finally(() => (connectPromise = null));
  }
  await connectPromise;
  return client;
}

module.exports = async function (context, req) {
  const started = Date.now();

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
    const c = await getClient(context);
    const col = c.db(DB_NAME).collection(COLLECTION_NAME);

    // Accept from query or route binding (e.g., /api/GetMaintenanceTicket/{id})
    const q = req.query || {};
    const route = context.bindingData || {};

    const idParam = (q.id || q._id || route.id || "").trim();
    const ticketIdParam = (q.ticket_id || route.ticket_id || "").trim();

    if (!idParam && !ticketIdParam) {
      context.res = { status: 400, body: "Provide ?id (or _id) or ?ticket_id." };
      return;
    }

    // view=min returns just enough for list/inline; full returns whole doc
    const view = String(q.view || "full").toLowerCase();

    const projection =
      view === "min"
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
            "explanation.summary": 1,
            "explanation.evidence": 1,
            "explanation.confidence": 1,
            recommended_actions: 1,
          }
        : undefined;

    // Build filter supporting Mongo _id or human ticket_id
    let filter;
    if (idParam && /^[0-9a-fA-F]{24}$/.test(idParam)) {
      filter = { $or: [{ _id: new ObjectId(idParam) }, { ticket_id: ticketIdParam || idParam }] };
    } else if (ticketIdParam) {
      filter = { ticket_id: ticketIdParam };
    } else if (idParam) {
      // treat non-ObjectId id as ticket_id
      filter = { ticket_id: idParam };
    }

    const ticket = await col.findOne(filter, projection ? { projection } : undefined);

    if (!ticket) {
      context.res = { status: 404, body: "Ticket not found." };
      return;
    }

    context.res = {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: ticket,
    };
  } catch (err) {
    const selectionLike =
      err.name === "MongoServerSelectionError" || /ENOTFOUND|ETIMEDOUT/i.test(String(err));
    const tip = selectionLike
      ? " Tip: verify Atlas Network Access for your Function App outbound IPs."
      : "";
    context.res = { status: 500, body: `Failed to fetch ticket: ${err.message}${tip}` };
  } finally {
    context.log({
      msg: "GetMaintenanceTicket end",
      durationMS: Date.now() - started,
    });
  }
};
