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
function summarizeIssue(assetId, stats, spikes) {
  const top = spikes[0];
  if (top) {
    const x = stats.mean ? top.v / stats.mean : 0;
    return `Spike detected at ${top.ts} (${fmtNum(top.v, 3)} kilowatt-hours). Normal range is ${fmtRange(
      stats.p10,
      stats.p90
    )} (mean: ${fmtNum(stats.mean)}, p90: ${fmtNum(stats.p90)}). This is ≈${fmtNum(x, 1)}× the average.`;
  }
  return `Abnormal consumption on ${assetId} — mean ${fmtNum(stats.mean)} kWh; p90 ${fmtNum(stats.p90)} kWh.`;
}
function computePriority(stats, spikes) {
  const top = spikes[0];
  if (!top || !stats.mean) return "High";
  const mult = top.v / stats.mean;
  if (mult >= 3.0) return "Critical";
  if (mult >= 2.0) return "High";
  if (mult >= 1.3) return "Medium";
  return "Low";
}
function buildNarrative({ assetId, stats, spikes, ticket }) {
  const lines = [];
  const top = spikes[0];
  if (top) {
    lines.push(`We've detected an unusual energy spike on **${assetId}**.`);
    lines.push(
      `At ${fmtTs(top.ts, "Europe/Paris")}, the meter recorded ${fmtNum(top.v, 3)} kilowatt-hours.`
    );
  } else {
    lines.push(`We've detected atypical energy behavior on **${assetId}**.`);
  }
  lines.push(
    `For context, the system's normal operating range is about ${fmtRange(
      stats.p10,
      stats.p90
    )} kWh, with an average of ${fmtNum(stats.mean)} kWh. ${
      top ? `This spike was roughly ${(top.v / (stats.mean || 1)).toFixed(1)}× the average.` : ""
    }`
  );
  if (ticket?.created) {
    lines.push(
      `A maintenance ticket has been created for **${assetId}** to investigate the cause. Likely checks include sensor health and external disturbances.`
    );
  } else {
    lines.push(`Review the proposed actions below and approve if you'd like the agent to execute them.`);
  }
  return lines.join("\n\n");
}

module.exports = async function (context, req) {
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

  try {
    const { meterData, conversationHistory, allowActions, executeActions } = req.body || {};
    const actionsAllowed = allowActions === true;
    const passThroughKey = req.headers?.["x-functions-key"] || req.headers?.["X-Functions-Key"];
    const passThroughCode = (req.query && (req.query.code || req.query.Code)) || null;

    if (!meterData) {
      context.res = { status: 400, body: "meterData is required in request body" };
      return;
    }

    // analytics
    const assetId = extractAssetId(meterData) || "unknown-asset";
    const series = toSeries(meterData);
    const stats = basicStats(series.map((r) => r.v));
    const spikes = findSpikes(series, stats);

    // evidence for tickets
    const evidencePack = {
      stats,
      spikes,
      kb_ids: [],
      analyzer: "AutonomousAgent",
      analyzedAt: new Date().toISOString(),
    };

    // RAG (doc IDs)
    const top = spikes[0];
    const kbQuery = [
      `asset:${assetId}`,
      top ? `spike:${fmtNum(top.v)}@${top.ts}` : "",
      `baseline:mean=${fmtNum(stats.mean)} p90=${fmtNum(stats.p90)}`,
      "symptoms: power spikes; motor overload; pump cavitation; harmonic distortion",
    ]
      .filter(Boolean)
      .join(" | ");

    try {
      const kb = await callToolFunction(
        context,
        functionAppUrl,
        "search_knowledge_base",
        { query: kbQuery },
        passThroughCode,
        passThroughKey
      );
      const payload = kb?.data;
      if (Array.isArray(payload)) {
        evidencePack.kb_ids = payload.slice(0, 3).map(
          (d, i) => d.id || d.url || d.path || `doc_${i + 1}`
        );
      } else if (payload) {
        evidencePack.kb_ids = ["kb_text"];
      }
    } catch {
      // best-effort
    }

    // ----- build deterministic proposed actions -----
    const proposed = [];
    proposed.push({
      function: "control_simulator",
      args: { action: "reduce_load", meterId: assetId, value: 0.25 }
    });
    proposed.push({
      function: "create_maintenance_ticket",
      args: {
        assetId,
        issue: summarizeIssue(assetId, stats, spikes),
        priority: computePriority(stats, spikes),
        attachments: (evidencePack.kb_ids || []).slice(0, 4),
        evidence: evidencePack,
      },
    });

    // ---------- APPROVE: execute ----------
    if (actionsAllowed) {
      const actions = Array.isArray(executeActions) && executeActions.length ? executeActions : proposed;
      const executed = [];
      let ticketEvent = null;
      let ctlEvent = null;

      for (const step of actions) {
        const fn = String(step.function || "").trim();
        const args = { ...(step.args || {}) };

        // normalize before execute
        if (fn === "create_maintenance_ticket") {
          if (assetId && args.assetId !== assetId) args.assetId = assetId;
          args.issue = (args.issue && String(args.issue).trim()) || summarizeIssue(assetId, stats, spikes);
          args.priority = args.priority || computePriority(stats, spikes);
          args.attachments = Array.isArray(args.attachments) ? args.attachments : (evidencePack.kb_ids || []).slice(0, 4);
          args.evidence = args.evidence || evidencePack;
        }
        if (fn === "control_simulator") {
          if (assetId && args.meterId !== assetId) args.meterId = assetId;
          if (!args.action) args.action = "reduce_load";
          if (typeof args.value !== "number") args.value = 0.25;
        }

        try {
          const res = await callToolFunction(
            context,
            functionAppUrl,
            fn,
            args,
            passThroughCode,
            passThroughKey
          );
          executed.push({ function: fn, args, ok: res.ok, status: res.status, response: res });
          if (fn === "create_maintenance_ticket") {
            ticketEvent = { created: res.ok, request: args, response: res.data, status: res.status };
          }
          if (fn === "control_simulator" && res.ok) {
            ctlEvent = { request: args, response: res.data, status: res.status };
          }
        } catch (e) {
          executed.push({ function: fn, ok: false, error: e.message });
        }
      }

      // --- NEW: log impact when control succeeded ---
      try {
        if (ctlEvent) {
          // Prefer padId from control args if provided; else leave null or a default if you have one
          const padId = ctlEvent.request?.padId || null;

          // Try to fetch avg inlet power from GetPadBalance when padId is known
          let e_in_kW_avg = 10000; // fallback 10 MW
          if (padId) {
            const qs = new URLSearchParams({ padId, window: "15m" }).toString();
            const bal = await callToolFunction(
              context,
              functionAppUrl,
              "get_pad_balance",
              null,
              null,
              null,
              "GET" // <-- GET
            ).catch(() => null);

            // callToolFunction above builds POST URLs; do a direct GET here if needed:
            if (!bal || !bal.ok) {
              // direct fetch (anonymous)
              const url = `${functionAppUrl}/GetPadBalance?${qs}`;
              const r = await fetch(url);
              if (r.ok) {
                const bd = await r.json();
                const e = Number(bd?.summary?.E_in_kW);
                if (Number.isFinite(e) && e > 0) e_in_kW_avg = e;
              }
            } else {
              const e = Number(bal?.data?.summary?.E_in_kW);
              if (Number.isFinite(e) && e > 0) e_in_kW_avg = e;
            }
          }

          // Build impact payload
          const payload = {
            padId: padId || "pad-3",                  // set your default or map meter → pad
            meterId: ctlEvent.request?.meterId || assetId,
            action: ctlEvent.request?.action || "reduce_load",
            derate_pct: Number(ctlEvent.request?.value || 0.25),
            duration_min: 6,                           // demo window
            e_in_kW_avg,                               // avg inlet power for the pad
            ticketId: ticketEvent?.response?._id || null,
            agentRunId: null,
            context: { assetId, delta_pct: evidencePack?.stats ? undefined : undefined }
          };

          // POST to RecordExecutionImpact (Anonymous)
          const url = `${functionAppUrl}/RecordExecutionImpact`;
          await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          }).catch(() => {});
        }
      } catch (e) {
        log(context, "warn", "Impact logging failed (non-fatal)", { err: e.message });
      }

      const narrative = buildNarrative({ assetId, stats, spikes, ticket: ticketEvent });
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        body: {
          final_plan: narrative,
          evidence: {
            assetId,
            stats,
            spikes,
            kb_ids: evidencePack.kb_ids,
            ticket: ticketEvent || null,
            executed_actions: executed
          },
          history: [],
        },
      };
      return;
    }

    // ---------- ANALYZE: narrative + deterministic Proposed plan ----------
    const narrative = buildNarrative({ assetId, stats, spikes, ticket: null });

    const topSpikeText = spikes[0]
      ? `Spike: ${fmtNum(spikes[0].v, 3)} kWh @ ${spikes[0].ts}.`
      : `No single spike above threshold; behavior deviates from baseline.`;

    const planText =
      `\n\n---\n\n**Proposed plan**\n\n` +
      `1) **Reduce load to 25%** on **${assetId}** for 2–5 minutes to stabilize.\n` +
      `2) **Create a ${computePriority(stats, spikes)} priority ticket** with evidence (KB: ${(evidencePack.kb_ids || []).slice(0,2).join(", ") || "N/A"}).\n` +
      `3) **Monitor** the next 10–15 minutes; if spikes recur, schedule inspection (bearings/impeller; cavitation checks).\n\n` +
      `**Context:** ${topSpikeText} Normal range ≈ ${fmtRange(stats.p10, stats.p90)} kWh; mean ${fmtNum(stats.mean)} kWh.\n\n` +
      `Do you approve?`;

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: {
        final_plan: narrative + planText,
        evidence: { assetId, stats, spikes, kb_ids: evidencePack.kb_ids, proposed_actions: proposed },
        history: [],
      },
    };
  } catch (error) {
    log(context, "error", "Error in AutonomousAgent", { name: error.name, message: error.message });
    context.res = { status: 500, body: `Internal Server Error: ${error.message}` };
  }
};
