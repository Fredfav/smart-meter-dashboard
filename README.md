# Smart meter operations dashboard

Real-time pad telemetry, an agent-assisted control loop, and auditable impact logging on MongoDB Atlas with Azure Functions and IoT Hub.

## The story

Live meter data drifts. An operations agent analyzes the pad, proposes a safe derate, a human approves, IoT Hub cloud-to-device control executes on the simulator, and MongoDB records USD and CO₂e impact while pad balance rollups reconcile inlet versus allocated energy.

## What is real

- MongoDB Atlas time-series ingest (`meter_readings`) and regular rollup collections.
- Azure Functions API used by the Vite dashboard.
- Azure IoT Hub device-to-cloud telemetry and cloud-to-device control against the Python simulator.
- Optional Azure AI Foundry agent and Fabric/OneLake mirroring are integrations when configured; without them, plan/execute and BI slides are limited or skipped.
- Impact USD/CO₂e use configured factors (`LOSS_PER_HOUR_USD`, `CO2E_PER_MWH`); they are modeled savings, not metered utility bills.

## Architecture

See [docs/architecture.md](docs/architecture.md).

- `frontend/`: Vite + React dashboard (dev http://localhost:5173).
- `functions-project/`: Azure Functions (`GetMeterData`, `GetPadBalance`, `AutonomousAgent`, `ControlSimulator`, `RecordExecutionImpact`, …).
- `Simulator/`: Python IoT device simulator.
- MongoDB: time-series raw + `pad_minute_rollup` / `pad_daily_rollup` + `maintenance_impacts`.

## Run modes

| Mode | Notes |
|------|--------|
| `atlas` | Required for the MongoDB data plane. |
| `hybrid` | Atlas + Azure Functions / IoT Hub / optional AI Foundry and Fabric. |
| `self-managed` | Local Functions (`func start`) + local frontend + simulator; still needs Atlas (and IoT Hub for control). |

## Prerequisites

- Mac Apple Silicon with Node.js 18+, Python 3.11+, Azure Functions Core Tools (for local Functions).
- MongoDB Atlas cluster (network access + database user).
- Azure subscription pieces used by your run: Function App and/or local Functions, IoT Hub device + service policy, optional Static Web Apps, AI Foundry, Fabric.

## Configure

Copy `.env.example` values into the right places:

- `frontend/.env.development` → `VITE_API_BASE_URL=http://localhost:7071/api`
- `functions-project/local.settings.json` (or Azure App Settings) → MongoDB and IoT Hub keys
- Simulator env → `IOTHUB_DEVICE_CONNECTION_STRING` (device connection string, not the service policy)

Never commit `.env`, `local.settings.json` secrets, or device keys.

## Start, stop, reset

Local loop (three terminals):

```bash
# Frontend
cd frontend && npm ci
echo "VITE_API_BASE_URL=http://localhost:7071/api" > .env.development
npm run dev    # http://localhost:5173

# Functions (from functions-project/)
func start     # http://localhost:7071/api

# Simulator
cd Simulator
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
export IOTHUB_DEVICE_CONNECTION_STRING='HostName=...;DeviceId=...;SharedAccessKey=...'
python smart_meter_simulator.py
```

Stop each process with Ctrl+C. Reset demo data by clearing or reseeding the Atlas collections you use for the take (and restarting the simulator). There is no single `./reset.sh` in this repo.

Cloud deploy notes (SWA, Function zip deploy, optional Container Apps simulator) stay in the historical sections of prior README revisions; prefer your existing Azure resource names and tokens.

## Verify outside the application

- Compass: `meter_readings` (time-series), `pad_minute_rollup`, `maintenance_impacts`.
- Call `GET http://localhost:7071/api/GetMeterList` and `GetPadBalance?padId=pad-3&window=15m`.
- Confirm IoT Hub shows device messages when the simulator runs.
- After Approve & Execute, a new impact document should appear in MongoDB.

## Known limits

- Pad balance needs minute rollups populated (Atlas Scheduled Trigger or equivalent).
- Modeled USD/CO₂e factors are configuration, not invoice-grade measurement.
- CORS: either allow the SWA origin on Functions or proxy `/api/*` through Static Web Apps.
- Uncommitted local Function experiments must not be confused with what is deployed.

## If something fails live

| Symptom | Recovery |
|---------|----------|
| Simulator `KeyError('DeviceId')` | You passed a service string; use a device connection string. |
| Control not received | `CONTROL_DEVICE_ID` must match the simulator device id. |
| Pad Balance zeros | Minute rollup empty or wrong `PAD_ROLLUP_COLLECTION`. |
| Browser CORS errors | Enable Functions CORS or use the SWA `/api/*` proxy. |
| No chart data | Check `MONGODB_URI` / `COLLECTION_NAME` and that the simulator is writing. |
