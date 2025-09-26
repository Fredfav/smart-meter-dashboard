// CommonJS — return the list of pads we have data for (recent window)
const { MongoClient } = require("mongodb");
const URI  = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB   = process.env.DATABASE_NAME || "leafy_smart_meters";
const ROLL = process.env.PAD_ROLLUP_COLLECTION || "pad_minute_rollup";
let client;

module.exports = async (context, req) => {
  try {
    const hours = Math.max(1, Math.min(72, parseInt(req.query.hours || "6", 10)));
    const since = new Date(Date.now() - hours*3600000);

    if (!client) { client = new MongoClient(URI, { maxPoolSize: 8 }); await client.connect(); }
    const col = client.db(DB).collection(ROLL);

    // distinct pads that had any bucket in the window
    const pads = await col.distinct("padId", { bucket: { $gte: since } });
    context.res = { status: 200, headers: { "Content-Type": "application/json" }, body: pads.sort() };
  } catch (e) {
    context.res = { status: 500, body: { error: "GetPads failed", detail: String(e?.message||e) } };
  }
};
