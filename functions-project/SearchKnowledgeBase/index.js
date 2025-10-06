"use strict";

const { MongoClient } = require("mongodb");
const { AzureOpenAI } = require("openai");

// ---------- ENV ----------
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DATABASE_NAME = process.env.DATABASE_NAME || "leafy_smart_meters";
const COLLECTION_NAME = "knowledge_base";

const AZURE_OPENAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT;
const AZURE_OPENAI_KEY = process.env.AZURE_OPENAI_KEY;
const AZURE_OPENAI_API_VERSION =
  process.env.AZURE_OPENAI_API_VERSION || process.env.OPENAI_API_VERSION || "2024-10-21";
const EMBEDDING_DEPLOYMENT =
  process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME || "text-embedding-3-small";

const SEARCH_INDEX = process.env.SEARCH_INDEX || "hybrid_search_index";

// Modes: "twopass" (default), "rankfusion", "knn"
const RAG_MODE = (process.env.RAG_MODE || "twopass").toLowerCase();

// ---------- MONGO CLIENT ----------
let client;
let clientPromise;
async function getMongo() {
  if (!clientPromise) {
    if (!MONGO_URI) throw new Error("MONGO_URI is not set.");
    client = new MongoClient(MONGO_URI);
    clientPromise = client.connect().catch((e) => {
      clientPromise = undefined;
      throw e;
    });
  }
  await clientPromise;
  return client;
}

// ---------- EMBEDDINGS ----------
async function generateQueryEmbedding(context, query) {
  if (!AZURE_OPENAI_ENDPOINT || !AZURE_OPENAI_KEY || !EMBEDDING_DEPLOYMENT) {
    throw new Error("Azure OpenAI credentials or deployment are not set.");
  }
  const openai = new AzureOpenAI({
    apiKey: AZURE_OPENAI_KEY,
    endpoint: AZURE_OPENAI_ENDPOINT,
    apiVersion: AZURE_OPENAI_API_VERSION,
  });
  const resp = await openai.embeddings.create({
    model: EMBEDDING_DEPLOYMENT,
    input: query,
  });
  const emb = resp?.data?.[0]?.embedding;
  if (!Array.isArray(emb)) throw new Error("No embedding returned from Azure OpenAI.");
  return emb;
}

// ---------- HELPERS ----------
function buildMustFilters(filters) {
  const paths = ["doc_kind", "asset_type", "sop_id", "sop_version", "action_type"];
  const must = [];
  if (filters && typeof filters === "object") {
    for (const p of paths) {
      const v = filters[p];
      if (v == null) continue;
      if (Array.isArray(v)) must.push({ in: { path: p, value: v } });
      else must.push({ equals: { path: p, value: v } });
    }
  }
  return must;
}

// ---------- RANK FUSION (server-side, needs feature) ----------
async function runRankFusion(context, col, query, embedding, { vectorNumCandidates = 300, vectorLimit = 25, textLimit = 25, topK = 10, mustFilters = [], returnScoreDetails = false } = {}) {
  const textStage = {
    $search: {
      index: SEARCH_INDEX,
      ...(mustFilters.length
        ? { compound: { must: mustFilters, should: [{ text: { query, path: { wildcard: "*" } } }] } }
        : { text: { query, path: { wildcard: "*" } } }),
    },
  };

  const pipeline = [
    {
      $rankFusion: {
        input: {
          pipelines: {
            vectorPipeline: [
              {
                $vectorSearch: {
                  index: SEARCH_INDEX,
                  path: "embedding",
                  queryVector: embedding,
                  numCandidates: vectorNumCandidates,
                  limit: vectorLimit,
                  // NOTE: Some clusters support "filter" here; if yours does, you can push mustFilters down.
                },
              },
            ],
            fullTextPipeline: [textStage, { $limit: textLimit }],
          },
        },
        combination: { weights: { vectorPipeline: 0.6, fullTextPipeline: 0.4 } },
        scoreDetails: !!returnScoreDetails,
      },
    },
    { $limit: topK },
    { $project: { _id: 0, source_file: 1, text: 1 } },
  ];
  return col.aggregate(pipeline).toArray();
}

// ---------- TWO-PASS + RRF (works on all current clusters) ----------
async function runTwoPassFusion(context, col, query, embedding, { vectorNumCandidates = 400, vectorLimit = 30, textLimit = 30, topK = 10, mustFilters = [] } = {}) {
  // A) Vector-first
  const vStages = [
    {
      $vectorSearch: {
        index: SEARCH_INDEX,
        path: "embedding",
        queryVector: embedding,
        numCandidates: vectorNumCandidates,
        limit: vectorLimit,
      },
    },
    { $project: { _id: 1, source_file: 1, text: 1 } },
  ];
  const vDocs = await col.aggregate(vStages).toArray();

  // B) Text (with strict filters)
  const sStages = [
    {
      $search: mustFilters.length
        ? {
            index: SEARCH_INDEX,
            compound: {
              must: mustFilters,
              should: [{ text: { query, path: { wildcard: "*" } } }],
            },
          }
        : { index: SEARCH_INDEX, text: { query, path: { wildcard: "*" } } },
    },
    { $limit: textLimit },
    { $project: { _id: 1, source_file: 1, text: 1 } },
  ];
  const tDocs = await col.aggregate(sStages).toArray();

  // C) Reciprocal Rank Fusion
  const k = 60;
  const byId = new Map();
  const add = (arr, key) =>
    arr.forEach((doc, i) => {
      const id = String(doc._id);
      const cur = byId.get(id) || { doc, vRank: Infinity, tRank: Infinity };
      cur[key] = Math.min(cur[key] ?? Infinity, i + 1);
      cur.doc = cur.doc || doc;
      byId.set(id, cur);
    });

  add(vDocs, "vRank");
  add(tDocs, "tRank");

  const fused = Array.from(byId.values())
    .map(({ doc, vRank, tRank }) => {
      const rrf = (isFinite(vRank) ? 1 / (k + vRank) : 0) + (isFinite(tRank) ? 1 / (k + tRank) : 0);
      return { source_file: doc.source_file, text: doc.text, score: rrf };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return fused;
}

// ---------- KNN-ONLY (no text) ----------
async function runKnnOnly(context, col, embedding, { topK = 10, k = 25, mustFilters = [] } = {}) {
  // Some Atlas versions allow a "filter" field with $vectorSearch. If yours does, push filters there.
  const stages = [
    {
      $vectorSearch: {
        index: SEARCH_INDEX,
        path: "embedding",
        queryVector: embedding,
        numCandidates: Math.max(k * 10, 250),
        limit: topK,
      },
    },
    { $project: { _id: 0, source_file: 1, text: 1 } },
  ];
  return col.aggregate(stages).toArray();
}

// ---------- HANDLER ----------
module.exports = async function (context, req) {
  if (req.method === "OPTIONS") {
    context.res = {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
      body: "",
    };
    return;
  }

  const query = req.body?.query;
  const topK = Number(req.body?.top_k) || 10;
  const k = Number(req.body?.k) || 25;
  const filters = req.body?.filters || null;

  if (!query) {
    context.res = {
      status: 400,
      headers: { "Content-Type": "application/json" },
      body: { success: false, error: "A 'query' is required." },
    };
    return;
  }

  try {
    const embedding = await generateQueryEmbedding(context, query);
    context.log("Embedding length:", embedding?.length); // should be 1536

    const mongo = await getMongo();
    const col = mongo.db(DATABASE_NAME).collection(COLLECTION_NAME);
    const mustFilters = buildMustFilters(filters);

    let results;
    if (RAG_MODE === "rankfusion") {
      context.log("Hybrid mode: rankfusion");
      results = await runRankFusion(context, col, query, embedding, {
        vectorNumCandidates: Number(process.env.VECTOR_NUM_CANDIDATES) || 300,
        vectorLimit: Number(process.env.VECTOR_LIMIT) || 25,
        textLimit: Number(process.env.TEXT_LIMIT) || 25,
        topK,
        mustFilters,
      });
    } else if (RAG_MODE === "knn") {
      context.log("Hybrid mode: knn (vector only)");
      results = await runKnnOnly(context, col, embedding, { topK, k, mustFilters });
    } else {
      // default: twopass (vector + text + RRF)
      context.log("Hybrid mode: twopass (vector + text with RRF)");
      results = await runTwoPassFusion(context, col, query, embedding, {
        vectorNumCandidates: Number(process.env.VECTOR_NUM_CANDIDATES) || 400,
        vectorLimit: Number(process.env.VECTOR_LIMIT) || 30,
        textLimit: Number(process.env.TEXT_LIMIT) || 30,
        topK,
        mustFilters,
      });
    }

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: results,
    };
  } catch (err) {
    context.log.error("Error in SearchKnowledgeBase:", err);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: { success: false, error: err?.message || String(err) },
    };
  }
};
