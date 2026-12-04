# Smart meter operations dashboard · Demo script

## Before the session

- Atlas reachable; minute rollup trigger (or equivalent) producing `pad_minute_rollup` rows.
- Functions and frontend running (local `7071` / `5173` or deployed SWA).
- Simulator online with a device connection string; `CONTROL_DEVICE_ID` matches.
- Open the dashboard and confirm meters and charts populate.

## The story

### Act 1 — Live ops picture

1. Show charts (raw + curated overlay) and the alert panel.
2. Open Pad Balance for a pad (for example `pad-3`): inlet vs allocated, Δ%.
3. Verbatim: "Telemetry is in Atlas time-series; the balance view reads regular rollups built for BI speed."

### Act 2 — Analyze, approve, execute

1. Run Analyze so the agent proposes a safe play (derate).
2. Approve & Execute; narrate IoT Hub cloud-to-device control hitting the simulator.
3. Verbatim: "Human approval gates control. The device command is real IoT Hub C2D."

### Act 3 — Impact and auditability

1. Show impact logging (USD and CO₂e) and any header KPI strip.
2. Optionally open Fabric / OneLake mirrors of regular rollups if configured.
3. Verbatim: "Each execution leaves a fact in MongoDB you can reuse in BI."

### Finale

1. Return to Pad Balance / charts to show the operational loop closed.
2. Close on agent-aware ops with an auditable data plane on Atlas.

## Honesty rules for the room

- Savings factors are configured model parameters, not utility invoices.
- AI Foundry and Fabric are optional; say so if a tenant lacks them.
- Simulator assets are synthetic devices publishing through a real IoT Hub path when configured.

## If something fails live

- No control: check device id alignment; say you will retry after fixing `CONTROL_DEVICE_ID`.
- Empty pad balance: switch to charts and tickets while rollups catch up.
- Agent unavailable: narrate the manual maintenance ticket path and impact logging.
