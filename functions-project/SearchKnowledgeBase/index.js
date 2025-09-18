"use strict";

const { MongoClient } = require("mongodb");

// --- HARDCODED CREDENTIALS (rotate later) ---
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const AZURE_OPENAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT;
const AZURE_OPENAI_KEY = process.env.AZURE_OPENAI_KEY;
// IMPORTANT: use your **deployment name**, e.g. "text-embedding-3-small" or your custom embedding deployment ID
const EMBEDDING_DEPLOYMENT = "text-embedding-ada-002";

const DB_NAME = "leafy_smart_meters";
const COLLECTION_NAME = "knowledge_base";

// stable client reuse
let client;
let clientPromise;
async function getMongo() {
  if (!clientPromise) {
    if (!MONGO_URI) throw new Error("MONGO_URI is not set.");
    client = new MongoClient(MONGO_URI);
    clientPromise = client.connect().catch(e => { clientPromise = undefined; throw e; });
  }
  await clientPromise;
  return client;
}

async function generateQueryEmbedding(query) {
  if (!AZURE_OPENAI_ENDPOINT || !AZURE_OPENAI_KEY || !EMBEDDING_DEPLOYMENT) {
    throw new Error("Azure OpenAI credentials or deployment are not set.");
  }
  const url = `${AZURE_OPENAI_ENDPOINT}openai/deployments/${encodeURIComponent(EMBEDDING_DEPLOYMENT)}/embeddings?api-version=2023-05-15`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": AZURE_OPENAI_KEY },
    body: JSON.stringify({ input: query })
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Embeddings ${resp.status} ${resp.statusText}: ${text.slice(0,200)}`);
  }
  const data = await resp.json();
  const emb = data?.data?.[0]?.embedding;
  if (!Array.isArray(emb)) throw new Error("No embedding returned from Azure OpenAI.");
  return emb;
}

module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" }, body: "" };
    return;
  }

  const query = req.body?.query;
  if (!query) {
    context.res = { status: 400, headers: { "Content-Type": "application/json" }, body: { success: false, error: "A 'query' is required." } };
    return;
  }

  try {
    const embedding = await generateQueryEmbedding(query);

    const mongo = await getMongo();
    const col = mongo.db(DB_NAME).collection(COLLECTION_NAME);

    const pipeline = [
      {
        $vectorSearch: {
          index: "default",          // your Atlas Vector index name
          path: "embedding",         // field holding the vector
          queryVector: embedding,
          numCandidates: 10,
          limit: 3
        }
      },
      {
        $project: {
          _id: 0,
          source_file: 1,
          text: 1,
          score: { $meta: "vectorSearchScore" }
        }
      }
    ];

    const results = await col.aggregate(pipeline).toArray();

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: results
    };
  } catch (err) {
    context.log.error("Error in SearchKnowledgeBase:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: false, error: err.message }
    };
  }
};
