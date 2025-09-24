// CommonJS Azure Function (HTTP, Anonymous)
// Fast path: use minute rollup to compute window totals/avg and emit a correct series.
// Fallback: raw integration if rollup window is empty.

const { MongoClient } = require("mongodb");

const URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB   = process.env.DATABASE_NAME || "leafy_smart_meters";
const COLL = process.env.COLLECTION_NAME || "meter_readings";        // TS raw (fallback)
const ROLL = process.env.PAD_ROLLUP_COLLECTION || "pad_minute_rollup";

const C_HEAT = Number(process.env.K_HEAT || 0.08); // fallback only
const C_VENT = Number(process.env.K_VENT || 0.12); // fallback only

let client;

function parseWindow(w) {
  const s = String(w || "15m").trim().toLowerCase();
  if (s.endsWith("m")) return Math.max(1, parseInt(s, 10)) * 60 * 1000;
  if (s.endsWith("h")) return Math.max(1, parseInt(s, 10)) * 60 * 60 * 1000;
  const n = Number(s); return Number.isFinite(n) ? Math.max(1, n) * 60 * 1000 : 15 * 60 * 1000;
}
const statusFromDelta = (d) => (d < 3 ? "OK" : d < 7 ? "WATCH" : "IMBALANCE");
const r1 = (x) => Math.round((Number(x) || 0) * 10) / 10;
const r3 = (x) => Math.round((Number(x) || 0) * 1000) / 1000;

module.exports = async function (context, req) {
  try {
    const padId = String(req.query.padId || req.query.pad || "").trim();
    const windowStr = String(req.query.window || "15m").trim();
    if (!padId) { context.res = { status: 400, body: { error: "padId is required (e.g., pad-3)" } }; return; }

    const winMs = parseWindow(windowStr);
    const t1 = new Date(Date.now() - winMs);
    const t2 = new Date();

    if (!client) {
      if (!URI) throw new Error("MONGODB_URI (or MONGO_URI) not set");
      client = new MongoClient(URI, { maxPoolSize: 8 });
      await client.connect();
    }

    const T_hours = Math.max((t2 - t1) / 3600000, 1 / 60);

    // ---------- Fast path: minute rollup ----------
    const roll = client.db(DB).collection(ROLL);
    let cur = [];
    try {
      cur = await roll.find(
        { padId, bucket: { $gte: t1, $lte: t2 } },
        { projection: { bucket:1, E_in_kWh:1, E_alloc_kWh:1, E_recycle_kWh:1, E_heat_kWh:1, E_vent_kWh:1 } }
      ).sort({ bucket: 1 }).toArray();
    } catch (e) {
      context.log("[GetPadBalance] rollup query failed:", e?.message || e);
    }

    let E_in_kWh = 0, E_alloc_kWh = 0, E_recycle_kWh = 0, E_heat_kWh = 0, E_vent_kWh = 0;
    let series = [];

    if (cur && cur.length) {
      // rollup totals
      for (const r of cur) {
        E_in_kWh      += (r.E_in_kWh      || 0);
        E_alloc_kWh   += (r.E_alloc_kWh   || 0);
        E_recycle_kWh += (r.E_recycle_kWh || 0);
        E_heat_kWh    += (r.E_heat_kWh    || 0);
        E_vent_kWh    += (r.E_vent_kWh    || 0);
      }
      // series for drawer: per-minute instantaneous kW
      series = cur.map(r => {
        const in_kW      = (r.E_in_kWh      || 0) * 60;
        const alloc_kW   = (r.E_alloc_kWh   || 0) * 60;   // allocated ONLY
        const recycle_kW = (r.E_recycle_kWh || 0) * 60;
        const heat_kW    = (r.E_heat_kWh    || 0) * 60;
        const vents_kW   = (r.E_vent_kWh    || 0) * 60;
        const used_kW    = alloc_kW + recycle_kW + heat_kW + vents_kW;
        const d = (in_kW > 0) ? Math.abs((in_kW - used_kW) / in_kW) * 100 : 0;

        return {
          ts: r.bucket,
          E_in_kW: Math.round(in_kW),
          E_alloc_kW: Math.round(alloc_kW),       // <-- allocated ONLY
          recycle_kW: Math.round(recycle_kW),
          loss_heat_kW: Math.round(heat_kW),
          loss_vents_kW: Math.round(vents_kW),
          delta_pct: Math.round(d * 10) / 10
        };
      });
      if (series.length > 10) series = series.slice(series.length - 10);
    } else {
      // ---------- Fallback: integrate raw TS window ----------
      const col = client.db(DB).collection(COLL);
      const rows = await col.find(
        { padId, timestamp: { $gte: t1, $lte: t2 } },
        { projection: { meterId:1, meter_id:1, timestamp:1, power_kW:1, motor_temp_c:1, inlet_temp_c:1, suction_pressure_bar:1, discharge_pressure_bar:1 } }
      ).toArray();

      if (!rows.length) {
        context.res = {
          status: 200,
          body: {
            padId, window: windowStr, status: "OK", delta_pct: 0,
            last_reconciled_at: new Date().toISOString(),
            summary: {
              E_in_kWh: 0, E_lifted_kWh: 0, E_recycle_kWh: 0, E_loss_heat_kWh: 0, E_loss_vents_kWh: 0, E_residual_kWh: 0,
              E_in_kW_avg: 0, E_lifted_kW_avg: 0, E_recycle_kW_avg: 0, E_loss_heat_kW_avg: 0, E_loss_vents_kW_avg: 0,
              E_in_kW: 0, E_lifted_kW: 0, E_recycle_kW: 0, E_loss_heat_kW: 0, E_loss_vents_kW: 0, E_residual_kW: 0
            },
            series: []
          }
        };
        return;
      }

      rows.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
      for (let i = 0; i < rows.length - 1; i++) {
        const a = rows[i], b = rows[i + 1];
        const dt_h = Math.max((new Date(b.timestamp) - new Date(a.timestamp)) / 3600000, 0);
        const Pa = Number(a.power_kW || 0), Pb = Number(b.power_kW || 0);
        E_in_kWh += 0.5 * (Pa + Pb) * dt_h;

        const Tin_a = Number.isFinite(Number(a.inlet_temp_c)) ? Number(a.inlet_temp_c) : 20;
        const Tin_b = Number.isFinite(Number(b.inlet_temp_c)) ? Number(b.inlet_temp_c) : Tin_a;
        const Tm_a  = Number.isFinite(Number(a.motor_temp_c)) ? Number(a.motor_temp_c) : Tin_a;
        const Tm_b  = Number.isFinite(Number(b.motor_temp_c)) ? Number(b.motor_temp_c) : Tin_b;
        const Pheat_a = Math.max(0, C_HEAT * (Tm_a - Tin_a));
        const Pheat_b = Math.max(0, C_HEAT * (Tm_b - Tin_b));
        E_heat_kWh += 0.5 * (Pheat_a + Pheat_b) * dt_h;

        const dP_a = Math.max(0, Number(a.discharge_pressure_bar || 0) - Number(a.suction_pressure_bar || 0));
        const dP_b = Math.max(0, Number(b.discharge_pressure_bar || 0) - Number(b.suction_pressure_bar || 0));
        const Pvent_a = C_VENT * dP_a, Pvent_b = C_VENT * dP_b;
        E_vent_kWh += 0.5 * (Pvent_a + Pvent_b) * dt_h;
      }
      E_recycle_kWh = 0.015 * E_in_kWh;
      E_alloc_kWh   = Math.max(0, E_in_kWh - (E_heat_kWh + E_vent_kWh + E_recycle_kWh));
      // leave `series` empty in fallback (window-only summary)
    }

    // Window averages (kW)
    const Ein_kW_avg     = E_in_kWh / T_hours;
    const Alloc_kW_avg   = E_alloc_kWh / T_hours;
    const Heat_kW_avg    = E_heat_kWh / T_hours;
    const Vent_kW_avg    = E_vent_kWh / T_hours;
    const Recycle_kW_avg = E_recycle_kWh / T_hours;

    // Δ% on energy
    const Resid_kWh      = Math.max(0, E_in_kWh - (E_alloc_kWh + E_heat_kWh + E_vent_kWh + E_recycle_kWh));
    const delta_pct      = E_in_kWh > 0 ? Math.abs(Resid_kWh / E_in_kWh) * 100 : 0;

    const body = {
      padId,
      window: windowStr,
      status: statusFromDelta(delta_pct),
      delta_pct: r1(delta_pct),
      last_reconciled_at: new Date().toISOString(),
      summary: {
        // Energy totals (kWh)
        E_in_kWh: r3(E_in_kWh),
        E_lifted_kWh: r3(E_alloc_kWh),
        E_recycle_kWh: r3(E_recycle_kWh),
        E_loss_heat_kWh: r3(E_heat_kWh),
        E_loss_vents_kWh: r3(E_vent_kWh),
        E_residual_kWh: r3(Resid_kWh),

        // Average powers (kW)
        E_in_kW_avg: r3(Ein_kW_avg),
        E_lifted_kW_avg: r3(Alloc_kW_avg),
        E_recycle_kW_avg: r3(Recycle_kW_avg),
        E_loss_heat_kW_avg: r3(Heat_kW_avg),
        E_loss_vents_kW_avg: r3(Vent_kW_avg),

        // Back-compat (legacy *_kW fields = averages)
        E_in_kW: r3(Ein_kW_avg),
        E_lifted_kW: r3(Alloc_kW_avg),
        E_recycle_kW: r3(Recycle_kW_avg),
        E_loss_heat_kW: r3(Heat_kW_avg),
        E_loss_vents_kW: r3(Vent_kW_avg),
        E_residual_kW: r3(Resid_kWh / T_hours)
      },
      series
    };

    context.res = { status: 200, headers: { "Content-Type": "application/json" }, body };
  } catch (err) {
    context.log.error("GetPadBalance error:", err?.stack || err?.message || err);
    context.res = { status: 500, body: { error: "GetPadBalance failed", detail: String(err?.message || err) } };
  }
};
