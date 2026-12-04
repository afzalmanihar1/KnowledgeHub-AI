"""
app.py - FastAPI backend for the RAG chatbot.

Endpoints
    GET    /                       -> the chat page
    GET    /api/health             -> is the server up, is the API key set
    GET    /api/documents          -> list the PDFs uploaded in this session
    POST   /api/upload             -> upload and index a PDF
    DELETE /api/documents/{id}     -> remove a PDF
    POST   /api/chat               -> ask a question (RAG when PDFs are present)
    GET    /api/sentiment/summary  -> sentiment totals, counts and percentages
    GET    /api/sentiment/trends   -> sentiment counts over time

Run with:  python app.py
"""

from __future__ import annotations

import logging
import os
import re
import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import List
from typing import List, Optional

import uvicorn
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from openai import APIConnectionError, APIStatusError, AuthenticationError, OpenAI, RateLimitError
from pydantic import BaseModel, Field

import sentiment
from rag import DocumentStore, PDFError

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("rag-chatbot")


# --------------------------------------------------------------------------- #
# Configuration (all of it comes from .env)
# --------------------------------------------------------------------------- #


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


API_KEY = os.getenv("LLM_API_KEY", "").strip()
BASE_URL = os.getenv("LLM_BASE_URL", "https://api.groq.com/openai/v1").strip()
MODEL = os.getenv("LLM_MODEL", "openai/gpt-oss-120b").strip()
MAX_TOKENS = _int("LLM_MAX_TOKENS", 4096)
TOP_K = _int("TOP_K", 5)
CHUNK_SIZE = _int("CHUNK_SIZE", 220)
CHUNK_OVERLAP = _int("CHUNK_OVERLAP", 40)
MAX_UPLOAD_MB = _int("MAX_UPLOAD_MB", 25)
HOST = os.getenv("HOST", "127.0.0.1")
PORT = _int("PORT", 8000)

PLACEHOLDER_KEYS = {"", "your_api_key_here", "paste_your_api_key_here"}


def key_is_set() -> bool:
    return API_KEY.lower() not in PLACEHOLDER_KEYS


_client: OpenAI | None = None


def get_client() -> OpenAI:
    """Create the LLM client on first use (most GPT-OSS hosts speak the OpenAI protocol)."""
    global _client
    if not key_is_set():
        raise HTTPException(
            status_code=503,
            detail="No API key found. Open the .env file, set LLM_API_KEY, then restart the server.",
        )
    if _client is None:
        _client = OpenAI(api_key=API_KEY, base_url=BASE_URL, timeout=120.0)
    return _client


store = DocumentStore(chunk_size=CHUNK_SIZE, chunk_overlap=CHUNK_OVERLAP)
# Anonymous sentiment counters (no message text, no user ids). Path can be changed in .env.
sentiment_store = sentiment.SentimentStore(os.getenv("SENTIMENT_DB_PATH", str(BASE_DIR / "sentiment.db")))


# --------------------------------------------------------------------------- #
# Local SQLite conversation memory
# --------------------------------------------------------------------------- #

CHAT_DB_PATH = BASE_DIR / "knowledgehub.db"


@contextmanager
def get_chat_db():
    conn = sqlite3.connect(CHAT_DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_chat_database():
    with get_chat_db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                sources TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                FOREIGN KEY (conversation_id)
                    REFERENCES conversations(id) ON DELETE CASCADE
            )
        """)
        conn.execute("""
            CREATE INDEX IF NOT EXISTS idx_messages_conversation
            ON messages(conversation_id, id)
        """)

        # Safe migration if an earlier version of this table already exists.
        columns = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(messages)").fetchall()
        }
        if "sources" not in columns:
            conn.execute(
                "ALTER TABLE messages ADD COLUMN sources TEXT NOT NULL DEFAULT '[]'"
            )

        conversation_columns = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(conversations)").fetchall()
        }
        if "is_pinned" not in conversation_columns:
            conn.execute(
                "ALTER TABLE conversations ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0"
            )


def chat_now():
    return datetime.now(timezone.utc).isoformat()


def create_conversation(session_id: str, title: str) -> str:
    conversation_id = str(uuid.uuid4())
    now = chat_now()
    with get_chat_db() as conn:
        conn.execute(
            """
            INSERT INTO conversations
            (id, session_id, title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (conversation_id, session_id, (title or "New conversation")[:100], now, now),
        )
    return conversation_id


def save_chat_message(conversation_id: str, role: str, content: str, sources=None):
    now = chat_now()
    with get_chat_db() as conn:
        conn.execute(
            """
            INSERT INTO messages
            (conversation_id, role, content, sources, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                conversation_id,
                role,
                content,
                json.dumps(sources or [], ensure_ascii=False),
                now,
            ),
        )
        conn.execute(
            "UPDATE conversations SET updated_at = ? WHERE id = ?",
            (now, conversation_id),
        )


def read_chat_messages(conversation_id: str):
    with get_chat_db() as conn:
        rows = conn.execute(
            """
            SELECT role, content, sources, created_at
            FROM messages
            WHERE conversation_id = ?
            ORDER BY id
            """,
            (conversation_id,),
        ).fetchall()

    result = []
    for row in rows:
        item = dict(row)
        try:
            item["sources"] = json.loads(item["sources"] or "[]")
        except (TypeError, json.JSONDecodeError):
            item["sources"] = []
        result.append(item)
    return result


def verify_conversation(conversation_id: str, session_id: str) -> bool:
    with get_chat_db() as conn:
        row = conn.execute(
            "SELECT id FROM conversations WHERE id = ? AND session_id = ?",
            (conversation_id, session_id),
        ).fetchone()
    return row is not None


init_chat_database()


# --------------------------------------------------------------------------- #
# App
# --------------------------------------------------------------------------- #

app = FastAPI(title="RAG Chatbot")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")


@app.get("/")
def index():
    return FileResponse(BASE_DIR / "static" / "index.html")


@app.get("/api/health")
def health():
    return {"ok": True, "api_key_set": key_is_set(), "model": MODEL, "max_upload_mb": MAX_UPLOAD_MB}




# ---- saved conversations ---- #

@app.get("/api/conversations")
def list_conversations(session_id: str = Query(..., min_length=8, max_length=64)):
    with get_chat_db() as conn:
        rows = conn.execute(
            """
            SELECT c.id, c.title, c.created_at, c.updated_at,
                   c.is_pinned, COUNT(m.id) AS message_count
            FROM conversations c
            LEFT JOIN messages m ON m.conversation_id = c.id
            WHERE c.session_id = ?
            GROUP BY c.id
            ORDER BY c.is_pinned DESC, c.updated_at DESC
            """,
            (session_id,),
        ).fetchall()
    return {"conversations": [dict(row) for row in rows]}


@app.get("/api/conversations/{conversation_id}/messages")
def conversation_messages(
    conversation_id: str,
    session_id: str = Query(..., min_length=8, max_length=64),
):
    if not verify_conversation(conversation_id, session_id):
        raise HTTPException(404, "Conversation not found.")
    return {"messages": read_chat_messages(conversation_id)}


@app.post("/api/conversations")
def new_conversation(session_id: str = Query(..., min_length=8, max_length=64)):
    conversation_id = create_conversation(session_id, "New conversation")
    return {"conversation_id": conversation_id, "title": "New conversation"}


@app.patch("/api/conversations/{conversation_id}/pin")
def pin_conversation(
    conversation_id: str,
    session_id: str = Query(..., min_length=8, max_length=64),
    is_pinned: bool = Query(...),
):
    with get_chat_db() as conn:
        row = conn.execute(
            "SELECT id FROM conversations WHERE id = ? AND session_id = ?",
            (conversation_id, session_id),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Conversation not found.")

        conn.execute(
            "UPDATE conversations SET is_pinned = ? WHERE id = ? AND session_id = ?",
            (1 if is_pinned else 0, conversation_id, session_id),
        )

    return {"ok": True, "is_pinned": is_pinned}


@app.patch("/api/conversations/{conversation_id}/rename")
def rename_conversation(
    conversation_id: str,
    session_id: str = Query(..., min_length=8, max_length=64),
    title: str = Query(..., min_length=1, max_length=100),
):
    clean_title = title.strip()
    if not clean_title:
        raise HTTPException(400, "Conversation title cannot be empty.")

    with get_chat_db() as conn:
        cursor = conn.execute(
            """
            UPDATE conversations
            SET title = ?, updated_at = ?
            WHERE id = ? AND session_id = ?
            """,
            (clean_title, chat_now(), conversation_id, session_id),
        )
        if cursor.rowcount == 0:
            raise HTTPException(404, "Conversation not found.")

    return {"ok": True, "title": clean_title}


@app.delete("/api/conversations/{conversation_id}")
def delete_conversation(
    conversation_id: str,
    session_id: str = Query(..., min_length=8, max_length=64),
):
    with get_chat_db() as conn:
        row = conn.execute(
            "SELECT id FROM conversations WHERE id = ? AND session_id = ?",
            (conversation_id, session_id),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Conversation not found.")

        conn.execute(
            "DELETE FROM messages WHERE conversation_id = ?",
            (conversation_id,),
        )
        conn.execute(
            "DELETE FROM conversations WHERE id = ? AND session_id = ?",
            (conversation_id, session_id),
        )

    return {"ok": True}


# ---- documents ---- #


@app.get("/api/documents")
def list_documents(session_id: str = Query(..., min_length=8, max_length=64)):
    return {"documents": [d.public() for d in store.list_documents(session_id)]}


@app.post("/api/upload")
def upload_pdf(session_id: str = Form(..., min_length=8, max_length=64), file: UploadFile = File(...)):
    filename = Path(file.filename or "document.pdf").name
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(400, "Only PDF files are supported.")

    data = file.file.read(MAX_UPLOAD_MB * 1024 * 1024 + 1)
    if len(data) > MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"File is larger than {MAX_UPLOAD_MB} MB.")
    if not data.lstrip()[:5] == b"%PDF-":
        raise HTTPException(400, "This file does not look like a valid PDF.")

    try:
        doc = store.add_pdf(session_id, filename, data)
    except PDFError as exc:
        raise HTTPException(422, str(exc))

    log.info("Indexed %s (%d pages, %d chunks)", filename, doc.pages, len(doc.chunks))
    return doc.public()


@app.delete("/api/documents/{doc_id}")
def delete_document(doc_id: str, session_id: str = Query(..., min_length=8, max_length=64)):
    if not store.remove_document(session_id, doc_id):
        raise HTTPException(404, "Document not found.")
    return {"ok": True}


# ---- chat ---- #


class Turn(BaseModel):
    role: str = Field(pattern="^(user|assistant)$")
    content: str = Field(max_length=20000)


class ChatRequest(BaseModel):
    session_id: str = Field(min_length=8, max_length=64)
    message: str = Field(min_length=1, max_length=8000)
    conversation_id: Optional[str] = None
    history: list[Turn] = Field(default_factory=list)
    doc_ids: Optional[List[str]] = None  # documents ticked in the sidebar; None = use all


RAG_SYSTEM_PROMPT = """You are a careful assistant that answers questions about the user's uploaded documents.

Rules:
- Base your answer on the numbered document excerpts supplied with the question.
- Cite the excerpts you use with their number in square brackets, like [1] or [2][3].
- If the excerpts do not contain the answer, say so plainly instead of guessing. You may then offer general knowledge, clearly labelled as not coming from the documents.
- Be concise and direct. Use short paragraphs or bullet points when it helps.
- Never invent page numbers, quotes or figures."""

GENERAL_SYSTEM_PROMPT = """You are a friendly, concise assistant inside a document Q&A app.
No PDF is selected for this question, so answer from general knowledge. If their question
clearly refers to a document, remind them they can upload a PDF or tick one in the left panel."""


def build_context(chunks) -> str:
    parts = []
    for i, c in enumerate(chunks, start=1):
        pages = f"p. {c.page_start}" if c.page_start == c.page_end else f"pp. {c.page_start}-{c.page_end}"
        parts.append(f"[{i}] ({c.doc_name}, {pages})\n{c.text}")
    return "\n\n".join(parts)


def snippet(text: str, limit: int = 320) -> str:
    return text if len(text) <= limit else text[:limit].rsplit(" ", 1)[0] + "…"


@app.post("/api/chat")
def chat(req: ChatRequest):
    client = get_client()
    # Find the requested conversation, or create one for a new chat.
    conversation_id = req.conversation_id
    if conversation_id:
        if not verify_conversation(conversation_id, req.session_id):
            raise HTTPException(404, "Conversation not found.")
    else:
        first_title = next(
            (turn.content for turn in req.history if turn.role == "user"),
            req.message,
        )
        conversation_id = create_conversation(req.session_id, first_title)

        # Import any older in-browser history once, when creating its first saved chat.
        for turn in req.history:
            save_chat_message(conversation_id, turn.role, turn.content)

    saved = read_chat_messages(conversation_id)
    history = [
        Turn(role=item["role"], content=item["content"])
        for item in saved[-8:]
    ]

    # Sentiment of the user's message. It must never be able to break the chat itself.
    mood = None
    try:
        mood = sentiment.analyze(req.message)
    except Exception:
        log.exception("Sentiment analysis failed (is vaderSentiment installed?)")

    chunks = []
    docs = store.list_documents(req.session_id)
    if req.doc_ids is not None:
        selected = set(req.doc_ids)
        docs = [d for d in docs if d.id in selected]
    if docs:
        # Include the previous question so follow-ups like "and what about 2023?" still retrieve well.
        prev_user = next((t.content for t in reversed(history) if t.role == "user"), "")
        chunks = store.search(
            req.session_id, f"{prev_user} {req.message}", k=TOP_K, doc_ids={d.id for d in docs}
        )

    messages = [{"role": "system", "content": RAG_SYSTEM_PROMPT if chunks else GENERAL_SYSTEM_PROMPT}]
    messages += [{"role": t.role, "content": t.content} for t in history]
    if chunks:
        user_content = f"Document excerpts:\n\n{build_context(chunks)}\n\nQuestion: {req.message}"
    else:
        user_content = req.message
    messages.append({"role": "user", "content": user_content})

    try:
        resp = client.chat.completions.create(
            model=MODEL,
            messages=messages,
            temperature=0.2,
            max_tokens=MAX_TOKENS,
        )
    except AuthenticationError:
        raise HTTPException(401, "The API rejected your key. Check LLM_API_KEY in .env.")
    except RateLimitError:
        raise HTTPException(429, "Rate limit reached. Wait a moment and try again.")
    except APIConnectionError:
        raise HTTPException(502, "Could not reach the LLM API. Check your internet connection and LLM_BASE_URL.")
    except APIStatusError as exc:
        log.error("LLM API error %s: %s", exc.status_code, exc.message)
        raise HTTPException(502, f"The LLM API returned an error ({exc.status_code}). Check LLM_MODEL and LLM_BASE_URL.")

    answer = (resp.choices[0].message.content or "").strip()
    if not answer:
        answer = "The model returned an empty answer. Try rephrasing your question."

    # Show only the excerpts the model actually cited; fall back to everything retrieved.
    cited = {int(n) for n in re.findall(r"\[(\d{1,2})\]", answer)}
    sources = []
    for i, c in enumerate(chunks, start=1):
        if i not in cited:
            continue
        sources.append(
            {
                "index": i,
                "doc": c.doc_name,
                "page_start": c.page_start,
                "page_end": c.page_end,
                "snippet": snippet(c.text),
            }
        )

    if mood:
        try:
            sentiment_store.record(mood["label"], mood["score"], conversation_id)
        except Exception:
            log.exception("Could not store sentiment counts")

    # Save both sides of the completed exchange, including PDF citations.
    save_chat_message(conversation_id, "user", req.message)
    save_chat_message(conversation_id, "assistant", answer, sources)

    return {
        "answer": answer,
        "sources": sources,
        "sentiment": mood,
        "conversation_id": conversation_id,
    }


# ---- sentiment analytics ---- #


def verify_sentiment_access(conversation_id: str | None, session_id: str):
    if not conversation_id:
        return None
    if not verify_conversation(conversation_id, session_id):
        raise HTTPException(404, "Conversation not found.")
    return conversation_id


@app.get("/api/sentiment/summary")
def sentiment_summary(
    conversation_id: str | None = Query(None),
    session_id: str = Query(..., min_length=8, max_length=64),
):
    conversation_id = verify_sentiment_access(conversation_id, session_id)
    return sentiment_store.summary(conversation_id)


@app.get("/api/sentiment/trends")
def sentiment_trends(
    interval: str = Query("hour", pattern="^(5min|hour|day)$"),
    limit: int = Query(24, ge=1, le=168),
    conversation_id: str | None = Query(None),
    session_id: str = Query(..., min_length=8, max_length=64),
):
    conversation_id = verify_sentiment_access(conversation_id, session_id)
    return sentiment_store.trends(interval, limit, conversation_id)


# ---- classify saved messages for badges (nothing is recorded) ---- #
import logging as _logging
from typing import List as _List
from pydantic import BaseModel as _BaseModel, Field as _Field


class _SentimentTexts(_BaseModel):
    texts: _List[str] = _Field(max_length=50)


@app.post("/api/sentiment/analyze")
def sentiment_analyze(req: _SentimentTexts):
    """Classify texts with the same VADER code as the chat. Nothing is stored or counted."""
    results = []
    for text in req.texts:
        try:
            results.append(sentiment.analyze(text[:8000]))
        except Exception:
            _logging.getLogger("rag-chatbot").exception("Sentiment analysis failed")
            results.append(None)
    return {"results": results}

if __name__ == "__main__":
    print(f"\n  RAG Chatbot running at http://{HOST}:{PORT}  (model: {MODEL})")
    if not key_is_set():
        print("  WARNING: LLM_API_KEY is not set. Add it to the .env file and restart.\n")
    uvicorn.run(app, host=HOST, port=PORT)
