"use strict";

function buildUrl(meterId, start, end) {
  const tpl = process.env.FABRIC_TROUBLESHOOT_BASE_URL || "https://app.powerbi.com/";
  return tpl.replace("{meterId}", encodeURIComponent(meterId))
            .replace("{start}", encodeURIComponent(start))
            .replace("{end}", encodeURIComponent(end));
}

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"GET, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" }, body:"" };
    return;
  }
  const meterId = String(req.query.meterId || "").trim();
  const start = String(req.query.start || "").trim();
  const end   = String(req.query.end   || "").trim();

  if (!meterId || !start || !end) {
    context.res = { status: 400, headers: { "Access-Control-Allow-Origin":"*" }, body: { error: "meterId,start,end are required" } };
    return;
  }

  context.res = {
    status: 200,
    headers: { "Content-Type":"application/json", "Access-Control-Allow-Origin":"*" },
    body: { report_url: buildUrl(meterId, start, end) }
  };
};
