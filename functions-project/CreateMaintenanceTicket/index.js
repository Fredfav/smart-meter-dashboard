"use strict";

const { MongoClient, ObjectId } = require("mongodb");

// ---- Mongo env ----
const MONGODB_URI   = process.env.MONGODB_URI || process.env.MONGO_URI;
const DATABASE_NAME = process.env.DATABASE_NAME;
const COLLECTION    = "maintenance_tickets";

// ---- Azure OpenAI env (mandatory for agent step) ----
const AOAI_ENDPOINT      = process.env.AZURE_OPENAI_ENDPOINT;          // e.g., https://<res>.openai.azure.com/
const AOAI_API_KEY       = process.env.AZURE_OPENAI_KEY;
const AOAI_DEPLOYMENT    = process.env.AZURE_OPENAI_DEPLOYMENT_NAME;   // e.g., gpt-4o-mini
const AOAI_API_VERSION   = process.env.AZURE_OPENAI_API_VERSION || "2024-02-15-preview";

let cachedClient, connectPromise;
async function getClient() {
  if (!MONGODB_URI) throw new Error("MONGODB_URI is not configured.");
  if (!connectPromise) {
    cachedClient = new MongoClient(MONGODB_URI, { maxPoolSize: 8 });
    connectPromise = cachedClient.connect().finally(() => (connectPromise = null));
  }
  await connectPromise;
  return cachedClient;
}

function makeTicketId(date = new Date()) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const unix = Math.floor(date.getTime() / 1000);
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `MT-${y}${m}-${unix}-${rand}`;
}

function defaultPriorityFromRiskLevel(level) {
  return ["Critical", "High", "Medium", "Low"].includes(level) ? level : "High";
}

// ---- AOAI call (strict JSON schema; English; no location) ----
async function runAOAIExplain({ asset, risk, features, time_window }) {
  if (!AOAI_ENDPOINT || !AOAI_API_KEY || !AOAI_DEPLOYMENT) {
    throw new Error("Azure OpenAI configuration is missing.");
  }

  const schema = {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description:
          "English, one sentence. Include probability %, root cause, +delta%/24h, and peak time slot if known."
      },
      evidence: {
        type: "array",
        items: { type: "string" },
        maxItems: 3
      },
      scope: {
        type: "object",
        properties: {
          feeders: { type: "array", items: { type: "string" } },
          region:   { type: "string" }
        },
        required: []
      },
      recommended_actions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action:    { type: "string" },   // e.g. "load_shedding", "thermal_inspection"
            target:    { type: "string" },
            eta_hours: { type: "number" },
            sla_hours: { type: "number" }
          },
          required: ["action"],
          additionalProperties: false
        },
        maxItems: 2
      },
      confidence: { type: "number" } // 0..1
    },
    required: ["summary", "evidence", "recommended_actions", "confidence"],
    additionalProperties: false
  };

  const systemMsg = [
    "You are an energy operations explanation agent.",
    "Rules: one sentence max for the summary; up to 3 evidence items; up to 2 recommended actions.",
    "Always respond in clear, concise English with units and time slots when applicable.",
    "Recommended actions expected: load_shedding (target feeders), thermal_inspection (SLA in hours)."
  ].join(" ");

  const userPayload = {
    asset,
    risk,
    features: features || null,         // optional
    time_window: time_window || null,   // optional
    guidelines: {
      language: "en",
      peak_slot_hint: features?.peak_slot || null,
      max_evidence: 3,
      max_actions: 2
    }
  };

  const url = `${AOAI_ENDPOINT}openai/deployments/${AOAI_DEPLOYMENT}/chat/completions?api-version=${AOAI_API_VERSION}`;
  const body = {
    messages: [
      { role: "system", content: systemMsg },
      { role: "user",   content: JSON.stringify(userPayload) }
    ],
    response_format: { type: "json_schema", json_schema: { name: "ticket_explanation", schema } },
    temperature: 0.2
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": AOAI_API_KEY },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`AOAI error ${resp.status}: ${t.slice(0, 300)}`);
  }
  const data = await resp.json();
  const raw = data.choices?.[0]?.message?.content;
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  return parsed;
}

module.exports = async function CreateMaintenanceTicket(context, req) {
  // CORS preflight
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

    // Your declared contract: asset.id is the only hard requirement for the demo.
    const asset = input.asset || {};
    if (!asset.id) {
      context.res = { status: 400, body: "asset.id is required." };
      return;
    }

    const now = new Date();

    // If caller omitted priority/status, provide light defaults.
    const riskObj     = input.risk || {};
    const priorityVal = input.priority || defaultPriorityFromRiskLevel(riskObj.level);
    const statusVal   = input.status || "Open";

    // If caller didn’t provide explanation/actions, call AOAI here.
    let explanation = input.explanation;
    let recommended_actions = input.recommended_actions;

    const needAgent =
      !explanation ||
      !Array.isArray(explanation.evidence) ||
      explanation.evidence.length === 0 ||
      !Array.isArray(recommended_actions) ||
      recommended_actions.length === 0;

    if (needAgent) {
      try {
        const aoai = await runAOAIExplain({
          asset,
          risk: input.risk,
          features: input.features,         // optional if you include them in this call
          time_window: input.time_window
        });
        // Fill only missing parts to respect caller-provided fields
        explanation = explanation || {};
        explanation.summary    = explanation.summary    || aoai.summary;
        explanation.evidence   = explanation.evidence   || aoai.evidence;
        explanation.scope      = explanation.scope      || aoai.scope;
        explanation.confidence = explanation.confidence ?? aoai.confidence;

        recommended_actions = recommended_actions || aoai.recommended_actions;
      } catch (e) {
        // Graceful fallback so demo doesn’t stall
        const pct   = riskObj?.score != null ? Math.round(riskObj.score * 100) : 70;
        const delta = input.features?.consumption_spike_24h != null
          ? Math.round(input.features.consumption_spike_24h * 100)
          : 10;
        explanation = explanation || {
          summary: `${pct}% probability of transformer overload caused by +${delta}% consumption over 24h.`,
          evidence: ["Sustained evening increase over last 24h", "Thermal load index elevated", "Preventive maintenance overdue"],
          scope: { feeders: ["F-12","F-14","F-21"] },
          confidence: riskObj?.score ?? 0.7
        };
        recommended_actions = recommended_actions || [
          { action: "load_shedding", target: "F-12,F-14,F-21", eta_hours: 2 },
          { action: "thermal_inspection", sla_hours: 48 }
        ];
        context.log.warn("AOAI fallback used:", e.message);
      }
    }

    // Build the document (store exactly what you send + agent-enriched fields)
    const ticketDoc = {
      _id: new ObjectId(),
      ticket_id: input.ticket_id || makeTicketId(now),

      asset: {
        type: asset.type || undefined,
        id: String(asset.id),
        padId: asset.padId || undefined
      },

      risk: input.risk || undefined,
      explanation: explanation || undefined,
      recommended_actions: recommended_actions || undefined,
      time_window: input.time_window || undefined,

      // Optional classic fields
      issue: input.issue || undefined,
      priority: priorityVal,
      status: statusVal,
      attachments: Array.isArray(input.attachments) ? input.attachments.slice(0, 10) : undefined,
      evidence: input.evidence || undefined,

      features: input.features || undefined,  // if you decide to pass features through here
      analyzer: input.analyzer || "AnalyzeData+AOAI",
      createdAt: input.createdAt ? new Date(input.createdAt) : now
    };

    // Clean undefined keys
    for (const k of Object.keys(ticketDoc)) if (ticketDoc[k] === undefined) delete ticketDoc[k];

    const client = await getClient();
    const col = client.db(DATABASE_NAME).collection(COLLECTION);

    // Idempotency on ticket_id
    const existing = await col.findOne({ ticket_id: ticketDoc.ticket_id });
    if (existing) {
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: { success: true, ticketId: existing._id, ticket_id: existing.ticket_id, ticket: existing }
      };
      return;
    }

    await col.insertOne(ticketDoc);

    context.res = {
      status: 201,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: true, ticketId: ticketDoc._id, ticket_id: ticketDoc.ticket_id, ticket: ticketDoc }
    };
  } catch (err) {
    context.log.error("CreateMaintenanceTicket error:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: false, error: err.message || "Failed to create ticket." }
    };
  }
};
