import React, { useEffect, useMemo, useState } from "react";

/* ---------- helpers ---------- */
function getExec(executed, name) {
  if (!Array.isArray(executed)) return null;
  return executed.find(x => String(x.function || "") === name) || null;
}
const Box = ({ children }) => (
  <div style={{ border: "1px solid #e2e8f0", borderRadius: 10, padding: 12, background: "#f8fafc" }}>
    {children}
  </div>
);
function safeStringify(obj) {
  try {
    const seen = new WeakSet();
    return JSON.stringify(
      obj,
      (k, v) => {
        if (typeof v === "bigint") return Number(v);
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      2
    );
  } catch {
    try { return JSON.stringify(String(obj)); } catch { return "{}"; }
  }
}

/* ---------- plan cards (show results inline) ---------- */
function PlanCards({ actions, assetId, execData }) {
  let control = null, ticket = null;
  if (Array.isArray(actions)) {
    for (const a of actions) {
      const fn = String(a.function || "");
      if (!control && fn === "control_simulator") control = a;
      if (!ticket && fn === "create_maintenance_ticket") ticket = a;
    }
  }
  if (!control) control = { function: "control_simulator", args: { action: "reduce_load", meterId: assetId, value: 0.25 } };
  if (!ticket)  ticket  = { function: "create_maintenance_ticket", args: { assetId, issue: "Abnormal trend with numeric evidence.", priority: "High", attachments: [] } };

  const pct = typeof control.args?.value === "number" ? Math.round(control.args.value * 100) : 25;
  const ctlMeter = control.args?.meterId || assetId || "asset";
  const tPr  = ticket.args?.priority || "High";
  const tAtt = (Array.isArray(ticket.args?.attachments) ? ticket.args.attachments : []).slice(0, 2);

  const executed = execData?.executed_actions || execData?.executedActions || [];
  const ctlRes = getExec(executed, "control_simulator");
  const tktRes = getExec(executed, "create_maintenance_ticket");
  const ticketId =
    execData?.ticketId ||
    tktRes?.response?.body?._id ||
    tktRes?.response?.body?.id ||
    tktRes?.response?.body?.ticketId ||
    null;

  const okBadge = (good) => (
    <span style={{
      marginLeft: 8, padding: "2px 8px", borderRadius: 999,
      border: `1px solid ${good ? "#86efac" : "#fecaca"}`,
      background: good ? "#ecfdf5" : "#fef2f2",
      color: good ? "#065f46" : "#7f1d1d", fontSize: 12, fontWeight: 700
    }}>{good ? "OK" : "Error"}</span>
  );

  const truthy = (v) =>
    v === true || v === 1 || v === "1" ||
    String(v).toLowerCase() === "true" ||
    String(v).toLowerCase() === "ok" ||
    String(v).toLowerCase() === "success" ||
    String(v).toLowerCase() === "completed";

  const falsy = (v) =>
    v === false || v === 0 || v === "0" ||
    String(v).toLowerCase() === "false" ||
    String(v).toLowerCase() === "fail" ||
    String(v).toLowerCase() === "failed" ||
    String(v).toLowerCase() === "error";

  const getStatus = (a) =>
    (typeof a?.status === "number" && a.status) ||
    (typeof a?.response?.status === "number" && a.response.status) ||
    (typeof a?.response?.statusCode === "number" && a.response.statusCode) ||
    (typeof a?.response?.body?.status === "number" && a.response.body.status) ||
    undefined;

  const bodySaysOk = (a) => {
    const b = a?.response?.body ?? a?.body ?? a?.result ?? {};
    return truthy(b.success) || truthy(b.ok) || truthy(b.executed) || truthy(b.completed);
  };

  const isOk = (a) => {
    const st = getStatus(a);
    if (a?.ok === true) return true;
    if (typeof st === "number" && st >= 200 && st < 300) return true;
    if (bodySaysOk(a)) return true;
    if (a?.ok === false) return false;
    if (typeof st === "number" && st >= 400) return false;
    return false; // default to false if ambiguous in the UI badge
  };

  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 10 }}>
      {/* Reduce Load */}
      <div style={{ background:"#e0f2fe", border:"1px solid #7dd3fc", borderRadius:10, padding:12 }}>
        <div style={{ fontWeight:900, marginBottom:4, color:"#0c4a6e" }}>
          Reduce Load {ctlRes && okBadge(isOk(ctlRes))}
        </div>
        <div style={{ color:"#0c4a6e" }}>
          Set <b>{ctlMeter}</b> to <b>{pct}%</b> for 2–5 minutes to stabilize.
        </div>
        {ctlRes && (
          <div style={{ marginTop: 8, fontSize: 12, color: "#0f172a" }}>
            {typeof ctlRes.status === "number" && <>HTTP {ctlRes.status}</>}
            {typeof ctlRes.response?.body?.success === "boolean" && <> · success: <b>{String(ctlRes.response.body.success)}</b></>}
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: "pointer", color: "#2563eb" }}>Raw</summary>
              <pre style={{ margin: 0, marginTop: 6, fontSize: 12, overflowX: "auto" }}>
{safeStringify(ctlRes.response?.body ?? ctlRes.response ?? ctlRes)}
              </pre>
            </details>
          </div>
        )}
      </div>

      {/* Create Ticket */}
      <div style={{ background:"#ecfdf5", border:"1px solid #86efac", borderRadius:10, padding:12 }}>
        <div style={{ fontWeight:900, marginBottom:4, color:"#064e3b" }}>
          Create Ticket {tktRes && okBadge(isOk(tktRes))}
        </div>
        <div style={{ color:"#064e3b" }}>
          <b>{tPr}</b> priority with numeric evidence{tAtt.length ? <> (KB: {tAtt.join(", ")}).</> : "."}
        </div>
        {tktRes && (
          <div style={{ marginTop: 8, fontSize: 12, color: "#0f172a" }}>
            {typeof tktRes.status === "number" && <>HTTP {tktRes.status}</>}
            {ticketId && <> · ticket: <b>{ticketId}</b></>}
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: "pointer", color: "#2563eb" }}>Raw</summary>
              <pre style={{ margin: 0, marginTop: 6, fontSize: 12, overflowX: "auto" }}>
{safeStringify(tktRes.response?.body ?? tktRes.response ?? tktRes)}
              </pre>
            </details>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- main panel ---------- */
export default function PmAlertPanel({
  open,
  alerts = [],
  index = 0,
  apiBase = "",
  onClose,
  onAfterAction,
  onIndexChange,
  padHint,            // <-- prefer THIS
  padBalance,         // { padId, summary{...}, series: [...] }
  onOpenPadDrawer,
  disableBackdropClose=false
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [execData, setExecData] = useState(null);

  const base = apiBase ? apiBase.replace(/\/$/, "") : "";
  const execUrl = `${base}/api/ExecuteAlertPlan`;
  const ackUrl  = `${base}/api/AckAlert`;

  if (!open || !alerts || alerts.length === 0) return null;

  const safeIndex = Math.min(Math.max(index, 0), alerts.length - 1);
  const alert = alerts[safeIndex];

  useEffect(() => { setExecData(null); setErr(null); }, [alert?._id]);

  const meta = useMemo(() => {
    if (!alert) return null;
    const raw = alert?.evidence?.raw ?? alert?.evidence ?? alert?.payload?.evidence ?? alert?.payload ?? {};
    const assetId = alert?.assetId ?? raw?.assetId ?? alert?.meterId ?? raw?.meterId ?? "";
    const level   = raw?.overall_level ?? alert?.overall_level ?? alert?.level ?? "";
    const rNum    = Number(raw?.overall_risk ?? alert?.overall_risk ?? alert?.risk ?? NaN);
    const risk    = Number.isFinite(rNum) ? rNum : null;
    const tops    = Array.isArray(raw?.metric_toplist) ? raw.metric_toplist
                   : Array.isArray(alert?.metric_toplist) ? alert.metric_toplist : [];
    const troubleshootUrl =
      raw?.troubleshooting_report_url ?? alert?.troubleshooting_report_url ?? null;
    const windowMin = raw?.window_min ?? alert?.window_min ?? raw?.windowMin ?? 120;
    const createdAt = alert?.createdAt || null;
    const proposed =
      Array.isArray(alert?.proposed_actions) ? alert.proposed_actions :
      Array.isArray(alert?.evidence?.proposed_actions) ? alert.evidence.proposed_actions :
      [
        { function: "control_simulator", args: { action: "reduce_load", meterId: assetId, value: 0.25 } },
        { function: "create_maintenance_ticket", args: { assetId, priority: level === "Critical" ? "Critical" : "High", attachments: tops.map(t => t.name), issue: "Abnormal trend with numeric evidence." } }
      ];
    const title = alert?.issue || (level ? `PM alert: ${level} risk${risk!=null?` (${risk}/100)`:``}` : "Predictive Maintenance Alert");
    return { assetId, level, risk, tops, troubleshootUrl, windowMin, createdAt, title, proposed };
  }, [alert]);

async function approveAndExecute() {
    if (!alert?._id) return;
    setBusy(true); setErr(null);
    try {
      // --- START OF ADDITIONS ---
      // 1. Target the correct backend function
      const execUrl = `${base}/api/RecordExecutionImpact`;

      // 2. Send the complete data payload the function needs
      const bodyPayload = {
        id: alert._id,
        padId: padHint,
        meterId: meta?.assetId,
        action: "reduce_load", // Default action from plan
        derate_pct: 0.25,
        duration_min: 5,
        e_in_kW_avg: padBalance?.summary?.E_in_kW,
        agentRunId: alert?.agentRunId || null,
        ticketId: execData?.ticketId || null,
        context: {
          alert_issue: meta?.title,
          alert_level: meta?.level,
          alert_risk: meta?.risk
        }
      };
      // --- END OF ADDITIONS ---

      const res  = await fetch(execUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // 3. Use the new payload
        body: JSON.stringify(bodyPayload)
      });

      // --- ALL CODE BELOW THIS LINE IS YOUR ORIGINAL, UNCHANGED LOGIC ---
      const text = await res.text();
      let body; try { body = JSON.parse(text); } catch { body = { raw: text, status: res.status }; }
      if (!res.ok) throw new Error(body?.error || `Execute failed (${res.status})`);

      // normalize results
      const candidateArrays = [
        body?.evidence?.executed_actions,
        body?.evidence?.executedActions,
        body?.executed_actions,
        body?.actions,
        body?.result?.executed_actions,
        body?.result?.actions
      ];
      const rawExec = candidateArrays.find((arr) => Array.isArray(arr)) || [];

      const truthy = (v) =>
        v === true || v === 1 || v === "1" ||
        String(v).toLowerCase() === "true" ||
        String(v).toLowerCase() === "ok" ||
        String(v).toLowerCase() === "success" ||
        String(v).toLowerCase() === "completed";

      const falsy = (v) =>
        v === false || v === 0 || v === "0" ||
        String(v).toLowerCase() === "false" ||
        String(v).toLowerCase() === "fail" ||
        String(v).toLowerCase() === "failed" ||
        String(v).toLowerCase() === "error";

      const getStatus = (a) =>
        (typeof a?.status === "number" && a.status) ||
        (typeof a?.response?.status === "number" && a.response.status) ||
        (typeof a?.response?.statusCode === "number" && a.response.statusCode) ||
        (typeof a?.response?.body?.status === "number" && a.response.body.status) ||
        undefined;

      const bodySaysOk = (a) => {
        const b = a?.response?.body ?? a?.body ?? a?.result ?? {};
        return truthy(b.success) || truthy(b.ok) || truthy(b.executed) || truthy(b.completed);
      };

      const bodySaysFail = (a) => {
        const b = a?.response?.body ?? a?.body ?? a?.result ?? {};
        return falsy(b.success) || falsy(b.ok) || falsy(b.executed) || falsy(b.completed);
      };

      const hasErrorFlag = (a) => !!(a?.error || a?.reason || a?.response?.body?.error || a?.response?.body?.message);

      const overallHttpOk = res.status >= 200 && res.status < 300;
      const inferOk = (a) => {
        const st = getStatus(a);
        if (a?.ok === true) return true;
        if (typeof st === "number" && st >= 200 && st < 300) return true;
        if (bodySaysOk(a)) return true;
        if (a?.ok === false) return false;
        if (typeof st === "number" && st >= 400) return false;
        if (bodySaysFail(a) || hasErrorFlag(a)) return false;
        return overallHttpOk;
      };

      const proposedFns = Array.isArray(meta?.proposed) ? meta.proposed.map(p => String(p?.function || "")) : [];
      const norm = (a = {}, idx = 0) => {
        const primary =
          a.function || a.name || a.action || a.tool || a.type ||
          a?.args?.function || a?.args?.action || "";
        const fallback = proposedFns[idx] || "action";
        const fnName = String(primary || fallback);

        return {
          function: fnName,
          ok: inferOk(a),
          status: getStatus(a),
          response: a.response || (a.body ? { body: a.body } : undefined),
          args: a.args,
          error: a.error,
          reason: a.reason
        };
      };

      const executed_actions = rawExec.map((a, i) => norm(a, i));
      const ticketId =
        body?.ticketId ||
        body?.evidence?.ticketId ||
        executed_actions.find((x) => x.function === "create_maintenance_ticket")?.response?.body?._id ||
        null;

      setExecData({
        ok: true,
        status: res.status,
        raw: body,
        executed_actions,
        ticketId
      });

      onAfterAction && onAfterAction({ type: "executed", id: alert._id, ticketId });
    } catch (e) {
      setExecData({ ok:false, error: String(e?.message || e) });
      setErr(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  }

  async function dismissAlert() {
    if (!alert?._id) return;
    setBusy(true); setErr(null);
    try {
      const res = await fetch(ackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: alert._id })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `Dismiss failed (${res.status})`);
      onAfterAction && onAfterAction({ type: "dismissed", id: alert._id });
      onClose && onClose();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  const box = "1px solid #e2e8f0";
  const hasPrev = safeIndex > 0;
  const hasNext = safeIndex + 1 < alerts.length;

const renderPadBalanceChip = () => {
    // Prefer alert padHint first
    const pad = (padHint || padBalance?.padId || "").replace(/^pad[-\s]?/i, "").toUpperCase();
    
    // ** THE FIX: Read delta_pct and status from the top level of padBalance **
    const have = typeof padBalance?.delta_pct === "number";
    const delta = have ? `${padBalance.delta_pct.toFixed(1)}%` : "…";
    const status = (padBalance?.status || "OK").toUpperCase();
    const icon = have ? (status === "OK" ? "🟢" : status === "WATCH" ? "🟠" : "🔴") : "⏳";

    return (
      <div style={{ display:"flex", alignItems:"center", gap:8, marginTop:6 }}>
        <span>Pad balance:</span>
        <button
          title="Δ = |Inlet − Allocated| / Inlet"
          onClick={() => onOpenPadDrawer && onOpenPadDrawer()}
          style={{ padding:"4px 10px", borderRadius:8, border:"1px solid #cbd5e1", background:"#f1f5f9", cursor:"pointer" }}
        >
          {icon} {`Pad-${pad || "?"} ${status} (Δ ${delta})`}
        </button>
        <a
          href="#"
          onClick={(e)=>{ e.preventDefault(); onOpenPadDrawer && onOpenPadDrawer(); }}
          style={{ color:"#1d4ed8", fontSize:12 }}
        >
          View reconciliation
        </a>
      </div>
    );
  };

  return (
    <div>
      {/* Backdrop (optional close) */}
      <div
        onClick={() => { if (!disableBackdropClose && onClose) onClose(); }}
        style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.45)", zIndex: 1990 }}
        aria-hidden="true"
      />
      {/* Panel */}
      <aside
        style={{
          position: "fixed",
          top: 0, right: 0,
          width: 420, maxWidth: "92vw",
          height: "100vh",
          background: "#fff",
          borderLeft: box,
          boxShadow: "-12px 0 32px rgba(0,0,0,0.08)",
          zIndex: 2000,
          display: "flex",
          flexDirection: "column"
        }}
      >
        {/* Header with nav */}
        <div style={{ padding: "1rem", borderBottom: box, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 20 }}>🔧</span>
            <h3 style={{ margin: 0, fontSize: 18, color: "#0f172a" }}>{meta?.title}</h3>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={() => hasPrev && onIndexChange && onIndexChange(safeIndex - 1)} disabled={!hasPrev}
              aria-label="Previous alert" style={{ border: box, background: "#f8fafc", borderRadius: 8, padding: "4px 8px", cursor: hasPrev ? "pointer" : "not-allowed" }}>←</button>
            <div style={{ fontSize: 12, color: "#64748b" }}>{alerts.length ? `${safeIndex + 1} / ${alerts.length}` : ""}</div>
            <button onClick={() => hasNext && onIndexChange && onIndexChange(safeIndex + 1)} disabled={!hasNext}
              aria-label="Next alert" style={{ border: box, background: "#f8fafc", borderRadius: 8, padding: "4px 8px", cursor: hasNext ? "pointer" : "not-allowed" }}>→</button>
            <button onClick={onClose} aria-label="Close" style={{ border: 0, background: "transparent", fontSize: 22, lineHeight: 1, cursor: "pointer", color: "#64748b" }}>×</button>
          </div>
        </div>

        {/* Body */}
        <div style={{ padding: "1rem", overflow: "auto" }}>
          <p style={{ marginTop: 0, color: "#334155" }}>
            Asset <strong>{meta?.assetId || "—"}</strong> in a {meta?.windowMin ?? 120} min window.
            {meta?.risk != null && <> Current risk <strong>{meta.risk}</strong>.</>}
            {meta?.level && <> Level <strong>{meta.level}</strong>.</>}
            {meta?.createdAt && <> Opened <time dateTime={meta.createdAt}>{new Date(meta.createdAt).toLocaleString()}</time>.</>}
          </p>

          {/* Top signals */}
          {Array.isArray(meta?.tops) && meta.tops.length > 0 && (
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 6 }}>Top signals</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {meta.tops.map((t, i) => (
                  <span key={`${t?.name || "metric"}-${i}`} style={{
                    padding: "6px 10px",
                    border: "1px solid #e2e8f0", borderRadius: 999,
                    background: "#f8fafc",
                    fontSize: 12, color: "#111827"
                  }}>
                    {(t?.name || "metric").toString()} · r={t?.risk ?? "?"}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Pad balance chip is now outside the "Top signals" block */}
          {(padHint || padBalance) && renderPadBalanceChip()}

          {/* Plan cards with inline results */}
          <PlanCards actions={meta?.proposed} assetId={meta?.assetId} execData={execData} />

          {meta?.troubleshootUrl && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "#475569", marginBottom: 6 }}>Troubleshooting</div>
              <a href={meta.troubleshootUrl} target="_blank" rel="noreferrer" style={{ color: "#2563eb", textDecoration: "none" }}>
                Open Fabric / Power BI report →
              </a>
            </div>
          )}

          {err && <Box><div style={{ color: "#b91c1c" }}>{err}</div></Box>}

          {/* Executed actions block */}
          {execData && (
            <div
              style={{
                marginTop: 10,
                background: execData.ok ? "#ecfdf5" : "#fef2f2",
                border: `1px solid ${execData.ok ? "#bbf7d0" : "#fecaca"}`,
                padding: 12,
                borderRadius: 6
              }}
            >
              <div style={{ fontWeight: 700, color: execData.ok ? "#065f46" : "#7f1d1d", marginBottom: 6 }}>
                Executed Actions
              </div>

              {Array.isArray(execData.executed_actions) && execData.executed_actions.length > 0 ? (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {execData.executed_actions.map((a, i) => (
                    <li key={i}>
                      <b>{a.function}</b> — {a.ok ? "OK" : "Failed"}
                      {typeof a.status === "number" ? ` (status ${a.status})` : ""}
                    </li>
                  ))}
                </ul>
              ) : (
                <pre style={{ margin: 0, marginTop: 6, fontSize: 12, overflowX: "auto" }}>
                  {typeof execData.raw === "string" ? execData.raw : JSON.stringify(execData.raw, null, 2)}
                </pre>
              )}

              {execData.ticketId && (
                <div style={{ marginTop: 6, fontSize: 12, color: "#064e3b" }}>
                  Ticket: <b>{execData.ticketId}</b>
                </div>
              )}
            </div>
          )}

        </div>

        {/* Footer */}
        <div style={{ padding: "1rem", borderTop: box, display: "flex", gap: 12 }}>
          <button onClick={approveAndExecute} disabled={busy}
            style={{ padding: "10px 14px", background: busy ? "#93c5fd" : "#3b82f6", color: "#fff", border: 0, borderRadius: 10, cursor: busy ? "not-allowed" : "pointer", fontWeight: 600 }}>
            Approve & Execute
          </button>
          <button onClick={dismissAlert} disabled={busy}
            style={{ padding: "10px 14px", background: "#f3f4f6", color: "#111827", border: "1px solid #e2e8f0", borderRadius: 10, cursor: busy ? "not-allowed" : "pointer", fontWeight: 600 }}>
            Dismiss
          </button>
        </div>
      </aside>
    </div>
  );
}
