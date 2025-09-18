"use strict";

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"GET, OPTIONS", "Access-Control-Allow-Headers":"Content-Type" }, body:"" };
    return;
  }
  const url = process.env.FABRIC_OPS_BASE_URL || "https://app.powerbi.com/";
  context.res = {
    status: 200,
    headers: { "Content-Type":"application/json", "Access-Control-Allow-Origin":"*" },
    body: { report_url: url }
  };
};
