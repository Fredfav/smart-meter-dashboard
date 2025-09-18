import React from "react";

/**
 * Red bell shown only when there are alerts.
 * Click -> caller opens the panel.
 */
export default function AlertBell({ hasAlert, count = 0, onClick }) {
  if (!hasAlert) return null; // show only when there is at least one Open alert

  return (
    <button
      onClick={onClick}
      title={`${count} predictive maintenance alert${count > 1 ? "s" : ""}`}
      style={{
        position: "fixed",
        top: 16,
        right: 16,
        zIndex: 1000,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 42,
        height: 42,
        borderRadius: 999,
        border: "1px solid #fecaca",
        background: "#ef4444",         // red
        color: "#fff",
        boxShadow: "0 4px 12px rgba(239,68,68,0.4)",
        cursor: "pointer",
        outline: "none"
      }}
    >
      <span style={{ fontSize: 20, lineHeight: 1 }}>🔔</span>
      {count > 0 && (
        <span
          style={{
            position: "absolute",
            top: -4,
            right: -4,
            background: "#b91c1c",
            color: "#fff",
            borderRadius: 999,
            fontSize: 11,
            minWidth: 18,
            height: 18,
            lineHeight: "18px",
            textAlign: "center",
            padding: "0 4px",
            border: "1px solid #fecaca"
          }}
        >
          {count > 9 ? "9+" : String(count)}
        </span>
      )}
    </button>
  );
}
