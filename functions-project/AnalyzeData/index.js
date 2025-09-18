// This function uses the built-in fetch API, no external libraries are needed for the call.

const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
const apiKey = process.env.AZURE_OPENAI_KEY;
const deploymentId = process.env.AZURE_OPENAI_DEPLOYMENT_NAME;

module.exports = async function (context, req) {
    // Handle browser's OPTIONS preflight request for CORS
    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }, body: '' };
        return;
    }

    const meterData = req.body;
    if (!meterData || !Array.isArray(meterData) || meterData.length === 0) {
        context.res = { status: 400, body: "Meter data is required." };
        return;
    }

    // Construct the full, direct API URL
    const fullApiUrl = `${endpoint}openai/deployments/${deploymentId}/chat/completions?api-version=2023-05-15`;

    const systemPrompt = `You are an expert AI Operations Analyst for an oil and gas company. Analyze real-time energy consumption data from critical assets. High consumption suggests mechanical issues. Your analysis must be concise, in three sections: FINDING, POTENTIAL CAUSE, and RECOMMENDATION. Identify the most anomalous asset. If stable, state that. Reference the specific meter ID.`;
    const userData = `Analyze this data: ${JSON.stringify(meterData)}`;

    const requestBody = {
        messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userData }
        ]
    };

    try {
        const response = await fetch(fullApiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'api-key': apiKey
            },
            body: JSON.stringify(requestBody)
        });

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`AI service returned status ${response.status}: ${errorBody}`);
        }

        const responseData = await response.json();
        const analysisText = responseData.choices[0]?.message?.content || "No analysis returned from AI.";

        context.res = {
            status: 200,
            headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' },
            body: analysisText
        };

    } catch (error) {
        context.log.error("--- DETAILED CRASH REPORT ---");
        context.log.error("Error calling Azure OpenAI REST API:", error);
        context.res = {
            status: 500,
            body: `Failed to get analysis. Error: ${error.message}`
        };
    }
};