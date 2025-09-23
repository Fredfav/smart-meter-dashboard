# Leafy Smart Meters – Agent-Aware Energy Operations

MongoDB • Azure Functions • Azure IoT Hub • Azure Static Web Apps • Microsoft Fabric • Azure AI Foundry (Agents) • Python • JavaScript

## What this is
A production-style demo for Energy / Oil & Gas showing how **agent-aware ops** prevent incidents and reduce losses. It couples **real-time telemetry** with an **AI Field Operations Agent** to: detect drift, propose safe actions (e.g., compressor derate), require approval, **execute control** via IoT Hub C2D, and record **auditable impact** (USD & CO₂e). A **Pad Balance** widget reconciles inlet vs. allocated energy and exposes a clean KPI surface for BI/Fabric.

By the end of this guide, you’ll run a full stack capable of:

- **Real-time Ops Detection**: drift & condition signals from live simulator
- **Agentic Orchestration**: Azure AI Foundry agent proposes/executes safe plays
- **Human-in-the-loop Control**: Approve & Execute → IoT Hub C2D
- **Pad Energy Reconciliation**: minute & daily rollups with Δ% and power/energy views
- **Impact Logging**: per-execution USD saved & CO₂e avoided for BI/Fabric
- **Fabric-Ready Tables**: rollups mirrored to OneLake for “money slides”

---

## Architecture Overview

**Frontend** (`/frontend`, Vite + React, SWA)  
- Dashboard with charts (raw + curated overlay), **Story Beat** strip, **Pad Balance** mini + drawer, alert panel.  
- Calls Azure Functions (`/api/*`) and optionally SWA proxy.

**Functions Backend** (`/functions-project`, Node.js on Azure Functions)  
- `GetMeterData`, `GetMeterList`, `GetMaintenance`, Alerts, **AutonomousAgent**, **ControlSimulator** (IoT C2D).  
- **GetPadBalance** integrates power over window (kWh) and reports both kWh & avg kW.  
- **RecordExecutionImpact** logs every executed action (USD & CO₂e) to MongoDB.  
- (Optional) **GetFleetKPI**, **GetImpactSeries** for header strip & BI.

**Telemetry** (`/Simulator`, Python)  
- IoT device simulator publishing to IoT Hub; supports **derate** control (WebSockets, port 443).

**Data** (MongoDB Atlas)  
- **Time-Series** raw: `meter_readings` (unchanged write path).  
- **Regular rollups** for BI & speed: `pad_minute_rollup`, `pad_daily_rollup`.  
- **Impacts** fact: `maintenance_impacts` (one row per execution).

**Rollup Scheduler** (choose one)  
- **Atlas Scheduled Triggers** (recommended) roll up TS → regular collections (per-minute & daily).  
- Or **Azure Functions Timer** (if you prefer Azure-side scheduling).

**Reporting** (Microsoft Fabric / OneLake)  
- Mirror **regular** rollups (minute & daily) and build BI pages (Pad reconciliation, Savings over time).

---

## Prerequisites

- **MongoDB Atlas** cluster (Network access + DB user).  
- **Azure** subscription with: Function App, Static Web App, IoT Hub, (optional) ACR & Container Apps.  
- **Node.js 18+**, **Python 3.11+**.  
- (Optional) **Azure AI Foundry** agent configured for orchestration.  
- (Optional) **Microsoft Fabric** workspace (to mirror rollups for BI).

---

## Repository Layout

```
frontend/                  # Vite + React (+ Chart.js)
  src/App.jsx              # Dashboard, Story Beat, Pad Balance
  src/api.js               # API helper (prod/localhost compatible)
  staticwebapp.config.json # SWA proxy (routes /api/* → Functions), copied to dist on build
functions-project/         # Azure Functions (Node, CommonJS)
  GetMeterData/            # Chart data
  GetMeterList/            # UI dropdowns
  GetMaintenance/          # Tickets/logs
  AutonomousAgent/         # Analyze/Plan/Execute
  ControlSimulator/        # IoT Hub C2D sender (service policy)
  GetPadBalance/           # Pad reconciliation (kWh + avg kW)  ← NEW
  RecordExecutionImpact/   # Impact fact logging (USD + CO₂e)   ← NEW
Simulator/                 # Python IoT simulator (device string)
  smart_meter_simulator.py
  requirements.txt
  Dockerfile               # Optional: run in Azure Container Apps
```

---

## Quick Start (dev)

```bash
# 1) Frontend
cd frontend
npm ci
echo "VITE_API_BASE_URL=http://localhost:7071/api" > .env.development
npm run dev   # http://localhost:5173

# 2) Functions (local)
# from functions-project/ in another terminal (use your usual func tooling)
# func start   (or via VS Code "Run & Debug")

# 3) Simulator
cd Simulator
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
export IOTHUB_DEVICE_CONNECTION_STRING='HostName=<hub>;DeviceId=<device>;SharedAccessKey=<key>'
python smart_meter_simulator.py
```

---

## Cloud Deployment

### Frontend (Azure Static Web Apps)
```bash
cd frontend
npm ci && npm run build
# Deploy dist/ with SWA CLI or CI:
npx @azure/static-web-apps-cli deploy ./dist --env production --deployment-token "<SWA_TOKEN>"
```

**CORS vs. Proxy**  
- If you call Functions directly from the browser, configure **Functions CORS** to allow your SWA origin.  
- Or keep `staticwebapp.config.json` to **proxy `/api/*`** from SWA → Functions (same-origin → no CORS).

### Functions (Azure Functions)
Zip deploy:
```bash
cd functions-project
zip -r ../functions.zip .
az functionapp deployment source config-zip   -g rg-energy-azure -n leafy-smart-meters-ff --src ../functions.zip
cd ..
```

**App settings (examples)**  
```
MONGODB_URI=...
DATABASE_NAME=leafy_smart_meters
COLLECTION_NAME=meter_readings          # TS raw
PAD_ROLLUP_COLLECTION=pad_minute_rollup # regular rollup
IOTHUB_CONNECTION_STRING=<service policy>      # ControlSimulator
CONTROL_DEVICE_ID=meter-sim-1
FUNCTION_BASE_URL=https://leafy-smart-meters-ff.azurewebsites.net
K_HEAT=0.06
K_VENT=0.10
LOSS_PER_HOUR_USD=55000
CO2E_PER_MWH=0.15
```

### Simulator (Container Apps – optional)
```bash
# Build once (ACR) from repo root
az acr build -r <acrName> -t smart-meter-sim:1 Simulator/

# Deploy headless worker
az containerapp create   -g rg-energy-azure -n smart-meter-sim --environment sim-env   --image <acrName>.azurecr.io/smart-meter-sim:1   --secrets iothub='HostName=<hub>;DeviceId=<device>;SharedAccessKey=<key>'   --set-env-vars IOTHUB_DEVICE_CONNECTION_STRING=secretref:iothub INTERVAL_SECONDS=5 ASSETS=5   --min-replicas 1 --max-replicas 1
```

---

## MongoDB: Time-Series + Rollups (Atlas Triggers)

**Keep ingest on Time-Series** `meter_readings`. Create **regular** rollups for BI & speed:

1) **Minute rollup** (regular) `pad_minute_rollup`  
   - Atlas **Scheduled Trigger** (`* * * * *`) runs aggregation and `$merge`s.  
   - Keys: `{ padId, bucket (minute UTC) }`.  
   - Fields: `P_in_kW_avg`, `E_in_kWh`, `E_alloc_kWh`, `E_heat_kWh`, `E_vent_kWh`, `E_recycle_kWh`, `delta_pct`, `count`.

2) **Daily rollup** (regular) `pad_daily_rollup`  
   - Atlas **Scheduled Trigger** (e.g., 00:05 UTC) summarizes previous day.  
   - Keys: `{ padId, day (YYYY-MM-DD) }`.  
   - Fields: energy totals; `P_in_kW_avg_day`; `delta_pct_avg`.

> Mirror the **regular** rollups to Fabric/OneLake. Do **not** mirror the TS collection.

---

## Using the App (demo flow)

1) **Charts & Curated Overlay** – show stable trend with filled short gaps.  
2) **Pad Balance** – open drawer: Inlet vs. Allocated, Losses, Δ% (window).  
3) **Analyze → Approve & Execute** – agent proposes; on approval, IoT Hub C2D executes derate.  
4) **Impact** – `RecordExecutionImpact` logs USD & CO₂e; header strip shows “protected” today.  
5) **BI** – open Fabric report: “Savings over time”, daily/weekly deltas, top pads.

---

## API Surface (UI → Functions)

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/GetMeterList` | GET | Meters for UI filters |
| `/api/GetMeterData?range=…` | GET | Raw + curated time window |
| `/api/GetPadBalance?padId=pad-3&window=15m` | GET | Reconciliation (kWh + avg kW) |
| `/api/AutonomousAgent` | POST | Plan (`allowActions=false`) / Execute (`true`) |
| `/api/ControlSimulator` | POST | IoT Hub C2D (service policy) |
| `/api/GetMaintenance` | GET | Tickets / logs |
| `/api/RecordExecutionImpact` | POST | Log per-execution impact (USD, CO₂e) |
| `/api/GetFleetKPI` | GET | (Optional) Today’s totals for header strip |
| `/api/GetImpactSeries?days=14` | GET | (Optional) BI timeseries |

---

## Environment Variables (quick reference)

**Frontend**  
`VITE_API_BASE_URL` (dev only) → `http://localhost:7071/api`

**Functions**  
`MONGODB_URI`, `DATABASE_NAME`, `COLLECTION_NAME`, `PAD_ROLLUP_COLLECTION`  
`IOTHUB_CONNECTION_STRING` (service), `CONTROL_DEVICE_ID`  
`FUNCTION_BASE_URL` (for internal calls)  
`K_HEAT`, `K_VENT`, `LOSS_PER_HOUR_USD`, `CO2E_PER_MWH`

**Simulator**  
`IOTHUB_DEVICE_CONNECTION_STRING` (device string), `INTERVAL_SECONDS`, `ASSETS`

---

## Troubleshooting

- **CORS**: either enable Functions CORS for your SWA origin, or route `/api/*` through SWA proxy (same-origin).  
- **`KeyError('DeviceId')` in simulator**: you passed a service connection string; use a **device** one.  
- **No control received**: `CONTROL_DEVICE_ID` must match the simulator’s `DeviceId`.  
- **Pad Balance shows zeros**: ensure minute rollup trigger is running; confirm `pad_minute_rollup` has rows for the last 15–60 min.  
- **Δ too high/low**: tune `K_HEAT` / `K_VENT` env (e.g., 0.06 / 0.10) and recycle fraction (1–2%).

---

## License
Demo content for evaluation purposes.
