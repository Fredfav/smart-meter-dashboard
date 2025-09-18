import os
from pymongo import MongoClient
from openai import AzureOpenAI

# --- CONFIGURATION ---
# THIS IS THE FIX. We are hardcoding the credentials directly into the script
# to bypass the broken .env file loading.
#
# PASTE YOUR CREDENTIALS HERE:
MONGO_URI = "mongodb+srv://appUser:mongodb@azureai.cq31q.mongodb.net/?retryWrites=true&w=majority&appName=AzureAI"
AZURE_OPENAI_ENDPOINT = "https://leafy-meters-oai-ff.openai.azure.com/"
AZURE_OPENAI_KEY = "Cwwp1pSUKHfVD6C83Mlb2aNZK8nCkB6s9nnEgF1cz9rmZx9KJXdpJQQJ99BIACYeBjFXJ3w3AAAAACOGxd8N"
EMBEDDING_DEPLOYMENT_NAME = "text-embedding-ada-002"

# --- DO NOT CHANGE ANYTHING BELOW THIS LINE ---

DB_NAME = "leafy_smart_meters"
COLLECTION_NAME = "knowledge_base"
DOCUMENT_SOURCE_PATH = "./knowledge_docs"

def get_azure_openai_client():
    """Initializes the Azure OpenAI client."""
    return AzureOpenAI(
        azure_endpoint=AZURE_OPENAI_ENDPOINT,
        api_key=AZURE_OPENAI_KEY,
        api_version="2023-05-15"
    )

def get_mongodb_collection():
    """Connects to MongoDB and returns the collection object."""
    client = MongoClient(MONGO_URI)
    db = client[DB_NAME]
    print(f"Successfully connected to MongoDB database: '{DB_NAME}'")
    return db[COLLECTION_NAME]

def process_and_store_documents():
    """Reads documents, chunks them, generates embeddings, and stores them in MongoDB."""
    
    print("--- Document Vectorization for AI Knowledge Base ---")

    if "YOUR_AZURE_OPENAI_API_KEY_HERE" in AZURE_OPENAI_KEY:
        print("FATAL ERROR: You have not replaced the placeholder for AZURE_OPENAI_KEY in the script.")
        return

    openai_client = get_azure_openai_client()
    mongo_collection = get_mongodb_collection()
    
    print(f"Deleting existing documents in '{COLLECTION_NAME}'...")
    mongo_collection.delete_many({})
    print("Collection cleared.")

    print(f"Reading files from '{DOCUMENT_SOURCE_PATH}'...")
    if not os.path.isdir(DOCUMENT_SOURCE_PATH):
        print(f"ERROR: The directory '{DOCUMENT_SOURCE_PATH}' was not found.")
        return

    for filename in os.listdir(DOCUMENT_SOURCE_PATH):
        if filename.endswith(".txt"):
            filepath = os.path.join(DOCUMENT_SOURCE_PATH, filename)
            print(f"\nProcessing document: {filename}")
            
            with open(filepath, 'r', encoding='utf-8') as f:
                content = f.read()
            
            chunks = [chunk.strip() for chunk in content.split('\n\n') if chunk.strip()]
            documents_to_insert = []
            
            for i, chunk in enumerate(chunks):
                try:
                    print(f"  - Vectorizing chunk {i+1}/{len(chunks)}...")
                    response = openai_client.embeddings.create(input=chunk, model=EMBEDDING_DEPLOYMENT_NAME)
                    embedding = response.data[0].embedding
                    documents_to_insert.append({
                        "source_file": filename,
                        "text": chunk,
                        "embedding": embedding
                    })
                except Exception as e:
                    print(f"  - ERROR generating embedding for chunk {i+1}: {e}")
            
            if documents_to_insert:
                print(f"  - Inserting {len(documents_to_insert)} vectorized chunks into MongoDB...")
                mongo_collection.insert_many(documents_to_insert)
                print(f"  - Successfully inserted chunks for {filename}.")

    print("\nVectorization and storage process completed successfully!")


if __name__ == "__main__":
    process_and_store_documents()