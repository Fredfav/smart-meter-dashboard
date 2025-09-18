"use strict";

const { MongoClient, ObjectId } = require("mongodb");

// --- DEMO CREDENTIALS (move to App Settings for prod) ---
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB_NAME = process.env.DATABASE_NAME;
const COLLECTION_NAME = "maintenance_tickets";

// Reuse client safely
let client;
let clientPromise;
async function getClient() {
  if (!MONGO_URI) throw new Error("FATAL: MONGO_URI is not set.");
  if (!clientPromise) {
    client = new MongoClient(MONGO_URI);
    clientPromise = client.connect().catch((err) => {
      clientPromise = undefined;
      throw err;
    });
  }
  await clientPromise;
  return client;
}

const ALLOWED_PRIORITIES = ["Critical", "High", "Medium", "Low"];
function normalizePriority(p) {
  if (!p) return "High";
  const s = String(p).toLowerCase();
  const hit = ALLOWED_PRIORITIES.find((x) => x.toLowerCase() === s);
  return hit || "High";
}

function cleanAttachments(val, max = 10, maxLen = 200) {
  const arr = Array.isArray(val) ? val : val ? [val] : [];
  const out = [];
  for (const v of arr) {
    const s = String(v).trim();
    if (!s) continue;
    out.push(s.length > maxLen ? s.slice(0, maxLen) : s);
    if (out.length >= max) break;
  }
  return out;
}

module.exports = async function (context, req) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
      body: "",
    };
    return;
  }

  try {
    const { assetId, issue, priority, attachments, evidence } = req.body || {};

    if (!assetId || !issue) {
      context.res = {
        status: 400,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
        body: { success: false, error: "assetId and issue are required." },
      };
      return;
    }

    // Normalize inputs
    const prio = normalizePriority(priority);
    const atts = cleanAttachments(attachments);
    const trimmedIssue = String(issue).trim().slice(0, 1000); // cap for safety

    // Evidence stays compact & future-proof
    const ev =
      evidence && typeof evidence === "object"
        ? {
            stats: evidence.stats || null,
            spikes: Array.isArray(evidence.spikes)
              ? evidence.spikes.slice(0, 5)
              : null,
            kb_ids: Array.isArray(evidence.kb_ids)
              ? evidence.kb_ids.slice(0, 10)
              : null,
            analyzer: evidence.analyzer || "AutonomousAgent",
            analyzedAt: evidence.analyzedAt
              ? new Date(evidence.analyzedAt)
              : new Date(),
            // Optional raw stash if you want—harmless if undefined
            raw: evidence.raw || undefined,
          }
        : null;

    const dbClient = await getClient();
    const col = dbClient.db(DB_NAME).collection(COLLECTION_NAME);

    const ticket = {
      _id: new ObjectId(),
      assetId: String(assetId),
      issue: trimmedIssue,
      priority: prio, // aligns with your DB
      status: "Open",
      createdAt: new Date(), // UTC
      attachments: atts,
      evidence: ev, // <-- persisted
    };

    await col.insertOne(ticket);

    context.res = {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: { success: true, ticketId: ticket._id, ticket },
    };
  } catch (error) {
    context.log.error("Error creating maintenance ticket:", error);
    context.res = {
      status: 500,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
      body: { success: false, error: "Failed to create ticket." },
    };
  }
};
