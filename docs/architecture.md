# Architecture · Smart meter operations dashboard

## Services

| Component | Role |
|-----------|------|
| `frontend/` | Vite + React dashboard (dev port 5173) |
| `functions-project/` | Azure Functions API (`/api/*`) |
| `Simulator/` | Python IoT device simulator |
| MongoDB Atlas | Time-series ingest, rollups, impact facts |
| Azure IoT Hub | D2C telemetry and C2D control |
| Optional | Azure AI Foundry agent, Static Web Apps, Fabric/OneLake |

## Main Functions

| Function | Purpose |
|----------|---------|
| `GetMeterList` / `GetMeterData` | Meter filters and chart series |
| `GetPadBalance` | Pad reconciliation (kWh and avg kW) |
| `AutonomousAgent` | Plan / execute orchestration |
| `ControlSimulator` | IoT Hub C2D using service policy |
| `RecordExecutionImpact` | Persist USD / CO₂e impact facts |
| `GetMaintenance*` / alerts | Tickets and alert workflows |
| `SearchKnowledgeBase` | Optional RAG over knowledge docs |

## MongoDB features used

- Time-series collection for raw `meter_readings`
- Regular collections for `pad_minute_rollup` and `pad_daily_rollup` (BI-friendly)
- Impact / maintenance fact documents
- Optional Atlas Scheduled Triggers for rollups

## Where proofs come from

| Claim | Proof |
|-------|-------|
| Live telemetry | Documents arriving in `meter_readings` while the simulator runs |
| Pad reconciliation | `GetPadBalance` + rollup collection contents in Compass |
| Control executed | IoT Hub C2D + simulator reaction + impact document |
| BI path | Regular rollups (not the time-series collection) mirrored when Fabric is enabled |
