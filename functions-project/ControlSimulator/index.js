"use strict";

const BOOT_TS = new Date().toISOString();
console.log(`[ControlSimulator] module init @ ${BOOT_TS}`);

let BOOT_ERROR = null;
let Client, Message, hubVer = "?", commonVer = "?";
try {
  ({ Client } = require("azure-iothub"));
  hubVer = require("azure-iothub/package.json").version;

  // Message normally comes from azure-iot-common in 1.x
  try {
    ({ Message } = require("azure-iot-common"));
    commonVer = require("azure-iot-common/package.json").version;
  } catch (e) {
    // Some builds re-export Message from azure-iothub — try it
    ({ Message } = require("azure-iothub"));
    commonVer = "via-iothub";
  }

  if (typeof Message !== "function") throw new Error("Message class not found in azure-iot-* packages");
  console.log(`[ControlSimulator] azure-iothub v${hubVer}, message=${commonVer}`);
} catch (e) {
  console.error("[ControlSimulator] BOOT FAILURE:", e);
  BOOT_ERROR = e;
}

// ---- Settings ----
const IOTHUB_CONNECTION_STRING = process.env.IOTHUB_CONNECTION_STRING_2;
const CONTROL_DEVICE_ID        = process.env.CONTROL_DEVICE_ID; // the DeviceId the Python sim connects with

// Promisified helpers
const openAsync  = (client) => new Promise((res, rej) => client.open(err => err ? rej(err) : res()));
const sendAsync  = (client, deviceId, message) => new Promise((res, rej) => client.send(deviceId, message, err => err ? rej(err) : res()));
const closeAsync = (client) => new Promise((res) => client.close(() => res()));

module.exports = async function (context, req) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      },
      body: ""
    };
    return;
  }

  if (BOOT_ERROR) {
    context.log.error("[ControlSimulator] Boot error:", BOOT_ERROR.message);
    context.res = { status: 500, body: `Boot failure: ${BOOT_ERROR.message}` };
    return;
  }

  try {
    const { action, meterId, value } = req.body || {};
    if (!action || !meterId) {
      context.res = { status: 400, body: { success: false, error: "Required body: { action, meterId, value? }" } };
      return;
    }
    if (!IOTHUB_CONNECTION_STRING) throw new Error("IOTHUB_CONNECTION_STRING missing.");

    const client = Client.fromConnectionString(IOTHUB_CONNECTION_STRING);
    await openAsync(client);

    // Send to the simulator device; meterId rides inside the payload
    const targetDeviceId = CONTROL_DEVICE_ID;
    const payload = { action, meterId, value };
    const msg = new Message(JSON.stringify(payload));
    msg.contentType = "application/json";
    msg.contentEncoding = "utf-8";

    await sendAsync(client, targetDeviceId, msg);
    await closeAsync(client);

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: true, sentTo: targetDeviceId, payload }
    };
  } catch (err) {
    context.log.error("[ControlSimulator] Error sending C2D:", { name: err.name, message: err.message });
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: false, error: err.message }
    };
  }
};
