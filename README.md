Leafy Smart Meters - Azure, MongoDB & Generative AI
This project demonstrates a complete, end-to-end IoT data pipeline with an integrated AI analyst, built on Microsoft Azure and MongoDB Atlas. It simulates real-time data from multiple oil and gas assets, ingests it through a scalable cloud infrastructure, stores it in a time-series database, and visualizes it on a dynamic web dashboard that includes AI-powered operational insights.

This guide provides the complete instructions to build, deploy, and run the entire solution from start to finish.

Features
Real-time Data Ingestion: Scalable data pipeline using Azure IoT Hub and Stream Analytics.

Time-Series Storage: Efficiently stores detailed operational data in a MongoDB Atlas time-series collection.

Serverless Backend: A suite of Azure Functions handles data storage (DataSink), data retrieval (GetMeterData, GetMeterList), and AI analysis (AnalyzeData).

Dynamic Frontend: A React-based dashboard visualizes multi-asset data in real-time with color-coded lines for each asset.

Interactive Filtering: The dashboard allows users to filter data by a specific asset via a dropdown and select different time ranges (Day, Hour, Realtime).

AI Operations Analyst: An "Analyze & Advise" button sends the live data to a gpt-4o model in Azure AI Foundry to generate instant, expert-level operational analysis and recommendations.

Architecture
A Python Simulator generates realistic readings for five distinct oil and gas assets, randomly injecting anomalies to create dynamic scenarios.

Azure IoT Hub receives the messages from the simulator.

Azure Stream Analytics forwards the messages to the DataSink function.

The DataSink Azure Function correctly formats the data for a time-series collection and inserts it into MongoDB Atlas.

A React Frontend application first calls GetMeterList to populate an asset filter. It then calls GetMeterData every 5 seconds to display the live chart.

When the user clicks "Analyze & Advise", the frontend sends the current chart data to the AnalyzeData Azure Function.

The AnalyzeData function sends the data with a detailed prompt to a gpt-4o model hosted in Azure AI Foundry (Azure OpenAI).

The AI model returns a natural language analysis, which is displayed on the dashboard.

Prerequisites
An active Azure Account subscription.

A MongoDB Atlas Account (free-tier is sufficient).

Node.js and npm, Python, the Azure Functions Core Tools, and the Azure CLI installed locally.

Part 1: Backend Setup
Step 1: Configure MongoDB Atlas
Create a Cluster: In MongoDB Atlas, create a new free-tier (M0) cluster.

Create a Database and Collection:

Create a database named leafy_smart_meters.

Create a collection named meter_readings.

Important: Set the collection type to Time Series and the "Time field" to EventProcessedUtcTime.

Create a Database User with read/write access to the database.

Configure Network Access to "Allow Access From Anywhere" (0.0.0.0/0).

Get Your Connection String (Drivers -> Node.js) and replace <password> with your user's password.

Step 2: Set Up Azure Resources
Create a new Resource Group.

Create an IoT Hub and add a Device inside it. Copy the device's Primary Connection String.

Create a Function App using the Node.js runtime.

Create a Stream Analytics Job.

Create an Azure AI Foundry resource (also called Azure AI resource).

Step 3: Deploy the Backend Code
This is the final, working deployment method. It is critical to follow these steps precisely.

Update Connection String: In all four function folders (DataSink, GetMeterData, GetMeterList, AnalyzeData), open the index.js file and paste your complete MongoDB Atlas connection string into the uri constant.

Install Dependencies Locally (Inside Each Folder): For each of the four function folders, you must install its specific dependencies inside its own folder. Run the following commands from the root of functions-project:

# For the three data functions
cd DataSink && npm install mongodb && cd ..
cd GetMeterData && npm install mongodb && cd ..
cd GetMeterList && npm install mongodb && cd ..

# For the AI function
cd AnalyzeData
npm install @azure/openai @azure/core-auth
cd ..

Deploy the Functions: From the root of your functions-project directory, run the publish command. This will deploy all four functions.

func azure functionapp publish <Your-Function-App-Name>

Step 4: Configure the AI Model and Function App
Deploy gpt-4o Model:

In the Azure Portal, go to your Azure AI Foundry resource and Launch Studio.

In the AI Studio, go to My assets -> Deployments and create a new deployment.

Select the gpt-4o model and give it a Deployment name (e.g., gpt4o-analyst).

Configure the Function App:

Go to your Function App in the Azure Portal.

Navigate to Settings -> Configuration.

Get your credentials from your Azure AI Foundry resource's main "Keys and Endpoint" page (under the "OpenAI" tab).

Add these three Application Settings:

AZURE_OPENAI_ENDPOINT: Your "Language APIs" endpoint URL.

AZURE_OPENAI_KEY: One of the keys.

AZURE_OPENAI_DEPLOYMENT_NAME: The deployment name you just created (e.g., gpt4o-analyst).

Click Save.

Step 5: Configure Stream Analytics
Input: In your Stream Analytics job, set the Input to your IoT Hub.

Output: Set the Output to your DataSink Azure Function.

Query: Use SELECT * INTO [your-output] FROM [your-input]

Start the Stream Analytics job.

Part 2: Simulator and Frontend Setup
Step 1: Run the Python Simulator
Navigate to the Simulator directory.

Install the dependency: pip install azure-iot-device

Set the environment variable for your device's connection string:

export IOTHUB_DEVICE_CONNECTION_STRING="<Your_IoT_Hub_Device_String>"

Run the script. It will now send batches of data for 5 distinct assets and randomly inject anomalies.

python smart_meter_simulator.py

Step 2: Run the React Frontend
Create the Project:

npm create vite@latest frontend -- --template react

Navigate and Install Dependencies:

cd frontend
npm install react-chartjs-2 chart.js chartjs-adapter-date-fns

Create the Proxy Config: In the root of your frontend folder, create vite.config.js. This is essential to prevent browser security (CORS) errors.

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'https://<Your-Function-App-Name>.azurewebsites.net',
        changeOrigin: true,
      },
    }
  }
})

Remember to replace <Your-Function-App-Name> with your actual function app's name.

Add the Application Code:

Replace the contents of src/App.jsx with the final frontend code that includes the AI panel.

Delete all content from src/index.css.

Run the Frontend Server:

npm run dev

Open the http://localhost:5173 URL in your browser. The complete dashboard will now be live.