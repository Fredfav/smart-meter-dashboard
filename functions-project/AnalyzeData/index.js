// AnalyzeData — Agentic version (AOAI mandatory, English, no location)
// Azure Functions v4 (Node 18+)

const endpoint = process.env.AZURE_OPENAI_ENDPOINT; // e.g. https://your-resource.openai.azure.com/
const apiKey = process.env.AZURE_OPENAI_KEY;
const deploymentId = process.env.AZURE_OPENAI_DEPLOYMENT_NAME; // your chat model (e.g., gpt-4o-mini)
const API_VERSION = process.env.AZURE_OPENAI_API_VERSION || "2024-02-15-preview";

module.exports = async function (context, req) {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    context.res = {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
      body: '',
    };
    return;
  }

  const meterData = req.body;
  if (!Array.isArray(meterData) || meterData.length === 0) {
    context.res = { status: 400, body: 'Meter data is required (array).' };
    return;
  }

  // ---------- helpers ----------
  const toDate = (r) => {
    const v = r.ts || r.timestamp || r.time || r.date;
    const d = v ? new Date(v) : null;
    return isNaN(d?.getTime()) ? null : d;
  };
  const getId = (r) => r.meterId || r.meter_id || r.assetId || r.asset?.id || r.id || 'unknown';
  const getVal = (r) => {
    const v = r.kwh ?? r.kw ?? r.value ?? r.reading ?? r.val;
    return typeof v === 'number' ? v : Number(v) || 0;
  };
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const median = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const mapRiskLevel = (score) =>
    score >= 0.9 ? 'Critical' : score >= 0.7 ? 'High' : score >= 0.4 ? 'Medium' : 'Low';
  const hhmm = (d) =>
    `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

  // group by meter
  const byMeter = new Map();
  for (const r of meterData) {
    const ts = toDate(r);
    if (!ts) continue;
    const id = getId(r);
    const v = getVal(r);
    if (!byMeter.has(id)) byMeter.set(id, []);
    byMeter.get(id).push({ ts, v, raw: r });
  }
  if (byMeter.size === 0) {
    context.res = { status: 400, body: 'No parsable timestamps in payload.' };
    return;
  }

  // ---------- feature calc ----------
  const analyses = [];
  for (const [meterId, rows] of byMeter.entries()) {
    rows.sort((a, b) => a.ts - b.ts);
    const endTs = rows[rows.length - 1].ts;
    const start24 = new Date(endTs.getTime() - 24 * 3600 * 1000);
    const start48 = new Date(endTs.getTime() - 48 * 3600 * 1000);

    const last24 = rows.filter((r) => r.ts >= start24 && r.ts <= endTs);
    const prev24 = rows.filter((r) => r.ts >= start48 && r.ts < start24);

    const last24Vals = last24.map((r) => r.v);
    const prev24Vals = prev24.map((r) => r.v);
    const allVals = rows.map((r) => r.v);

    const avgLast24 = avg(last24Vals);
    const baseline = prev24Vals.length >= 8 ? avg(prev24Vals) : median(allVals);
    const spike24 = baseline > 0 ? (avgLast24 - baseline) / baseline : 0; // e.g. 0.15 => +15%/24h

    // evening 19–21 persistency
    const byDay = new Map();
    for (const r of rows) {
      const d = r.ts;
      const key = d.toISOString().slice(0, 10);
      if (!byDay.has(key)) byDay.set(key, { all: [], evening: [] });
      byDay.get(key).all.push(r.v);
      const h = d.getHours();
      if (h >= 19 && h <= 21) byDay.get(key).evening.push(r.v);
    }
    let days = 0,
      strongEveningDays = 0;
    for (const [, o] of byDay.entries()) {
      if (o.all.length < 6) continue;
      days++;
      const mAll = avg(o.all);
      const mEve = avg(o.evening);
      if (o.evening.length >= 2 && mEve > mAll * 1.1) strongEveningDays++;
    }
    const eveningPersistency = days ? strongEveningDays / days : 0;

    // thermal proxy (oil_temp if present)
    let thermalIdx = 0;
    const oilTemps = rows
      .map((r) => {
        const t = r.raw.oil_temp ?? r.raw.transformer_temp ?? null;
        return typeof t === 'number' ? t : Number(t) || null;
      })
      .filter((x) => x !== null);
    if (oilTemps.length) {
      const maxT = Math.max(...oilTemps);
      thermalIdx = clamp01((maxT - 60) / 40); // 60°C → 0 ; 100°C → 1
    } else {
      thermalIdx = clamp01(spike24 * 0.6);
    }

    const maintGap =
      rows.findLast((r) => r.raw.maintenance_gap_days != null)?.raw.maintenance_gap_days ?? 180;

    // failure probability (simple weights)
    const failure_proba = clamp01(
      0.5 * clamp01(spike24) + 0.3 * clamp01(eveningPersistency) + 0.2 * clamp01(thermalIdx)
    );
    const riskScore = Number(failure_proba.toFixed(3));
    const riskLevel = mapRiskLevel(riskScore);

    // top factors (by contribution)
    const factors = [
      { name: '24h_consumption_spike', value: Number(spike24.toFixed(3)) },
      { name: 'evening_peak_persistency', value: Number(eveningPersistency.toFixed(3)) },
      { name: 'thermal_load_index', value: Number(thermalIdx.toFixed(3)) },
      { name: 'maintenance_gap_days', value: maintGap },
    ];
    const contributions = [
      { name: '24h_consumption_spike', score: 0.5 * clamp01(spike24) },
      { name: 'evening_peak_persistency', score: 0.3 * clamp01(eveningPersistency) },
      { name: 'thermal_load_index', score: 0.2 * clamp01(thermalIdx) },
    ].sort((a, b) => b.score - a.score);

    // best 2h slot in last 24h
    let peakSlot = null;
    if (last24.length >= 2) {
      const hourly = new Map();
      for (const r of last24) {
        const k = r.ts.toISOString().slice(0, 13);
        hourly.set(k, (hourly.get(k) || 0) + r.v);
      }
      const keys = [...hourly.keys()].sort();
      let best = { sum2h: -1, start: null };
      for (let i = 0; i < keys.length; i++) {
        const k1 = keys[i];
        const d1 = new Date(k1 + ':00:00.000Z');
        const k2 = keys[i + 1];
        const sum2h = (hourly.get(k1) || 0) + (k2 ? hourly.get(k2) || 0 : 0);
        if (sum2h > best.sum2h) best = { sum2h, start: d1 };
      }
      if (best.start) {
        const end = new Date(best.start.getTime() + 2 * 3600 * 1000);
        peakSlot = `${hhmm(best.start)}–${hhmm(end)}`;
      }
    }

    analyses.push({
      asset: {
        type: 'transformer',
        id: meterId,
        padId: rows[0]?.raw?.padId || rows[0]?.raw?.pad_id || null,
      },
      features: {
        failure_proba: riskScore,
        consumption_spike_24h: Number(spike24.toFixed(3)),
        evening_peak_persistency: Number(eveningPersistency.toFixed(3)),
        thermal_load_index: Number(thermalIdx.toFixed(3)),
        maintenance_gap_days: maintGap,
        peak_slot: peakSlot,
      },
      risk: {
        score: riskScore,
        level: riskLevel,
        top_factors: contributions.slice(0, 3).map((c) => ({
          name: c.name,
          value: factors.find((f) => f.name === c.name)?.value,
        })),
      },
      time_window: { start: start24.toISOString(), end: endTs.toISOString() },
      issue: `PM alert: ${riskLevel} risk`,
      priority: riskLevel,
    });
  }

  // pick most anomalous for convenience
  analyses.sort((a, b) => b.risk.score - a.risk.score);
  const most = analyses[0];

  // ---------- AOAI mandatory (English, strict JSON schema) ----------
  const schema = {
    type: "object",
    properties: {
      summary: {
        type: "string",
        description:
          "English, one sentence. Include probability %, root cause, +delta%/24h, and peak time slot if known.",
      },
      evidence: {
        type: "array",
        items: { type: "string" },
        maxItems: 3,
        description: "Up to 3 proofs. Always include units/time when applicable.",
      },
      scope: {
        type: "object",
        properties: {
          feeders: { type: "array", items: { type: "string" } },
          region: { type: "string" },
        },
        required: [], // do not force region; can be omitted
        additionalProperties: false
      },
      recommended_actions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action: { type: "string" },   // e.g., "load_shedding", "thermal_inspection"
            target: { type: "string" },
            eta_hours: { type: "number" },
            sla_hours: { type: "number" },
          },
          required: ["action"],
          additionalProperties: false
        },
        maxItems: 2,
      },
      confidence: { type: "number" } // 0..1
    },
    required: ["summary", "evidence", "recommended_actions", "confidence"],
    additionalProperties: false
  };

  const systemMsg = [
    "You are an energy operations explanation agent.",
    "Rules: 1 sentence maximum for the summary; up to 3 evidence items; up to 2 recommended actions.",
    "Always respond in clear, concise English with units and time slots when applicable.",
    "Recommended actions expected: load_shedding (target feeders), thermal_inspection (SLA in hours)."
  ].join(' ');

  const userMsg = {
    role: "user",
    content: JSON.stringify({
      asset: most?.asset,
      risk: most?.risk,
      features: most?.features,
      time_window: most?.time_window,
      guidelines: {
        language: "en",
        peak_slot_hint: most?.features?.peak_slot || null,
        max_evidence: 3,
        max_actions: 2
      }
    })
  };

  async function callAOAI(messages, jsonSchema) {
    if (!endpoint || !apiKey || !deploymentId) {
      throw new Error("Missing Azure OpenAI configuration (endpoint/key/deployment).");
    }
    const url = `${endpoint}openai/deployments/${deploymentId}/chat/completions?api-version=${API_VERSION}`;
    const body = {
      messages: [{ role: "system", content: systemMsg }, messages],
      response_format: { type: "json_schema", json_schema: { name: "ticket_explanation", schema: jsonSchema } },
      temperature: 0.2
    };
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
      body: JSON.stringify(body)
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new Error(`AOAI error ${resp.status}: ${t.slice(0, 300)}`);
    }
    const data = await resp.json();
    const raw = data.choices?.[0]?.message?.content;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  }

  let explanation = null;
  try {
    explanation = await callAOAI(userMsg, schema);
  } catch (err) {
    context.log.error("AOAI step failed, using minimal English fallback:", err.message);
    // Minimal fallback so the pipeline never stalls (English, no location)
    const pct = Math.round((most?.risk?.score || 0) * 100);
    const delta = Math.round((most?.features?.consumption_spike_24h || 0) * 100);
    explanation = {
      summary: `${pct}% probability of transformer overload caused by +${delta}% consumption over 24h${most?.features?.peak_slot ? ` (peak ${most.features.peak_slot})` : ""}.`,
      evidence: [
        most?.features?.peak_slot ? `Sustained evening increase ${most.features.peak_slot} over the last 24h` : "Sustained 24h increase vs baseline",
        `Thermal load index ≈ ${most?.features?.thermal_load_index ?? 0}`,
        `No preventive maintenance for ${most?.features?.maintenance_gap_days ?? 180} days`
      ].slice(0, 3),
      scope: { feeders: ["F-12","F-14","F-21"] }, // generic demo suggestion; region omitted
      recommended_actions: [
        { action: "load_shedding", target: "F-12,F-14,F-21", eta_hours: 2 },
        { action: "thermal_inspection", sla_hours: 48 }
      ],
      confidence: most?.risk?.score ?? 0.7
    };
  }

  if (most) {
    most.explanation = explanation;
    most.recommended_actions = explanation.recommended_actions;
  }

  context.res = {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    },
    body: {
      most_anomalous_asset: most?.asset?.id || null,
      analyses,
      // ready-to-store payload for CreateMaintenanceTicket
      ticket_payload: most && {
        ticket_id: undefined, // allow CreateMaintenanceTicket to generate if you prefer
        asset: most.asset,
        issue: most.issue,
        priority: most.priority,
        risk: most.risk,
        explanation: most.explanation,
        recommended_actions: most.recommended_actions,
        time_window: most.time_window
      }
    }
  };
};
