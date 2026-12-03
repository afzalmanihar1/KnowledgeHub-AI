# RAG Chatbot: chat with your PDFs

A chatbot that answers questions about PDFs you upload, using **Retrieval-Augmented Generation (RAG)** and the **GPT-OSS 120B** model.

- **Frontend:** plain HTML, CSS and JavaScript (no build step)
- **Backend:** Python + FastAPI
- **LLM:** GPT-OSS 120B through any OpenAI-compatible API (you add your own key)
- **Retrieval:** local BM25 keyword search, so there is no embedding model to download and no second API to pay for

---

## 1. What you need

| Requirement | Notes |
|---|---|
| Python 3.10 or newer | Check with `python --version` (Windows) or `python3 --version` (Mac/Linux). Get it at python.org. |
| VS Code | With the official **Python** extension (Microsoft). |
| A GPT-OSS 120B API key | From the provider you use (see section 4). |
| Internet connection | To install packages and reach the LLM API. |

---

## 2. Project layout

```
rag-chatbot/
├── app.py              Backend: API routes, prompt building, LLM call
├── rag.py              PDF reading, chunking, BM25 search
├── requirements.txt    Python dependencies
├── .env                YOUR API KEY GOES HERE
├── .env.example        Copy of .env (reference)
├── README.md
├── static/
│   ├── index.html      Page structure
│   ├── style.css       Styling (light and dark mode)
│   └── script.js       Chat, upload and rendering logic
└── .vscode/
    └── launch.json     "Run" button configuration for VS Code
```

---

## 3. Install dependencies (step by step)

### Step 1: Unzip and open in VS Code
1. Unzip `rag-chatbot.zip`.
2. In VS Code choose **File > Open Folder...** and select the `rag-chatbot` folder.
3. If VS Code asks "Do you trust the authors?", choose **Yes, I trust the authors**.

### Step 2: Open the terminal
Choose **Terminal > New Terminal**. It opens at the project folder.

### Step 3: Create a virtual environment
A virtual environment keeps this project's packages separate from the rest of your computer.

**Windows (PowerShell or Command Prompt):**
```
python -m venv .venv
```

**Mac / Linux:**
```
python3 -m venv .venv
```

### Step 4: Activate it

**Windows PowerShell:**
```
.venv\Scripts\Activate.ps1
```
> If you see *"running scripts is disabled on this system"*, run this once and try again:
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`

**Windows Command Prompt:**
```
.venv\Scripts\activate.bat
```

**Mac / Linux:**
```
source .venv/bin/activate
```

You should now see `(.venv)` at the start of your terminal line.

### Step 5: Install the packages
```
pip install -r requirements.txt
```

### Step 6 (recommended): Tell VS Code to use this environment
Press `Ctrl+Shift+P` (Mac: `Cmd+Shift+P`), type **Python: Select Interpreter**, and pick the one inside `.venv`.

---

## 4. Add your API key and configure the project

### Where the API key goes
Open the **`.env`** file in the project root and replace `your_api_key_here`:

```
LLM_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx
```

Rules: no quotes, no spaces around `=`, and save the file (`Ctrl+S`). **Restart the server after any change to `.env`.**

> `.env` contains a secret. Never share it, never upload it to GitHub (the included `.gitignore` already excludes it).
>
> The `.env` file starts with a dot, so it can be hidden in your file explorer. In VS Code's Explorer panel it is always visible.

### Pick your provider (two lines in `.env`)
GPT-OSS 120B is open-weight, so several companies host it. Your key only works with the company that issued it, so `LLM_BASE_URL` and `LLM_MODEL` must match that provider. The project defaults to **Groq**. Typical values:

| Provider | `LLM_BASE_URL` | `LLM_MODEL` |
|---|---|---|
| Groq (default) | `https://api.groq.com/openai/v1` | `openai/gpt-oss-120b` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-oss-120b` |
| Together AI | `https://api.together.xyz/v1` | `openai/gpt-oss-120b` |
| Cerebras | `https://api.cerebras.ai/v1` | `gpt-oss-120b` |
| Fireworks | `https://api.fireworks.ai/inference/v1` | `accounts/fireworks/models/gpt-oss-120b` |

Provider URLs and model names change over time, so **confirm both in your provider's documentation**. Any other service that offers an OpenAI-compatible `/chat/completions` endpoint also works: just set its base URL and model name.

### Optional settings

| Setting | Default | What it does |
|---|---|---|
| `LLM_MAX_TOKENS` | 4096 | Maximum answer length. GPT-OSS is a reasoning model, and its thinking tokens count toward this limit. |
| `TOP_K` | 5 | How many PDF excerpts are given to the model per question. Raise for broad questions, lower for speed and cost. |
| `CHUNK_SIZE` | 220 | Words per excerpt. |
| `CHUNK_OVERLAP` | 40 | Words shared by neighbouring excerpts so sentences are not cut off from their context. |
| `MAX_UPLOAD_MB` | 25 | Largest PDF accepted. |
| `HOST` / `PORT` | 127.0.0.1 / 8000 | Where the app runs. Change `PORT` if 8000 is taken. |

---

## 5. Run the application in VS Code

**Option A: terminal (simplest)**
With the virtual environment active:
```
python app.py
```
(On Mac/Linux you may need `python3 app.py`.)

**Option B: Run button**
Open the **Run and Debug** panel (`Ctrl+Shift+D`), choose **Run RAG Chatbot**, and press the green play button.

You should see:
```
RAG Chatbot running at http://127.0.0.1:8000  (model: openai/gpt-oss-120b)
```

Now open **http://127.0.0.1:8000** in your browser. To stop the server, press `Ctrl+C` in the terminal.

---

## 6. Upload PDFs and chat

1. **Add a PDF.** Drag a file onto the **Add a PDF** box on the left, or click it to browse. You can add several at once. Each file shows its page count once it is indexed.
2. **Ask a question.** Click the message box at the bottom, type, and press **Enter**. Use **Shift+Enter** for a new line.
3. **Read the answer.** Small numbers like ¹ in the answer point to source cards underneath. Click a card to see the exact passage, its file name and page numbers. Words from your question are highlighted in it.
4. **Follow up.** The last few messages are remembered, so "and what about the second point?" works.
5. **Remove a PDF** with the **x** next to its name. **Clear chat** starts a fresh conversation (your PDFs stay).

Good starter questions: *"Summarize this document"*, *"What are the key risks mentioned?"*, *"What does it say about pricing on page 4?"*.

With no PDF uploaded, the chatbot works as a normal assistant using the model's general knowledge.

---

## 7. How it works

```
 PDF ──► extract text per page ──► split into overlapping ~220-word chunks ──► BM25 index (in memory)

 Question ──► BM25 finds the top 5 chunks ──► prompt = instructions + chunks + question
          ──► GPT-OSS 120B ──► answer with [1] [2] citations ──► shown with source cards
```

- **Why BM25 instead of embeddings?** It needs no extra API or model, installs instantly, and is strong when questions share words with the document. It is weaker when a question is phrased very differently from the text (for example "income" vs "earnings"). If you later need that, replace `DocumentStore.search()` in `rag.py` with an embedding-based search.
- **Privacy:** PDF text is stored only in the server's memory. Only the few retrieved excerpts and your question are sent to the LLM API.
- **Sessions:** each browser gets its own private document list. **Restarting the server clears all uploaded PDFs** (re-upload them).

---

## 8. Troubleshooting

| Problem | Fix |
|---|---|
| Yellow banner "No API key found" | Put your key in `.env`, save, and restart the server. |
| "The API rejected your key" | Key is wrong, expired, or belongs to a different provider than `LLM_BASE_URL`. |
| "The LLM API returned an error (404)" | `LLM_MODEL` name does not match your provider. Check their docs. |
| "Rate limit reached" | Wait a minute, or check your provider's plan limits. |
| "No selectable text was found in this PDF" | The PDF is a scan (images of text). Run OCR on it first. |
| "password-protected" | Remove the PDF password, then upload again. |
| `ModuleNotFoundError` | The virtual environment is not active. Re-run Step 4, then `pip install -r requirements.txt`. |
| `Address already in use` | Another program uses port 8000. Set `PORT=8001` in `.env` and open that port in the browser. |
| Empty or cut-off answers | Increase `LLM_MAX_TOKENS` (reasoning models spend tokens on thinking). |
| Page looks unstyled offline | Fonts load from Google Fonts; without internet the page falls back to system fonts and still works. |

---

## 9. Ideas for extending it

- Persist documents to disk or a vector database (Chroma, FAISS) so they survive restarts.
- Switch retrieval to embeddings for better semantic matching.
- Stream answers token by token for a more responsive feel.
- Add OCR (for example Tesseract) to support scanned PDFs.
- Add user accounts if you deploy it for several people.
