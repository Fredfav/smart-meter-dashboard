const { MongoClient } = require("mongodb");

const URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB   = process.env.DATABASE_NAME || "leafy_smart_meters";
const COLL = "maintenance_impacts";
const CO2E_PER_MWH      = Number(process.env.CO2E_PER_MWH || 0.15);
const LOSS_PER_HOUR_USD = Number(process.env.LOSS_PER_HOUR_USD || 55000);

let client;

module.exports = async (context, req) => {
  try {
    const b = req.body || {};
    const padId    = String(b.padId || "").trim();
    const meterId  = String(b.meterId || "").trim();
    const action   = String(b.action || "reduce_load").trim();
    const derate   = Math.max(0, Math.min(1, Number(b.derate_pct ?? 0.25)));
    const duration = Math.max(0.1, Math.min(120, Number(b.duration_min ?? 6)));
    const PkW      = Math.max(0, Number(b.e_in_kW_avg ?? 10000)); // fallback 10 MW

    if (!padId || !meterId) {
      context.res = { status: 400, body: { error: "padId and meterId are required" } };
      return;
    }

    const hours = duration / 60;
    const saved_kWh = PkW * derate * hours;
    const saved_MWh = saved_kWh / 1000;
    const usd       = Math.round(LOSS_PER_HOUR_USD * hours);
    const co2       = +(saved_MWh * CO2E_PER_MWH).toFixed(3);

    if (!client) { client = new MongoClient(URI, { maxPoolSize: 8 }); await client.connect(); }
    const out = await client.db(DB).collection(COLL).insertOne({
      ts: new Date(),
      padId, meterId, action,
      derate_pct: derate,
      duration_min: duration,
      e_in_kW_avg: PkW,
      saved_MWh,
      impact: { usd_avoided: usd, co2e_avoided_t: co2 },
      ticketId: b.ticketId || null,
      agentRunId: b.agentRunId || null,
      context: b.context || null
    });

    context.res = { status: 200, body: { ok: true, _id: out.insertedId } };
  } catch (e) {
    context.log.error("RecordExecutionImpact error:", e?.stack || e);
    context.res = { status: 500, body: { error: "RecordExecutionImpact failed", detail: String(e?.message||e) } };
  }
};
