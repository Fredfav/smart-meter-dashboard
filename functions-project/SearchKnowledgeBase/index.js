"use strict";

const { MongoClient } = require("mongodb");
const { OpenAIClient, AzureKeyCredential } = require("@azure/openai");

// --- Mongo env ---
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
const DATABASE_NAME = process.env.DATABASE_NAME || "leafy_smart_meters";
const COLLECTION_NAME = "knowledge_base";

// --- Azure OpenAI env ---
const AZURE_OPENAI_ENDPOINT = process.env.AZURE_OPENAI_ENDPOINT;
const AZURE_OPENAI_KEY = process.env.AZURE_OPENAI_KEY;
const EMBEDDING_DEPLOYMENT = process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME || "text-embedding-ada-002";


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

async function generateQueryEmbedding(context, query) {
  if (!AZURE_OPENAI_ENDPOINT || !AZURE_OPENAI_KEY || !EMBEDDING_DEPLOYMENT) {
    throw new Error("Azure OpenAI credentials or deployment are not set.");
  }
  
  const openai = new OpenAIClient(AZURE_OPENAI_ENDPOINT, new AzureKeyCredential(AZURE_OPENAI_KEY));

  try {
    const embeddingResponse = await openai.getEmbeddings(EMBEDDING_DEPLOYMENT, [query]);
    const emb = embeddingResponse?.data?.[0]?.embedding;
    if (!Array.isArray(emb)) throw new Error("No embedding returned from Azure OpenAI.");
    return emb;
  } catch(e) {
    context.log.error("Failed to generate query embedding:", e.message);
    throw e;
  }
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
    const embedding = await generateQueryEmbedding(context, query);

    const mongo = await getMongo();
    const col = mongo.db(DATABASE_NAME).collection(COLLECTION_NAME);

    // --- HYBRID SEARCH PIPELINE ---
    const pipeline = [
      {
        $search: {
          // Use the new, correct index name
          index: "hybrid_search_index", 
          compound: {
            should: [
              {
                // Vector search for semantic meaning
                vectorSearch: {
                  vector: embedding,
                  path: "embedding",
                  numCandidates: 150,
                  limit: 15
                }
              },
              {
                // Full-text search for keyword matching
                text: {
                  query: query,
                  path: { wildcard: "*" }
                }
              }
            ]
          }
        }
      },
      // Reciprocal Rank Fusion (RRF) reranks the combined results
      { $rank: { rank_alternative: { 'rrf': {} } } },
      { $limit: 10 },
      {
        $project: {
          _id: 0,
          source_file: 1,
          text: 1,
          score: { $meta: "searchScore" }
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

