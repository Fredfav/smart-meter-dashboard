# Smart Meter Dashboard (Azure)

A lightweight demo that streams energy-meter data into Azure, visualizes it in a React dashboard, and lets an **AI Field Operations Agent** propose and execute actions (e.g., reduce load, open a maintenance ticket). The UI also surfaces predictive-maintenance alerts with a one-click drawer to approve actions and create tickets.

---

## Executive Summary

This demo shows an integrated, **agent-driven** approach to predictive maintenance that moves operations from reactive firefighting to proactive optimization. Outcomes targeted: **faster Mean Time To Action (MTTA)**, **safe load‑reduction protocols**, and a **complete audit trail** through an integrated ticketing system.

---

## Why This Matters

Energy and industrial operators drown in noisy telemetry, missing early warnings and reacting late. Here we automate the full loop:

**Detect anomalies → Explain root causes → Propose solutions → Execute safely → Report outcomes**

Operational requirements addressed: multi‑metric risk assessment, explainable AI‑driven actions, and a unified system of record for compliance and efficiency.

---

## Live UI Overview

- **Time‑Series Visualization** — Real‑time chart with optional **Curated (filled)** overlay for gap‑filled, quality‑assured visuals.  
- **AI Field Operations Agent Panel** — Analyze current conditions → Generate action plan → Approve & Execute with one click.  
- **PM Alert System** — Red notification bell opens a side drawer with predictive‑maintenance alerts and recommendations.  
- **Technical Stack** — React frontend, Chart.js visualization, configurable API endpoints, and “Open in Fabric” deep link for reporting.

---

## The Two Agents

### 1) Field Operations Agent (pull model)

A human‑in‑the‑loop workflow for on‑demand analysis and action planning.

1. **Analyze Phase** — `POST /api/AutonomousAgent` with `allowActions=false` for risk assessment only.  
2. **Plan Generation** — AI proposes evidence‑based actions from live telemetry + historical patterns.  
3. **Approve & Execute** — On approval (`allowActions=true`), backend triggers **Control Simulator** and **Create Maintenance Ticket** functions and returns status.

### 2) Predictive Maintenance Supervisor (push model)

A proactive watchdog that scans the fleet and raises actionable alerts.

- **Continuous Scanning** — Timer jobs call `/api/pmfeatures` across meters and evaluate risk thresholds.  
- **Alert Generation** — High/Critical conditions call `/api/createmaintenancealert` with an evidence package.  
- **Interactive Response** — UI polls `/api/getalerts`; the bell opens the PM drawer for review.  
- **Execution & Tracking** — Approvals call `/api/executealertplan` which orchestrates **ControlSimulator** + **CreateMaintenanceTicket** with full audit trail.

---

## System Architecture (at a glance)

**Data Flow**
- IoT telemetry → MongoDB Atlas collections  
- Timer jobs → predictive analysis  
- Agent APIs → control actions  
- Audit trail → Microsoft Fabric Lakehouse / Power BI

**Benefits**
- **REAL‑TIME** — Atlas time‑series + Azure AI Foundry agents turn fresh signals into actions in seconds.  
- **AGILE** — Schema‑flexible Atlas, compose new Foundry tools and policies without rewrites.  
- **INTEGRATED** — MongoDB Atlas ↔ Microsoft Fabric ↔ Azure AI Foundry, **zero‑ETL to OneLake** with AI grounded in live data.  
- **SECURE** — Atlas encryption & RBAC, Fabric governance, and Foundry guardrails with end‑to‑end audit.  
- **EVERYWHERE** — Azure’s footprint + Atlas on Azure for edge sites to multi‑region scale.

---

## Data Resilience: Curated Overlay

A short‑gap filling algorithm maintains analytical continuity without hiding data quality:

- **Sampling Analysis** — Learns expected sampling intervals to detect real gaps.  
- **Smart Interpolation** — Fills **only short gaps** (configurable threshold).  
- **Quality Flagging** — All interpolated points are marked with quality indicators.  
- **Implementation Tip** — A timer job can rebuild the last 15 minutes of curated data into a dedicated collection for the dashboard overlay.

---

## Action Plan Cards (UX)

Standardized cards for both agents:

- **Reduce Load Control** — Sets target meter to ~**25% capacity** for **2–5 minutes** to stabilize safely.  
- **Create Maintenance Ticket** — High/Critical priority with numeric evidence and links to docs/KB.  
- **Execution Feedback** — Real‑time status pills, HTTP status codes, and raw JSON responses inline for auditability.

---

## System of Record

Alerts and tickets can be unified in a single MongoDB collection with an **evidence package** (statistical analysis, anomaly spikes, analyzer timestamps, KB IDs, execution audit trail).

---

## Demo Storyboard (suggested flow)

1. **Baseline & Curation** — Show normal telemetry, then toggle **Curated (filled)** to highlight gap‑filling.  
2. **Field Ops Agent** — Run Analyze → Plan → Approve; watch cards update and actions execute.  
3. **PM Alert Response** — Wait for bell, open drawer, review recommendations.  
4. **Fabric Integration** — Open the Power BI report filtered to the impacted meter.  
5. **Execution & Audit** — Approve & Execute; verify status pills and raw responses.  
6. **System of Record** — Check the live maintenance log for the new ticket.  
7. **Operations Overview** — Show the Power BI manager report with KPIs updated.

---

## API the UI Expects

- `GET /api/GetMeterData?range=day|hour|realtime` — returns `raw` (and optionally `curated`) meter points.  
- `GET /api/GetMeterList` — list of meter IDs.  
- `POST /api/AutonomousAgent` — analysis and (on approval) execution.  
- `GET /api/GetMaintenanceTickets` — current tickets.  
- `GET /api/getalerts?since=ISO` — PM alerts for the bell/drawer.  
- `POST /api/executealertplan` — execute control action(s).  
- `POST /api/ackalert` — acknowledge an alert.  
- `GET /api/BackfillCurated?hours=h&maxShortSteps=n[&meterId=...]` — server‑built curated overlay (UI has a local fallback).

If your API runs on another host, set a runtime base once (e.g., in `index.html`):

```html
<script>
  window.__API_BASE__ = "https://<your-function-app>.azurewebsites.net";
  // Optional: if Backfill is function‑auth and needs a key
  // window.__BACKFILL_CODE__ = "<function-or-host-key>";
</script>
```

---

## Local Development

```bash
npm install
npm run dev          # or: npm run build && npm run preview
```

The “Open in Fabric” button uses your Fabric workspace ID; adjust in code if needed.

---

## Azure Deployment (Static Web Apps)

1. Connect GitHub → Azure Static Web Apps  
   - **App location:** `/` (or your frontend subfolder)  
   - **Build output:** `dist` (Vite) or `build` (CRA)  
   - **API location:** `/api` if Functions live in this repo; otherwise leave blank.
2. Add `staticwebapp.config.json` for SPA routing (and optional API proxy):

```json
{
  "navigationFallback": { "rewrite": "/index.html" },
  "routes": [
    { "route": "/api/*", "rewrite": "https://<your-function-app>.azurewebsites.net/api/*" }
  ]
}
```

You can also run cross‑origin by setting `window.__API_BASE__` and enabling CORS on the API.

---

## IoT Simulator (Python)

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install azure-iot-device
export IOTHUB_DEVICE_CONNECTION_STRING="<device connection string>"
python smart_meter_simulator.py
```

Emits realistic kWh and O&G metrics with occasional spikes, oscillations (cavitation/slugging), and natural missing intervals. Sends messages with content type/encoding and helpful custom properties (`meterId`, `schema`). Keep credentials in env vars—**never** in code.

---

## Environment Knobs (Frontend)

- `window.__API_BASE__` — set when UI and API are on different hosts.  
- `window.__BACKFILL_CODE__` — optional key for Backfill endpoint.

---

## Repo Hygiene / CI Hints

- Commit a `.env.example`; ignore `.env` and any secrets.  
- Suggested scanners in CI: gitleaks, npm audit / pip‑audit, eslint, bandit, hadolint, tfsec.  
- Exclude `node_modules` when linting third‑party Dockerfiles.

---

## License

MIT (or update to your preferred license).
