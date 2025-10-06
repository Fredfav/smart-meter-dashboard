#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
Vectorize knowledge base documents (SOPs, manuals, incidents, bulletins, best practices)
and upsert chunked, embedded records into MongoDB Atlas.

Environment variables:
  MONGODB_URI or MONGO_URI     -> MongoDB connection string
  DATABASE_NAME                -> Target database (default: leafy_smart_meters)
  COLLECTION_NAME              -> Target collection (default: knowledge_base)

  AZURE_OPENAI_ENDPOINT        -> https://<resource>.openai.azure.com
  AZURE_OPENAI_KEY             -> Azure OpenAI key
  AZURE_OPENAI_API_VERSION     -> e.g. 2024-10-21 (default)
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME -> your deployment name for text-embedding-3-small

Optional:
  SEARCH_INDEX                 -> Atlas Search index name (default: hybrid_search_index)
  ENSURE_INDEX=true            -> Create/update the Atlas Search index mapping for `embedding`
"""

import argparse
import datetime as dt
import json
import math
import os
import re
import sys
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from pymongo import MongoClient, UpdateOne
from pymongo.errors import PyMongoError

# Azure OpenAI (official SDK)
try:
    from openai import AzureOpenAI
except Exception as e:  # noqa
    print("Missing dependency: `openai` >= 1.52.0. Install with: pip install openai", file=sys.stderr)
    raise

# -----------------------
# Configuration
# -----------------------
MONGO_URI = os.getenv("MONGODB_URI") or os.getenv("MONGO_URI")
DB_NAME = os.getenv("DATABASE_NAME", "leafy_smart_meters")
COLL_NAME = os.getenv("COLLECTION_NAME", "knowledge_base")

AOAI_ENDPOINT = os.getenv("AZURE_OPENAI_ENDPOINT")
AOAI_KEY = os.getenv("AZURE_OPENAI_KEY")
AOAI_API_VERSION = os.getenv("AZURE_OPENAI_API_VERSION", "2024-10-21")
EMBED_DEPLOYMENT = os.getenv("AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME", "text-embedding-3-small")

SEARCH_INDEX = os.getenv("SEARCH_INDEX", "hybrid_search_index")
ENSURE_INDEX = os.getenv("ENSURE_INDEX", "false").lower() == "true"

EMBED_DIM = 1536  # text-embedding-3-small

# -----------------------
# Utilities
# -----------------------
def log(msg: str, **meta):
    ts = dt.datetime.utcnow().isoformat()
    if meta:
        print(f"[{ts}] {msg} | {json.dumps(meta, ensure_ascii=False)}", flush=True)
    else:
        print(f"[{ts}] {msg}", flush=True)


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="ignore")
    except UnicodeDecodeError:
        return path.read_text(encoding="latin-1", errors="ignore")


def guess_asset_type(text: str, fname: str) -> Optional[str]:
    s = f"{fname} {text}".lower()
    if "compressor" in s or "beta" in s:
        return "compressor"
    if "pump" in s or "alpha" in s:
        return "pump"
    if "valve" in s or "epsilon" in s:
        return "valve"
    if "pipe" in s:
        return "pipe"
    return None


def detect_doc_kind(text: str, fname: str) -> str:
    s = f"{fname} {text}".lower()
    if "sop" in s:
        return "SOP"
    if "manual" in s:
        return "Manual"
    if "incident" in s or "incident report" in s:
        return "Incident"
    if "safety bulletin" in s or "bulletin" in s:
        return "Bulletin"
    if "best practice" in s or "efficiency" in s:
        return "BestPractice"
    return "Note"


def extract_sop_id_version(text: str, fname: str) -> Tuple[Optional[str], Optional[str]]:
    s = f"{fname} {text}"
    # Examples: SOP-Beta-Compressors.txt / SOP-BETA-V2.1 / SOP ALPHA V1 / SOP-Alpha-Emergency
    m_id = re.search(r"\bSOP[-\s]?([A-Za-z]+)\b", s, flags=re.I)
    sop_id = f"SOP-{m_id.group(1).upper()}" if m_id else None
    m_ver = re.search(r"\bV(\d+(?:\.\d+)*)\b", s, flags=re.I)
    sop_version = f"V{m_ver.group(1)}" if m_ver else None
    return sop_id, sop_version


def extract_thresholds_and_actions(text: str, doc_kind: str, asset_type: Optional[str]) -> Tuple[Optional[float], Optional[float], List[str]]:
    """
    Heuristic metadata from raw text:
    - sustained_high_threshold_kwh (from 'p90 7.5' or 'threshold 7.5 kWh')
    - critical_spike_ratio (from '500%' or '5x')
    - action_type (strings like reduce_pressure / reduce_load / ticket / inspection)
    """
    t = text

    sustained = None
    # capture numbers around p90 or threshold mentions
    for pat in [r"p90[^0-9]{0,10}(\d+(?:\.\d+)?)", r"threshold[^0-9]{0,10}(\d+(?:\.\d+)?)\s?kwh"]:
        m = re.search(pat, t, flags=re.I)
        if m:
            try:
                sustained = float(m.group(1))
                break
            except Exception:
                pass

    critical = None
    m_pct = re.search(r"\b(\d{2,3})\s?%\b", t)  # e.g., 500%
    if m_pct:
        v = int(m_pct.group(1))
        if v >= 200:
            critical = v / 100.0
    if not critical:
        m_times = re.search(r"\b(\d+(?:\.\d+)?)\s?[x×]\b", t, flags=re.I)  # e.g., 5x
        if m_times:
            try:
                critical = float(m_times.group(1))
            except Exception:
                pass

    actions = set()
    s = t.lower()
    if "reduce pressure" in s:
        actions.add("reduce_pressure")
    if "reduce load" in s or "load reduction" in s:
        actions.add("reduce_load")
    if "ticket" in s or "work order" in s:
        actions.add("ticket")
    if "inspect" in s or "inspection" in s:
        actions.add("inspection")
    if "shutdown" in s or "shut down" in s or "emergency" in s:
        actions.add("emergency")

    # sensible defaults by kind
    if doc_kind == "SOP" and asset_type == "compressor" and sustained is None:
        sustained = 7.5
    if doc_kind == "SOP" and asset_type == "pump" and critical is None:
        critical = 5.0

    return sustained, critical, sorted(actions)


# -----------------------
# Tokenization & chunking
# -----------------------
def rough_token_count(s: str) -> int:
    # crude approximation; good enough to size chunks
    return max(1, int(len(s) / 4))


@dataclass
class Chunk:
    heading: str
    body: str
    chunk_id: int


def chunk_document(text: str, heading: str, target_tokens: int = 600, overlap_tokens: int = 120) -> List[Chunk]:
    """
    Simple sliding-window chunker by characters approximating tokens.
    Keeps heading at the top of each chunk to boost retrieval on SOP identifiers.
    """
    # normalize whitespace
    body = re.sub(r"[ \t]+", " ", text).strip()
    if not body:
        return []

    # approximate char window = tokens * 4
    win = target_tokens * 4
    ovl = overlap_tokens * 4
    chunks: List[Chunk] = []

    i = 0
    chunk_id = 0
    while i < len(body):
        j = min(len(body), i + win)
        body_slice = body[i:j].strip()
        content = f"{heading}\n\n{body_slice}".strip()
        chunks.append(Chunk(heading=heading, body=content, chunk_id=chunk_id))
        chunk_id += 1
        if j == len(body):
            break
        i = max(i + win - ovl, i + 1)
    return chunks


# -----------------------
# Embeddings
# -----------------------
def get_azure_openai_client() -> AzureOpenAI:
    if not AOAI_ENDPOINT or not AOAI_KEY:
        raise RuntimeError("Missing Azure OpenAI configuration (endpoint/key).")
    return AzureOpenAI(api_key=AOAI_KEY, azure_endpoint=AOAI_ENDPOINT, api_version=AOAI_API_VERSION)


def embed_texts(client: AzureOpenAI, texts: List[str]) -> List[List[float]]:
    # Batch in reasonable sizes
    out: List[List[float]] = []
    B = 16
    for i in range(0, len(texts), B):
        batch = texts[i : i + B]
        resp = client.embeddings.create(model=EMBED_DEPLOYMENT, input=batch)
        for d in resp.data:
            vec = d.embedding
            if not isinstance(vec, list) or len(vec) != EMBED_DIM:
                raise RuntimeError(f"Unexpected embedding size: {len(vec)} (expected {EMBED_DIM})")
            out.append(vec)
    return out


# -----------------------
# Mongo helpers
# -----------------------
def build_mongo_client() -> MongoClient:
    if not MONGO_URI:
        raise RuntimeError("Missing MONGODB_URI / MONGO_URI.")
    return MongoClient(MONGO_URI)


def ensure_search_index(client: MongoClient):
    """
    Optionally ensure the Atlas Search index exists for hybrid retrieval.
    This uses the simple mapping for the vector field.
    """
    db = client[DB_NAME]
    coll = db[COLL_NAME]
    try:
        spec = {
            "mappings": {
                "dynamic": True,
                "fields": {
                    "embedding": {
                        "type": "knnVector",
                        "dimensions": EMBED_DIM,
                        "similarity": "cosine",
                    }
                }
            }
        }
        # Atlas command to manage search indexes via admin is not exposed through regular driver.
        # We print guidance if ENSURE_INDEX=true, and assume you've created it via Atlas UI or API.
        log("ENSURE_INDEX requested; please confirm your Atlas Search index matches:", spec=spec, index_name=SEARCH_INDEX)
    except Exception as e:
        log("Failed to verify or create search index (informational). Proceeding.", error=str(e))


def upsert_chunks(client: MongoClient, docs: List[Dict]):
    if not docs:
        return
    db = client[DB_NAME]
    coll = db[COLL_NAME]
    ops = []
    for d in docs:
        # natural key: source_file + chunk_id
        key = {"source_file": d["source_file"], "chunk_id": d["chunk_id"]}
        ops.append(UpdateOne(key, {"$set": d}, upsert=True))
    try:
        res = coll.bulk_write(ops, ordered=False)
        log("Upsert complete", matched=res.matched_count, upserted=len(res.upserted_ids), modified=res.modified_count)
    except PyMongoError as e:
        log("Mongo bulk_write error", error=str(e))
        raise


# -----------------------
# Document parsing → records
# -----------------------
def build_records_from_file(path: Path) -> List[Dict]:
    text = read_text(path)
    fname = path.name

    doc_kind = detect_doc_kind(text, fname)
    sop_id, sop_version = extract_sop_id_version(text, fname)
    asset_type = guess_asset_type(text, fname)
    sustained_thr, critical_ratio, action_types = extract_thresholds_and_actions(text, doc_kind, asset_type)

    # heading repeated on each chunk boosts SOP id/version match in text search
    heading_bits = []
    if sop_id: heading_bits.append(sop_id)
    if sop_version: heading_bits.append(sop_version)
    heading_bits.append(doc_kind)
    if asset_type: heading_bits.append(asset_type.capitalize())
    heading = " — ".join(heading_bits) or fname

    chunks = chunk_document(text, heading, target_tokens=600, overlap_tokens=120)
    if not chunks:
        return []

    # Pack per-chunk common metadata
    base_meta = {
        "doc_kind": doc_kind,                   # SOP | Manual | Incident | Bulletin | BestPractice | Note
        "sop_id": sop_id,
        "sop_version": sop_version,
        "asset_type": asset_type,               # compressor | pump | valve | pipe | None
        "action_type": action_types,            # e.g., ["reduce_pressure","ticket"]
        "sustained_high_threshold_kwh": sustained_thr,   # float or None
        "critical_spike_ratio": critical_ratio,         # float or None
        "updated_at": dt.datetime.utcnow().isoformat(),
        "source_file": fname,
    }

    # turn into DB docs (embedding added later)
    records = []
    for ch in chunks:
        records.append({
            **base_meta,
            "heading": ch.heading,
            "text": ch.body,          # we store under "text" to align with your search pipeline
            "chunk_id": ch.chunk_id,
            # "embedding": []  # added after Azure call
        })
    return records


# -----------------------
# Main
# -----------------------
def main():
    parser = argparse.ArgumentParser(description="Vectorize and upsert knowledge base documents.")
    parser.add_argument("input", help="Path to a file or directory with .txt documents")
    parser.add_argument("--dry-run", action="store_true", help="Parse and embed, but do not upsert")
    parser.add_argument("--limit", type=int, default=0, help="Limit number of files")
    args = parser.parse_args()

    in_path = Path(args.input)
    if not in_path.exists():
        print(f"Input path not found: {in_path}", file=sys.stderr)
        sys.exit(2)

    files: List[Path] = []
    if in_path.is_dir():
        files = sorted([p for p in in_path.iterdir() if p.suffix.lower() in (".txt", ".md")])
        if args.limit and args.limit > 0:
            files = files[: args.limit]
    else:
        files = [in_path]

    if not files:
        print("No input files found.", file=sys.stderr)
        sys.exit(1)

    if ENSURE_INDEX:
        if not MONGO_URI:
            print("ENSURE_INDEX=true but MONGODB_URI not set.", file=sys.stderr)
        else:
            try:
                ensure_search_index(build_mongo_client())
            except Exception as e:
                log("Index ensure skipped", error=str(e))

    client = get_azure_openai_client()
    mongo = build_mongo_client() if not args.dry_run else None

    total_chunks = 0
    batch_docs: List[Dict] = []

    for f in files:
        log("Processing file", file=str(f))
        recs = build_records_from_file(f)
        if not recs:
            log("No chunks from file (skipped)", file=str(f))
            continue
        texts = [r["text"] for r in recs]
        embs = embed_texts(client, texts)
        assert len(embs) == len(recs), "Embedding and chunk count mismatch."

        for r, v in zip(recs, embs):
            r["embedding"] = v

        total_chunks += len(recs)
        batch_docs.extend(recs)

        # Upsert per file to keep memory bounded
        if not args.dry_run:
            upsert_chunks(mongo, recs)

    if args.dry_run:
        log("DRY RUN complete", files=len(files), chunks=total_chunks)
    else:
        log("All files processed", files=len(files), chunks=total_chunks)


if __name__ == "__main__":
    main()
