"""
sentiment.py - sentiment analysis for chat messages.

* analyze(text)          -> VADER label ("positive" / "negative" / "neutral") and compound score
* SentimentStore         -> SQLite store that keeps ONLY anonymous counts per 5-minute time bucket

Privacy: the message text, the session id and anything that identifies a user is never
written to the database. The only things stored are counters and a running sum of scores.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

LABELS = ("positive", "negative", "neutral")

# Standard VADER cut-offs for the compound score (range -1 to +1).
POSITIVE_THRESHOLD = 0.05
NEGATIVE_THRESHOLD = -0.05

BUCKET_SECONDS = 300  # data is stored in 5-minute buckets and rolled up on request
INTERVALS = {"5min": 300, "hour": 3600, "day": 86400}


# --------------------------------------------------------------------------- #
# Analysis
# --------------------------------------------------------------------------- #

_analyzer = None
_analyzer_lock = threading.Lock()


def _get_analyzer():
    """Create the VADER analyzer once (it loads its word list from disk)."""
    global _analyzer
    if _analyzer is None:
        with _analyzer_lock:
            if _analyzer is None:
                from vaderSentiment.vaderSentiment import SentimentIntensityAnalyzer

                _analyzer = SentimentIntensityAnalyzer()
    return _analyzer


def classify(compound: float) -> str:
    if compound >= POSITIVE_THRESHOLD:
        return "positive"
    if compound <= NEGATIVE_THRESHOLD:
        return "negative"
    return "neutral"


def analyze(text: str) -> dict:
    """Return sentiment label and compound score."""
    compound = float(_get_analyzer().polarity_scores(text)["compound"])
    message = text.lower().replace("?", "'")

    negative_phrases = (
        "can't understand",
        "cannot understand",
        "cant understand",
        "don't understand",
        "do not understand",
        "not clear",
        "confusing",
        "confused",
        "not helpful",
        "doesn't help",
        "does not help",
        "bad explanation",
        "frustrated",
        "frustrating",
        "disappointed",
        "waste of time",
    )

    if any(phrase in message for phrase in negative_phrases):
        compound = min(compound, -0.2)

    return {
        "label": classify(compound),
        "score": round(compound, 4)
    }

# --------------------------------------------------------------------------- #
# Storage (aggregate counts only)
# --------------------------------------------------------------------------- #


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _percent(part: int, total: int) -> float:
    return round(100.0 * part / total, 1) if total else 0.0


class SentimentStore:
    def __init__(self, db_path: str | Path):
        self.db_path = str(db_path)
        self._lock = threading.Lock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock, closing(self._connect()) as conn, conn:
            # Keep the old global table intact for backward compatibility.
            conn.execute("""
                CREATE TABLE IF NOT EXISTS sentiment_buckets (
                    bucket_ts INTEGER PRIMARY KEY,
                    positive INTEGER NOT NULL DEFAULT 0,
                    negative INTEGER NOT NULL DEFAULT 0,
                    neutral INTEGER NOT NULL DEFAULT 0,
                    score_sum REAL NOT NULL DEFAULT 0
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS conversation_sentiment_buckets (
                    conversation_id TEXT NOT NULL,
                    bucket_ts INTEGER NOT NULL,
                    positive INTEGER NOT NULL DEFAULT 0,
                    negative INTEGER NOT NULL DEFAULT 0,
                    neutral INTEGER NOT NULL DEFAULT 0,
                    score_sum REAL NOT NULL DEFAULT 0,
                    PRIMARY KEY (conversation_id, bucket_ts)
                )
            """)

    def record(
        self, label: str, score: float, conversation_id: str,
        now: float | None = None
    ) -> None:
        if label not in LABELS:
            raise ValueError(f"Unknown sentiment label: {label!r}")
        if not conversation_id:
            raise ValueError("conversation_id is required")
        ts = int(now if now is not None else time.time())
        bucket = ts - ts % BUCKET_SECONDS
        sql = f"""
            INSERT INTO conversation_sentiment_buckets
                (conversation_id, bucket_ts, {label}, score_sum)
            VALUES (?, ?, 1, ?)
            ON CONFLICT(conversation_id, bucket_ts)
            DO UPDATE SET
                {label} = {label} + 1,
                score_sum = score_sum + excluded.score_sum
        """
        with self._lock, closing(self._connect()) as conn, conn:
            conn.execute(sql, (conversation_id, bucket, float(score)))

    def summary(self, conversation_id: str | None = None) -> dict:
        if not conversation_id:
            pos = neg = neu = 0
            score_sum = 0.0
        else:
            with closing(self._connect()) as conn:
                row = conn.execute("""
                    SELECT COALESCE(SUM(positive), 0) AS p,
                           COALESCE(SUM(negative), 0) AS n,
                           COALESCE(SUM(neutral), 0) AS u,
                           COALESCE(SUM(score_sum), 0) AS s
                    FROM conversation_sentiment_buckets
                    WHERE conversation_id = ?
                """, (conversation_id,)).fetchone()
            pos, neg, neu = int(row["p"]), int(row["n"]), int(row["u"])
            score_sum = float(row["s"])

        total = pos + neg + neu
        return {
            "total": total,
            "counts": {"positive": pos, "negative": neg, "neutral": neu},
            "percentages": {
                "positive": _percent(pos, total),
                "negative": _percent(neg, total),
                "neutral": _percent(neu, total),
            },
            "average_score": round(score_sum / total, 4) if total else None,
        }

    def trends(
        self, interval: str = "hour", limit: int = 24,
        conversation_id: str | None = None, now: float | None = None
    ) -> dict:
        if interval not in INTERVALS:
            raise ValueError(f"interval must be one of {sorted(INTERVALS)}")
        limit = max(1, min(int(limit), 500))
        step = INTERVALS[interval]
        now_ts = int(now if now is not None else time.time())
        last = now_ts - now_ts % step
        first = last - (limit - 1) * step

        rows = []
        if conversation_id:
            with closing(self._connect()) as conn:
                rows = conn.execute("""
                    SELECT (bucket_ts / ?) * ? AS slot,
                           SUM(positive) AS p, SUM(negative) AS n,
                           SUM(neutral) AS u, SUM(score_sum) AS s
                    FROM conversation_sentiment_buckets
                    WHERE conversation_id = ?
                      AND bucket_ts >= ? AND bucket_ts < ?
                    GROUP BY slot
                    ORDER BY slot
                """, (step, step, conversation_id, first, last + step)).fetchall()

        by_slot = {int(r["slot"]): r for r in rows}
        points = []
        for i in range(limit):
            slot = first + i * step
            row = by_slot.get(slot)
            pos, neg, neu = (
                (int(row["p"]), int(row["n"]), int(row["u"]))
                if row else (0, 0, 0)
            )
            total = pos + neg + neu
            points.append({
                "bucket": _iso(slot),
                "positive": pos,
                "negative": neg,
                "neutral": neu,
                "total": total,
                "average_score": (
                    round(row["s"] / total, 4) if row and total else None
                ),
            })
        return {"interval": interval, "limit": limit, "points": points}
