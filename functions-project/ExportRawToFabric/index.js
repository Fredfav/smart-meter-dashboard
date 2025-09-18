"use strict";

/** ===== BOOT LOGS + CRASH GUARDS ===== */
const BOOT_TS = new Date().toISOString();
console.log(`[ExportRawToFabric] module init @ ${BOOT_TS} (Node ${process.version})`);

process.on("unhandledRejection", (r) =>
  console.error("[ExportRawToFabric] unhandledRejection:", r)
);
process.on("uncaughtException", (e) =>
  console.error("[ExportRawToFabric] uncaughtException:", e)
);

let MODULE_BOOT_ERROR = null;

try {
  /** ===== DEPS ===== */
  const { MongoClient } = require("mongodb");
  const { ManagedIdentityCredential, ClientSecretCredential } = require("@azure/identity");
  const {
    DataLakeServiceClient, // <- service-level client (use this for OneLake)
  } = require("@azure/storage-file-datalake");

  /** ===== CONFIG (hardcoded for your demo) ===== */
  // Mongo source
  const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
  const DB_NAME = process.env.DATABASE_NAME ;
  const COLLECTION_NAME = "meter_readings";

  // OneLake — service host + workspace-as-filesystem + lakehouse-as-directory
  const ONELAKE_ACCOUNT_URL = process.env.ONELAKE_ACCOUNT_URL; // global endpoint (works across regions)
  const WORKSPACE_NAME = process.env.WORKSPACE_NAME;   // ← your workspace display name
  const LAKEHOUSE_NAME = process.env.LAKEHOUSE_NAME;   // ← your lakehouse name
  const WORKSPACE_ID = process.env.WORKSPACE_ID ;          // kept for logs/fallback attempts
  const LAKEHOUSE_ITEM_ID = process.env.LAKEHOUSE_ITEM_ID;     // robust to renames

  // Export window (tune for testing)
  const WINDOW_MINUTES = 60; // export last 60 minutes

  /** ===== GLOBAL CLIENTS ===== */
  let mongoClient = null;
  let serviceClient = null; // DataLakeServiceClient
  let fsClient = null;      // FileSystemClient (workspace)

  /** ===== HELPERS ===== */
  function pad(n) { return String(n).padStart(2, "0"); }
  function ymdhmsUTC(d) {
    const y = d.getUTCFullYear();
    const m = pad(d.getUTCMonth() + 1);
    const day = pad(d.getUTCDate());
    const h = pad(d.getUTCHours());
    const min = pad(d.getUTCMinutes());
    const s = pad(d.getUTCSeconds());
    return { y, m, day, h, min, s };
  }

  async function getMongo(context) {
    if (!mongoClient) {
      context.log("[ExportRawToFabric] Connecting Mongo…");
      mongoClient = new MongoClient(MONGO_URI);
      await mongoClient.connect();
      context.log("[ExportRawToFabric] Mongo connected");
    }
    return mongoClient;
  }

  // Prefer Managed Identity; fall back to Service Principal if env vars are present
  async function getFabricCredential(context) {
    const hasSp =
      process.env.FABRIC_TENANT_ID &&
      process.env.FABRIC_CLIENT_ID &&
      process.env.FABRIC_CLIENT_SECRET;

    try {
      const mi = new ManagedIdentityCredential(process.env.AZURE_CLIENT_ID);
      await mi.getToken("https://storage.azure.com/.default"); // early fail if MI not present
      context.log("[ExportRawToFabric] Auth: Managed Identity");
      return mi;
    } catch (e) {
      if (!hasSp) {
        context.log.error("[ExportRawToFabric] Managed Identity unavailable:", e.message);
        throw new Error(
          "Managed Identity not available. Enable System-assigned MI on the Function App, or set FABRIC_TENANT_ID/FABRIC_CLIENT_ID/FABRIC_CLIENT_SECRET."
        );
      }
      const sp = new ClientSecretCredential(
        process.env.FABRIC_TENANT_ID,
        process.env.FABRIC_CLIENT_ID,
        process.env.FABRIC_CLIENT_SECRET
      );
      await sp.getToken("https://storage.azure.com/.default");
      context.log("[ExportRawToFabric] Auth: Service Principal");
      return sp;
    }
  }

  async function getOneLakeService(context) {
    if (!serviceClient) {
      const cred = await getFabricCredential(context);
      context.log("[ExportRawToFabric] Creating DataLakeServiceClient", { ONELAKE_ACCOUNT_URL });
      serviceClient = new DataLakeServiceClient(ONELAKE_ACCOUNT_URL, cred);
    }
    return serviceClient;
  }

  // Workspaces are filesystems (containers). Use the **workspace NAME** here.
  async function getWorkspaceFS(context) {
    if (fsClient) return fsClient;

    const svc = await getOneLakeService(context);

    if (!WORKSPACE_NAME || WORKSPACE_NAME === "REPLACE_WITH_YOUR_WORKSPACE_NAME") {
      context.log.error(
        "[ExportRawToFabric] WORKSPACE_NAME is not set. Set it to your Fabric workspace display name (e.g., 'leafy-ws')."
      );
      throw new Error("WORKSPACE_NAME is required.");
    }

    context.log("[ExportRawToFabric] Resolving filesystem (workspace)", { WORKSPACE_NAME, WORKSPACE_ID });

    // Primary: by NAME (recommended by Fabric docs)
    fsClient = svc.getFileSystemClient(WORKSPACE_NAME);

    // Light-touch probe: list root (won't fail if empty)
    try {
      const iter = fsClient.listPaths({ path: "", maxResults: 1 });
      await iter.next();
      context.log("[ExportRawToFabric] Workspace filesystem reachable via NAME");
      return fsClient;
    } catch (e) {
      context.log.error("[ExportRawToFabric] Workspace by NAME failed; error:", { message: e.message, statusCode: e.statusCode });
      // Fallback try: by ID (some tenants support GUID-as-name)
      try {
        const fsById = svc.getFileSystemClient(WORKSPACE_ID);
        const itr = fsById.listPaths({ path: "", maxResults: 1 });
        await itr.next();
        context.log("[ExportRawToFabric] Workspace filesystem reachable via ID (fallback)");
        fsClient = fsById;
        return fsClient;
      } catch (e2) {
        context.log.error("[ExportRawToFabric] Workspace by ID failed too.", { message: e2.message, statusCode: e2.statusCode });
        throw e; // surface the original
      }
    }
  }

  async function writeJsonl(fs, dirPath, fileName, lines, context) {
    const dir = fs.getDirectoryClient(dirPath);
    await dir.createIfNotExists();

    const file = dir.getFileClient(fileName);
    await file.create();

    const content = lines.join("\n") + "\n";
    const size = Buffer.byteLength(content);

    await file.append(content, 0, size);
    await file.flush(size);

    context.log(`[ExportRawToFabric] Wrote ${lines.length} lines → ${dirPath}/${fileName}`);
  }

  /** ===== MAIN TIMER FUNCTION ===== */
  module.exports = async function (context /*, myTimer */) {
    const start = Date.now();
    context.log("[ExportRawToFabric] Invocation start");

    if (MODULE_BOOT_ERROR) {
      context.log.error("[ExportRawToFabric] Module boot error:", MODULE_BOOT_ERROR.message);
      throw MODULE_BOOT_ERROR;
    }

    try {
      const now = new Date();
      const since = new Date(now.getTime() - WINDOW_MINUTES * 60 * 1000);
      const { y, m, day, h, min, s } = ymdhmsUTC(now);

      // Lakehouse root is a **directory** under the workspace filesystem:
      // Use item-id form (robust to renames):
      //const LAKEHOUSE_DIR = `${LAKEHOUSE_ITEM_ID}/Files`;
      // If you prefer names instead (case-insensitive in practice):
      const LAKEHOUSE_DIR = "leafy_lh.lakehouse/Files";

      const dirPath = `${LAKEHOUSE_DIR}/raw/date=${y}-${m}-${day}/hour=${h}`;
      const fileName = `meter_readings_${y}${m}${day}_${h}${min}${s}.jsonl`;

      // 1) Read from Mongo
      const mongo = await getMongo(context);
      const col = mongo.db(DB_NAME).collection(COLLECTION_NAME);

      context.log("[ExportRawToFabric] Querying Mongo", { gte: since.toISOString() });

      // Ensure 'timestamp' is a Date in your docs. TTL & this query rely on that.
      const cursor = col.find({ timestamp: { $gte: since } }).sort({ _id: 1 });

      const lines = [];
      let count = 0;
      while (await cursor.hasNext()) {
        const doc = await cursor.next();
        const out = { ...doc, __exportedAt: now.toISOString() }; // add export stamp in the exported line only
        lines.push(JSON.stringify(out));
        count++;
      }

      if (count === 0) {
        context.log(`[ExportRawToFabric] No docs in window >= ${since.toISOString()}.`);
        return;
      }

      // 2) Write to OneLake (workspace filesystem -> lakehouse dir)
      const fs = await getWorkspaceFS(context);
      await writeJsonl(fs, dirPath, fileName, lines, context);

      context.log("[ExportRawToFabric] Invocation end", { durationMS: Date.now() - start });
    } catch (err) {
      context.log.error("[ExportRawToFabric] Error:", {
        name: err.name,
        message: err.message,
        statusCode: err.statusCode,
        stack: (err.stack || "").split("\n").slice(0, 4).join(" | "),
      });

      // Friendly hint for common OneLake perms issue
      if (err.statusCode === 403) {
        context.log.error(
          "[ExportRawToFabric] Hint: Grant the Function App's Managed Identity " +
            "as Member/Contributor on the Fabric workspace AND Contributor via 'Manage OneLake data access' on the lakehouse."
        );
      }

      throw err; // keep the invocation marked as failed
    }
  };
} catch (e) {
  console.error("[ExportRawToFabric] BOOT FAILURE:", e);
  MODULE_BOOT_ERROR = e;
  module.exports = async function (context) {
    context.log.error("[ExportRawToFabric] Boot failure surfaced at runtime:", e.message);
    throw e;
  };
}
