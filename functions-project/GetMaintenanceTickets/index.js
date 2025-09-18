"use strict";

// --- boot log & crash guards (show up even if code fails early) ---
const BOOT_TS = new Date().toISOString();
console.log(`[GetMaintenanceTickets] module init @ ${BOOT_TS} (Node ${process.version})`);

process.on("unhandledRejection", (reason) => {
  console.error("[GetMaintenanceTickets] unhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[GetMaintenanceTickets] uncaughtException:", err);
});

const { MongoClient } = require("mongodb");
const { version: MONGODB_DRIVER_VERSION } = require("mongodb/package.json");

// --- DEMO: hardcoded URI (rotate later!) ---
const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB_NAME = process.env.DATABASE_NAME;
const COLLECTION_NAME = "maintenance_tickets";

let client = null;
let connectPromise = null;

// redact credentials in logs
const redact = (s) =>
  s ? s.replace(/(mongodb(?:\+srv)?:\/\/)([^@]+)@/i, "$1***:***@") : s;

function log(context, level, msg, meta) {
  const payload = meta ? { msg, ...meta } : { msg };
  try {
    if (level === "error") context.log.error(payload);
    else if (level === "warn") (context.log.warn || context.log)(payload);
    else if (level === "debug") (context.log.verbose || console.debug)(payload);
    else context.log(payload);
  } catch {
    // ignore context logging errors
  }
  // mirror to console for App Insights ingestion
  const line =
    `[GetMaintenanceTickets] ${level.toUpperCase()} ${msg}` +
    (meta ? ` ${JSON.stringify(meta)}` : "");
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

function wireMongoDebug(c, context) {
  try {
    c.on("commandStarted", (e) => {
      // keep only useful noise
      if (e.commandName === "find" || e.commandName === "ping" || e.commandName === "hello") {
        log(context, "debug", "Mongo commandStarted", {
          commandName: e.commandName,
          db: e.databaseName,
          coll: e.command?.find,
        });
      }
    });
    c.on("commandSucceeded", (e) => {
      if (e.commandName === "find" || e.commandName === "ping") {
        log(context, "debug", "Mongo commandSucceeded", {
          commandName: e.commandName,
          durationMS: e.duration,
        });
      }
    });
    c.on("commandFailed", (e) => {
      log(context, "error", "Mongo commandFailed", {
        commandName: e.commandName,
        failure: String(e.failure),
      });
    });
  } catch (e) {
    log(context, "warn", "Failed to wire Mongo debug hooks", { error: e.message });
  }
}

async function getClient(context) {
  if (client) return client;

  log(context, "info", "Creating MongoClient", {
    driver: MONGODB_DRIVER_VERSION,
    node: process.version,
    uri: redact(URI),
  });

  client = new MongoClient(URI, {
    monitorCommands: true,
    serverSelectionTimeoutMS: 6000,
    retryWrites: true,
    maxPoolSize: 5,
  });

  wireMongoDebug(client, context);

  // dedupe concurrent connects
  if (!connectPromise) {
    connectPromise = client
      .connect()
      .then(async () => {
        log(context, "info", "MongoClient connected");
        try {
          await client.db(DB_NAME).command({ ping: 1 });
          log(context, "debug", "Ping OK");
        } catch (e) {
          log(context, "warn", "Ping failed post-connect", { error: e.message });
        }
      })
      .catch((err) => {
        log(context, "error", "MongoClient connect error", {
          name: err.name,
          message: err.message,
          stack: err.stack,
        });
        client = null;
        throw err;
      })
      .finally(() => {
        // allow retry on next invocation if needed
        connectPromise = null;
      });
  }

  await connectPromise;
  return client;
}

module.exports = async function (context, req) {
  const start = Date.now();
  log(context, "info", "Function start", {
    method: req.method,
    url: req.originalUrl || "",
    query: req.query,
  });

  // CORS / preflight
  if (req.method === "OPTIONS") {
    log(context, "debug", "Handling CORS preflight");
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

  try {
    const c = await getClient(context);
    const col = c.db(DB_NAME).collection(COLLECTION_NAME);

    log(context, "debug", "Running query", {
      db: DB_NAME,
      collection: COLLECTION_NAME,
      sort: { createdAt: -1 },
      limit: 10,
    });

    const tickets = await col.find({}).sort({ createdAt: -1 }).limit(10).toArray();

    log(context, "info", "Query complete", { count: tickets.length });

    context.res = {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: tickets,
    };
  } catch (err) {
    log(context, "error", "Handler error", {
      name: err.name,
      message: err.message,
      stack: err.stack ? err.stack.split("\n").slice(0, 5).join(" | ") : undefined,
    });

    // Hint if it looks like network/allow-list
    const selectionLike =
      err.name === "MongoServerSelectionError" || /ENOTFOUND|ETIMEDOUT/i.test(String(err));
    const tip = selectionLike
      ? " Tip: check Atlas Network Access (Function App outbound IPs) or allow 0.0.0.0/0 temporarily."
      : "";

    context.res = { status: 500, body: `Failed to fetch tickets: ${err.message}${tip}` };
  } finally {
    log(context, "info", "Function end", { durationMS: Date.now() - start });
  }
};
