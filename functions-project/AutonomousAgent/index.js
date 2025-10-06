"use strict";

/* =========================
   Small utilities (defined first)
   ========================= */

function safeLog(context, level, msg, meta) {
  try {
    const payload = meta ? { msg, ...meta } : { msg };
    if (level === "error") context.log.error(payload);
    else if (level === "warn") (context.log.warn || context.log)(payload);
    else if (level === "debug") (context.log.verbose || console.debug)(payload);
    else context.log(payload);
  } catch {}
}

async function readJsonLoose(resp) {
  const text = await resp.text();
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text; // return raw text so caller can inspect
  }
}

function parseJsonFlexible(text) {
  if (!text) throw new Error("Empty AI response.");
  let s = String(text).trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "");
  try { return JSON.parse(s); } catch {}
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    return JSON.parse(s.slice(start, end + 1));
  }
  s = s.replace(/[“”]/g, '"').replace(/\r/g, "");
  return JSON.parse(s);
}

/* ===== Route calling helper (uses global fetch available on Node 18+) ===== */

async function callToolFunction(
  context,
  baseUrl,
  functionName,
  args,
  passThroughCode,
  passThroughKey,
  method = "POST"
) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("FUNCTION_APP_URL is not set.");
  const url = `${base}/${functionName}`;

  const headers = { "Content-Type": "application/json" };
  const key = passThroughCode || passThroughKey || process.env.INTERNAL_FUNCTION_CODE || process.env.FUNCTIONS_CODE;
  if (key) headers["x-functions-key"] = key;

  const init = { method, headers, body: method === "POST" ? JSON.stringify(args || {}) : undefined };
  let resp;
  try {
    resp = await fetch(url, init);
  } catch (e) {
    throw new Error(`Fetch failed for ${url}: ${e.message}`);
  }

  const data = await readJsonLoose(resp);
  if (!resp.ok) {
    const msg = typeof data === "string" ? data : JSON.stringify(data);
    throw new Error(`Tool ${functionName} ${resp.status}: ${msg}`);
  }
  return { ok: true, status: resp.status, data };
}

/* =========================
   Time-series helpers
   ========================= */

function toSeries(meterData) {
  const rows = [];
  const push = (d) => {
    if (!d || typeof d !== "object") return;
    const ts = d.timestamp ?? d.time ?? d.ts;
    const v = d.kilowattHour ?? d.kilowatt_hours ?? d.kwh ?? d.value;
    if (ts && typeof v === "number" && !Number.isNaN(v)) rows.push({ ts, v });
  };
  if (Array.isArray(meterData)) meterData.forEach(push);
  else if (meterData && typeof meterData === "object") {
    if (Array.isArray(meterData.readings)) meterData.readings.forEach(push);
    push(meterData);
  }
  return rows.sort((a, b) => new Date(a.ts) - new Date(b.ts));
}

function basicStats(values) {
  if (!values.length) return { count: 0, mean: 0, p10: 0, p90: 0, sd: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((s, x) => s + x, 0) / values.length;
  const pct = (q) => {
    const idx = (sorted.length - 1) * q, lo = Math.floor(idx), hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const w = idx - lo;
    return sorted[lo] * (1 - w) + sorted[hi] * w;
  };
  const p90 = pct(0.9), p10 = pct(0.1);
  const sd = Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length);
  return { count: values.length, mean, p10, p90, sd, min: sorted[0], max: sorted[sorted.length - 1] };
}

function findSpikes(series, baseline) {
  if (!series.length) return [];
  const mean = baseline.mean || 0;
  const p90 = baseline.p90 || 0;
  const T = Math.max(p90, 2.5 * (mean || 0));
  return series.filter((r) => r.v >= T).sort((a, b) => b.v - a.v).slice(0, 5);
}

function extractAssetId(meterData, features) {
  if (features && features.assetId) return features.assetId;
  if (!meterData) return "unknown-asset";
  if (typeof meterData === "string") return meterData;
  if (meterData.meterId || meterData.assetId || meterData.meter_id)
    return meterData.meterId || meterData.assetId || meterData.meter_id;
  const arr = Array.isArray(meterData) ? meterData
    : Array.isArray(meterData.readings) ? meterData.readings : [];
  for (const d of arr) {
    const id = d && (d.meterId || d.assetId || d.meter_id);
    if (id) return id;
  }
  return "unknown-asset";
}

/* =========================
   RAG helpers
   ========================= */

function inferAssetType(id = "") {
  const s = String(id).toLowerCase();
  if (s.includes("comp")) return "compressor";
  if (s.includes("pump")) return "pump";
  if (s.includes("valve")) return "valve";
  if (s.includes("pipe")) return "pipe";
  if (s.includes("well")) return "well";
  return null;
}

function extractSopMetaFromDoc(doc = {}) {
  const src = `${doc.source_file || ""} ${doc.text || ""}`;
  const idMatch = src.match(/SOP[-\s]?([A-Za-z]+)/i);
  const sop_id = idMatch ? `SOP-${idMatch[1].toUpperCase()}` : undefined;
  const verMatch = src.match(/\bV(\d+(?:\.\d+)*)\b/i);
  const sop_version = verMatch ? `V${verMatch[1]}` : undefined;

  // thresholds
  const sustainedMatch = src.match(/p90[^0-9]{0,10}(\d+(?:\.\d+)?)/i);
  const sustained_high_threshold_kwh = sustainedMatch ? parseFloat(sustainedMatch[1]) : undefined;

  let critical_spike_ratio;
  const pct = src.match(/(\d{2,3})\s?%/);
  if (pct && parseInt(pct[1], 10) >= 200) critical_spike_ratio = parseInt(pct[1], 10) / 100; // e.g., 500% -> 5
  const times = src.match(/(\d+(?:\.\d+)?)\s?[x×]/i);
  if (!critical_spike_ratio && times) critical_spike_ratio = parseFloat(times[1]);

  return { sop_id, sop_version, sustained_high_threshold_kwh, critical_spike_ratio };
}

function decideFromTelemetry(stats, features, meta) {
  const p90 = stats?.p90 ?? 0;
  const spike = features?.consumption_spike_24h ?? 0; // fraction
  const spike_ratio = 1 + Math.max(0, spike);
  const sustainedThr = meta.sustained_high_threshold_kwh ?? 7.5;
  const criticalSpike = meta.critical_spike_ratio ?? 5.0;

  if (spike_ratio >= criticalSpike) return "action_required";
  if (p90 >= sustainedThr) return "mitigate";
  if (spike_ratio >= 1.15) return "inspect";
  return "no_action";
}

/* =========================
   Azure OpenAI (chat)
   ========================= */

const { AzureOpenAI } = require("openai");
const AOAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT;
const AOAI_KEY = process.env.AZURE_OPENAI_KEY;
const AOAI_DEPLOYMENT = process.env.AZURE_OPENAI_DEPLOYMENT_NAME; // chat deployment name
const AOAI_API_VERSION =
  process.env.AZURE_OPENAI_API_VERSION ||
  process.env.OPENAI_API_VERSION ||
  "2024-10-21";

const ragSystemPrompt =
  "You are an expert field-ops agent. Return a SINGLE JSON object only (no code fences) with keys: final_plan (string) and evidence.proposed_actions (array). " +
  "Follow retrieved SOPs strictly. If decision_hint is 'no_action', DO NOT propose actions. Each action must include: action (text), function, args. " +
  "Ticket actions must include source_sop and sop_version if known.";

/* =========================
   Handler
   ========================= */

module.exports = async function (context, req) {
  safeLog(context, "info", "AutonomousAgent: start");

  try {
    // CORS preflight
    if (req.method === "OPTIONS") {
      context.res = {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, x-functions-key",
        },
        body: "",
      };
      return;
    }

    const body = req.body || {};
    const { meterData, features, allowActions, executeActions } = body;
    const functionAppUrl = (process.env.FUNCTION_APP_URL || "").replace(/\/+$/, "");
    const passThroughKey = req.headers?.["x-functions-key"] || req.headers?.["X-Functions-Key"] || null;
    const passThroughCode = (req.query && (req.query.code || req.query.Code)) || null;

    if (!meterData && !features) {
      context.res = { status: 400, body: "meterData or features are required in request body" };
      return;
    }

    const assetId = extractAssetId(meterData, features);
    const actionsAllowed = allowActions === true;

    // stats (use provided or compute)
    let stats;
    if (features && typeof features.overall_mean_kwh === "number") {
      stats = {
        mean: features.overall_mean_kwh,
        p90: features.overall_p90_kwh,
        p10: features.overall_p10_kwh,
        count: features.count,
      };
    } else {
      const series = toSeries(meterData);
      stats = basicStats(series.map((r) => r.v));
    }

    // Query for KB (token-style, deterministic)
    const spikePct = ((features?.consumption_spike_24h ?? 0) * 100).toFixed(1);
    const descriptiveQuery =
      `asset_id:${assetId} ` +
      `stats.mean:${(stats.mean ?? 0).toFixed(2)} ` +
      `stats.p90:${(stats.p90 ?? 0).toFixed(2)} ` +
      `spike_24h:${spikePct}% ` +
      `condition:${(stats.p90 ?? 0) >= 7.5 ? "sustained_high" : (features?.consumption_spike_24h ?? 0) >= 0.15 ? "sudden_spike" : "abnormal"}`;

    // ==== RAG Step 1: KB retrieval (with strict SOP filters) ====
    const assetType = inferAssetType(assetId); // defined ABOVE; no TDZ
    safeLog(context, "info", "RAG Step 1: Retrieving documents", { assetId, assetType, query: descriptiveQuery });

    let searchResults = null;
    try {
      const envelope = await callToolFunction(
        context,
        functionAppUrl,
        "SearchKnowledgeBase",
        {
          query: descriptiveQuery,
          top_k: 10,
          filters: { doc_kind: "SOP", ...(assetType ? { asset_type: assetType } : {}) },
        },
        passThroughCode,
        passThroughKey
      );
      searchResults = Array.isArray(envelope?.data) ? envelope.data : null;
    } catch (e) {
      safeLog(context, "warn", "KB search failed; will continue with rule-based fallback", { error: e.message });
    }

    // Common evidence shell
    const evidence = {
      stats,
      spikes: findSpikes(toSeries(meterData || []), stats),
      analyzer: "AutonomousAgent",
      assetId,
      analyzedAt: new Date().toISOString(),
    };

    // ==== If we have KB docs, generate plan with LLM (strict JSON) ====
    if (searchResults && searchResults.length > 0) {
      const topDocs = searchResults.slice(0, 3);
      const kbContextText = topDocs
        .map((d, i) => `(${i + 1}) [${d.source_file}] ${d.text}`)
        .join("\n—\n")
        .slice(0, 3500);

      const topMeta = extractSopMetaFromDoc(topDocs[0]);
      const decision_hint = decideFromTelemetry(stats, features || {}, topMeta);
      safeLog(context, "info", "Decision hint", { decision_hint, topMeta });

      const augmented = topDocs
        .map((d, i) => `Document ${i + 1} (source: ${d.source_file}):\n"${d.text}"`)
        .join("\n\n");

      const userPrompt =
        `Analyze the situation for asset: ${assetId}.\n` +
        `decision_hint: ${decision_hint}\n` +
        `Telemetry:\n${JSON.stringify(features || {}, null, 2)}\n\n` +
        `Knowledge Base Context:\n---\n${augmented}\n---\n` +
        `Return a single JSON object with "final_plan" and "evidence.proposed_actions". ` +
        `If decision_hint is "no_action", do not propose actions. Cite SOP id/version in ticket args.`;

      let final_plan = "Plan generated from knowledge base.";
      let proposed_actions = [];

      try {
        const client = new AzureOpenAI({
          apiKey: AOAI_KEY,
          endpoint: AOAI_ENDPOINT,
          apiVersion: AOAI_API_VERSION,
        });

        const chat = await client.chat.completions.create({
          model: AOAI_DEPLOYMENT,
          messages: [
            { role: "system", content: ragSystemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0.2,
          response_format: { type: "json_object" },
        });

        const content = chat?.choices?.[0]?.message?.content;
        const ai = parseJsonFlexible(content);

        final_plan = ai?.final_plan || final_plan;
        proposed_actions = Array.isArray(ai?.evidence?.proposed_actions)
          ? ai.evidence.proposed_actions
          : [];

        // Enforce decision_hint: block actions if no_action
        if (decision_hint === "no_action" && proposed_actions.length) {
          safeLog(context, "warn", "Blocking actions due to decision_hint=no_action");
          proposed_actions = [];
        }

        // Attach provenance to ticket actions
        proposed_actions = proposed_actions.map((step) => {
          if (!step || step.function !== "create_maintenance_ticket") return step;
          const args = { ...(step.args || {}) };
          args.context = args.context || kbContextText || "—";
          args.kb_results = args.kb_results || topDocs;
          if (topMeta.sop_id) args.source_sop = topMeta.sop_id;
          if (topMeta.sop_version) args.sop_version = topMeta.sop_version;
          return { ...step, args };
        });

        // Ensure a ticket exists when mitigation/action is required
        const NEEDS_MITIGATION = decision_hint === "mitigate" || decision_hint === "action_required";
        if (
          NEEDS_MITIGATION &&
          !proposed_actions.some((s) => String(s.function).toLowerCase() === "create_maintenance_ticket")
        ) {
          const spikesNow = findSpikes(toSeries(meterData || []), stats);
          proposed_actions.push({
            function: "create_maintenance_ticket",
            action: "Create a High priority preventive maintenance ticket.",
            args: {
              assetId,
              issue: `Sustained high consumption (p90=${(stats.p90 || 0).toFixed(2)} kWh).`,
              priority: (stats.p90 || 0) > 8.0 ? "Critical" : "High",
              ticketType: decision_hint === "action_required" ? "Emergency" : "Preventive",
              evidence: { stats, analyzer: "AutonomousAgent (SOP-aligned fallback)" },
              context: kbContextText || "—",
              source_sop: topMeta.sop_id,
              sop_version: topMeta.sop_version,
            },
          });
        }

        // 👉 NEW: Guarantee a runnable control step when mitigation/action is required
        const hasControl = Array.isArray(proposed_actions) &&
          proposed_actions.some((s) => String(s.function).toLowerCase() === "control_simulator");

        if (NEEDS_MITIGATION && !hasControl) {
          proposed_actions.unshift({
            function: "control_simulator",
            action: `Reduce pressure by 25% on ${assetId}`,
            args: {
              meterId: assetId,          // expected by ControlSimulator
              action: "reduce_pressure",
              value: 0.25                // per SOP-BETA guidance
            }
          });
        }

        // Normalize any existing control steps (defensive)
        proposed_actions = proposed_actions.map((step) => {
          if (!step || String(step.function).toLowerCase() !== "control_simulator") return step;
          const args = { ...(step.args || {}) };
          if (!args.meterId) args.meterId = assetId;
          if (!args.action) args.action = "reduce_pressure";
          if (typeof args.value !== "number" || !(args.value > 0 && args.value <= 1)) args.value = 0.25;
          return { ...step, args };
        });

      } catch (e) {
        safeLog(context, "warn", "LLM generation failed; using rule-based fallback", { error: e.message });
      }

      // Return proposals (do not execute here unless allowActions=true)
      if (actionsAllowed) {
        // You can wire execution here if needed; keeping propose-only for clarity
      }

      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: { final_plan, evidence: { ...evidence, proposed_actions: proposed_actions }, history: [] },
      };
      return;
    }

    // ==== No KB docs → rule-based fallback ====
    const spikes = findSpikes(toSeries(meterData || []), stats);
    const controlArgs = { action: "reduce_pressure", meterId: assetId, value: 0.25 };
    const ticketArgs = {
      assetId,
      issue: "Preventive maintenance: sustained high consumption.",
      priority: (stats.p90 || 0) > 8.0 ? "Critical" : (stats.p90 || 0) > 7.5 ? "High" : "Medium",
      attachments: [],
      evidence: { stats, spikes, analyzer: "AutonomousAgent (Rule-Based Fallback)" },
      ticketType: "Preventive",
      context: "—",
    };
    const proposed_actions = [
      { function: "control_simulator", args: controlArgs, action: `Reduce pressure by ${Math.round(controlArgs.value * 100)}% on ${assetId}` },
      { function: "create_maintenance_ticket", args: ticketArgs, action: `Create a ${ticketArgs.priority} priority preventive maintenance ticket.` },
    ];

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { final_plan: `No SOP found; generated rule-based plan for ${assetId}.`, evidence: { ...evidence, proposed_actions }, history: [] },
    };
  } catch (err) {
    safeLog(context, "error", "Error in AutonomousAgent", { name: err?.name, message: err?.message, stack: err?.stack });
    context.res = { status: 500, body: `Internal Server Error: ${err?.message || String(err)}` };
  }
};
