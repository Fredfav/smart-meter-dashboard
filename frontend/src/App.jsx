import React, { useState, useEffect } from "react";
import { Line } from "react-chartjs-2";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  TimeScale,
} from "chart.js";
import "chartjs-adapter-luxon";

import AlertBellInline from "./pm-alert/AlertBellInline";
import PmAlertPanel from "./pm-alert/PmAlertPanel";
import { usePmAlertFeed } from "./pm-alert/usePmAlertFeed";
import ErrorBoundary from "./pm-alert/ErrorBoundary";

import { API_BASE, getJson } from './api'

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  TimeScale
);

// === API Endpoints ===
const DATA_API_URL = "/api/GetMeterData";
const METER_LIST_API_URL = "/api/GetMeterList";
const AGENT_API_URL = "/api/AutonomousAgent";
const TICKETS_API_URL = "/api/GetMaintenanceTickets";
const PAD_BALANCE_API_URL = "/api/GetPadBalance"; // NEW

// === Fabric workspace link ===
const FABRIC_WORKSPACE_ID = "50f175c0-98c3-4f45-bc51-09f28b39ea04";
const FABRIC_REPORT_ID="bcb889d8-0e5b-4f1d-acb6-e3927aa8642b";
const openFabric = () =>
  window.open(
    `https://app.fabric.microsoft.com/groups/${FABRIC_WORKSPACE_ID}/reports/${FABRIC_REPORT_ID}/ReportSection`,
    "_blank",
    "noopener,noreferrer"
  );
// Deep link to Fabric report filtered by padId (and optional alertId)
const buildFabricLinkForPad = (padId, alertId) => {
  const base = `https://app.fabric.microsoft.com/groups/${FABRIC_WORKSPACE_ID}/reports/${FABRIC_REPORT_ID}/ReportSection`;
  const filters = [];
  if (padId)   filters.push(`alerts/padId eq '${padId}'`);
  if (alertId) filters.push(`alerts/id eq '${alertId}'`);
  return filters.length ? `${base}?filter=${encodeURIComponent(filters.join(" and "))}` : base;
};

// === Visual ===
const CHART_COLORS = ["#2563eb", "#db2777", "#f97316", "#16a34a", "#7c3aed", "#ca8a04"];

const styles = {
  container: {
    fontFamily:
      "Inter, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif",
    padding: "2rem",
    maxWidth: "1600px",
    margin: "auto",
    backgroundColor: "#f9f9f9",
  },
  header: { marginBottom: "1.25rem", borderBottom: "1px solid #ddd", paddingBottom: "1rem" },
  title: { fontSize: "2.25rem", fontWeight: 700 },
  controlsCard: {
    backgroundColor: "white",
    padding: "1.5rem",
    borderRadius: "0.75rem",
    border: "1px solid #e2e8f0",
    boxShadow: "0 1px 3px 0 rgba(0, 0, 0, 0.05)",
    marginBottom: "1.25rem",
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "1.5rem",
    alignItems: "center",
  },
  mainContentGrid: {
    display: "grid",
    gridTemplateColumns: "2fr 1fr",
    gap: "1.5rem",
    alignItems: "start",
  },
  chartCard: {
    border: "1px solid #ddd",
    borderRadius: "8px",
    padding: "1.5rem",
    backgroundColor: "white",
    boxShadow: "0 4px 6px rgba(0, 0, 0, 0.05)",
  },
  aiCard: {
    border: "1px solid #1e40af",
    borderRadius: "8px",
    padding: "1.5rem",
    backgroundColor: "#eff6ff",
  },
  aiTitle: { fontSize: "1.25rem", fontWeight: "bold", color: "#1d4ed8", marginBottom: "1rem" },
  chartContainer: { position: "relative", height: "50vh" },
  ticketsCard: {
    gridColumn: "1 / -1",
    border: "1px solid #ddd",
    borderRadius: "8px",
    padding: "1.5rem",
    backgroundColor: "white",
    boxShadow: "0 4px 6px rgba(0, 0, 0, 0.05)",
    marginTop: "1.5rem",
  },
  ticketsTitle: { fontSize: "1.25rem", fontWeight: "bold", marginBottom: "1rem" },
  ticketItem: { borderBottom: "1px solid #eee", padding: "0.75rem 0" },
  label: { display: "block", fontSize: "1.125rem", fontWeight: 600, marginBottom: "0.5rem" },
  select: {
    width: "100%",
    padding: "0.75rem",
    border: "1px solid #cbd5e1",
    borderRadius: "0.5rem",
    boxSizing: "border-box",
    backgroundColor: "white",
  },
  radioGroup: { display: "flex", gap: "1rem", marginTop: "0.5rem", alignItems: "center" },
  radioLabel: { marginLeft: "0.5rem", cursor: "pointer", textTransform: "capitalize" },
};

// ===== Small UI helpers =====
const tag = (text, bg, fg) => ({
  display: "inline-block",
  padding: "2px 8px",
  borderRadius: 999,
  fontSize: 12,
  fontWeight: 700,
  marginRight: 8,
  background: bg,
  color: fg,
});
const priorityStyle = (p) => {
  const s = String(p || "").toLowerCase();
  if (s === "critical") return tag(p, "#fee2e2", "#991b1b");
  if (s === "high") return tag(p, "#ffedd5", "#9a3412");
  if (s === "medium") return tag(p, "#fef3c7", "#a16207");
  if (s === "low") return tag(p, "#d1fae5", "#065f46");
  return tag(p || "Info", "#e2e8f0", "#334155");
};
const statusStyle = (st) => {
  const s = String(st || "").toLowerCase();
  if (s === "open") return tag(st, "#dbeafe", "#1e40af");
  if (s === "in progress") return tag(st, "#ede9fe", "#5b21b6");
  if (s === "closed") return tag(st, "#dcfce7", "#166534");
  return tag(st || "—", "#e2e8f0", "#334155");
};
const chip = (text) => ({
  display: "inline-block",
  padding: "2px 8px",
  borderRadius: 999,
  fontSize: 12,
  fontWeight: 600,
  border: "1px solid #cbd5e1",
  background: "#f1f5f9",
  marginRight: 6,
  marginTop: 4,
  color: "#0f172a",
  textDecoration: "none",
});

// --- meter → pad hint map (frontend-only; replace with backend later if you want)
const METER_TO_PAD = {
  "meter-pump-alpha":  "pad-3",
  "meter-comp-beta":   "pad-3",
  "meter-pipe-epsilon":"pad-2",
  "meter-well-gamma":  "pad-1",
  "meter-valve-delta": "pad-2",
};

// ===== New: Story Beat strip (always-on context) =====
function StoryBeatStrip({ fleetSummary, lastAction }) {
  const box = {
    display: "flex",
    alignItems: "center",
    gap: 12,
    background: "#ffffff",
    border: "1px solid #e2e8f0",
    padding: "8px 12px",
    borderRadius: 8,
    boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
    fontSize: 13,
    color: "#0f172a",
  };
  return (
    <div style={box} title="Fleet status / last action">
      <span>Now:</span>
      <span style={chip("x")}>{fleetSummary}</span>
      {lastAction && (
        <span style={{ opacity: 0.9 }}>
          Last action: <b>{lastAction.text}</b> · {lastAction.when}
        </span>
      )}
    </div>
  );
}

// ===== New: Pad Balance mini + drawer =====
const balanceColors = {
  OK: { bg: "#ecfdf5", fg: "#065f46", bd: "#86efac" },
  WATCH: { bg: "#fffbeb", fg: "#92400e", bd: "#fcd34d" },
  IMBALANCE: { bg: "#fee2e2", fg: "#991b1b", bd: "#fca5a5" },
};
function PadBalanceMini({ padId, deltaPct, status, onOpen }) {
  const st = balanceColors[status || "OK"];
  const card = {
    background: st.bg, color: st.fg, border: `1px solid ${st.bd}`,
    padding: "6px 10px", borderRadius: 8, fontSize: 13, display: "flex", alignItems: "center", gap: 8
  };
  const icon = status === "OK" ? "✅" : status === "WATCH" ? "⚠️" : "🟥";
  return (
    <button onClick={onOpen} style={{ ...card, cursor: "pointer" }}>
      <span>{icon}</span>
      <span><b>Pad-{padId}</b> balance: <b>{status}</b> (Δ {Number(deltaPct ?? 0).toFixed(1)}%)</span>
    </button>
  );
}

const fmtPower = (v) => {
  if (v == null) return "—";
  const x = Number(v);
  if (!Number.isFinite(x)) return "—";
  if (x >= 1000) return `${(x/1000).toFixed(1)} MW`;
  return `${x.toFixed(0)} kW`;
};

function windowHours(win) {
  if (!win) return null;
  if (typeof win === "string") {
    const m = win.match(/^(\d+)\s*m/i); if (m) return (+m[1]) / 60;
    const h = win.match(/^(\d+)\s*h/i); if (h) return (+h[1]);
  }
  if (typeof win === "number") return win / 3600; // seconds → hours
  return null;
}
function kwFromKWh(kwh, hours) {
  const H = Number(hours || 0);
  const E = Number(kwh || 0);
  return H > 0 ? E / H : null;
}
function sanitizePadSummary(srcSummary, winLike) {
  const hours =
    windowHours(winLike) ??
    windowHours(srcSummary?.window) ??
    (typeof srcSummary?.window_seconds === "number"
      ? srcSummary.window_seconds / 3600
      : null);

  // Energy terms (prefer provided energy for conservation math)
  let inKWh    = Number(srcSummary.E_in_kWh    ?? 0);
  let allocKWh = Number(srcSummary.E_lifted_kWh ?? 0);
  let heatKWh  = Number(srcSummary.E_loss_heat_kWh  ?? 0);
  let ventsKWh = Number(srcSummary.E_loss_vents_kWh ?? 0);

  // Enforce energy conservation on the summary
  const losses = heatKWh + ventsKWh;
  if (allocKWh + losses > inKWh && inKWh > 0) {
    const availForLoss = Math.max(0, inKWh - allocKWh);
    if (losses > 0) {
      const s = availForLoss / losses;
      heatKWh  *= s;
      ventsKWh *= s;
    } else {
      allocKWh = Math.min(allocKWh, inKWh);
    }
  }

  // Derive kW from energy window when needed
  const inKWRaw    = srcSummary.E_in_kW;
  const allocKWRaw = srcSummary.E_lifted_kW;

  let inKW    = inKWRaw    ?? (hours ? kwFromKWh(inKWh, hours)    : null);
  let allocKW = allocKWRaw ?? (hours ? kwFromKWh(allocKWh, hours) : null);

  // UI clamp: Allocated power cannot exceed Inlet power
  if (inKW != null && allocKW != null && allocKW > inKW) {
    allocKW = inKW;
  }

  // Recompute delta from energy if we can
  const deltaPct = inKWh > 0 ? Math.abs(inKWh - allocKWh) / inKWh * 100 : (srcSummary.delta_pct ?? 0);

  return {
    ...srcSummary,
    E_in_kWh: inKWh,
    E_lifted_kWh: allocKWh,
    E_loss_heat_kWh: heatKWh,
    E_loss_vents_kWh: ventsKWh,
    E_in_kW: inKW,
    E_lifted_kW: allocKW,
    delta_pct: deltaPct
  };
}
function sanitizePadBucket(b, winLike) {
  const hours =
    windowHours(b?.window) ??
    (typeof b?.bucket_seconds === "number" ? b.bucket_seconds / 3600 : null) ??
    windowHours(winLike);

  // Prefer kWh → derive kW; else trust provided kW
  const inKWh    = b.E_in_kWh;
  const allocKWh = b.E_alloc_kWh ?? b.E_lifted_kWh;

  let inKW    = b.E_in_kW;
  let allocKW = b.E_alloc_kW ?? b.allocated_kW ?? b.alloc_kW;

  if ((inKW == null || allocKW == null) && hours) {
    if (inKW == null && inKWh != null) inKW = kwFromKWh(inKWh, hours);
    if (allocKW == null && allocKWh != null) allocKW = kwFromKWh(allocKWh, hours);
  }

  // Clamp allocated ≤ inlet at display time
  if (inKW != null && allocKW != null && allocKW > inKW) allocKW = inKW;

  // Delta from energy if available
  const deltaPct =
    inKWh > 0 && allocKWh != null
      ? Math.abs(inKWh - allocKWh) / inKWh * 100
      : (b.delta_pct ?? null);

  return {
    ts: b.ts || b.timestamp,
    E_in_kW: inKW ?? null,
    E_alloc_kW: allocKW ?? null,
    delta_pct: deltaPct
  };
}

function PadBalanceDrawer({ open, onClose, model }) {
  if (!open) return null;
  const s = model?.summary || {};
  return (
    <div style={{
      position:"fixed", top:0, right:0, width: 420, height:"100vh",
      background:"white", borderLeft:"1px solid #e5e7eb", boxShadow:"-8px 0 16px rgba(0,0,0,0.05)",
      padding:16, zIndex:3000
    }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:10 }}>
        <h3 style={{ margin:0 }}>{String(model?.padId || "").toUpperCase()} · Energy Reconciliation</h3>
        <button onClick={onClose} style={{ border:"1px solid #cbd5e1", background:"white", borderRadius:6, padding:"4px 8px" }}>✕</button>
      </div>
      <p style={{ marginTop:0, color:"#334155" }}>
        Window: {model?.window || "5m"} · Δ = <b>{Number(model?.delta_pct ?? 0).toFixed(1)}%</b> · Status: <b>{model?.status}</b>
      </p>
      <ul style={{ lineHeight:1.6, color:"#0f172a" }}>
        <li>Inlet power (avg): <b>{fmtPower(s.E_in_kW)}</b></li>
        <li>Allocated (avg): <b>{fmtPower(s.E_lifted_kW)}</b></li>
        <li>Losses (avg): heat <b>{fmtPower(s.E_loss_heat_kW)}</b>, vents <b>{fmtPower(s.E_loss_vents_kW)}</b></li>
        <li>Residual (Δ): <b>{fmtPower(s.E_residual_kW)}</b></li>
        <p style={{ fontSize:12, color:"#64748b" }}>Δ = |Inlet − Allocated| / Inlet (computed on energy; kW shown are window averages)</p>
      </ul>
      <p style={{ fontSize:12, color:"#64748b" }}>Δ = |Inlet − Allocated| / Inlet</p>
      {/* Stacked bar (energy over window) */}
      <div style={{ marginTop:12 }}>
        <div style={{ fontSize:12, color:"#64748b", marginBottom:4 }}>Energy In vs Allocations (window)</div>
        {(() => {
          const s = model?.summary || {};
          const inKWh = (s.E_in_kWh ?? 0);
          const heat = (s.E_loss_heat_kWh ?? 0), vents = (s.E_loss_vents_kWh ?? 0), recy = (s.E_recycle_kWh ?? 0);
          const alloc = (s.E_lifted_kWh ?? 0);
          const sumOfAllocations = alloc + recy + heat + vents;
          const total = Math.max(inKWh, sumOfAllocations, 1e-6);
          const w = (x) => `${Math.max(1, Math.round((x/total)*100))}%`;
          return (
            <div style={{ border:"1px solid #e5e7eb", borderRadius:6, overflow:"hidden", height:16, display:"flex" }}>
              <div title={`Allocated ${alloc.toFixed(1)} kWh`} style={{ width:w(alloc), background:"#10b981" }} />
              <div title={`Recycle ${recy.toFixed(1)} kWh`}   style={{ width:w(recy),  background:"#06b6d4" }} />
              <div title={`Heat ${heat.toFixed(1)} kWh`}      style={{ width:w(heat),  background:"#f59e0b" }} />
              <div title={`Vents ${vents.toFixed(1)} kWh`}    style={{ width:w(vents), background:"#ef4444" }} />
            </div>
          );
        })()}
        <div style={{ fontSize:11, color:"#64748b", marginTop:4 }}>
          <span style={{ color:"#10b981" }}>■ Allocated</span>&nbsp;
          <span style={{ color:"#06b6d4" }}>■ Recycle</span>&nbsp;
          <span style={{ color:"#f59e0b" }}>■ Heat</span>&nbsp;
          <span style={{ color:"#ef4444" }}>■ Vents</span>
        </div>
      </div>

      {/* Last 10 buckets */}
      {Array.isArray(model?.series) && model.series.length > 0 && (
        <div style={{ marginTop:14 }}>
          <div style={{ fontSize:12, color:"#64748b", marginBottom:4 }}>Last {Math.min(10, model.series.length)} buckets</div>
          <table style={{ width:"100%", borderCollapse:"collapse", fontSize:12 }}>
            <thead>
              <tr style={{ textAlign:"left", color:"#334155" }}>
                <th style={{ borderBottom:"1px solid #e5e7eb", padding:"4px 0" }}>Time (UTC)</th>
                <th style={{ borderBottom:"1px solid #e5e7eb", padding:"4px 0" }}>Inlet (kW)</th>
                <th style={{ borderBottom:"1px solid #e5e7eb", padding:"4px 0" }}>Allocated (kW)</th>
                <th style={{ borderBottom:"1px solid #e5e7eb", padding:"4px 0" }}>Δ%</th>
              </tr>
            </thead>
            <tbody>
              {model.series.slice(-10).map((r,i)=>(
                <tr key={i}>
                  <td style={{ borderBottom:"1px solid #f1f5f9", padding:"4px 0" }}>{new Date(r.ts).toISOString().slice(11,19)}Z</td>
                  <td style={{ borderBottom:"1px solid #f1f5f9", padding:"4px 0" }}>{Math.round(r.E_in_kW)}</td>
                  <td style={{ borderBottom:"1px solid #f1f5f9", padding:"4px 0" }}>{Math.round(r.E_alloc_kW)}</td>
                  <td style={{ borderBottom:"1px solid #f1f5f9", padding:"4px 0" }}>{Number(r.delta_pct).toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p><a href="#" onClick={(e)=>{e.preventDefault(); window.open("https://app.fabric.microsoft.com/","_blank");}}>Open Fabric / Power BI report →</a></p>
      {/* You can add a tiny stacked bar or timeline here later */}
    </div>
  );
}

function PadChip({ bal, onClick }) {
  const st = bal?.status || "OK";
  const d  = typeof bal?.delta_pct === "number" ? `${bal.delta_pct.toFixed(1)}%` : "…";
  const icon = st === "OK" ? "🟢" : st === "WATCH" ? "🟠" : "🔴";
  return (
    <button onClick={onClick}
      title={`Δ = |Inlet − Allocated| / Inlet · ${st}`}
      style={{ padding:"6px 10px", borderRadius:999, border:"1px solid #cbd5e1",
               background:"#fff", cursor:"pointer", fontSize:13, marginRight:8 }}>
      {icon} {String(bal?.padId || "").toUpperCase()} {st} (Δ {d})
    </button>
  );
}

// ===== Plan icons =====
const StepIcon = ({ t }) => (
  <span style={{ display: "inline-block", width: 20, textAlign: "center", marginRight: 8 }}>
    {t === "control" ? "⚙️" : t === "ticket" ? "📝" : "🔍"}
  </span>
);

// ===== Action Plan (two cards) =====
function PlanCards({ actions, assetId }) {
  let control = null, ticket = null;
  if (Array.isArray(actions)) {
    for (const a of actions) {
      const fn = String(a.function || "").trim();
      if (!control && fn === "control_simulator") control = a;
      if (!ticket && fn === "create_maintenance_ticket") ticket = a;
    }
  }
  if (!control) control = { function: "control_simulator", args: { action: "reduce_load", meterId: assetId, value: 0.25 } };
  if (!ticket)  ticket  = { function: "create_maintenance_ticket", args: { assetId, issue: "Create ticket with numeric evidence.", priority: "High", attachments: [] } };

  const pct = typeof control.args?.value === "number" ? Math.round(control.args.value * 100) : 25;
  const ctlMeter = control.args?.meterId || assetId || "asset";
  const tPr  = ticket.args?.priority || "High";
  const tAtt = (Array.isArray(ticket.args?.attachments) ? ticket.args.attachments : []).slice(0, 2);

  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 10 }}>
      <div style={{ background:"#e0f2fe", border:"1px solid #7dd3fc", borderRadius:10, padding:12 }}>
        <div style={{ fontWeight:900, marginBottom:4, color:"#0c4a6e" }}>Reduce Load</div>
        <div style={{ color:"#0c4a6e" }}>
          Set <b>{ctlMeter}</b> to <b>{pct}%</b> for 2–5 minutes to stabilize.
        </div>
      </div>
      <div style={{ background:"#ecfdf5", border:"1px solid #86efac", borderRadius:10, padding:12 }}>
        <div style={{ fontWeight:900, marginBottom:4, color:"#064e3b" }}>Create Ticket</div>
        <div style={{ color:"#064e3b" }}>
          <b>{tPr}</b> priority with numeric evidence{tAtt.length ? <> (KB: {tAtt.join(", ")}).</> : "."}
        </div>
      </div>
    </div>
  );
}

function ActionPlan({ narrative, proposedActions }) {
  const extractPlanText = (fp) => {
    if (!fp) return null;
    const idx = fp.toLowerCase().indexOf("**proposed plan**");
    if (idx === -1) return null;
    return fp.slice(idx + "**proposed plan**".length).trim();
  };
  const planText = extractPlanText(narrative);

  const itemsFromActions = Array.isArray(proposedActions)
    ? proposedActions.map((step) => {
        const fn = String(step.function || "").trim();
        const args = step.args || {};
        if (fn === "control_simulator") {
          const a = String(args.action || "reduce_load");
          if (a === "reduce_load") {
            const pct = typeof args.value === "number" ? Math.round(args.value * 100) : 25;
            return { icon: "control", text: `Reduce load to **${pct}%** on **${args.meterId || "asset"}** for 2–5 minutes to stabilize.` };
          }
          if (a === "inject_fault") {
            const typ = args?.params?.type || "spike";
            return { icon: "control", text: `Inject **${typ}** fault on **${args.meterId || "asset"}** for demonstration (temporary).` };
          }
          if (a === "inject_gap") {
            const kind = args?.params?.kind || "short";
            return { icon: "control", text: `Simulate a **${kind}** telemetry gap on **${args.meterId || "asset"}**.` };
          }
          return { icon: "control", text: `Send **${a}** to **${args.meterId || "asset"}**.` };
        } else if (fn === "create_maintenance_ticket") {
          const pr = args.priority || "High";
          const kb = (Array.isArray(args.attachments) ? args.attachments : []).slice(0, 2);
          return { icon: "ticket", text: `Create a **${pr}** priority ticket for **${args.assetId || "asset"}** with numeric evidence${kb.length ? ` (KB: ${kb.join(", ")})` : ""}.` };
        }
        return { icon: "note", text: `Call **${fn}** with args.` };
      })
    : [];

  const linesFromText =
    (!itemsFromActions.length && planText
      ? planText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : null) || [];

  if (!itemsFromActions.length && !linesFromText.length) return null;

  return (
    <div style={{ marginBottom: 10, background: "#f8fafc", border: "1px solid #cbd5e1", padding: 12, borderRadius: 8 }}>
      <div style={{ fontWeight: 900, color: "#0f172a", marginBottom: 6 }}>Proposed Plan</div>
      {itemsFromActions.length ? (
        <ol style={{ margin: 0, paddingLeft: 0, listStyle: "none", color: "#0f172a" }}>
          {itemsFromActions.map((it, i) => (
            <li key={i} style={{ display: "flex", alignItems: "flex-start", marginBottom: 6 }}>
              <StepIcon t={it.icon} />
              <span dangerouslySetInnerHTML={{ __html: it.text.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>") }} />
            </li>
          ))}
        </ol>
      ) : (
        <ol style={{ margin: 0, paddingLeft: 16, color: "#0f172a" }}>
          {linesFromText.map((l, i) => (
            <li key={i} style={{ marginBottom: 4 }}>{l.replace(/^\d+[\).\s]|^[-•]\s/, "")}</li>
          ))}
        </ol>
      )}
      <p style={{ fontSize: 12, color: "#64748b", marginTop: 8 }}>Approve to execute these steps.</p>
    </div>
  );
}

/* ===== AgentPanel ===== */
function AgentPanel({ agentResponse, loading, executing, onAnalyze, onApprove }) {
  const hasResponse = !!agentResponse;
  const narrative =
    agentResponse?.final_plan || agentResponse?.message?.content || "";

  const evidence  = agentResponse?.evidence || null;
  const proposed  = Array.isArray(evidence?.proposed_actions) ? evidence.proposed_actions : [];
  const executed  = Array.isArray(evidence?.executed_actions) ? evidence.executed_actions : [];
  const stats     = evidence?.stats || null;
  const spikes    = Array.isArray(evidence?.spikes) ? evidence.spikes : [];
  const kbIds     = evidence?.kb_ids || [];
  const assetId   = evidence?.assetId || "";

  const [showEvidence, setShowEvidence] = React.useState(false);
  const para = { margin: "6px 0", color: "#0f172a", fontFamily: "Inter, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif" };

  const extractPlanText = (fp) => {
    if (!fp) return null;
    const idx = fp.toLowerCase().indexOf("**proposed plan**");
    if (idx === -1) return null;
    return fp.slice(idx + "**proposed plan**".length).trim();
  };
  const planTextFallback = extractPlanText(narrative);

  return (
    <>
      <div style={{ lineHeight: 1.5, marginBottom: 10, background: "white", padding: "12px", borderRadius: 6, border: "1px solid #dbeafe" }}>
        {loading && <p style={{ ...para, opacity: 0.75 }}>Agent is analyzing…</p>}
        {!loading && !hasResponse && <p style={{ ...para, opacity: 0.85 }}>Click <em>Analyze &amp; Formulate Plan</em> to engage the agent.</p>}
        {!loading && hasResponse &&
          String(narrative).split(/\n{2,}|\r?\n(?=\r?\n)/g).filter(Boolean).slice(0, 6)
            .map((p, i) => <p key={i} style={para}>{p.trim()}</p>)
        }
      </div>

      {hasResponse && <PlanCards actions={proposed} assetId={assetId} />}
      {!hasResponse && planTextFallback && <ActionPlan narrative={narrative} proposedActions={[]} />}

      {executed.length > 0 && (
        <div style={{ marginBottom: 10, background: "#ecfdf5", border: "1px solid #bbf7d0", padding: 12, borderRadius: 6 }}>
          <div style={{ fontWeight: 700, color: "#065f46", marginBottom: 6 }}>Executed Actions</div>
          <ul style={{ margin: 0, paddingLeft: 18, color: "#065f46" }}>
            {executed.map((a, i) => (
              <li key={i}>
                {a.function} — {a.ok ? "OK" : "Failed"}
                {a.status ? ` (status ${a.status})` : a.reason ? ` (${a.reason})` : a.error ? ` (${a.error})` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      {hasResponse && (stats || (kbIds && kbIds.length)) && (
        <div style={{ marginTop: 12, borderTop: "1px solid #bfdbfe", paddingTop: 10 }}>
          <button onClick={() => setShowEvidence((v) => !v)}
                  style={{ background:"transparent", color:"#1d4ed8", border:"1px solid #1d4ed8", borderRadius:6, padding:"6px 10px", fontWeight:600, cursor:"pointer" }}>
            {showEvidence ? "Hide Evidence" : "Show Evidence"}
          </button>
          {showEvidence && (
            <div style={{ marginTop:10, background:"white", padding:12, borderRadius:6, border:"1px solid #dbeafe" }}>
              {stats && (
                <ul style={{ margin: 0, paddingLeft: 16, fontSize: 13, color: "#0f172a" }}>
                  {"mean" in stats && <li>Mean: <b>{Number(stats.mean).toFixed(2)}</b> kWh</li>}
                  {"p90" in stats && <li>p90: <b>{Number(stats.p90).toFixed(2)}</b> kWh</li>}
                  {"min" in stats && "max" in stats && (<li>Range: <b>{Number(stats.min).toFixed(3)}</b>–<b>{Number(stats.max).toFixed(3)}</b> kWh</li>)}
                  {Array.isArray(spikes) && spikes.length > 0 && (
                    <li>Spikes: {spikes.slice(0, 3).map((s, i) => (
                      <span key={i}><b>{Number(s.v ?? s.value ?? s).toFixed(3)}</b>{s.ts ? ` @ ${s.ts}` : ""}{i < Math.min(2, spikes.length - 1) ? ", " : ""}</span>
                    ))}</li>
                  )}
                </ul>
              )}
              {kbIds && kbIds.length > 0 && (
                <p style={{ marginTop: 6, fontSize: 12, color: "#0f172a" }}>
                  KB: {kbIds.slice(0, 6).map((k, i) =>
                    <span key={i} style={{ display:"inline-block", padding:"2px 8px", border:"1px solid #cbd5e1", borderRadius:999, marginRight:6 }}>
                      {String(k)}
                    </span>)}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 12 }}>
        <button onClick={onAnalyze} disabled={loading || executing}
          style={{ background:"#1d4ed8", color:"white", fontWeight:"bold", padding:"0.75rem 1.5rem", borderRadius:"0.5rem", border:"none", cursor:(loading||executing)?"not-allowed":"pointer" }}>
          {loading ? "Analyzing…" : "Analyze & Formulate Plan"}
        </button>
        <button onClick={onApprove} disabled={executing || !hasResponse}
          style={{ background: hasResponse ? "#16a34a" : "#9ca3af", color:"white", fontWeight:"bold", padding:"0.75rem 1.5rem", borderRadius:"0.5rem", border:"none", cursor:(executing||!hasResponse)?"not-allowed":"pointer" }}>
          {executing ? "Executing…" : "Approve & Execute Plan"}
        </button>
      </div>
    </>
  );
}

// ===== Chart helpers =====
function inferStepSec(points) {
  if (!points || points.length < 2) return 60;
  const deltas = [];
  for (let i = 1; i < points.length; i++) deltas.push((points[i].x - points[i - 1].x) / 1000);
  deltas.sort((a, b) => a - b);
  const mid = Math.floor(deltas.length / 2);
  const med = deltas.length % 2 ? deltas[mid] : (deltas[mid - 1] + deltas[mid]) / 2;
  return Math.max(1, Math.min(300, Math.round(med)));
}
function insertNullBreaks(sortedPoints, stepSec) {
  if (!sortedPoints.length) return [];
  const out = [sortedPoints[0]];
  for (let i = 1; i < sortedPoints.length; i++) {
    const prev = sortedPoints[i - 1], curr = sortedPoints[i];
    const dt = (curr.x - prev.x) / 1000;
    if (dt > stepSec * 1.1) {
      const mid = new Date(prev.x.getTime() + stepSec * 1000);
      out.push({ x: mid, y: null }); // break to show a hole
    }
    out.push(curr);
  }
  return out;
}
function buildCuratedLocal(rawPoints, stepSec, maxSteps = 12) {
  const out = [];
  for (let i = 0; i < rawPoints.length - 1; i++) {
    const a = rawPoints[i], b = rawPoints[i + 1];
    out.push({ x: a.x, y: a.y, q: { status: "ok" } });
    const dt = (b.x - a.x) / 1000;
    const missing = Math.round(dt / stepSec) - 1;
    if (missing > 0 && missing <= maxSteps) {
      for (let k = 1; k <= missing; k++) {
        const alpha = k / (missing + 1);
        const ts = new Date(a.x.getTime() + k * stepSec * 1000);
        const y = a.y + alpha * (b.y - a.y);
        out.push({ x: ts, y: Number(y.toFixed(3)), q: { status: "estimated", method: "lininterp", confidence: 0.9 } });
      }
    }
  }
  if (rawPoints.length) out.push({ x: rawPoints[rawPoints.length - 1].x, y: rawPoints[rawPoints.length - 1].y, q: { status: "ok" } });
  return out.filter(p => p.q && p.q.status === "estimated").map(p => ({
    meter_id: "__local__", timestamp: p.x.toISOString(), kilowatt_hours: p.y, quality: p.q
  }));
}

function App() {
  const [meterData, setMeterData] = useState([]);
  const [curatedData, setCuratedData] = useState([]);
  const [curatedPinned, setCuratedPinned] = useState([]);
  const keyOf = (d) => `${d.meter_id}|${new Date(d.timestamp).getTime()}`;
  const mergeCurated = (prev, incoming) => {
    const map = new Map(prev.map(p => [keyOf(p), p]));
    for (const d of (incoming || [])) map.set(keyOf(d), d);
    return Array.from(map.values());
  };

  const [meterList, setMeterList] = useState([]);
  const [tickets, setTickets] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedMeterId, setSelectedMeterId] = useState("");
  const [timeRange, setTimeRange] = useState("realtime");
  const [agentResponse, setAgentResponse] = useState(null);
  const [loadingAnalysis, setLoadingAnalysis] = useState(false);
  const [executing, setExecuting] = useState(false);

  const [showCurated, setShowCurated] = useState(false);
  const [buildingCurated, setBuildingCurated] = useState(false);
  const [buildMsg, setBuildMsg] = useState("");

  // NEW: Story Beat + Pad balance state
  const [lastAction, setLastAction] = useState(null);
  const [padId, setPadId] = useState(null); // legacy id (numeric-ish); keep for backward compat but start null
  const [padBalance, setPadBalance] = useState(null);
  const [padDrawerOpen, setPadDrawerOpen] = useState(false);
  const [selectedPadKey, setSelectedPadKey] = useState(null);

  // --- Endpoints used by the inline details (no layout change) ---
  const API_GetMaintenanceTicket     = "/api/GetMaintenanceTicket";
  const API_UpdateMaintenanceTicket  = "/api/UpdateMaintenanceTicket";

  // --- Inline-details state/cache ---
  const [expandedTicketKey, setExpandedTicketKey] = useState(null); // ticket_id or _id
  const [fullTicketCacheByKey, setFullTicketCacheByKey] = useState({}); // key -> full doc
  const [isUpdatingActionState, setIsUpdatingActionState] = useState(false);
  
  // Freeze tickets after an action so the UI doesn't flicker back to legacy rows
  const [ticketsFreezeUntil, setTicketsFreezeUntil] = useState(0);

  // --- Helper: stable key for a ticket row (prefer human ticket_id) ---
  const ticketKey = (t) => t?.ticket_id || t?._id || t?.assetId || `${t.assetId}-${t.createdAt}`;

  // --- Badge helpers (pure functions, no side effects) ---
  const formatPercentFromUnit = (n) => `${Math.round(Number(n || 0) * 100)} %`;

  const factorToReadable = (topFactor) => {
    if (!topFactor) return null;
    const name = String(topFactor.name || "");
    const value = Number(topFactor.value || 0);
    if (name === "24h_consumption_spike") return `+${Math.round(value * 100)} % / 24h`;
    if (name === "evening_peak_persistency") return `evening peak ×${(1 + value).toFixed(2)}`;
    if (name === "thermal_load_index") return `thermal ${value.toFixed(2)}`;
    return `${name}=${value}`;
  };

  const badgeColorsForLevel = (level) => {
    const s = String(level || "").toLowerCase();
    if (s === "critical" || s === "high")   return { bg:"#fee2e2", fg:"#991b1b", bd:"#fecaca" };
    if (s === "medium")                     return { bg:"#fef3c7", fg:"#a16207", bd:"#fde68a" };
    if (s === "low")                        return { bg:"#d1fae5", fg:"#065f46", bd:"#a7f3d0" };
    return { bg:"#e2e8f0", fg:"#334155", bd:"#cbd5e1" };
  };

  // Build compact badge text from LIST fields (works with view=min)
  // Build compact badge text from LIST fields (works with view=min)
  const buildBadgeFromListItem = (ticketMin) => {
    const level   = ticketMin?.risk?.level || ticketMin?.priority;
    const score   = ticketMin?.risk?.score != null ? formatPercentFromUnit(ticketMin.risk.score) : null;
    const topFact = Array.isArray(ticketMin?.risk?.top_factors) ? ticketMin.risk.top_factors[0] : null;
    const factor  = factorToReadable(topFact);

    // Prefer cause from the one-line summary…
    const summary = String(ticketMin?.explanation?.summary || "");
    let cause = null;
    const m = summary.toLowerCase().match(/overload|drift|anomaly|surcharge|surge/);
    if (m) cause = m[0];

    // …fallback: infer a readable cause from the top factor name
    if (!cause && topFact?.name) {
      const name = topFact.name;
      const map = {
        "24h_consumption_spike": "overload",
        "evening_peak_persistency": "evening peak",
        "thermal_load_index": "thermal"
      };
      cause = map[name] || null;
    }

    // Optional slot if AOAI put it in the sentence (kept last to stay short)
    const peakFromSummary = (summary.match(/peak\s(\d{2}:\d{2}–\d{2}:\d{2})/i) || [])[1] || null;

    const parts = [score, cause, factor, peakFromSummary].filter(Boolean);
    if (parts.length === 0) return null;
    return { text: parts.join(" • "), level };
  };


  // --- Toggle: open/close a row and fetch the full ticket on demand ---
  async function onToggleTicketRow(ticketMin) {
    const key = ticketKey(ticketMin);
    if (!key) return;

    if (expandedTicketKey === key) {
      setExpandedTicketKey(null); // collapse
      return;
    }

    setExpandedTicketKey(key);    // expand
    if (!fullTicketCacheByKey[key]) {
      try {
        const isObjectId = /^[0-9a-fA-F]{24}$/.test(key);
        const queryString = isObjectId ? `id=${key}` : `ticket_id=${encodeURIComponent(key)}`;
        const response_GetMaintenanceTicket =
          await fetch(`${API_GetMaintenanceTicket}?${queryString}&view=full`);
        if (!response_GetMaintenanceTicket.ok) {
          const errorText = await response_GetMaintenanceTicket.text();
          throw new Error(errorText || "Failed to fetch ticket.");
        }
        const ticketFullDocument = await response_GetMaintenanceTicket.json();
        setFullTicketCacheByKey((prev) => ({ ...prev, [key]: ticketFullDocument }));
      } catch (errorFetchOne) {
        console.error("GetMaintenanceTicket failed:", errorFetchOne);
      }
    }
  }

  // --- Plan / Done action on one recommended action item ---
  async function onUpdateRecommendedAction(ticketKeyValue, actionIndex, nextState) {
    if (!ticketKeyValue) return;
    setIsUpdatingActionState(true);
    try {
      const requestBody_Update = {
        ticket_id: ticketKeyValue,
        action_update: { action_index: actionIndex, state: nextState },
        actor: "demo-ui"
      };
      const response_UpdateMaintenanceTicket = await fetch("/api/UpdateMaintenanceTicket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody_Update)
      });
      if (!response_UpdateMaintenanceTicket.ok) {
        const errorText = await response_UpdateMaintenanceTicket.text();
        throw new Error(errorText || "Update failed.");
      }
      const updatePayload = await response_UpdateMaintenanceTicket.json();
      const updatedDoc = updatePayload.ticket;
      const cacheKey = ticketKey(updatedDoc);
      setFullTicketCacheByKey((prev) => ({ ...prev, [cacheKey]: updatedDoc }));
    } catch (errorUpdate) {
      alert(`Update failed: ${errorUpdate.message || errorUpdate}`);
    } finally {
      setIsUpdatingActionState(false);
    }
  }

  // stable click handler so scope is never weird/minified
  const handlePadClick = React.useCallback((clickedPadId) => {
    setSelectedPadKey(clickedPadId);
    setPadDrawerOpen(true);
  }, []);

  // Header KPI (persisted from backend)
  const [kpi, setKpi] = useState({ usd_protected: 0, co2e_avoided_t: 0, actions: 0 });

  const { alerts, latest, count, hasAlert, refresh, markSeen } = usePmAlertFeed(API_BASE, 15000);
  const [pmOpen, setPmOpen] = useState(false);
  const [pmIndex, setPmIndex] = useState(0);

  const currentAlert = pmOpen && alerts && alerts.length ? alerts[pmIndex] : null;
  const currentAlertAsset =
    currentAlert?.assetId ||
    currentAlert?.meterId ||
    currentAlert?.evidence?.assetId ||
    currentAlert?.evidence?.meterId ||
    "";

  const alertPadHint =
    (currentAlertAsset && METER_TO_PAD[currentAlertAsset])
      ? METER_TO_PAD[currentAlertAsset]
      : selectedPadKey;

  const handleOpenAlertPadDrawer = () => {
    if (alertPadHint && alertPadHint !== selectedPadKey) {
      setSelectedPadKey(alertPadHint);
    }
    setPadDrawerOpen(true);
  };

  // when clicking the bell, open on the newest unseen (latest)
  const openDrawer = () => {
    if (!alerts || alerts.length === 0) return;
    const idx = alerts.findIndex(a => a?._id === latest?._id);
    const startIdx = idx >= 0 ? idx : 0;
    if (!alerts[startIdx]?._id) return;
    markSeen(alerts[startIdx]._id);
    setPmIndex(startIdx);
    setPmOpen(true);
  };

  // All pads + per-pad balances
const [pads, setPads] = useState([]);           // e.g., ["pad-1","pad-3","pad-5"]
const [padBalancesMap, setPadBalancesMap] = useState({}); // { "pad-3": {...}, ... }

useEffect(() => {
  // Only sync the PAD when the user changes the asset filter dropdown.
  const meterId = selectedMeterId && selectedMeterId.trim();
  if (!meterId) return; // Do nothing if "All Assets" is selected.

  const mappedPad = METER_TO_PAD[meterId];
  if (mappedPad && mappedPad !== selectedPadKey) {
    setSelectedPadKey(mappedPad);
  }
}, [selectedMeterId]); // This now ONLY runs when the dropdown value changes.


// fetch pads list (every 2 min) so chips populate
useEffect(() => {
  let stop = false;
  async function pull() {
    try {
      const r = await fetch("/api/GetPads?hours=12");
      if (r.ok) {
        const arr = await r.json();
        if (!stop) setPads(Array.isArray(arr) ? arr : []);
      }
    } catch {}
  }
  pull();
  const id = window.setInterval(pull, 120000);
  return () => { stop = true; window.clearInterval(id); };
}, []);

React.useEffect(() => {
  let cancelled = false;

  async function pullPad() {
  try {
    if (!selectedPadKey) return;

    // ask backend for 10 buckets
    const qs = new URLSearchParams({
      padId: selectedPadKey,
      window: "5m",
      buckets: "10",
    }).toString();

    const res = await fetch(`/api/GetPadBalance?${qs}`);
    if (!res.ok) { if (!cancelled) setPadBalance(null); return; }
    const raw = await res.json();

    // summary (keep your current mapping)
    const srcSummary = raw.summary ?? raw;
    const summary = {
      E_in_kW:          srcSummary.E_in_kW ?? srcSummary.inlet_kW ?? srcSummary.avg_in_kW ?? null,
      E_lifted_kW:      srcSummary.E_lifted_kW ?? srcSummary.allocated_kW ?? srcSummary.alloc_kW ?? null,
      E_loss_heat_kW:   srcSummary.E_loss_heat_kW ?? srcSummary.loss_heat_kW ?? srcSummary.heat_kW ?? null,
      E_loss_vents_kW:  srcSummary.E_loss_vents_kW ?? srcSummary.loss_vents_kW ?? srcSummary.vents_kW ?? null,
      E_residual_kW:    srcSummary.E_residual_kW ?? srcSummary.residual_kW ?? null,
      E_in_kWh:         srcSummary.E_in_kWh ?? null,
      E_lifted_kWh:     srcSummary.E_lifted_kWh ?? null,
      E_loss_heat_kWh:  srcSummary.E_loss_heat_kWh ?? null,
      E_loss_vents_kWh: srcSummary.E_loss_vents_kWh ?? null,
      E_recycle_kWh:    srcSummary.E_recycle_kWh ?? null,
      delta_pct:        srcSummary.delta_pct ?? 0,
    };

    // buckets/series (we’ll render the last 10 rows in the table)
    const rawSeries = raw.series ?? raw.buckets ?? [];
    const series = Array.isArray(rawSeries)
      ? rawSeries.map(b => ({
          ts: b.ts || b.timestamp,
          E_in_kW:    b.E_in_kW ?? b.inlet_kW ?? null,
          E_alloc_kW: b.E_alloc_kW ?? b.allocated_kW ?? b.alloc_kW ?? null,
          delta_pct:  b.delta_pct ?? null,
        })).filter(b => b.ts)
      : [];

    const model = {
      padId: selectedPadKey,
      window: raw.window ?? "5m",
      status: raw.status ?? srcSummary.status ?? "OK",
      summary,
      series,
    };

    if (!cancelled) setPadBalance(model);
  } catch (e) {
    if (!cancelled) setPadBalance(null);
  }
}

  pullPad();
  const id = window.setInterval(pullPad, 45000);
  return () => { cancelled = true; window.clearInterval(id); };
}, [selectedPadKey]);

useEffect(() => {
  if (!selectedPadKey && Array.isArray(pads) && pads.length) setSelectedPadKey(pads[0]); // first pad 
}, [pads, selectedPadKey]);

// keep old padId in sync with selectedPadKey so any legacy code fetches the right pad
useEffect(() => {
  if (!selectedPadKey) return;
  const numeric = selectedPadKey.replace(/^pad[-_]?/i, "");
  if (numeric && numeric !== String(padId || "")) setPadId(numeric);
}, [selectedPadKey]);

// poll pad balances for all pads (every 60s)
useEffect(() => {
  let stop = false;
  async function pullAll() {
  try {
    const entries = await Promise.all(
      pads.map(async padId => {
        // ask backend for 10 buckets per pad
        const qs = new URLSearchParams({ padId, window: "5m", buckets: "10" }).toString();
        if (!padId) return;
        const r = await fetch(`/api/GetPadBalance?${qs}`);
        if (!r.ok) return [padId, null];
        const b = await r.json();
        return [padId, { padId, ...b }];
      })
    );
    if (!stop) {
      const map = {};
      for (const [padId, bal] of entries) map[padId] = bal;
      setPadBalancesMap(map);
    }
  } catch {}
}
  if (pads.length) {
    pullAll();
    const id = window.setInterval(pullAll, 60000);
    return () => { stop = true; window.clearInterval(id); };
  }
}, [pads]);

  // auto-close if alerts become empty while the drawer is open
  useEffect(() => {
    if (pmOpen && (!alerts || alerts.length === 0)) setPmOpen(false);
  }, [pmOpen, alerts?.length]);

  useEffect(() => {
    const id = "inter-font";
    if (!document.getElementById(id)) {
      const l = document.createElement("link");
      l.id = id;
      l.rel = "stylesheet";
      l.href = "https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap";
      document.head.appendChild(l);
    }
  }, []);

  // Data refresh
  useEffect(() => {
    const fetchData = async (isInitialLoad = false) => {
      if (isInitialLoad) { setLoading(true); setError(null); }
      try {
        const [metersRes, ticketsRes, dataRes] = await Promise.all([
          fetch(METER_LIST_API_URL),
          fetch(`${TICKETS_API_URL}?view=full&limit=50&sort=desc`),
          fetch(`${DATA_API_URL}?range=${timeRange}`),
        ]);

        if (metersRes.ok) setMeterList(await metersRes.json());
        if (ticketsRes.ok) {
          const t = await ticketsRes.json();
          // If we're within the freeze window, don't overwrite the current enriched view
          if (Date.now() >= ticketsFreezeUntil) {
            setTickets(Array.isArray(t) ? t : []);
          }
        } else {
          if (Date.now() >= ticketsFreezeUntil) setTickets([]);
        }


        if (dataRes.ok) {
          const payload = await dataRes.json();
          const raw = Array.isArray(payload) ? payload : payload?.raw || [];
          const cur = payload?.curated || [];
          setMeterData(Array.isArray(raw) ? raw : []);
          setCuratedData(prev => (Array.isArray(cur) && cur.length > 0) ? cur : prev);
          if (showCurated && Array.isArray(cur) && cur.length > 0) {
            setCuratedPinned(prev => mergeCurated(prev, cur));
          }
        } else {
          setMeterData(prev => prev);
        }
      } catch (e) { setError(e.message); }
      finally { if (isInitialLoad) setLoading(false); }
    };

    fetchData(true);
    const id = setInterval(() => fetchData(false), 5000);
    return () => clearInterval(id);
  }, [timeRange, showCurated]);

  /**
   * Poll Pad Balance every 45s.
   * - Utilise des chemins relatifs "/api/..." (OK en dev avec Vite proxy, OK en prod avec SWA).
   * - Respecte la casse du nom de la Function: "GetPadBalance" (G et P en maj).
   * - window=5m => fenêtre de 5 minutes.
   */
  useEffect(() => {
    let cancelled = false;
    // if the new selectedPadKey driver is active, or there is no legacy padId yet, do nothing
    if (selectedPadKey) return;
    if (!padId) return;

    async function fetchPadBalance() {
      try {
        // Construis la query string. padId doit ressembler à "pad-3".
        const qs = new URLSearchParams({
          padId: `pad-${padId}`,
          window: "5m"
        });

        // IMPORTANT: chemin relatif pour éviter CORS en dev
        const res = await fetch(`/api/GetPadBalance?${qs.toString()}`);

        if (!res.ok) {
          // Cas erreur HTTP: on trace dans la console, on ne casse pas l'UI
          const t = await res.text().catch(() => "");
          console.warn("[PadBalance] HTTP", res.status, t);
          return;
        }

        const body = await res.json();
        if (!cancelled) {
          setPadBalance(body); // Exemple: { padId, window, status, delta_pct, summary:{...}, series:[...] }
        }
      } catch (err) {
        // Réseau / JSON, garder silencieux si besoin
        console.warn("[PadBalance] fetch error:", err);
      }
    }

    // 1er appel immédiat pour peupler l'UI
    fetchPadBalance();

    // puis poll toutes les 45s
    const id = window.setInterval(fetchPadBalance, 45000);

    // cleanup à l'unmount / changement de padId
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [padId, selectedPadKey]); // ← si tu changes de pad, on relance le poll ciblé

  // Poll the KPI every 60 seconds
  useEffect(() => {
    let stop = false;
    async function pullKpi() {
      try {
        const r = await fetch("/api/GetFleetKPI"); // relative path → Vite/SWA proxy
        if (r.ok) {
          const b = await r.json();
          if (!stop) {
            setKpi({
              usd_protected: Number(b.usd_protected || 0),
              co2e_avoided_t: Number(b.co2e_avoided_t || 0),
              actions: Number(b.actions || 0)
            });
          }
        }
      } catch {/* no-op */}
    }
    pullKpi();
    const id = window.setInterval(pullKpi, 60000);
    return () => { stop = true; window.clearInterval(id); };
  }, []);


// Analyze (dry-run)
  const analyze = async () => {
    const dataToAnalyze = selectedMeterId
      ? meterData.filter((d) => d.meter_id === selectedMeterId)
      : meterData;
    if (dataToAnalyze.length < 10) { // Require at least 10 data points for a meaningful analysis
      alert("Not enough data to analyze for the selected asset and time range.");
      return;
    }

    setAgentResponse(null);
    setExecuting(false);
    setLoadingAnalysis(true);

    // --- START: Final Corrected Feature Calculation ---
    // 1. CRITICAL FIX: Sort the data by timestamp to ensure "recent" is accurate.
    const sortedData = [...dataToAnalyze].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // 2. Calculate overall statistics from the full (now sorted) data window.
    const values = sortedData.map(d => d.kilowatt_hours);
    const sum = values.reduce((acc, v) => acc + v, 0);
    const overallMean = sum / values.length;
    
    // Sort values for percentile calculations
    const sortedValues = [...values].sort((a, b) => a - b);
    const p90 = sortedValues[Math.floor(sortedValues.length * 0.9)];
    const p10 = sortedValues[Math.floor(sortedValues.length * 0.1)];

    // 3. Spike Calculation: Slice from the END of the SORTED array.
    const recentSliceSize = Math.max(5, Math.floor(sortedData.length * 0.2));
    const recentPoints = sortedData.slice(-recentSliceSize);
    
    const recentSum = recentPoints.reduce((acc, d) => acc + d.kilowatt_hours, 0);
    const recentMean = recentSum / recentPoints.length;
    
    let consumptionSpike = 0;
    if (overallMean > 0.01) { // Avoid division by zero
        consumptionSpike = (recentMean / overallMean) - 1;
    }
    
    // 4. Assemble the features object to send to the AI.
    const features = {
      top_signals: [],
      consumption_spike_24h: consumptionSpike,
      overall_mean_kwh: overallMean,
      overall_p90_kwh: p90,
      overall_p10_kwh: p10,
      count: sortedData.length,
    };

    // 5. Create a human-readable "top signal" if the spike is significant.
    if (consumptionSpike && consumptionSpike > 0.10) { // Spike is > 10%
      features.top_signals.push({
        name: "24h_consumption_spike",
        value: Number(consumptionSpike.toFixed(3)),
        risk: Math.min(0.95, consumptionSpike * 1.5) // Simple risk heuristic
      });
    }
    // --- END: Final Corrected Feature Calculation ---

    const history = agentResponse?.history || [];
    try {
      const res = await fetch(AGENT_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          meterData: dataToAnalyze,
          conversationHistory: history,
          allowActions: false,
          features: features
        }),
      });
      if (!res.ok) throw new Error(`AI Agent failed: ${res.status}`);
      setAgentResponse(await res.json());
    } catch (e) {
      setAgentResponse((prev) => ({ ...(prev || {}), final_plan: `Error: Could not get analysis. ${e.message}` }));
    } finally {
      setLoadingAnalysis(false);
    }
  };

  // Approve (execute)
  const approve = async () => {
    if (executing) return;
    if (!agentResponse) return;
    setExecuting(true);

    // Define the API endpoints for the two-step execution
    const createTicketUrl = `${API_BASE}/api/CreateMaintenanceTicket`;
    const recordImpactUrl = `${API_BASE}/api/RecordExecutionImpact`;

    // Extract the AI's proposed actions to build the payloads
    const proposals = agentResponse?.evidence?.proposed_actions || [];
    const ticketProposal = proposals.find(p => p.function === 'create_maintenance_ticket');
    const controlProposal = proposals.find(p => p.function === 'control_simulator');

    let ticketId = null;
    let ticketResponse = {};
    let impactResponse = {};

    try {
      // --- STEP 1: Create the Maintenance Ticket based on the AI's proposal ---
      if (!ticketProposal || !ticketProposal.args) {
        throw new Error("AI plan did not include a valid proposal to create a ticket.");
      }

      const ticketPayload = {
        assetId: ticketProposal.args.assetId,
        issue: ticketProposal.args.issue || "Issue identified by Autonomous Agent",
        priority: ticketProposal.args.priority || "High",
        status: "Open",
        attachments: ticketProposal.args.attachments,
        analyzer: "AutonomousAgent+Approve",
        explanation: {
            summary: agentResponse.final_plan,
            evidence: Object.entries(agentResponse.evidence?.stats || {}).map(([k,v]) => `${k}: ${v.toFixed(2)}`),
            confidence: agentResponse.evidence?.confidence
        },
        recommended_actions: agentResponse.evidence.proposed_actions,
        evidence: agentResponse.evidence
      };

      const ticketRes = await fetch(createTicketUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ticketPayload),
      });
      ticketResponse = await ticketRes.json();
      if (!ticketRes.ok) {
        throw new Error(ticketResponse.error || "Failed to create maintenance ticket");
      }
      // Use the robust ID finder from our previous fix
      ticketId = ticketResponse?.ticket?._id || ticketResponse?._id || ticketResponse?.insertedId || ticketResponse?.id || ticketResponse?.ticketId;
      if (!ticketId) {
        throw new Error("Ticket was created but no ID was returned from the API.");
      }

      // --- STEP 2: Record Execution Impact (which also triggers the control simulator) ---
      if (!controlProposal || !controlProposal.args) {
        throw new Error("AI plan did not include a valid control action proposal.");
      }

      const meterId = controlProposal.args.meterId;
      const padId = METER_TO_PAD[meterId]; // Use the helper map defined in this file

      const impactPayload = {
        meterId: meterId,
        padId: padId,
        ticketId: ticketId, // Pass the new ticket ID from Step 1
        action: controlProposal.args.action || "reduce_load",
        derate_pct: controlProposal.args.value,
        duration_min: 5, // Default duration, as it's not in the agent's plan
        agentRunId: agentResponse?.evidence?.agentRunId || null,
      };

      const impactRes = await fetch(recordImpactUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(impactPayload),
      });
      impactResponse = await impactRes.json();
      if (!impactRes.ok) {
        throw new Error(impactResponse.error || "Failed to record execution impact");
      }

      // --- FINALIZE: Update UI with combined results from both steps ---
      const finalExecutedActions = [
        {
          function: "create_maintenance_ticket",
          ok: true,
          status: ticketRes.status,
          response: { body: ticketResponse },
        },
        ...(impactResponse?.evidence?.executed_actions || [])
      ];
      
      setAgentResponse(prev => ({
        ...prev,
        evidence: {
          ...prev.evidence,
          executed_actions: finalExecutedActions
        }
      }));

      // Refresh the main ticket list to show the new ticket immediately
      setTicketsFreezeUntil(Date.now() + 5000); // Prevent UI flicker for 5 seconds
      const t = await fetch(`${TICKETS_API_URL}?view=full&limit=50&sort=desc`);
      if (t.ok) setTickets(await t.json());

    } catch (e) {
      // Update the UI to show the error
      setAgentResponse(prev => ({
        ...prev,
        evidence: {
          ...(prev.evidence || {}),
          executed_actions: [
            ...(prev.evidence?.executed_actions || []),
            { function: "execute_plan", ok: false, error: e.message }
          ]
        },
      }));
    } finally {
      setExecuting(false);
    }
  };


  // Build curated demo (server → local fallback) and PIN curated so it persists
  const buildCuratedDemo = async () => {
    setBuildingCurated(true); setBuildMsg("");

    const hours = timeRange === "day" ? 24 : timeRange === "hour" ? 1 : 0.25; // ~15 min
    const maxShortSteps = 12; // up to ~1 min at 5s
    const qs = new URLSearchParams({ hours: String(hours), maxShortSteps: String(maxShortSteps) });
    if (selectedMeterId) qs.set("meterId", selectedMeterId);

    const backfillUrl = `${API_BASE}/api/BackfillCurated`;
    const getDataUrl  = `${API_BASE}/api/GetMeterData?range=${timeRange}`;
    const code = window.__BACKFILL_CODE__ ? `&code=${encodeURIComponent(window.__BACKFILL_CODE__)}` : "";

    try {
      const fullUrl = `${backfillUrl}?${qs.toString()}${code}`;
      const resp = await fetch(fullUrl, { method: "GET" });
      if (!resp.ok) throw new Error(`Backfill ${resp.status}`);

      // Refresh and PIN curated from server
      const r = await fetch(getDataUrl);
      if (r.ok) {
        const payload = await r.json();
        const raw = Array.isArray(payload) ? payload : payload?.raw || [];
        const cur = payload?.curated || [];
        setMeterData(Array.isArray(raw) ? raw : []);
        setCuratedData(prev => (Array.isArray(cur) && cur.length > 0) ? cur : prev);
        if (Array.isArray(cur) && cur.length > 0) {
          setCuratedPinned(prev => mergeCurated(prev, cur));
        }
        setShowCurated(true);
        setBuildMsg(`Curated built (${cur?.length || 0} points in window)`);
      } else {
        setShowCurated(true);
        setBuildMsg("Curated built (refresh pending)");
      }
    } catch (e) {
      try {
        const raw = selectedMeterId ? meterData.filter(d => d.meter_id === selectedMeterId) : meterData;
        const pts = raw.map(r => ({ x:new Date(r.timestamp), y:r.kilowatt_hours })).sort((a,b)=>a.x-b.x);
        const step = inferStepSec(pts);
        const local = buildCuratedLocal(pts, step, maxShortSteps); // estimated points only
        setCuratedData(prev => mergeCurated(prev, local));
        setCuratedPinned(prev => mergeCurated(prev, local));
        setShowCurated(true);
        setBuildMsg("Curated overlay (local) built for window");
      } catch {
        setBuildMsg("Could not build curated overlay");
      }
    } finally {
      setBuildingCurated(false);
    }
  };

  // Build chart datasets (raw + optional curated overlay)
  const chartData = (() => {
    const base = selectedMeterId
      ? meterData.filter((d) => d.meter_id === selectedMeterId)
      : meterData;

    const curSource = showCurated
      ? (curatedPinned.length ? curatedPinned : curatedData)
      : [];
    const cur = showCurated
      ? (selectedMeterId
          ? curSource.filter(d => d.meter_id === selectedMeterId || d.meter_id === "__local__")
          : curSource)
      : [];

    const groupRaw = (arr) =>
      arr.reduce((acc, r) => {
        (acc[r.meter_id] = acc[r.meter_id] || []).push({
          x: new Date(r.timestamp),
          y: r.kilowatt_hours
        });
        return acc;
      }, {});
    const gRaw = groupRaw(base);

    const ds = [];
    Object.keys(gRaw).forEach((id, i) => {
      const sorted = gRaw[id].sort((a,b)=>a.x-b.x);
      const step = inferStepSec(sorted);
      const withBreaks = insertNullBreaks(sorted, step);
      ds.push({
        label: id,
        data: withBreaks,
        spanGaps: false,
        borderColor: CHART_COLORS[i % CHART_COLORS.length],
        backgroundColor: `${CHART_COLORS[i % CHART_COLORS.length]}1A`,
        fill: true,
        tension: 0.35,
        pointRadius: 0
      });
    });

    if (showCurated) {
      const groupCur = (arr) =>
        arr.reduce((acc, r) => {
          (acc[r.meter_id] = acc[r.meter_id] || []).push({
            x: new Date(r.timestamp),
            y: r.kilowatt_hours,
            q: r.quality
          });
          return acc;
        }, {});
      const gCur = groupCur(cur);
      Object.keys(gCur).forEach((id, i) => {
        ds.push({
          label: `${id} (curated)`,
          data: gCur[id].sort((a,b)=>a.x-b.x),
          borderColor: CHART_COLORS[i % CHART_COLORS.length],
          borderDash: [6, 6],
          backgroundColor: "transparent",
          fill: false,
          tension: 0.1,
          pointRadius: 0
        });
      });
    }

    return { datasets: ds };
  })();

  const xUnit = timeRange === "realtime" ? "second" : "minute";
  const chartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    scales: {
      x: {
        type: "time",
        adapters: { date: { zone: "utc" } },
        time: { unit: xUnit, tooltipFormat: "yyyy-LL-dd HH:mm:ss 'UTC'" },
        title: { display: true, text: "Time (UTC)" },
      },
      y: { beginAtZero: false, title: { display: true, text: "kWh" } },
    },
    plugins: { legend: { display: true, position: "top" } },
    interaction: { mode: "index", intersect: false },
  };

  // Tickets (sort, filter by asset)
  const ticketsToShow = (Array.isArray(tickets) ? tickets : [])
    .filter((t) =>
      !selectedMeterId ||
      t.assetId === selectedMeterId ||                 // legacy
      t?.asset?.id === selectedMeterId                 // enriched
    )
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const fmtUTC = (ts) => ts ? new Date(ts).toISOString().replace("T", " ").replace("Z", " UTC") : "—";

  // Build small fleet summary for the story beat

  const fmtMoney = (n) => {
    const x = Number(n||0);
    if (x >= 1_000_000) return `$${(x/1_000_000).toFixed(1)}M`;
    if (x >= 1_000) return `$${(x/1_000).toFixed(1)}k`;
    return `$${x.toLocaleString()}`;
  };

// helpers (keep your existing fmtMoney; add this small pluralizer if you like)
const fmtPlural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// --- Story strip summary (uses KPI from GetFleetKPI) ---
const fleetSummary = (() => {
  const crit  = (alerts || []).filter(a => String(a.level || "").toLowerCase() === "critical").length;
  const watch = (alerts || []).filter(a => String(a.level || "").toLowerCase() !== "critical").length;

  const usd  = fmtMoney(Number(kpi?.usd_protected || 0));
  const co2e = Number(kpi?.co2e_avoided_t || 0).toFixed(2);
  const acts = Number(kpi?.actions || 0);

  return [
    fmtPlural(crit, "critical", "critical"),
    fmtPlural(watch, "watch", "watch"),
    `${usd} protected`,
    `${co2e} t CO₂e`,
    fmtPlural(acts, "action", "actions")
  ].join(" | ");
})();

  return (
    <div style={styles.container}>
      <header
        style={{
          background: "#f3f4f6",
          padding: "14px 16px",
          display: "grid",
          gridTemplateColumns: "1fr auto auto",
          alignItems: "center",
          gap: 12
        }}
      >
        <h1 style={{ margin: 0 }}>Smart Meter Dashboard</h1>

        {/* NEW: Story Beat strip */}
        <StoryBeatStrip fleetSummary={fleetSummary} lastAction={lastAction} />

        <div style={{ display:"flex", alignItems:"center", gap: 8, flexWrap:"wrap" }}>
          {pads.map(padId => (
            <PadChip
              key={padId}
              bal={padBalancesMap[padId] || { padId, status: "loading…" }}
              onClick={() => handlePadClick(padId)}
            />
          ))}
          <AlertBellInline hasAlert={hasAlert} count={count} onClick={openDrawer} />
        </div>
      </header>

      {/* Pad Balance drawer */}
      {padDrawerOpen && (
        <>
          {/* Backdrop remains the same */}
          <div
            onClick={() => setPadDrawerOpen(false)}
            style={{ position:"fixed", inset:0, zIndex:2990, background:"rgba(15,23,42,0.45)" }}
          />
          
          {/* The actual Drawer component */}
          <PadBalanceDrawer
            open={padDrawerOpen}
            onClose={() => setPadDrawerOpen(false)}
            model={padBalance || padBalancesMap[selectedPadKey]}
          />
        </>
      )}

      {/* Alert Panel (unchanged) */}
      {pmOpen && alerts && alerts.length > 0 && (
        <ErrorBoundary>
          <PmAlertPanel
            open={pmOpen}
            alerts={alerts}
            index={pmIndex}
            apiBase={API_BASE}
            onClose={() => setPmOpen(false)}
            onAfterAction={() => {}}
            onIndexChange={(i) => { setPmIndex(i); const cur = alerts[i]; if (cur?._id) markSeen(cur._id); }}
            padHint={alertPadHint}            // ← NEW: hint the current pad id (e.g., "pad-2")
            padBalance={padBalance}
            onOpenPadDrawer={handleOpenAlertPadDrawer}
          />
        </ErrorBoundary>
      )}

      <div style={styles.controlsCard}>
        <div>
          <label style={styles.label}>Filter by Asset</label>
          <select style={styles.select} value={selectedMeterId} onChange={(e) => setSelectedMeterId(e.target.value)}>
            <option value="">All Assets</option>
            {meterList.map((id) => (<option key={id} value={id}>{id}</option>))}
          </select>
        </div>

        <div>
          <label style={styles.label}>Select Time Range</label>
          <div style={styles.radioGroup}>
            {["day", "hour", "realtime"].map((r) => (
              <div key={r}>
                <input type="radio" id={`r-${r}`} name="timeRange" value={r}
                  checked={timeRange === r} onChange={() => setTimeRange(r)} />
                <label htmlFor={`r-${r}`} style={styles.radioLabel}>{r}</label>
              </div>
            ))}
          </div>

          <div style={{ marginTop: "0.75rem", display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input type="checkbox" checked={showCurated} onChange={(e) => setShowCurated(e.target.checked)} />
              Show Curated (filled)
            </label>
            <button onClick={openFabric}
              style={{ background: "#0ea5e9", color: "white", border: "none", borderRadius: 8, padding: "0.6rem 1rem", fontWeight: 600, cursor: "pointer" }}>
              Open in Fabric
            </button>
            <button onClick={buildCuratedDemo} disabled={buildingCurated}
              style={{ background: buildingCurated ? "#9ca3af" : "#16a34a", color: "white", border: "none", borderRadius: 8, padding: "0.6rem 1rem", fontWeight: 700, cursor: buildingCurated ? "not-allowed" : "pointer" }}>
              {buildingCurated ? "Building…" : "Build Curated (demo)"}
            </button>
          </div>
          {buildMsg && <div style={{ marginTop: 6, fontSize: 12, color: "#065f46" }}>✓ {buildMsg}</div>}
        </div>
      </div>

      {loading && <p>Loading data...</p>}
      {error && <p style={{ color: "#dc2626", fontWeight: "bold" }}>{error}</p>}

      {!loading && !error && (
        <main>
          <div style={styles.mainContentGrid}>
            <div style={styles.chartCard}>
              <h2 style={{ textTransform: "capitalize" }}>
                Consumption for {selectedMeterId || "All Assets"} ({timeRange})
              </h2>
              <div style={styles.chartContainer}>
                {chartData.datasets.length > 0 ? <Line options={chartOptions} data={chartData} /> : <p>No data found.</p>}
              </div>
            </div>

            {/* AI Panel */}
            <div style={styles.aiCard}>
              <h2 style={styles.aiTitle}>AI Field Operations Agent</h2>
              <AgentPanel
                agentResponse={agentResponse}
                loading={loadingAnalysis}
                executing={executing}
                onAnalyze={analyze}
                onApprove={approve}
              />
            </div>
          </div>

          {/* Tickets */}
          <div style={styles.ticketsCard}>
            <h2 style={styles.ticketsTitle}>Live Maintenance Log</h2>
            <div>
              {ticketsToShow.length > 0 ? (
                ticketsToShow.map((ticketMin, rowIndex) => {
                  const key = ticketKey(ticketMin);
                  const pr = ticketMin.priority || "High";
                  const st = ticketMin.status || "Open";
                  const attachmentsArray = Array.isArray(ticketMin.attachments) ? ticketMin.attachments : [];
                  const legacyEvidence = ticketMin.evidence || null;

                  // Badge from LIST doc (view=min)
                  const badgeInfo = buildBadgeFromListItem(ticketMin);
                  const badgeColors = badgeInfo ? badgeColorsForLevel(badgeInfo.level) : null;

                  // Expand/collapse state + full document
                  const isExpanded = expandedTicketKey === key;
                  const fullDoc = fullTicketCacheByKey[key] || ticketMin;

                  // Header text: issue if present, else a short sentence from summary (no asset)
                  const headerIssue =
                    ticketMin.issue ||
                    (ticketMin?.explanation?.summary
                      ? String(ticketMin.explanation.summary).split(/[.!?]\s/)[0].slice(0, 140)
                      : "—");

                  // Show details automatically when enrichment exists, or when toggled open
                  const hasEnrichment =
                    !!ticketMin?.explanation?.summary ||
                    (Array.isArray(ticketMin?.recommended_actions) && ticketMin.recommended_actions.length > 0);
                  const showInline = isExpanded || hasEnrichment;

                  return (
                    <div key={key || rowIndex} style={styles.ticketItem}>
                      <p>
                        <span style={priorityStyle(pr)}>{pr}</span>
                        <span style={statusStyle(st)}>{st}</span>
                        &nbsp;|&nbsp; <strong>Issue:</strong> {headerIssue}
                        {/* Badge — click to toggle extra details when you want to */}
                        {badgeInfo && (
                          <>
                            &nbsp;|&nbsp;
                            <button
                              onClick={() => onToggleTicketRow(ticketMin)}
                              title="Details"
                              style={{
                                background: badgeColors.bg,
                                color: badgeColors.fg,
                                border: `1px solid ${badgeColors.bd}`,
                                borderRadius: 16,
                                padding: "4px 10px",
                                fontSize: 12,
                                cursor: "pointer",
                                marginLeft: 8,
                                whiteSpace: "nowrap",
                              }}
                            >
                              {badgeInfo.text}
                            </button>
                          </>
                        )}
                      </p>

                      {/* Attachments (legacy) */}
                      {attachmentsArray.length > 0 && (
                        <p style={{ marginTop: 4 }}>
                          {attachmentsArray.map((attachmentItem, attachmentIdx) => (
                            <span key={attachmentIdx} style={chip(String(attachmentItem))}>
                              {String(attachmentItem)}
                            </span>
                          ))}
                        </p>
                      )}

                      {/* Legacy evidence — hide if enriched evidence exists, to avoid duplication */}
                      {legacyEvidence && !(Array.isArray(ticketMin?.explanation?.evidence) && ticketMin.explanation.evidence.length > 0) && (
                        <details style={{ marginTop: 6 }}>
                          <summary style={{ cursor: "pointer", color: "#1d4ed8", fontWeight: 600 }}>Evidence</summary>
                          <div style={{ paddingTop: 6 }}>
                            {legacyEvidence.stats && (
                              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "#0f172a" }}>
                                {"mean" in legacyEvidence.stats && (
                                  <li>
                                    Mean: <b>{Number(legacyEvidence.stats.mean).toFixed(2)}</b> kWh
                                  </li>
                                )}
                                {"p90" in legacyEvidence.stats && (
                                  <li>
                                    p90: <b>{Number(legacyEvidence.stats.p90).toFixed(2)}</b> kWh
                                  </li>
                                )}
                                {"min" in legacyEvidence.stats && "max" in legacyEvidence.stats && (
                                  <li>
                                    Range: <b>{Number(legacyEvidence.stats.min).toFixed(3)}</b>–<b>{Number(legacyEvidence.stats.max).toFixed(3)}</b> kWh
                                  </li>
                                )}
                              </ul>
                            )}
                            {Array.isArray(legacyEvidence.spikes) && legacyEvidence.spikes.length > 0 && (
                              <p style={{ fontSize: 13, color: "#0f172a", marginTop: 4 }}>
                                Spikes:{" "}
                                {legacyEvidence.spikes.slice(0, 3).map((spikeItem, spikeIdx) => (
                                  <span key={spikeIdx}>
                                    <b>{Number(spikeItem.v ?? spikeItem.value ?? spikeItem).toFixed(3)}</b>
                                    {spikeItem.ts ? ` @ ${spikeItem.ts}` : ""}
                                    {spikeIdx < Math.min(2, legacyEvidence.spikes.length - 1) ? ", " : ""}
                                  </span>
                                ))}
                              </p>
                            )}
                            {Array.isArray(legacyEvidence.kb_ids) && legacyEvidence.kb_ids.length > 0 && (
                              <p style={{ marginTop: 6 }}>
                                {legacyEvidence.kb_ids.slice(0, 6).map((kbItem, kbIdx) => (
                                  <span key={kbIdx} style={chip(String(kbItem))}>
                                    {String(kbItem)}
                                  </span>
                                ))}
                              </p>
                            )}
                            <p style={{ fontSize: 12, color: "#64748b", marginTop: 6 }}>
                              Analyzer: {legacyEvidence.analyzer || "—"}
                              &nbsp;|&nbsp; Analyzed at: {legacyEvidence.analyzedAt ? fmtUTC(legacyEvidence.analyzedAt) : "—"}
                            </p>
                          </div>
                        </details>
                      )}

                      {/* --- Inline details (auto when enriched, or when manually expanded) --- */}
                      {showInline && (() => {
                        // One-sentence "Why" (first sentence); safe fallback
                        const why = fullDoc?.explanation?.summary
                          ? String(fullDoc.explanation.summary).split(/[.!?]\s/)[0] + "."
                          : "Automated explanation not available for this ticket.";

                        // Up to 3 pieces of evidence from enrichment
                        const proofs =
                          Array.isArray(fullDoc?.explanation?.evidence) && fullDoc.explanation.evidence.length
                            ? fullDoc.explanation.evidence.slice(0, 3)
                            : [];

                        // Up to 2 recommended actions
                        const actions = Array.isArray(fullDoc?.recommended_actions)
                          ? fullDoc.recommended_actions.slice(0, 2)
                          : [];

                        // Optional sources
                        const sources = Array.isArray(fullDoc?.knowledge_sources) ? fullDoc.knowledge_sources : [];

                        // Context fields (no asset in UI)
                        const windowLbl =
                          fullDoc?.time_window?.start && fullDoc?.time_window?.end
                            ? `${new Date(fullDoc.time_window.start).toISOString().slice(11, 16)}–${new Date(fullDoc.time_window.end).toISOString().slice(11, 16)}Z`
                            : "—";
                        const padFromDoc = fullDoc?.padId ?? null;

                        return (
                          <div style={{ marginTop: 8, border: "1px solid #e5e7eb", borderRadius: 8, padding: 10, background: "#f8fafc" }}>
                            {/* Why */}
                            <p style={{ margin: "4px 0", color: "#0f172a" }}>
                              <strong>Why: </strong>{why}
                              {fullDoc?.explanation?.confidence != null ? ` (conf. ${Number(fullDoc.explanation.confidence).toFixed(2)})` : ""}
                            </p>

                            {/* Evidence */}
                            {proofs.length > 0 && (
                              <div style={{ margin: "6px 0" }}>
                                <strong>Evidence: </strong>
                                <ul style={{ margin: "4px 0 0 16px", color: "#0f172a" }}>
                                  {proofs.map((p, i) => (
                                    <li key={i}>{String(p)}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {/* Actions */}
                            {actions.length > 0 && (
                              <div style={{ margin: "6px 0" }}>
                                <strong>Actions: </strong>
                                <ul style={{ margin: "4px 0 0 16px", color: "#0f172a" }}>
                                  {actions.map((a, i) => (
                                    <li key={i}>
                                      {a.action}
                                      {a.target ? ` — target: ${a.target}` : ""}
                                      {typeof a.eta_hours === "number" ? ` — ETA: ${a.eta_hours}h` : ""}
                                      {typeof a.sla_hours === "number" ? ` — SLA: ${a.sla_hours}h` : ""}
                                      {a.state ? ` — state: ${a.state}` : ""}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {/* Sources */}
                            {sources.length > 0 && (
                              <div style={{ fontSize: 12, color: "#334155", marginTop: 6 }}>
                                <strong>Sources:</strong>
                                <ul style={{ margin: "4px 0 0 18px" }}>
                                  {sources.map((s, i) => (
                                    <li key={i}>
                                      {s.title}
                                      {s.url ? (
                                        <>
                                          {" "}
                                          —{" "}
                                          <a href={s.url} target="_blank" rel="noreferrer">
                                            open
                                          </a>
                                        </>
                                      ) : null}
                                      {s.snippet ? (
                                        <>
                                          {" "}
                                          — <em>{s.snippet}</em>
                                        </>
                                      ) : null}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {/* Context (no asset) */}
                            <div style={{ fontSize: 12, color: "#64748b", marginTop: 8 }}>
                              <strong>Context: </strong>
                              {`Window ${windowLbl}`}
                              {padFromDoc ? ` · PAD ${padFromDoc}` : ""}
                            </div>
                          </div>
                        );
                      })()}

                      <p style={{ fontSize: "0.8rem", color: "#64748b" }}>
                        Ticket #{ticketMin.ticket_id || ticketMin._id || "—"} created {fmtUTC(ticketMin.createdAt)}
                      </p>
                    </div>
                  );
                })
              ) : (
                <p>No maintenance tickets created yet.</p>
              )}
            </div>
          </div>

        </main>
      )}
    </div>
  );
}

export default App;
