// CommonJS Azure Function (HTTP, Anonymous)
// This is the complete and corrected code, preserving all original functionality.

const { MongoClient } = require("mongodb");

const URI   = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB    = process.env.DATABASE_NAME || "leafy_smart_meters";
const ROLL  = process.env.PAD_ROLLUP_COLLECTION || "pad_minute_rollup";
const RAW   = process.env.RAW_COLLECTION || "meter_readings";

const C_HEAT  = Number(process.env.K_HEAT || 0.08);
const C_VENT  = Number(process.env.K_VENT || 0.12);
const RECYC_F = Number(process.env.RECYCLE_FRAC || 0.015);
const TICK_S  = Number(process.env.TICK_SECONDS || 5);

let client;

const parseWindow = (w) => {
  const s = String(w || "5m").trim().toLowerCase(); // Kept original 5m default
  if (s.endsWith("m")) return Math.max(1, parseInt(s, 10)) * 60 * 1000;
  if (s.endsWith("h")) return Math.max(1, parseInt(s, 10)) * 60 * 60 * 1000;
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(1, n) * 60 * 1000 : 15 * 60 * 1000;
};
const statusFromDelta = (d) => (d < 3 ? "OK" : d < 7 ? "WATCH" : "IMBALANCE");
const r1 = (x) => Math.round((Number(x) || 0) * 10) / 10;
const r3 = (x) => Math.round((Number(x) || 0) * 1000) / 1000;

// Helper to determine the more severe of two statuses
const severity = { "IMBALANCE": 3, "WATCH": 2, "OK": 1 };
const getWorseStatus = (s1, s2) => (severity[s1] > severity[s2] ? s1 : s2);

module.exports = async function (context, req) {
  try {
    const padId = String(req.query.padId || req.query.pad || "").trim();
    const windowStr = String(req.query.window || "5m").trim();

    if (!padId) {
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: emptyBody("padId is required (e.g., pad-3)", windowStr, "")
      };
      return;
    }

    const winMs = parseWindow(windowStr);
    const t2 = new Date();
    const t1 = new Date(t2.getTime() - winMs);
    const T_hours = Math.max((t2 - t1) / 3600000, 1 / 60);

    if (!client) {
      if (!URI) throw new Error("MONGODB_URI (or MONGO_URI) not set");
      client = new MongoClient(URI, { maxPoolSize: 8 });
      await client.connect();
    }
    const db = client.db(DB);

    let E_in_kWh = 0, E_lifted_kWh = 0, E_recycle_kWh = 0, E_heat_kWh = 0, E_vent_kWh = 0;
    let series = [];
    let worstStatusInWindow = "OK"; // FIX #2: Variable to track the most severe status
    let peakDeltaInWindow = 0.0; //  Track the peak delta

    const roll = await db.collection(ROLL).find(
      { padId, bucket: { $gte: t1, $lte: t2 } },
      { projection: { bucket:1, E_in_kWh:1, E_alloc_kWh:1, E_lifted_kWh:1, E_recycle_kWh:1, E_heat_kWh:1, E_vent_kWh:1, allocated_kWh_hint: 1 } }
    ).sort({ bucket: 1 }).toArray();

    if (roll.length) {
      for (const r of roll) {
        const Ein  = r.E_in_kWh      || 0;
        const Erec = r.E_recycle_kWh || 0;
        const Ehe  = r.E_heat_kWh    || 0;
        const Evn  = r.E_vent_kWh    || 0;
        // FIX #1: Prioritize the explicit hint for lifted energy
        const Elift = r.allocated_kWh_hint ?? r.E_lifted_kWh ?? r.E_alloc_kWh ?? Math.max(0, Ein - (Erec + Ehe + Evn));

        E_in_kWh += Ein; E_lifted_kWh += Elift; E_recycle_kWh += Erec; E_heat_kWh += Ehe; E_vent_kWh += Evn;

        const in_kW = Ein * 60, lifted_kW = Elift * 60, recycle_kW = Erec * 60, heat_kW = Ehe * 60, vents_kW = Evn * 60;
        const total_alloc_kW = lifted_kW + recycle_kW + heat_kW + vents_kW;
        const d = in_kW > 0 ? Math.abs((in_kW - total_alloc_kW) / in_kW) * 100 : 0;
        const minuteStatus = statusFromDelta(d);
        if (severity[minuteStatus] > severity[worstStatusInWindow]) {
            worstStatusInWindow = minuteStatus;
            peakDeltaInWindow = d; //  Store the delta of the worst minute
        }

        // FIX #2: Update the worst status after each minute's calculation
        worstStatusInWindow = getWorseStatus(worstStatusInWindow, statusFromDelta(d));

        series.push({
            ts: r.bucket, E_in_kW: Math.round(in_kW), E_alloc_kW: Math.round(lifted_kW), recycle_kW: Math.round(recycle_kW),
            loss_heat_kW: Math.round(heat_kW), loss_vents_kW: Math.round(vents_kW), delta_pct: r1(d)
        });
      }
    } else {
      const raw = await db.collection(RAW).find(
        { padId, timestamp: { $gte: t1, $lte: t2 } },
        { projection: {
            timestamp:1, kilowattHour:1, allocated_kWh_hint:1,
            inlet_temp_c:1, motor_temp_c:1,
            suction_pressure_bar:1, discharge_pressure_bar:1
        } }
      ).toArray();

      if (raw.length) {
        const buckets = new Map();
        for (const d of raw) {
            const ts = new Date(d.timestamp);
            const minute = new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), ts.getUTCDate(), ts.getUTCHours(), ts.getUTCMinutes(), 0, 0));
            const key = minute.toISOString();
            const acc = buckets.get(key) || { E_in_kWh:0, E_heat_kWh:0, E_vent_kWh:0, E_lifted_hint_kWh:0 };
            const kwh = Number(d.kilowattHour || 0), Tin = Number.isFinite(Number(d.inlet_temp_c))?Number(d.inlet_temp_c):20, Tm=Number.isFinite(Number(d.motor_temp_c))?Number(d.motor_temp_c):Tin, dP=Math.max(0,Number(d.discharge_pressure_bar||0)-Number(d.suction_pressure_bar||0));
            acc.E_in_kWh += kwh;
            acc.E_heat_kWh += Math.max(0, C_HEAT * (Tm - Tin)) * (TICK_S/3600);
            acc.E_vent_kWh += C_VENT * dP * (TICK_S/3600);
            acc.E_lifted_hint_kWh += Number(d.allocated_kWh_hint || 0);
            buckets.set(key, acc);
        }

        const keys = Array.from(buckets.keys()).sort();
        for (const key of keys) {
            const b = buckets.get(key);
            const Ein=b.E_in_kWh, Erec=RECYC_F*Ein, Ehe=b.E_heat_kWh, Evn=b.E_vent_kWh;
            // FIX #1: Prioritize the explicit hint for lifted energy
            const Elift=b.E_lifted_hint_kWh;
            
            E_in_kWh+=Ein; E_recycle_kWh+=Erec; E_heat_kWh+=Ehe; E_vent_kWh+=Evn; E_lifted_kWh+=Elift;
            
            const in_kW=Ein*60, lifted_kW=Elift*60, recycle_kW=Erec*60, heat_kW=Ehe*60, vents_kW=Evn*60;
            const total_alloc_kW = lifted_kW + recycle_kW + heat_kW + vents_kW;
            const d = in_kW > 0 ? Math.abs((in_kW - total_alloc_kW) / in_kW) * 100 : 0;
            const minuteStatus = statusFromDelta(d);
            if (severity[minuteStatus] > severity[worstStatusInWindow]) {
                worstStatusInWindow = minuteStatus;
                peakDeltaInWindow = d; //  Store the delta of the worst minute
            }
            // FIX #2: Update the worst status after each minute's calculation
            worstStatusInWindow = getWorseStatus(worstStatusInWindow, statusFromDelta(d));
            
            series.push({
                ts: key, E_in_kW: Math.round(in_kW), E_alloc_kW: Math.round(lifted_kW), recycle_kW: Math.round(recycle_kW),
                loss_heat_kW: Math.round(heat_kW), loss_vents_kW: Math.round(vents_kW), delta_pct: r1(d)
            });
        }
      }
    }

    if (E_in_kWh <= 0 && series.length === 0) {
      context.res = {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: emptyBody("no data in window", windowStr, padId)
      };
      return;
    }

    const Ein_kW_avg = E_in_kWh/T_hours, Lifted_kW_avg=E_lifted_kWh/T_hours, Heat_kW_avg=E_heat_kWh/T_hours, Vent_kW_avg=E_vent_kWh/T_hours, Recycle_kW_avg=E_recycle_kWh/T_hours;
    const Resid_kWh = Math.max(0, E_in_kWh - (E_lifted_kWh + E_recycle_kWh + E_heat_kWh + E_vent_kWh));
    const delta_pct = E_in_kWh > 0 ? Math.abs(Resid_kWh / E_in_kWh) * 100 : 0;

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: {
        padId, window: windowStr, 
        status: worstStatusInWindow, // FIX #2: Use the most severe status for the final response
        delta_pct: r1(peakDeltaInWindow), //  Use the peak delta for the main display
        summary: {
            E_in_kWh:r3(E_in_kWh), E_lifted_kWh:r3(E_lifted_kWh), E_recycle_kWh:r3(E_recycle_kWh), E_heat_kWh:r3(E_heat_kWh), E_loss_vents_kWh:r3(E_vent_kWh), E_residual_kWh:r3(Resid_kWh),
            E_in_kW:r3(Ein_kW_avg), E_lifted_kW:r3(Lifted_kW_avg), E_loss_heat_kW:r3(Heat_kW_avg), E_loss_vents_kW:r3(Vent_kW_avg), E_residual_kW:r3(Resid_kWh/T_hours)
        },
        series
      }
    };
  } catch (err) {
    context.log.error("GetPadBalance error:", err?.stack || err?.message || err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json" },
      body: { error: "GetPadBalance failed", detail: String(err?.message || err) }
    };
  }
};

function emptyBody(reason, windowStr, padId) {
  return {
    padId,
    window: windowStr,
    status: "OK",
    delta_pct: 0,
    reason,
    summary: {
      E_in_kWh: 0, E_lifted_kWh: 0, E_recycle_kWh: 0, E_loss_heat_kWh: 0, E_loss_vents_kWh: 0, E_residual_kWh: 0,
      E_in_kW: 0, E_lifted_kW: 0, E_loss_heat_kW: 0, E_loss_vents_kW: 0, E_residual_kW: 0,
    },
    series: []
  };
}