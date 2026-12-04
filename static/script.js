/* Ask your PDFs - frontend logic (no frameworks, no build step) */

// ------------------------------------------------------------------ state
const sessionId = (() => {
  let id = localStorage.getItem("rag_session_id");
  if (!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)).replace(/-/g, "");
    localStorage.setItem("rag_session_id", id);
  }
  return id;
})();

const state = {
  docs: [],
  history: [], // [{role, content}] sent to the server for follow-up questions
  unchecked: new Set(), // ids of documents the user has switched off
  busy: false,
};

// ------------------------------------------------------------------ elements
const $ = (id) => document.getElementById(id);
const el = {
  rail: $("rail"), railOpen: $("railOpen"), railClose: $("railClose"), scrim: $("scrim"),
  dropzone: $("dropzone"), fileInput: $("fileInput"),
  docList: $("docList"), docEmpty: $("docEmpty"), modelInfo: $("modelInfo"),
  messages: $("messages"), emptyState: $("emptyState"), emptyText: $("emptyText"), suggestions: $("suggestions"),
  composer: $("composer"), input: $("input"), sendBtn: $("sendBtn"),
  clearBtn: $("clearBtn"), chatTitle: $("chatTitle"), keyBanner: $("keyBanner"), toast: $("toast"),
};

let thread = null; // container for messages, created on first message

// ------------------------------------------------------------------ helpers
let toastTimer;
function toast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), 5000);
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON error body */ }
  if (!res.ok) {
    const detail = data && data.detail;
    const message = typeof detail === "string" ? detail : Array.isArray(detail) ? "Invalid request." : `Request failed (${res.status}).`;
    throw new Error(message);
  }
  return data;
}

/** Minimal, safe markdown: code fences, inline code, bold, headings, lists, paragraphs, [n] citations. */
function renderMarkdown(src, validCites) {
  const blocks = [];
  let text = src.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  text = escapeHtml(text);

  const inline = (s) =>
    s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[(\d{1,2})\]/g, (m, n) => (validCites.has(Number(n)) ? `<sup class="cite">${n}</sup>` : m));

  let html = "";
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { html += `<p>${inline(para.join("<br>"))}</p>`; para = []; } };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };

  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { flushPara(); closeList(); continue; }
    if (/^\u0000\d+\u0000$/.test(line.trim())) { flushPara(); closeList(); html += line.trim(); continue; }
    if ((m = line.match(/^#{1,6}\s+(.*)$/))) { flushPara(); closeList(); html += `<h4>${inline(m[1])}</h4>`; continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      flushPara();
      if (list !== "ul") { closeList(); html += "<ul>"; list = "ul"; }
      html += `<li>${inline(m[1])}</li>`; continue;
    }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      if (list !== "ol") { closeList(); html += "<ol>"; list = "ol"; }
      html += `<li>${inline(m[1])}</li>`; continue;
    }
    closeList();
    para.push(line);
  }
  flushPara(); closeList();
  return html.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}

function highlight(snippet, question) {
  const words = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])].slice(0, 12);
  let out = escapeHtml(snippet);
  if (!words.length) return out;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return out.replace(re, "<mark>$1</mark>");
}

function scrollToBottom() {
  el.messages.scrollTop = el.messages.scrollHeight;
}

// ------------------------------------------------------------------ documents
function renderDocs() {
  el.docList.innerHTML = "";
  state.docs.forEach((d) => {
    const li = document.createElement("li");
    li.className = "doc" + (d.busy ? " busy" : "") + (state.unchecked.has(d.id) ? " unchecked" : "");
    li.innerHTML = `
      <div class="doc-icon">PDF</div>
      <div>
        <div class="doc-name" title="${escapeHtml(d.name)}">${escapeHtml(d.name)}</div>
        <div class="doc-meta">${d.busy ? "" : `${d.pages} page${d.pages === 1 ? "" : "s"}, ${formatSize(d.size_bytes)}`}</div>
      </div>`;
    // checkbox: tick = use this document when answering
    const check = document.createElement("label");
    check.className = "doc-check" + (d.busy ? " empty" : "");
    if (!d.busy) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = !state.unchecked.has(d.id);
      box.setAttribute("aria-label", `Use ${d.name} when answering`);
      box.onchange = () => {
        if (box.checked) state.unchecked.delete(d.id); else state.unchecked.add(d.id);
        li.classList.toggle("unchecked", !box.checked);
        updateDocSelection();
      };
      check.appendChild(box);
      check.appendChild(document.createElement("span")).className = "box";
    }
    li.prepend(check);

    if (!d.busy) {
      const btn = document.createElement("button");
      btn.className = "icon-btn";
      btn.setAttribute("aria-label", `Remove ${d.name}`);
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      btn.onclick = () => removeDoc(d.id);
      li.appendChild(btn);
    }
    el.docList.appendChild(li);
  });
  el.docEmpty.hidden = state.docs.length > 0;
  updateDocSelection();
  renderSuggestions();
}

function selectedDocIds() {
  return state.docs.filter((d) => !d.busy && !state.unchecked.has(d.id)).map((d) => d.id);
}

function updateDocSelection() {
  const ready = state.docs.filter((d) => !d.busy);
  const n = selectedDocIds().length;
  const count = document.getElementById("docCount");
  const all = document.getElementById("docToggleAll");
  count.textContent = ready.length ? `${n} of ${ready.length} selected for answers` : "";
  all.hidden = ready.length === 0;
  all.textContent = n === ready.length ? "Deselect all" : "Select all";
}

document.getElementById("docToggleAll").addEventListener("click", () => {
  const ready = state.docs.filter((d) => !d.busy);
  const allOn = ready.every((d) => !state.unchecked.has(d.id));
  ready.forEach((d) => (allOn ? state.unchecked.add(d.id) : state.unchecked.delete(d.id)));
  renderDocs();
});

function renderSuggestions() {
  const hasDocs = state.docs.some((d) => !d.busy);
  el.emptyText.textContent = hasDocs
    ? "Your PDFs are ready. Ask a question about them."
    : "Add a PDF on the left, then ask anything about it. Without a PDF, I answer from general knowledge.";
  el.suggestions.innerHTML = "";
  if (!hasDocs) return;
  ["Summarize this document", "List the key points", "What are the main conclusions?"].forEach((q) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = q;
    b.onclick = () => send(q);
    el.suggestions.appendChild(b);
  });
}

async function loadDocs() {
  try {
    const data = await api(`/api/documents?session_id=${sessionId}`);
    state.docs = data.documents;
    renderDocs();
  } catch (e) { toast(e.message); }
}

async function removeDoc(id) {
  try {
    await api(`/api/documents/${id}?session_id=${sessionId}`, { method: "DELETE" });
    state.docs = state.docs.filter((d) => d.id !== id);
    state.unchecked.delete(id);
    renderDocs();
  } catch (e) { toast(e.message); }
}

async function uploadFiles(files) {
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".pdf")) { toast(`${file.name} is not a PDF.`); continue; }
    const temp = { id: "tmp-" + Math.random(), name: file.name, busy: true };
    state.docs.push(temp);
    renderDocs();

    const form = new FormData();
    form.append("session_id", sessionId);
    form.append("file", file);
    try {
      const doc = await api("/api/upload", { method: "POST", body: form });
      state.docs = state.docs.filter((d) => d !== temp);
      state.docs.push(doc);
    } catch (e) {
      state.docs = state.docs.filter((d) => d !== temp);
      toast(`${file.name}: ${e.message}`);
    }
    renderDocs();
  }
  el.fileInput.value = "";
}

// ------------------------------------------------------------------ chat UI
function ensureThread() {
  if (!thread) {
    el.emptyState.remove();
    thread = document.createElement("div");
    thread.className = "thread";
    el.messages.appendChild(thread);
  }
  return thread;
}

function addUserMessage(text) {
  const div = document.createElement("div");
  div.className = "msg user";
  div.innerHTML = `<div class="bubble">${escapeHtml(text)}</div>`;
  ensureThread().appendChild(div);
  scrollToBottom();
  return div;
}

function addTyping() {
  const div = document.createElement("div");
  div.className = "msg bot";
  div.innerHTML = '<div class="typing" aria-label="Thinking"><span></span><span></span><span></span></div>';
  ensureThread().appendChild(div);
  scrollToBottom();
  return div;
}

function fillBotMessage(node, answer, sources, question, isError = false) {
  node.className = "msg bot" + (isError ? " error" : "");
  const cites = new Set((sources || []).map((s) => s.index));
  node.innerHTML = `<div class="body">${isError ? escapeHtml(answer) : renderMarkdown(answer, cites)}</div>`;

  if (sources && sources.length) {
    const wrap = document.createElement("div");
    wrap.className = "sources";
    sources.forEach((s) => {
      const pages = s.page_start === s.page_end ? `p. ${s.page_start}` : `pp. ${s.page_start}-${s.page_end}`;
      const item = document.createElement("div");
      item.className = "source";
      item.innerHTML = `
        <button type="button" class="source-btn" aria-expanded="false">
          <span class="source-num">${s.index}</span>
          <span class="source-name">${escapeHtml(s.doc)}</span>
          <span class="source-page">${pages}</span>
          <svg class="source-chev" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
        </button>
        <p class="source-text">${highlight(s.snippet, question)}</p>`;
      const btn = item.querySelector(".source-btn");
      btn.onclick = () => {
        const open = item.classList.toggle("open");
        btn.setAttribute("aria-expanded", String(open));
      };
      wrap.appendChild(item);
    });
    node.appendChild(wrap);
  }
  scrollToBottom();
}

function setBusy(busy) {
  state.busy = busy;
  el.sendBtn.disabled = busy || !el.input.value.trim();
}

async function send(textOverride) {
  const text = (textOverride ?? el.input.value).trim();
  if (!text || state.busy) return;

  el.input.value = "";
  autosize();
  if (!state.history.length) el.chatTitle.textContent = text.length > 60 ? text.slice(0, 60) + "…" : text;

  const userNode = addUserMessage(text);
  const pending = addTyping();
  setBusy(true);

  try {
    const data = await api("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, message: text, history: state.history, doc_ids: selectedDocIds() }),
    });
    state.history.push({ role: "user", content: text }, { role: "assistant", content: data.answer });
    fillBotMessage(pending, data.answer, data.sources, text);
    if (window.KHSentiment) window.KHSentiment.onMessage(userNode, data.sentiment); // badge + dashboard refresh
  } catch (e) {
    fillBotMessage(pending, e.message || "Something went wrong. Try again.", [], text, true);
  } finally {
    setBusy(false);
    el.input.focus();
  }
}

function clearChat() {
  state.history = [];
  thread = null;
  el.messages.innerHTML = "";
  el.messages.appendChild(el.emptyState);
  el.chatTitle.textContent = "New conversation";
  renderSuggestions();
}

// ------------------------------------------------------------------ input behaviour
function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = Math.min(el.input.scrollHeight, 180) + "px";
  el.sendBtn.disabled = state.busy || !el.input.value.trim();
}

el.input.addEventListener("input", autosize);
el.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
el.composer.addEventListener("submit", (e) => { e.preventDefault(); send(); });
el.clearBtn.addEventListener("click", clearChat);

// upload: click, keyboard, drag and drop
el.fileInput.addEventListener("change", () => uploadFiles([...el.fileInput.files]));
el.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.fileInput.click(); }
});
["dragenter", "dragover"].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.add("over"); })
);
["dragleave", "drop"].forEach((t) =>
  el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.remove("over"); })
);
el.dropzone.addEventListener("drop", (e) => uploadFiles([...e.dataTransfer.files]));

// mobile drawer
function toggleRail(open) {
  el.rail.classList.toggle("open", open);
  el.scrim.hidden = !open;
}
el.railOpen.addEventListener("click", () => toggleRail(true));
el.railClose.addEventListener("click", () => toggleRail(false));
el.scrim.addEventListener("click", () => toggleRail(false));

// ------------------------------------------------------------------ start
(async function init() {
  try {
    const h = await api("/api/health");
    el.keyBanner.hidden = h.api_key_set;
    el.modelInfo.textContent = `Model: ${h.model}`;
  } catch (_) {
    toast("Cannot reach the server. Is it running?");
  }
  await loadDocs();
  el.input.focus();
})();

/* =====================================================================
   UI-only additions: theme toggle, collapsible sidebar, settings menu,
   New chat / Upload buttons, welcome cards, status pill.
   Everything above this block is unchanged. This block only wires new
   buttons to the existing functions and elements (send, toast, state,
   clearBtn, fileInput, toggleRail).
   ===================================================================== */
(function () {
  const root = document.documentElement;
  const byId = (id) => document.getElementById(id);
  const app = byId("app");

  // ---------- theme (dark / light) ----------
  function setTheme(theme) {
    root.setAttribute("data-theme", theme);
    try { localStorage.setItem("kh_theme", theme); } catch (_) {}
    document.querySelectorAll("[data-theme-set]").forEach((b) =>
      b.classList.toggle("on", b.dataset.themeSet === theme)
    );
  }
  setTheme(root.getAttribute("data-theme") || "dark");
  byId("themeToggle").addEventListener("click", () =>
    setTheme(root.getAttribute("data-theme") === "dark" ? "light" : "dark")
  );
  document.querySelectorAll("[data-theme-set]").forEach((b) =>
    b.addEventListener("click", () => setTheme(b.dataset.themeSet))
  );

  // ---------- collapsible sidebar (desktop) ----------
  function setCollapsed(collapsed) {
    app.classList.toggle("collapsed", collapsed);
    byId("collapseBtn").setAttribute("aria-expanded", String(!collapsed));
    try { localStorage.setItem("kh_sidebar", collapsed ? "collapsed" : "open"); } catch (_) {}
  }
  try { if (localStorage.getItem("kh_sidebar") === "collapsed") setCollapsed(true); } catch (_) {}
  const toggleCollapsed = () => setCollapsed(!app.classList.contains("collapsed"));
  byId("collapseBtn").addEventListener("click", toggleCollapsed);

  // ---------- settings menu ----------
  const menu = byId("settingsMenu");
  const settingsBtn = byId("settingsBtn");
  function closeMenu() {
    menu.hidden = true;
    settingsBtn.setAttribute("aria-expanded", "false");
  }
  settingsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = menu.hidden;
    menu.hidden = !willOpen;
    settingsBtn.setAttribute("aria-expanded", String(willOpen));
  });
  byId("smCollapse").addEventListener("click", () => { toggleCollapsed(); closeMenu(); });
  document.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

  // ---------- sidebar buttons (reuse existing behaviour) ----------
  byId("newChatBtn").addEventListener("click", () => {
    if (state.busy) { toast("Wait for the current answer to finish."); return; }
    byId("clearBtn").click();   // same code path as the existing "Clear chat" button
    toggleRail(false);          // close the mobile drawer
  });
  byId("uploadBtn").addEventListener("click", () => byId("fileInput").click());
  byId("attachBtn").addEventListener("click", () => byId("fileInput").click());

  // ---------- welcome cards ----------
  byId("suggestCards").addEventListener("click", (e) => {
    const card = e.target.closest(".s-card");
    if (!card) return;
    const input = byId("input");

    if (card.dataset.card === "explain") {
      input.value = "Explain ";
      input.dispatchEvent(new Event("input"));   // reuse existing autosize + send-button logic
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    if (!state.docs.some((d) => !d.busy)) {
      toast("Upload a PDF first, then try again.");
      byId("fileInput").click();
      return;
    }
    if (!selectedDocIds().length) {
      toast("Tick at least one document in the sidebar first.");
      return;
    }
    send(card.dataset.card === "summarize"
      ? "Summarize this document"
      : "List the key points and important facts in this document");
  });

  // ---------- "AI Ready" status ----------
  const pill = byId("statusPill");
  const pillText = byId("statusText");
  const banner = byId("keyBanner");
  function syncStatus() {
    const missingKey = !banner.hidden;
    pill.classList.toggle("warn", missingKey);
    pillText.textContent = missingKey ? "API key needed" : "AI Ready";
  }
  new MutationObserver(syncStatus).observe(banner, { attributes: true, attributeFilter: ["hidden"] });
  syncStatus();
})();
