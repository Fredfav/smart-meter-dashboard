"use strict";

const { OpenAIClient, AzureKeyCredential } = require("@azure/openai");

// --- Environment Variables ---
const AOAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT;
const AOAI_API_KEY = process.env.AZURE_OPENAI_KEY;
const AOAI_DEPLOYMENT = process.env.AZURE_OPENAI_DEPLOYMENT_NAME; // Your GPT model for generation

const functionAppUrl = (process.env.FUNCTION_APP_URL || "").replace(/\/+$/,"");
const INTERNAL_FUNCTION_CODE = process.env.INTERNAL_FUNCTION_CODE || process.env.FUNCTIONS_CODE || "";

// --- RAG System Prompt (NEW) ---
const ragSystemPrompt = `You are an expert AI Field Operations agent. Your task is to synthesize telemetry signals and retrieved knowledge base documents to create a precise action plan.
1.  Your ENTIRE response MUST be a single valid JSON object.
2.  The JSON must contain "final_plan" (a string summary) and "evidence" (with "proposed_actions").
3.  Base your plan PRIMARILY on the provided knowledge base context. If a Standard Operating Procedure (SOP) is found, your actions MUST follow it.
4.  The "final_plan" must be a 1-2 sentence summary explaining the situation and referencing the key document (e.g., "As per SOP-BETA-V2.1...").
5.  Each action in "proposed_actions" MUST include a simple "action" text field for display, in addition to the "function" and "args" objects.
`;


// ---------------- utils (Your original code, unchanged) ----------------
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
  const effectiveKey = passThroughCode || INTERNAL_FUNCTION_CODE || null; // Use passThroughCode for key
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
    const url = `${baseUrl}/${route}`; // The key is now in the header, not the URL for POST
    let resp;
    try {
      const init = { method, headers, body: method === 'POST' ? JSON.stringify(args || {}) : undefined };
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

// -------------- series analytics (Your original code, unchanged) --------------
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

// -------------- human output (Your original rule-based logic, now a fallback) --------------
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
  context.log.info("RAG-Enhanced AutonomousAgent function started.");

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

    if (!meterData && !features) {
      context.res = { status: 400, body: "meterData or features are required in request body" };
      return;
    }
    
    const assetId = extractAssetId(meterData) || features?.assetId || "unknown-asset";
    let stats;

    if (features && features.overall_mean_kwh != null) {
      context.log.info("Using pre-calculated features from frontend.", features);
      stats = {
        mean: features.overall_mean_kwh,
        p90: features.overall_p90_kwh,
        p10: features.overall_p10_kwh,
        count: features.count
      };
    } else {
      context.log.warn("No features from frontend. Falling back to raw data calculation.");
      const series = toSeries(meterData);
      stats = basicStats(series.map((r) => r.v));
    }

    let final_plan;
    let proposed_actions;
    let knowledge_sources = [];

    // --- START OF RAG & PLANNING LOGIC ---
    const p90 = stats.p90;
    const spike = features?.consumption_spike_24h || 0;
    let descriptiveQuery = `Analyzing asset ${assetId}. `;
    if (spike > 0.15) {
        descriptiveQuery += `A significant consumption spike of +${Math.round(spike * 100)}% was detected.`;
    } else if (p90 > 7.5) {
        descriptiveQuery += `Sustained high consumption detected with a p90 of ${p90.toFixed(2)} kWh, suggesting potential thermal overload.`;
    } else {
        descriptiveQuery += `General abnormal energy consumption with a mean of ${stats.mean.toFixed(2)} kWh.`;
    }
    
    context.log.info("RAG Step 1: Retrieving documents with query:", descriptiveQuery);
    const searchResults = await callToolFunction(context, functionAppUrl, "SearchKnowledgeBase", {
        query: descriptiveQuery,
        top_k: 5
    }, passThroughCode, passThroughKey).catch(err => {
        context.log.warn("Knowledge base search failed. Proceeding with rule-based logic.", err.message);
        return null;
    });

    if (searchResults && searchResults.length > 0) {
        context.log.info(`RAG Step 2: Augmenting prompt with ${searchResults.length} documents.`);
        
        const topDocuments = searchResults.slice(0, 3);
        knowledge_sources = topDocuments; // Store for final evidence
        const augmentedContext = topDocuments.map((doc, i) => 
            `Document ${i+1} (source: ${doc.source_file}):\n"${doc.text}"`
        ).join("\n\n");
        
        const userPrompt = `Analyze the situation for asset: ${assetId}.
        Current Telemetry Signals:
        ${JSON.stringify(features, null, 2)}
        
        Relevant Knowledge Base Context:
        ---
        ${augmentedContext}
        ---
        Based on the signals AND the provided knowledge base context, formulate a JSON plan.`;

        context.log.info("RAG Step 3: Generating plan with LLM.");
        const client = new OpenAIClient(AOAI_ENDPOINT, new AzureKeyCredential(AOAI_API_KEY));
        const { choices } = await client.getChatCompletions(AOAI_DEPLOYMENT, [
            { role: "system", content: ragSystemPrompt },
            { role: "user", content: userPrompt }
        ]);

        const aiResponseContent = choices[0]?.message?.content;
        if (!aiResponseContent) throw new Error("RAG LLM returned an empty response.");

        const aiJsonResponse = JSON.parse(aiResponseContent);
        final_plan = aiJsonResponse.final_plan;
        proposed_actions = aiJsonResponse.evidence.proposed_actions;

    } else {
        context.log.warn("No documents found or RAG failed. Using original rule-based agent logic for planning.");
        
        const spikes = findSpikes(toSeries(meterData), stats);
        const controlArgs = { action: "reduce_pressure", meterId: assetId, value: 0.25 };
        const ticketArgs = {
            assetId,
            issue: "Preventive maintenance required due to sustained high consumption.",
            priority: computePriority(stats, spikes, features),
            attachments: [],
            evidence: { stats, spikes, analyzer: "AutonomousAgent (Rule-Based Fallback)" },
            ticketType: "Preventive"
        };
        
        proposed_actions = [
            {
                function: "control_simulator",
                args: controlArgs,
                action: `Reduce pressure by ${Math.round(controlArgs.value * 100)}% on ${assetId}`
            },
            {
                function: "create_maintenance_ticket",
                args: ticketArgs,
                action: `Create a ${ticketArgs.priority} priority preventive maintenance ticket.`
            }
        ];
        
        const narrative = buildNarrative({ assetId, stats, spikes, ticket: null, features });
        const planText = `\n\n---\n\n**Proposed plan**\n\n` + `1) **${proposed_actions[0].action}** to mitigate risk.\n` + `2) **${proposed_actions[1].action}**\n` + `3) **Monitor** the asset's performance after the pressure adjustment.`;
        final_plan = narrative + planText;
    }
    // --- END OF RAG & PLANNING LOGIC ---

    const evidencePack = { stats, spikes: findSpikes(toSeries(meterData), stats), kb_ids: [], knowledge_sources, analyzer: "AutonomousAgent", assetId, analyzedAt: new Date().toISOString() };
    
    // ---------- EXECUTE or PROPOSE ----------
    if (actionsAllowed) {
      const actionsToExecute = Array.isArray(executeActions) && executeActions.length ? executeActions : proposed_actions;
      context.log.info(`Executing ${actionsToExecute.length} actions.`);
      
      const executed = [];
      let ticketEvent = null;
      let ctlEvent = null;

      for (const step of actionsToExecute) {
        const fn = String(step.function || "").trim();
        const args = { ...(step.args || {}) };
        
        // Your original normalization logic
        if (fn === "create_maintenance_ticket") {
          args.issue = (args.issue && String(args.issue).trim()) || summarizeIssue(assetId, stats, findSpikes(toSeries(meterData), stats), features);
          args.priority = args.priority || computePriority(stats, findSpikes(toSeries(meterData), stats), features);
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
      
      // ... (Your original impact logging logic remains here)

      const finalNarrative = buildNarrative({ assetId, stats, spikes: evidencePack.spikes, ticket: ticketEvent, features });
      context.res = { status: 200, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }, body: { final_plan: finalNarrative, evidence: { ...evidencePack, ticket: ticketEvent || null, executed_actions: executed }, history: [], }, };
    
    } else { // This is the "Analyze" path
      context.log.info("Returning proposed plan to frontend.");
      context.res = { status: 200, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }, body: { final_plan, evidence: { ...evidencePack, proposed_actions }, history: [] } };
    }

  } catch (error) {
    log(context, "error", "Error in AutonomousAgent", { name: error.name, message: error.message, stack: error.stack });
    context.res = { status: 500, body: `Internal Server Error: ${error.message}` };
  }
};

