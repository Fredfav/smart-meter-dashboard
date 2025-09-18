const { MongoClient } = require("mongodb");

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
const dbName = process.env.DATABASE_NAME;
const collectionName = 'meter_readings';

let client = null;

async function getClient() {
    if (!client || !client.topology || !client.topology.isConnected()) {
        client = new MongoClient(uri);
        await client.connect();
    }
    return client;
}

module.exports = async function (context, req) {
    // Handle browser's OPTIONS preflight request for CORS
    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }, body: '' };
        return;
    }

    try {
        const databaseClient = await getClient();
        const database = databaseClient.db(dbName);
        const collection = database.collection(collectionName);

        // Use MongoDB's distinct method to get all unique meterId values
        const meterIds = await collection.distinct("meterId");

        context.res = {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
            body: meterIds.sort() // Return the sorted list of IDs
        };

    } catch (error) {
        context.log.error("Error in GetMeterList:", error);
        context.res = { status: 500, body: `Internal Server Error: ${error.message}` };
    }
}; 