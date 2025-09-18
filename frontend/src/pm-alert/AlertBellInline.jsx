import React from "react";

/** Inline bell for the grey header bar */
export default function AlertBellInline({ hasAlert, count = 0, onClick }) {
  if (!hasAlert) return null; // show only when there is at least one Open alert

  return (
    <button
      onClick={onClick}
      title={`${count} predictive maintenance alert${count > 1 ? "s" : ""}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 36,
        height: 36,
        borderRadius: 999,
        border: "1px solid #fecaca",
        background: "#ef4444",
        color: "#fff",
        boxShadow: "0 2px 6px rgba(239,68,68,0.35)",
        cursor: "pointer",
        outline: "none",
        marginLeft: 12
      }}
    >
      <span style={{ fontSize: 18, lineHeight: 1 }}>🔔</span>
      {count > 0 && (
        <span
          style={{
            position: "relative",
            top: -10,
            left: -6,
            background: "#b91c1c",
            color: "#fff",
            borderRadius: 999,
            fontSize: 10,
            minWidth: 16,
            height: 16,
            lineHeight: "16px",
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
