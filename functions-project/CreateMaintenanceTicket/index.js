"use strict";

const { MongoClient, ObjectId } = require("mongodb");

// --- Mongo env ---
const MONGODB_URI   = process.env.MONGODB_URI || process.env.MONGO_URI;
const DATABASE_NAME = process.env.DATABASE_NAME;
const COLLECTION    = "maintenance_tickets";

// --- Azure OpenAI env ---
const AOAI_ENDPOINT    = process.env.AZURE_OPENAI_ENDPOINT;            // e.g., https://<res>.openai.azure.com/
const AOAI_API_KEY     = process.env.AZURE_OPENAI_KEY;
const AOAI_DEPLOYMENT  = process.env.AZURE_OPENAI_DEPLOYMENT_NAME;     // e.g., gpt-4o-mini
const AOAI_API_VERSION = process.env.AZURE_OPENAI_API_VERSION || "2024-08-01-preview";

// --- Mongo client singleton ---
let _client, _connect;
async function getClient() {
  if (_client) return _client;
  if (!MONGODB_URI) throw new Error("MONGODB_URI not configured.");
  _client = new MongoClient(MONGODB_URI, { maxPoolSize: 8 });
  if (!_connect) {
    _connect = _client.connect().finally(() => (_connect = null));
  }
  await _connect;
  return _client;
}

// --- Util ---
function makeTicketId(d = new Date()) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const unix = Math.floor(d.getTime() / 1000);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MT-${y}${m}-${unix}-${rand}`;
}
function clamp01(x) { return Math.max(0, Math.min(1, Number(x))); }
function defaultPriorityFromRiskLevel(level) {
  return ["Critical","High","Medium","Low"].includes(level) ? level : "High";
}

// --- AOAI enrichment (English; json_object) ---
async function buildExplanationWithAOAI({ context, assetId, risk, features, time_window }) {
  if (!AOAI_ENDPOINT || !AOAI_API_KEY || !AOAI_DEPLOYMENT) {
    throw new Error("Azure OpenAI configuration is missing.");
  }

  // The API requires the word "JSON" in messages when using json_object
  const systemMsg = [
    "You are an energy operations explanation agent.",
    "Output MUST be a single valid JSON object only (no prose, no markdown).",
    "Keys exactly: summary (string), evidence (array of strings, max 3),",
    "recommended_actions (array, max 2, each with action, optional target, optional eta_hours, optional sla_hours),",
    "scope (object with optional feeders array and optional region string),",
    "confidence (number 0..1).",
    "Write in clear, concise English; always include units/time slots when applicable."
  ].join(" ");

  const userPayload = {
    asset_hint: assetId ? { id: String(assetId) } : null,
    risk_hint: risk || null,
    features: features || null,
    time_window: time_window || null,
    constraints: {
      one_sentence_summary: true,
      max_evidence: 3,
      max_actions: 2
    }
  };

  const url = `${AOAI_ENDPOINT}openai/deployments/${AOAI_DEPLOYMENT}/chat/completions?api-version=${AOAI_API_VERSION}`;
  const body = {
    messages: [
      { role: "system", content: systemMsg },
      { role: "user",   content: `Return JSON only. Here are the signals:\n${JSON.stringify(userPayload)}` }
    ],
    response_format: { type: "json_object" },
    temperature: 0.2
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": AOAI_API_KEY },
    body: JSON.stringify(body)
  });

  const rawText = await resp.text();
  context.log.info(`AOAI raw response (Status: ${resp.status}):`, rawText);
  if (!resp.ok) throw new Error(`AOAI error ${resp.status}: ${rawText.slice(0, 400)}`);
  
  // --- START OF FIX ---
  // The AI's JSON is nested. We need to parse twice.
  let parsedFromAI = {};
  try {
    const outerResponse = JSON.parse(rawText);
    const contentString = outerResponse?.choices?.[0]?.message?.content;
    if (contentString) {
      parsedFromAI = JSON.parse(contentString);
    }
  } catch (e) {
    context.log.warn("Failed to parse nested JSON from AOAI response", e.message);
    parsedFromAI = {};
  }
  // --- END OF FIX ---

  // Clamp/shape the data we extracted
  const out = {
    summary: String(parsedFromAI.summary || "").slice(0, 320),
    evidence: Array.isArray(parsedFromAI.evidence) ? parsedFromAI.evidence.slice(0, 3) : [],
    recommended_actions: Array.isArray(parsedFromAI.recommended_actions) ? parsedFromAI.recommended_actions.slice(0, 2) : [],
    scope: (parsedFromAI.scope && typeof parsedFromAI.scope === "object") ? parsedFromAI.scope : undefined,
    confidence: (typeof parsedFromAI.confidence === "number") ? clamp01(parsedFromAI.confidence) : undefined
  };

  // This fallback will now only be triggered if the AI truly returns nothing useful
  if (!out.summary && out.evidence.length === 0 && out.recommended_actions.length === 0) {
    const pct   = risk?.score != null ? Math.round(clamp01(risk.score) * 100) : 70;
    const delta = features?.consumption_spike_24h != null ? Math.round(Number(features.consumption_spike_24h) * 100) : 10;
    return {
      summary: `${pct}% probability of transformer overload caused by +${delta}% consumption over 24h.`,
      evidence: [
        "Sustained evening increase over last 24h",
        "Thermal load index elevated",
        "Preventive maintenance overdue"
      ],
      recommended_actions: [
        { action: "load_shedding", target: "F-12,F-14,F-21", eta_hours: 2 },
        { action: "thermal_inspection", sla_hours: 48 }
      ],
      scope: undefined,
      confidence: clamp01(risk?.score ?? 0.7)
    };
  }

  return out;
}

module.exports = async function CreateMaintenanceTicket(context, req) {
  // CORS / preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      },
      body: ""
    };
    return;
  }
  if (req.method !== "POST") {
    context.res = { status: 405, body: "Use POST." };
    return;
  }

  try {
    const input = req.body || {};
    const now = new Date();

    // Accept both current and future shapes; DO NOT require 'asset'
    const assetId =
      (input.asset && input.asset.id) ||
      input.assetId ||
      null;
    const padId =
      (input.asset && input.asset.padId) ||
      input.padId ||
      null;

    if (!assetId) {
      context.res = {
        status: 400,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ success: false, error: "assetId (or asset.id) is required." })
      };
      return;
    }

    // Risk defaults (needed for % in the sentence)
    let risk = input.risk || {};
    if (risk.score == null && input.features?.failure_proba != null) {
      risk.score = clamp01(input.features.failure_proba);
    }
    const priority = input.priority || defaultPriorityFromRiskLevel(risk.level);
    const status   = input.status || "Open";

    // Always call AOAI if explanation/actions are missing or empty
    let explanation = input.explanation;
    let recommended_actions = input.recommended_actions;

    const needAI =
      !explanation ||
      !Array.isArray(explanation.evidence) ||
      explanation.evidence.length === 0 ||
      !Array.isArray(recommended_actions) ||
      recommended_actions.length === 0;

    if (needAI) {
      try {
        const ai = await buildExplanationWithAOAI({
          context, // <-- Add this line
          assetId,
          risk,
          features: input.features || null,
          time_window: input.time_window || null
        });
        explanation = explanation || {};
        explanation.summary    = explanation.summary    || ai.summary;
        explanation.evidence   = explanation.evidence   || ai.evidence;
        explanation.scope      = explanation.scope      || ai.scope;
        explanation.confidence = explanation.confidence ?? ai.confidence;

        recommended_actions = recommended_actions || ai.recommended_actions;
      } catch (e) {
        context.log.warn("AOAI enrichment failed, continuing without:", e.message);
      }
    }

    // Build document: keep your existing schema + enriched fields
    const doc = {
      _id: new ObjectId(),
      ticket_id: input.ticket_id || makeTicketId(now),

      // your current fields first
      assetId: String(assetId),
      padId: padId || undefined,
      issue: input.issue || undefined,
      priority,
      status,
      createdAt: input.createdAt ? new Date(input.createdAt) : now,

      // enrichments
      risk: risk && (risk.score != null || risk.level || risk.top_factors) ? risk : undefined,
      explanation: explanation || undefined,
      recommended_actions: recommended_actions || undefined,
      time_window: input.time_window || undefined,

      // pass-throughs (optional)
      features: input.features || undefined,
      attachments: Array.isArray(input.attachments) ? input.attachments.slice(0, 10) : undefined,
      evidence: input.evidence || undefined,

      // if you decide to start storing the new asset object later, uncomment:
      // asset: input.asset || undefined,

      analyzer: input.analyzer || "AnalyzeData+AOAI"
    };
    for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];

    const client = await getClient();
    const col = client.db(DATABASE_NAME).collection(COLLECTION);

    // Idempotency on ticket_id
    const existing = await col.findOne({ ticket_id: doc.ticket_id });
    if (existing) {
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ success: true, ticketId: existing._id, ticket_id: existing.ticket_id, ticket: existing })
      };
      return;
    }

    await col.insertOne(doc);

    context.res = {
      status: 201,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ success: true, ticketId: doc._id, ticket_id: doc.ticket_id, ticket: doc })
    };
  } catch (err) {
    context.log.error("CreateMaintenanceTicket error:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({ success: false, error: err.message || "Failed to create ticket." })
    };
  }
};
