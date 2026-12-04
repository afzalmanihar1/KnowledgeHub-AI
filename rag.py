"""
rag.py - the retrieval half of the chatbot.

Pipeline:
    PDF bytes -> text per page -> overlapping chunks -> BM25 index -> top-k chunks for a question

Retrieval uses BM25 (a classic keyword ranking algorithm). It runs entirely on your
machine, needs no extra API or model download, and works well for question answering
over documents. The LLM only ever sees the few chunks that were retrieved.
"""

from __future__ import annotations

import io
import math
import re
import threading
import uuid
from collections import Counter
from dataclasses import dataclass, field

from pypdf import PdfReader

# --------------------------------------------------------------------------- #
# Text helpers
# --------------------------------------------------------------------------- #

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "did", "do",
    "does", "for", "from", "had", "has", "have", "he", "her", "his", "how", "i", "if",
    "in", "into", "is", "it", "its", "me", "my", "no", "not", "of", "on", "or", "our",
    "she", "so", "than", "that", "the", "their", "them", "then", "there", "these",
    "they", "this", "to", "was", "we", "were", "what", "when", "where", "which", "who",
    "why", "will", "with", "would", "you", "your",
}

_WORD_RE = re.compile(r"\w+", re.UNICODE)


def _stem(word: str) -> str:
    """Very light suffix stripping so 'rates' matches 'rate' and 'running' matches 'runn'."""
    if len(word) > 5 and word.endswith("ing"):
        return word[:-3]
    if len(word) > 4 and word.endswith("ed"):
        return word[:-2]
    if len(word) > 4 and word.endswith("es"):
        return word[:-2]
    if len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
        return word[:-1]
    return word


def tokenize(text: str) -> list[str]:
    tokens = []
    for w in _WORD_RE.findall(text.lower()):
        if w in STOPWORDS or (len(w) < 2 and not w.isdigit()):
            continue
        tokens.append(_stem(w))
    return tokens


# --------------------------------------------------------------------------- #
# Data model
# --------------------------------------------------------------------------- #


@dataclass
class Chunk:
    doc_id: str
    doc_name: str
    page_start: int
    page_end: int
    text: str
    term_counts: Counter = field(repr=False, default_factory=Counter)
    length: int = 0


@dataclass
class Document:
    id: str
    name: str
    pages: int
    size_bytes: int
    chunks: list[Chunk] = field(repr=False, default_factory=list)

    def public(self) -> dict:
        return {
            "id": self.id,
            "name": self.name,
            "pages": self.pages,
            "chunks": len(self.chunks),
            "size_bytes": self.size_bytes,
        }


class PDFError(Exception):
    """Raised with a user-friendly message when a PDF cannot be used."""


# --------------------------------------------------------------------------- #
# PDF -> chunks
# --------------------------------------------------------------------------- #


def extract_pages(data: bytes) -> list[str]:
    """Return the text of every page (an empty string for pages without text)."""
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            try:
                if reader.decrypt("") == 0:
                    raise PDFError("This PDF is password-protected. Remove the password and try again.")
            except PDFError:
                raise
            except Exception:
                raise PDFError("This PDF is encrypted and could not be opened.")
        pages = []
        for page in reader.pages:
            try:
                text = page.extract_text() or ""
            except Exception:
                text = ""
            pages.append(re.sub(r"\s+", " ", text).strip())
        return pages
    except PDFError:
        raise
    except Exception as exc:  # corrupt / not really a PDF
        raise PDFError(f"Could not read this file as a PDF ({exc.__class__.__name__}).") from exc


def make_chunks(pages: list[str], chunk_size: int, overlap: int) -> list[tuple[str, int, int]]:
    """
    Create chunks independently for each PDF page.
    Each chunk retains the exact 1-based page number.
    Chunks never cross page boundaries.
    """
    if chunk_size <= 0 or overlap < 0 or overlap >= chunk_size:
        raise ValueError("Invalid chunk settings")

    step = chunk_size - overlap
    out = []

    for page_no, page_text in enumerate(pages, start=1):
        words = [w for w in page_text.split() if w]

        for start in range(0, len(words), step):
            window = words[start:start + chunk_size]

            if not window:
                break

            text = " ".join(window)
            out.append((text, page_no, page_no))

            if start + chunk_size >= len(words):
                break

    return out


# --------------------------------------------------------------------------- #
# Store + BM25 search
# --------------------------------------------------------------------------- #


class DocumentStore:
    """In-memory store. Each browser session only ever sees its own documents."""

    def __init__(self, chunk_size: int = 220, chunk_overlap: int = 40, max_docs_per_session: int = 10):
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap
        self.max_docs = max_docs_per_session
        self._sessions: dict[str, dict[str, Document]] = {}
        self._lock = threading.Lock()

    # ---- documents ---- #

    def add_pdf(self, session_id: str, filename: str, data: bytes) -> Document:
        with self._lock:
            if len(self._sessions.get(session_id, {})) >= self.max_docs:
                raise PDFError(f"You can upload up to {self.max_docs} PDFs per session. Remove one first.")

        pages = extract_pages(data)
        if not any(pages):
            raise PDFError(
                "No selectable text was found in this PDF. It may be a scan or an image-only file; "
                "run OCR on it first and upload the result."
            )

        doc = Document(id=uuid.uuid4().hex[:12], name=filename, pages=len(pages), size_bytes=len(data))
        for text, p1, p2 in make_chunks(pages, self.chunk_size, self.chunk_overlap):
            tokens = tokenize(text)
            doc.chunks.append(
                Chunk(
                    doc_id=doc.id,
                    doc_name=filename,
                    page_start=p1,
                    page_end=p2,
                    text=text,
                    term_counts=Counter(tokens),
                    length=max(len(tokens), 1),
                )
            )

        with self._lock:
            self._sessions.setdefault(session_id, {})[doc.id] = doc
        return doc

    def list_documents(self, session_id: str) -> list[Document]:
        with self._lock:
            return list(self._sessions.get(session_id, {}).values())

    def remove_document(self, session_id: str, doc_id: str) -> bool:
        with self._lock:
            return self._sessions.get(session_id, {}).pop(doc_id, None) is not None

    # ---- retrieval ---- #

    def search(self, session_id: str, query: str, k: int = 5, doc_ids: set[str] | None = None) -> list[Chunk]:
        docs = self.list_documents(session_id)
        if doc_ids is not None:  # only search the documents the user has ticked
            docs = [d for d in docs if d.id in doc_ids]
        chunks = [c for d in docs for c in d.chunks]
        if not chunks:
            return []

        q_terms = list(dict.fromkeys(tokenize(query)))  # unique, order kept
        scored: list[tuple[float, int]] = []

        if q_terms:
            n = len(chunks)
            avg_len = sum(c.length for c in chunks) / n
            k1, b = 1.5, 0.75
            df = {t: sum(1 for c in chunks if t in c.term_counts) for t in q_terms}
            for i, c in enumerate(chunks):
                score = 0.0
                for t in q_terms:
                    f = c.term_counts.get(t, 0)
                    if not f:
                        continue
                    idf = math.log(1 + (n - df[t] + 0.5) / (df[t] + 0.5))
                    score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * c.length / avg_len))
                if score > 0:
                    scored.append((score, i))

        if scored:
            scored.sort(key=lambda x: -x[0])
            return [chunks[i] for _, i in scored[:k]]

        # Nothing matched (e.g. "summarize this document"): sample evenly across the documents
        # so the model still gets a representative view.
        if len(chunks) <= k:
            return chunks
        stride = len(chunks) / k
        return [chunks[int(i * stride)] for i in range(k)]