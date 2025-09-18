const { MongoClient } = require("mongodb");

// Hardcoded URI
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
    context.log('DataSink function processed a request for time-series insertion.');

    try {
        const meterDataArray = req.body;

        if (!meterDataArray || !Array.isArray(meterDataArray) || meterDataArray.length === 0) {
            context.log.warn("Received empty or invalid data array.");
            context.res = { status: 400, body: "Invalid data format." };
            return;
        }
        
        // --- THIS IS THE FIX ---
        // Convert the required string dates into proper BSON Date objects for MongoDB.
        const documentsToInsert = meterDataArray.map(reading => ({
            ...reading, // Copy all original fields
            // Overwrite the time fields with proper Date objects
            timestamp: new Date(reading.timestamp),
            EventProcessedUtcTime: new Date(reading.EventProcessedUtcTime),
            EventEnqueuedUtcTime: new Date(reading.EventEnqueuedUtcTime),
            IoTHub: {
                ...reading.IoTHub,
                EnqueuedTime: new Date(reading.IoTHub.EnqueuedTime)
            }
        }));
        
        const databaseClient = await getClient();
        const database = databaseClient.db(dbName);
        const collection = database.collection(collectionName);

        const result = await collection.insertMany(documentsToInsert);
        context.log(`Successfully inserted ${result.insertedCount} time-series documents.`);

        context.res = {
            status: 200,
            body: `${result.insertedCount} documents inserted successfully.`
        };

    } catch (error) {
        context.log.error("An error occurred in DataSink:", error);
        context.res = {
            status: 500,
            body: `Internal Server Error: ${error.message}`
        };
    }
};