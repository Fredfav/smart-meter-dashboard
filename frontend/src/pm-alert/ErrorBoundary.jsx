import React from "react";

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    // Useful during the demo to see the actual root cause
    // eslint-disable-next-line no-console
    console.error("[PmAlertPanel] render error:", error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{
          position: "fixed", right: 12, bottom: 12, zIndex: 2000,
          background: "#fef2f2", color: "#7f1d1d", border: "1px solid #fecaca",
          padding: "10px 12px", borderRadius: 8, maxWidth: 520
        }}>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>PM drawer crashed</div>
          <div style={{ fontSize: 12, whiteSpace: "pre-wrap" }}>
            {String(this.state.error?.message || this.state.error)}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
