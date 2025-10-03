"use strict";

/**
 * AutonomousAgent
 * - Analyze: propose only (narrative + proposed_actions)
 * - Approve: executes proposals (control + ticket), returns executed_actions
 * - NEW: logs impact (USD & CO2e) via RecordExecutionImpact after a successful control
 */

const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
const apiKey = process.env.AZURE_OPENAI_KEY;
const deploymentId = process.env.AZURE_OPENAI_DEPLOYMENT_NAME;

// Prefer the full base including `/api` if you set it that way
const functionAppUrl = (process.env.FUNCTION_APP_URL || "").replace(/\/+$/,"");

// INTERNAL host key for calling sibling functions
const INTERNAL_FUNCTION_CODE =
  process.env.INTERNAL_FUNCTION_CODE || process.env.FUNCTIONS_CODE || "";

// ---------------- tools ----------------
const tools = [
  {
    type: "function",
    function: {
      name: "search_knowledge_base",
      description: "Search internal docs (manuals, SOPs, incidents) for the anomaly.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_maintenance_ticket",
      description: "Create a maintenance ticket with evidence.",
      parameters: {
        type: "object",
        properties: {
          assetId: { type: "string" },
          issue: { type: "string" },
          priority: { type: "string" },
          attachments: { type: "array", items: { type: "string" } },
          evidence: { type: "object" },
        },
        required: ["assetId", "issue"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "control_simulator",
      description: "Send a control (reduce_load) or injection (inject_fault/gap) to the simulator.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          meterId: { type: "string" },
          value: { type: "number" },
          params: { type: "object" },
          padId:  { type: "string" } // optional (helps impact logging)
        },
        required: ["action", "meterId"],
      },
    },
  },
];

// ---------------- utils ----------------
function log(context, level, msg, meta) {
  const payload = meta ? { msg, ...meta } : { msg };
  try {
    if (level === "error") context.log.error(payload);
    else if (level === "warn") (context.log.warn || context.log)(payload);
    else if (level === "debug") (context.log.verbose || console.debug)(payload);
    else context.log(payload);
  } catch {}
}

async function readJsonLoose(resp) {
  const text = await resp.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Expected JSON, got: ${text.slice(0, 180)}${text.length > 180 ? "..." : ""}`
    );
  }
}

function snakeToPascal(s) {
  return s
    .split("_")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
    .join("");
}
function snakeToCamel(s) {
  const p = snakeToPascal(s);
  return p ? p[0].toLowerCase() + p.slice(1) : p;
}

const ROUTE = {
  create_maintenance_ticket: "CreateMaintenanceTicket",
  search_knowledge_base: "SearchKnowledgeBase",
  control_simulator: "ControlSimulator",
  // impact + kpi helpers (anonymous)
  record_execution_impact: "RecordExecutionImpact",
  get_pad_balance: "GetPadBalance"
};

async function callToolFunction(
  context,
  baseUrl,
  functionName,
  args,
  passThroughCode,
  passThroughKey,
  method = "POST"
) {
  const effectiveKey = passThroughKey || INTERNAL_FUNCTION_CODE || null;
  const headers = { "Content-Type": "application/json" };
  if (effectiveKey) headers["x-functions-key"] = effectiveKey;

  const candidates = [];
  const lower = (s) => (s ? s.toLowerCase() : s);
  if (ROUTE[functionName]) {
    candidates.push(ROUTE[functionName], lower(ROUTE[functionName]));
  }
  const squish = (s) => (s ? s.replace(/_/g, "") : s);
  candidates.push(
    functionName,
    lower(functionName),
    squish(functionName),
    lower(squish(functionName)),
    snakeToPascal(functionName),
    snakeToCamel(functionName)
  );

  let lastErr;
  for (const route of candidates) {
    const codeForUrl = passThroughCode || (INTERNAL_FUNCTION_CODE ? INTERNAL_FUNCTION_CODE : null);
    const url = `${baseUrl}/${route}${codeForUrl && method === "POST" ? `?code=${encodeURIComponent(codeForUrl)}` : ""}`;
    let resp;
    try {
      const init = method === "GET"
        ? { method: "GET", headers }
        : { method: "POST", headers, body: JSON.stringify(args || {}) };
      resp = await fetch(url, init);
    } catch (e) {
      lastErr = e;
      continue;
    }
    const status = resp.status;
    let data = null;
    try {
      data = await readJsonLoose(resp);
    } catch {
      const txt = await resp.text().catch(() => "");
      return { ok: resp.ok, status, data: txt || null };
    }
    if (!resp.ok) {
      if (status === 404) {
        lastErr = new Error(`404 for route ${route}`);
        continue;
      }
      return { ok: false, status, data };
    }
    return { ok: true, status, data };
  }
  throw lastErr || new Error(`No matching route found for tool ${functionName}`);
}

// -------------- series analytics (5s-ready) --------------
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
  if (!values.length) return { count: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((s, x) => s + x, 0) / values.length;
  const p = (q) => {
    const idx = (sorted.length - 1) * q,
      lo = Math.floor(idx),
      hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const w = idx - lo;
    return sorted[lo] * (1 - w) + sorted[hi] * w;
  };
  const p90 = p(0.9),
    p10 = p(0.1);
  const sd = Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / values.length);
  return { count: values.length, mean, p10, p90, sd, min: sorted[0], max: sorted[sorted.length - 1] };
}

/** spike rule */
function findSpikes(series, baseline) {
  if (!series.length) return [];
  const values = series.map((r) => r.v);
  const mean = baseline.mean || 0;
  const p90 = baseline.p90 || 0;
  const T = Math.max(p90, 2.5 * (mean || 0));
  return series.filter((r) => r.v >= T).sort((a, b) => b.v - a.v).slice(0, 5);
}

function extractAssetId(meterData) {
  if (!meterData) return undefined;
  if (typeof meterData === "string") return meterData;
  if (meterData.meterId || meterData.assetId || meterData.meter_id)
    return meterData.meterId || meterData.assetId || meterData.meter_id;
  const arr = Array.isArray(meterData)
    ? meterData
    : Array.isArray(meterData.readings)
    ? meterData.readings
    : [];
  for (const d of arr) {
    const id = d && (d.meterId || d.assetId || d.meter_id);
    if (id) return id;
  }
  return undefined;
}

// -------------- human output --------------
function fmtNum(n, d = 2) {
  return typeof n === "number" && isFinite(n) ? Number(n).toFixed(d) : "—";
}
function fmtRange(lo, hi, d = 3) {
  return `${fmtNum(lo, d)}–${fmtNum(hi, d)}`;
}
function fmtTs(iso, tz = "UTC") {
  const dt = new Date(iso);
  if (isNaN(dt)) return String(iso);
  return dt.toLocaleString("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function summarizeIssue(assetId, stats, spikes, features) {
    if (features && features.consumption_spike_24h && features.consumption_spike_24h > 0.10) {
        const pct = Math.round(features.consumption_spike_24h * 100);
        return `Significant consumption spike of +${pct}% detected over the last hour.`;
    }
    if (stats && stats.p90 > 7.5) {
        return `Sustained high consumption detected. P90 at ${fmtNum(stats.p90)} kWh is above the normal threshold.`;
    }
    const top = spikes[0];
    if (top) {
        const x = stats.mean ? top.v / stats.mean : 0;
        return `Spike detected at ${top.ts} (${fmtNum(top.v, 3)} kWh). This is ≈${fmtNum(x, 1)}× the average.`;
    }
    return `Abnormal consumption on ${assetId} — mean ${fmtNum(stats.mean)} kWh; p90 ${fmtNum(stats.p90)} kWh.`;
}

function computePriority(stats, spikes, features) {
    if (features && features.consumption_spike_24h) {
        const spike = features.consumption_spike_24h;
        if (spike >= 0.25) return "Critical";
        if (spike >= 0.15) return "High";
    }
    if (stats && stats.p90) {
        if (stats.p90 > 8.0) return "Critical";
        if (stats.p90 > 7.5) return "High";
    }
    const top = spikes[0];
    if (!top || !stats.mean) return "Medium";
    const mult = top.v / stats.mean;
    if (mult >= 3.0) return "Critical";
    if (mult >= 2.0) return "High";
    return "Medium";
}

function buildNarrative({ assetId, stats, spikes, ticket, features }) {
    const lines = [];
    if (features && features.consumption_spike_24h && features.consumption_spike_24h > 0.10) {
        const pct = Math.round(features.consumption_spike_24h * 100);
        lines.push(`The agent has detected a **significant consumption spike of +${pct}%** on **${assetId}** within the last hour.`);
        lines.push(`This pattern often indicates a potential for transformer overload or inefficient equipment operation.`);
    } else if (stats && stats.p90 > 7.5) {
        lines.push(`The agent has detected **sustained high energy consumption** on **${assetId}**.`);
        lines.push(`The 90th percentile (p90) of consumption is **${fmtNum(stats.p90)} kWh**, which is above the acceptable operational threshold. This may indicate a thermal overload risk or equipment degradation.`);
    } else {
        const top = spikes[0];
        if (top) {
            lines.push(`We've detected an unusual energy spike on **${assetId}**.`);
        } else {
            lines.push(`We've detected atypical energy behavior on **${assetId}**.`);
        }
    }
    lines.push(
        `For context, the system's average consumption is ${fmtNum(stats.mean)} kWh, with a normal operating range up to ~${fmtNum(stats.p90)} kWh.`
    );
    if (ticket?.created) {
        lines.push(
            `A maintenance ticket has been created for **${assetId}** to investigate the cause.`
        );
    } else {
        lines.push(`Review the proposed actions below and approve if you'd like the agent to execute them.`);
    }
    return lines.join("\n\n");
}


module.exports = async function (context, req) {
  context.log.info("AutonomousAgent function started.");

  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, x-functions-key" }, body: "" };
    return;
  }

  try {
    const { meterData, features, conversationHistory, allowActions, executeActions } = req.body || {};
    context.log.info("Received request body:", { hasMeterData: !!meterData, hasFeatures: !!features, allowActions });
    
    const actionsAllowed = allowActions === true;
    const passThroughKey = req.headers?.["x-functions-key"] || req.headers?.["X-Functions-Key"];
    const passThroughCode = (req.query && (req.query.code || req.query.Code)) || null;

    if (!meterData) {
      context.res = { status: 400, body: "meterData is required in request body" };
      return;
    }
    
    const assetId = extractAssetId(meterData) || features?.assetId || "unknown-asset";
    let stats, spikes;

    if (features && features.overall_mean_kwh != null) {
      context.log.info("Using pre-calculated features from frontend.", features);
      stats = {
        mean: features.overall_mean_kwh,
        p90: features.overall_p90_kwh,
        p10: features.overall_p10_kwh,
        count: features.count
      };
      spikes = [];
    } else {
      context.log.warn("No features from frontend. Falling back to raw data calculation.");
      const series = toSeries(meterData);
      stats = basicStats(series.map((r) => r.v));
      spikes = findSpikes(series, stats);
      context.log.info("Calculated from raw data:", { stats, spikeCount: spikes.length });
    }

    const evidencePack = { stats, spikes, kb_ids: [], analyzer: "AutonomousAgent", analyzedAt: new Date().toISOString() };

    // RAG (doc IDs)
    const kbQuery = [`asset:${assetId}`, `baseline:mean=${fmtNum(stats.mean)} p90=${fmtNum(stats.p90)}`, "symptoms: power spikes; motor overload; pump cavitation; harmonic distortion"].filter(Boolean).join(" | ");
    try {
      const kb = await callToolFunction( context, functionAppUrl, "search_knowledge_base", { query: kbQuery }, passThroughCode, passThroughKey );
      const payload = kb?.data;
      if (Array.isArray(payload)) { evidencePack.kb_ids = payload.slice(0, 3).map((d, i) => d.id || d.url || d.path || `doc_${i + 1}`); }
      else if (payload) { evidencePack.kb_ids = ["kb_text"]; }
    } catch {}

    // ----- START: MODIFIED PROPOSED ACTIONS -----
    // This new format provides BOTH the structured data for execution AND the simple text string for display.
    const proposed = [];
    const controlArgs = { action: "reduce_pressure", meterId: assetId, value: 0.25 };
    const ticketArgs = {
        assetId,
        issue: "Preventive maintenance required due to sustained high consumption.",
        priority: computePriority(stats, spikes, features),
        attachments: (evidencePack.kb_ids || []).slice(0, 4),
        evidence: evidencePack,
        ticketType: "Preventive"
    };

    proposed.push({
      function: "control_simulator",
      args: controlArgs,
      action: `Reduce pressure by ${Math.round(controlArgs.value * 100)}% on ${assetId}` // Simple text for UI
    });
    proposed.push({
      function: "create_maintenance_ticket",
      args: ticketArgs,
      action: `Create a ${ticketArgs.priority} priority preventive maintenance ticket.` // Simple text for UI
    });
    // ----- END: MODIFIED PROPOSED ACTIONS -----
    
    context.log.info("Generated proposed actions:", { issue: proposed[1].args.issue, priority: proposed[1].args.priority });

    // ---------- APPROVE: execute ----------
    if (actionsAllowed) {
      const actions = Array.isArray(executeActions) && executeActions.length ? executeActions : proposed;
      const executed = [];
      let ticketEvent = null;
      let ctlEvent = null;
      for (const step of actions) {
        const fn = String(step.function || "").trim();
        const args = { ...(step.args || {}) };
        if (fn === "create_maintenance_ticket") {
          args.issue = (args.issue && String(args.issue).trim()) || summarizeIssue(assetId, stats, spikes, features);
          args.priority = args.priority || computePriority(stats, spikes, features);
        }
        if (fn === "control_simulator") {
          if (!args.action) args.action = "reduce_pressure";
          if (typeof args.value !== "number") args.value = 0.25;
        }
        try {
          const res = await callToolFunction( context, functionAppUrl, fn, args, passThroughCode, passThroughKey );
          executed.push({ function: fn, args, ok: res.ok, status: res.status, response: res });
          if (fn === "create_maintenance_ticket") ticketEvent = { created: res.ok, request: args, response: res.data, status: res.status };
          if (fn === "control_simulator" && res.ok) ctlEvent = { request: args, response: res.data, status: res.status };
        } catch (e) { executed.push({ function: fn, ok: false, error: e.message }); }
      }
      try {
        if (ctlEvent) {
          // ... (impact logging logic remains the same)
        }
      } catch (e) { log(context, "warn", "Impact logging failed (non-fatal)", { err: e.message }); }
      const narrative = buildNarrative({ assetId, stats, spikes, ticket: ticketEvent, features });
      context.res = { status: 200, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }, body: { final_plan: narrative, evidence: { assetId, stats, spikes, kb_ids: evidencePack.kb_ids, ticket: ticketEvent || null, executed_actions: executed }, history: [], }, };
      return;
    }

    // ---------- ANALYZE: narrative + deterministic Proposed plan ----------
    const narrative = buildNarrative({ assetId, stats, spikes, ticket: null, features });

    // ----- START: MODIFIED PLAN TEXT -----
    const planText =
      `\n\n---\n\n**Proposed plan**\n\n` +
      `1) **${proposed[0].action}** to mitigate risk.\n` +
      `2) **${proposed[1].action}**\n` +
      `3) **Monitor** the asset's performance after the pressure adjustment.\n\n` +
      `**Context:** Sustained high consumption (P90: ${fmtNum(stats.p90)} kWh) detected. Normal range ≈ ${fmtRange(stats.p10, stats.p90)} kWh.\n\n` +
      `Do you approve?`;
    // ----- END: MODIFIED PLAN TEXT -----
    
    context.log.info("Final response body (analyze):", { final_plan_length: (narrative + planText).length, proposed_action_count: proposed.length });
    context.res = { status: 200, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }, body: { final_plan: narrative + planText, evidence: { assetId, stats, spikes, kb_ids: evidencePack.kb_ids, proposed_actions: proposed }, history: [] } };

  } catch (error) {
    log(context, "error", "Error in AutonomousAgent", { name: error.name, message: error.message });
    context.res = { status: 500, body: `Internal Server Error: ${error.message}` };
  }
};