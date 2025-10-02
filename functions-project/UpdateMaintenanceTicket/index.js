// UpdateMaintenanceTicket/index.js
"use strict";

const { MongoClient, ObjectId } = require("mongodb");

const URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DB_NAME = process.env.DATABASE_NAME;
const COLLECTION = "maintenance_tickets";

let client, connectPromise;
async function getClient() {
  if (client) return client;
  if (!URI) throw new Error("MONGODB_URI is not configured");
  client = new MongoClient(URI, { maxPoolSize: 5 });
  if (!connectPromise) {
    connectPromise = client.connect().finally(() => (connectPromise = null));
  }
  await connectPromise;
  return client;
}

const ALLOWED_STATUS = ["Open", "InProgress", "Closed"];
const ALLOWED_PRIORITY = ["Critical", "High", "Medium", "Low"];
const ALLOWED_ACTION_STATES = ["planned", "done", "canceled"];

function cleanPriority(p) {
  if (!p) return undefined;
  const s = String(p);
  return ALLOWED_PRIORITY.includes(s) ? s : undefined;
}
function cleanStatus(s) {
  if (!s) return undefined;
  const v = String(s);
  return ALLOWED_STATUS.includes(v) ? v : undefined;
}
function cleanActionState(s) {
  if (!s) return undefined;
  const v = String(s);
  return ALLOWED_ACTION_STATES.includes(v) ? v : undefined;
}

module.exports = async function (context, req) {
  // CORS / preflight
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, PATCH, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
      body: "",
    };
    return;
  }

  if (req.method !== "POST" && req.method !== "PATCH") {
    context.res = { status: 405, body: "Use POST or PATCH." };
    return;
  }

  try {
    const body = req.body || {};
    const id = (req.query.id || req.query._id || body._id || "").trim();
    const ticketId = (req.query.ticket_id || body.ticket_id || "").trim();

    if (!id && !ticketId) {
      context.res = { status: 400, body: "Provide ?id (or _id) or ticket_id." };
      return;
    }

    // What can be updated (all optional)
    const nextStatus = cleanStatus(body.status);
    const nextPriority = cleanPriority(body.priority);

    // Optional freeform comment
    const comment = body.comment ? String(body.comment).slice(0, 2000) : undefined;
    const actor = (body.actor && String(body.actor).slice(0, 200)) || "operator";

    // Optional action update descriptor
    // Provide either 'action_index' (0-based) or 'action_id' (string) that matches item.id
    const actionUpdate = body.action_update || null;
    // Example:
    // {
    //   action_index: 0,
    //   state: "planned" | "done" | "canceled",
    //   target: "F-12,F-14",
    //   eta_hours: 2,
    //   sla_hours: 48,
    //   note: "scheduled by NOC"
    // }
    const actionState = cleanActionState(actionUpdate?.state);

    // Build filter
    const filter = id && /^[0-9a-fA-F]{24}$/.test(id)
      ? { $or: [{ _id: new ObjectId(id) }, { ticket_id: ticketId || id }] }
      : ticketId
        ? { ticket_id: ticketId }
        : { ticket_id: id }; // fall back to treating id as ticket_id

    const client = await getClient();
    const col = client.db(DB_NAME).collection(COLLECTION);

    // Load the ticket once (we need to know current actions length, etc.)
    const doc = await col.findOne(filter);
    if (!doc) {
      context.res = { status: 404, body: "Ticket not found." };
      return;
    }

    const now = new Date();
    const updates = {};
    const pushOps = {};

    if (nextStatus) updates.status = nextStatus;
    if (nextPriority) updates.priority = nextPriority;

    if (comment) {
      pushOps.action_logs = {
        ts: now.toISOString(),
        actor,
        type: "comment",
        note: comment,
      };
    }

    // Handle recommended_actions update
    if (actionUpdate && (Number.isInteger(actionUpdate.action_index) || actionUpdate.action_id)) {
      // Ensure the array exists
      const actions = Array.isArray(doc.recommended_actions) ? doc.recommended_actions : [];
      let idx = -1;

      if (Number.isInteger(actionUpdate.action_index) && actions[actionUpdate.action_index]) {
        idx = actionUpdate.action_index;
      } else if (actionUpdate.action_id) {
        idx = actions.findIndex((a) => a && a.id === actionUpdate.action_id);
      }

      if (idx >= 0) {
        const path = `recommended_actions.${idx}`;
        const raSet = {};

        if (actionUpdate.action) raSet[`${path}.action`] = String(actionUpdate.action);
        if (actionUpdate.target != null) raSet[`${path}.target`] = String(actionUpdate.target);
        if (typeof actionUpdate.eta_hours === "number") raSet[`${path}.eta_hours`] = actionUpdate.eta_hours;
        if (typeof actionUpdate.sla_hours === "number") raSet[`${path}.sla_hours`] = actionUpdate.sla_hours;

        if (actionState) {
          raSet[`${path}.state`] = actionState;
          if (actionState === "planned") raSet[`${path}.plannedAt`] = now.toISOString();
          if (actionState === "done") raSet[`${path}.doneAt`] = now.toISOString();
          if (actionState === "canceled") raSet[`${path}.canceledAt`] = now.toISOString();
        }

        // If this action has no stable id yet, generate one once
        if (!actions[idx]?.id) {
          raSet[`${path}.id`] = `ACT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
        }

        updates.$set = { ...(updates.$set || {}), ...raSet };

        // Add an action log entry
        pushOps.action_logs = {
          ts: now.toISOString(),
          actor,
          type: "action_update",
          index: idx,
          state: actionState || undefined,
          note: actionUpdate.note || undefined,
        };
      } else {
        // If index/id not found, we can append a new action (optional demo behavior)
        if (actionUpdate.action) {
          const newAction = {
            id: `ACT-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
            action: String(actionUpdate.action),
            target: actionUpdate.target ? String(actionUpdate.target) : undefined,
            eta_hours: typeof actionUpdate.eta_hours === "number" ? actionUpdate.eta_hours : undefined,
            sla_hours: typeof actionUpdate.sla_hours === "number" ? actionUpdate.sla_hours : undefined,
            state: actionState || "planned",
            plannedAt: now.toISOString(),
          };
          pushOps.recommended_actions = newAction;
          pushOps.action_logs = {
            ts: now.toISOString(),
            actor,
            type: "action_add",
            action: newAction.action,
            note: actionUpdate.note || undefined,
          };
        }
      }
    }

    const updateDoc = {};
    if (Object.keys(updates).length) Object.assign(updateDoc, { $set: updates.$set || updates });
    if (pushOps.recommended_actions) {
      updateDoc.$push = updateDoc.$push || {};
      updateDoc.$push.recommended_actions = pushOps.recommended_actions;
    }
    if (pushOps.action_logs) {
      updateDoc.$push = updateDoc.$push || {};
      updateDoc.$push.action_logs = pushOps.action_logs;
    }

    if (!Object.keys(updateDoc).length) {
      context.res = { status: 400, body: "No valid updates provided." };
      return;
    }

    const res = await col.updateOne({ _id: doc._id }, updateDoc);

    const updated = await col.findOne({ _id: doc._id });
    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { ok: true, modifiedCount: res.modifiedCount, ticket: updated },
    };
  } catch (err) {
    context.log.error("UpdateMaintenanceTicket error:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { ok: false, error: err.message },
    };
  }
};
