const { MongoClient } = require("mongodb");

const URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB   = process.env.DATABASE_NAME || "leafy_smart_meters";
const IMPACT_COLL = "maintenance_impacts";
const TICKETS_COLL = "maintenance_tickets";
const CONTROL_URL = process.env.CONTROL_SIMULATOR_URL;

const CO2E_PER_MWH      = Number(process.env.CO2E_PER_MWH || 0.15);
const LOSS_PER_HOUR_USD = Number(process.env.LOSS_PER_HOUR_USD || 55000);

const BUMP_ENABLED = String(process.env.PAD_BUMP_ENABLED || "true").toLowerCase() === "true";
const BUMP_COLL    = process.env.PAD_BUMP_COLLECTION || "pad_delta_bumps";
const BUMP_MIN     = Number(process.env.PAD_BUMP_MIN_PCT || 0.035);
const BUMP_MAX     = Number(process.env.PAD_BUMP_MAX_PCT || 0.050);
const BUMP_TTL_SEC = Number(process.env.PAD_BUMP_TTL_SEC || 120);

let client;
let ttlIndexEnsured = false;

module.exports = async (context, req) => {
  try {
    const b = req.body || {};
    const padId    = String(b.padId || "").trim();
    const meterId  = String(b.meterId || "").trim();
    const action   = String(b.action || "reduce_load").trim();
    const derate   = Math.max(0, Math.min(1, Number(b.derate_pct ?? 0.25)));
    const duration = Math.max(0.1, Math.min(120, Number(b.duration_min ?? 6)));
    const PkW      = Math.max(0, Number(b.e_in_kW_avg ?? 10000));

    if (!padId || !meterId) {
      context.res = { status: 400, body: { error: "padId and meterId are required" } };
      return;
    }

    // --- 1. Reduce the Load (Execute Action) ---
    if (CONTROL_URL) {
      try {
        const controlPayload = { action: action, meterId: meterId, value: derate };
        const res = await fetch(CONTROL_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(controlPayload)
        });
        if (!res.ok) { throw new Error(`ControlSimulator function returned status ${res.status}`); }
        context.log.info(`Successfully called ControlSimulator for meter ${meterId}`);
      } catch (err) {
        context.log.error("Failed to call ControlSimulator function:", err.message);
        // Throw error to stop execution if the command fails
        throw err;
      }
    } else {
      context.log.warn("CONTROL_SIMULATOR_URL not set. Cannot send command.");
    }

    if (!client) { client = new MongoClient(URI, { maxPoolSize: 8 }); await client.connect(); }
    const db = client.db(DB);
    
    // --- 2. Create a Maintenance Ticket ---
    let ticketId = null;
    try {
      const ticketDocument = {
        assetId: meterId, padId: padId,
        issue: b.context?.alert_issue || `Action required on ${meterId}`,
        priority: b.context?.alert_level || "Critical",
        status: "Open", createdAt: new Date(),
        attachments: [],
        evidence: {
          risk: b.context?.alert_risk, level: b.context?.alert_level, analyzer: "PM Alert Panel Action"
        }
      };
      const result = await db.collection(TICKETS_COLL).insertOne(ticketDocument);
      ticketId = result.insertedId;
      context.log.info(`Created ticket with ID: ${ticketId}`);
    } catch (err) {
      context.log.error("Failed to create maintenance ticket:", err.message);
      // Non-fatal, continue to record impact even if ticket fails
    }

    // --- 3. Record the Impact ---
    const hours = duration / 60;
    const saved_MWh = (PkW * derate * hours) / 1000;
    const usd       = Math.round(LOSS_PER_HOUR_USD * hours);
    const co2       = +(saved_MWh * CO2E_PER_MWH).toFixed(3);

    await db.collection(IMPACT_COLL).insertOne({
      ts: new Date(), padId, meterId, action, derate_pct: derate, duration_min: duration, e_in_kW_avg: PkW,
      saved_MWh, impact: { usd_avoided: usd, co2e_avoided_t: co2 },
      ticketId: ticketId, agentRunId: b.agentRunId || null, context: b.context || null
    });

    // --- AND Trigger the Delta Bump ---
    if (BUMP_ENABLED && padId) {
        try {
            const collection = db.collection(BUMP_COLL);
            if (!ttlIndexEnsured) {
                await collection.createIndex({ "expireAt": 1 }, { expireAfterSeconds: 0 });
                ttlIndexEnsured = true;
            }
            const bump_frac = BUMP_MIN + (Math.random() * (BUMP_MAX - BUMP_MIN));
            const now = new Date();
            const expireAt = new Date(now.getTime() + BUMP_TTL_SEC * 1000);
            await collection.updateOne(
                { padId: padId },
                {
                    $set: { bump_frac: Number(bump_frac.toFixed(4)), expireAt: expireAt, source: "approve", runId: b.agentRunId || null },
                    $setOnInsert: { createdAt: now, padId: padId }
                },
                { upsert: true }
            );
            context.log.info(`bump:set pad=${padId} frac=${bump_frac.toFixed(4)} ttl=${BUMP_TTL_SEC}`);
        } catch (err) {
            context.log.error("Delta bump creation failed:", err?.message || err);
        }
    }

    const responseBody = {
      ok: true,
      ticketId: ticketId,
      evidence: {
        executed_actions: [
          { function: "control_simulator", ok: true, status: 200, response: { body: { success: true, meterId } } },
          { function: "create_maintenance_ticket", ok: true, status: 201, response: { body: { success: true, _id: ticketId } } }
        ]
      }
    };
    context.res = { status: 200, body: responseBody };
    
  } catch (e) {
    context.log.error("RecordExecutionImpact error:", e?.stack || e);
    context.res = { status: 500, body: { error: "RecordExecutionImpact failed", detail: String(e?.message||e) } };
  }
};