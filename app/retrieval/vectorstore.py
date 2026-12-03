import json
import numpy as np
from pathlib import Path
from openai import OpenAI
from dotenv import load_dotenv

load_dotenv()
client = OpenAI()

STORE = Path("storage/vectors.json")

def get_embedding(text):
    response = client.embeddings.create(
        model="text-embedding-3-small",
        input=text
    )
    return response.data[0].embedding

def save_vectors(chunks):
    STORE.parent.mkdir(parents=True, exist_ok=True)

    records = []

    for chunk in chunks:
        records.append({
            "text": chunk,
            "embedding": get_embedding(chunk)
        })

    STORE.write_text(json.dumps(records), encoding="utf-8")

def search_vectors(query, top_k=3):
    if not STORE.exists():
        return []

    records = json.loads(STORE.read_text(encoding="utf-8"))
    if not records:
        return []

    query_vector = np.array(get_embedding(query))
    results = []

    for record in records:
        vector = np.array(record["embedding"])
        score = np.dot(query_vector, vector) / (
            np.linalg.norm(query_vector) * np.linalg.norm(vector)
        )
        results.append((score, record["text"]))

    results.sort(key=lambda item: item[0], reverse=True)

    return [text for score, text in results[:top_k]]
