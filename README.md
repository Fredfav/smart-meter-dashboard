# Smart Meter – Agent-Aware Predictive Maintenance

Two agents. Real control. Live reporting.  
This demo goes from **detection → explanation → safe execution → audit-grade reporting**.

- **Field Operations Agent** – analyze → propose → _Approve & Execute_ (human-in-the-loop).
- **PM Supervisor** – continuous scan → alerting → drawer-based review → execute plan.
- **Live UI** – time-series charts with optional **Curated overlay** for stable visuals.
- **System of Record** – maintenance tickets + alerts with full evidence/execution audit.

---

## 1) Repository Layout

```
frontend/                  # Vite + React (+ Chart.js)
  src/
    App.jsx                # Dashboard, PM drawer, action cards
    api.js                 # API helpers (keep fetch JSON simple)
    bootstrap.js           # (optional) runtime config loader
    config.json            # (optional) runtime API base
  staticwebapp.config.json # (optional) SWA proxy to Functions
  package.json

functions-project/         # Azure Functions (Node)
  AutonomousAgent/         # Analyze/Plan/Execute orchestration
  ControlSimulator/        # Sends IoT Hub C2D (service policy)
  GetMeterList/            # Meter pickers
  GetMeterData/            # Time-series for charts (supports curated overlay)
  GetMaintenance/          # Tickets/log view (audit trail)
  GetAlerts/               # PM alert drawer
  ... + (timer jobs)

Simulator/                 # Python IoT device simulator
  smart_meter_simulator.py
  requirements.txt
  Dockerfile               # Container Apps/ACI worker
```

---

## 2) Live Endpoints (fill with your values)

- **Frontend (prod)**: `https://agreeable-tree-00a746403.2.azurestaticapps.net`
- **Functions (prod)**: `https://leafy-smart-meters-ff.azurewebsites.net/api/*`

UI calls these HTTP functions:

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/GetMeterList` | GET | List meters for selectors |
| `/api/GetMeterData?range=<realtime|24h|…>` | GET | Time-series for charts (+ curated overlay) |
| `/api/GetMaintenance` | GET | Tickets/logs with evidence |
| `/api/GetAlerts` | GET | PM alert drawer polling |
| `/api/AutonomousAgent` | POST | `allowActions=false` → plan; `true` → execute (control + ticket) |
| `/api/ControlSimulator` | POST | Sends C2D (approve/execute path) |

> Browser-facing functions should be **Authorization level = Anonymous**.

---

## 3) Local Development

### Frontend
```bash
cd frontend
npm ci
# (option A) Dev server → Functions local: create .env.development
echo "VITE_API_BASE_URL=http://localhost:7071/api" > .env.development
npm run dev   # http://localhost:5173
```

_(Option B) Dev proxy to Azure Functions (no env needed): add to `vite.config.js`_
```js
server: { proxy: { '/api': { target: 'https://leafy-smart-meters-ff.azurewebsites.net', changeOrigin: true } } }
```

### Functions (local)
Run the Functions host from `functions-project/` with your usual tools (VS Code func tasks or `func start`). Endpoints stay `/api/*`.

### Simulator (local)
```bash
cd Simulator
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
# DEVICE connection string (must include DeviceId=...)
export IOTHUB_DEVICE_CONNECTION_STRING='HostName=<hub>;DeviceId=<device>;SharedAccessKey=<key>'
python smart_meter_simulator.py
```

---

## 4) Cloud Deployment

### 4.1 Frontend (Azure Static Web Apps)
```bash
cd frontend
npm ci && npm run build
# deploy dist/ using SWA CLI or your CI
```

- If you prefer **SWA proxy** to Functions, keep `staticwebapp.config.json` with:
  - route: `"/api/*"` → rewrite: `"https://leafy-smart-meters-ff.azurewebsites.net/api/*"`

### 4.2 Functions (Azure Functions)
Deploy `functions-project/`. Then:

- **CORS**: allow your SWA origin at the **platform level** (Functions host).  
  If using app settings, the Functions runtime reads these host-json overrides:
  - `AzureFunctionsJobHost__extensions__http__cors__allowedOrigins__0=https://agreeable-tree-00a746403.2.azurestaticapps.net`
  - `AzureFunctionsJobHost__extensions__http__cors__allowedHeaders__0=content-type`
  - `AzureFunctionsJobHost__extensions__http__cors__supportCredentials=false`
  _Stop → Start_ the app to reload.
- **Auth**: set **Anonymous** for UI-called functions (Integrate blade) so the browser doesn’t hit 401 HTML.

### 4.3 Simulator (Azure Container Apps)
Build once, run headless (no ingress):

```bash
# in repo root (Dockerfile and requirements.txt live under Simulator/)
az acr build -r <acrName> -t smart-meter-sim:1 Simulator/

# deploy worker
az containerapp create   -g rg-energy-azure -n smart-meter-sim --environment sim-env   --image <acrName>.azurecr.io/smart-meter-sim:1   --secrets iothub='HostName=<hub>;DeviceId=<device>;SharedAccessKey=<key>'   --set-env-vars IOTHUB_DEVICE_CONNECTION_STRING=secretref:iothub INTERVAL_SECONDS=5 ASSETS=5   --min-replicas 1 --max-replicas 1

# logs
az containerapp logs show -g rg-energy-azure -n smart-meter-sim --follow
```

**Important:**  
- Simulator uses a **device** connection string (contains `DeviceId=`).  
- `ControlSimulator` function uses a **service** policy connection string to send C2D.  
- `CONTROL_DEVICE_ID` in Functions must match the simulator’s device id.

---

## 5) Demo Flow (what to show)

1. **Baseline + Curated overlay** – show the chart, then toggle curated for stable visuals.  
2. **Field Ops Agent** – Analyze → Plan → _Approve & Execute_; watch the C2D and ticket appear.  
3. **PM Alerts** – bell icon → review drawer → execute plan.  
4. **System of Record** – open tickets/logs; highlight evidence + action audit.  
5. **Fabric link** – open report for “Ops Manager” view.

---

## 6) Environment Variables (reference)

**Frontend**
- `VITE_API_BASE_URL` (dev) – `http://localhost:7071/api` or a remote Function base.

**Functions (App settings)**
- `FUNCTION_BASE_URL=https://leafy-smart-meters-ff.azurewebsites.net`
- `IOTHUB_CONNECTION_STRING` (**service** policy for C2D)
- `CONTROL_DEVICE_ID=meter-sim-1`
- (Mongo/Atlas, Fabric/OneLake, etc., as used by your deployment)
- CORS keys (see 4.2)

**Simulator (Container Apps)**
- `IOTHUB_DEVICE_CONNECTION_STRING` (**device** string)
- `INTERVAL_SECONDS`, `ASSETS`

---

## 7) Troubleshooting

- **CORS in prod**:  
  - Calling Functions directly from the browser → ensure Functions host CORS allows the SWA origin (see 4.2).  
  - Or keep calls relative `/api/*` in SWA and let the SWA proxy forward server-side (no CORS).
- **`KeyError('DeviceId')` in simulator**: you passed a **service** string; switch to a **device** connection string.
- **No control received**: `CONTROL_DEVICE_ID` mismatch or Functions using device string instead of service string.
- **Dev works / prod fails**: check that prod build calls the right base (or SWA proxy is included in the deployed `dist/staticwebapp.config.json`).

---

## 8) Scripts you’ll use a lot

```bash
# Frontend
cd frontend && npm ci && npm run build

# SWA deploy (manual)
npx @azure/static-web-apps-cli deploy ./dist --env production --deployment-token "<TOKEN>"

# Container Apps logs
az containerapp logs show -g rg-energy-azure -n smart-meter-sim --follow

# Rotate simulator device key
az containerapp secret set -g rg-energy-azure -n smart-meter-sim   --secrets iothub='HostName=<hub>;DeviceId=<device>;SharedAccessKey=<NEW_KEY>'
az containerapp update -g rg-energy-azure -n smart-meter-sim   --set-env-vars IOTHUB_DEVICE_CONNECTION_STRING=secretref:iothub
```

---

## 9) License

Demo content for evaluation purposes.
