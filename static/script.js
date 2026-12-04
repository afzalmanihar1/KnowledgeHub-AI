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
let currentConversationId = localStorage.getItem("kh_active_conversation") || null;

// Add conversation history below the PDF list.
const conversationPanel = document.createElement("section");
conversationPanel.className = "kh-conversations";
conversationPanel.innerHTML = `
  <div class="kh-conversations-heading">Previous conversations</div>
  <div class="kh-conversations-list" id="khConversationList">
    <p class="kh-conversations-empty">Loading conversations...</p>
  </div>`;
el.docEmpty.insertAdjacentElement("afterend", conversationPanel);
const conversationList = document.getElementById("khConversationList");

const conversationStyles = document.createElement("style");
conversationStyles.textContent = `
  .kh-conversations { margin: 18px 0 16px; min-width: 0; }
  .kh-conversations-heading { margin: 0 0 9px; color: var(--muted, #9298a5); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
  .kh-conversations-list { display: grid; gap: 2px; max-height: 320px; overflow-y: auto; min-width: 0; }

  .kh-conversation-row { position: relative; display: flex; align-items: center; min-width: 0; border-radius: 8px; }
  .kh-conversation-row:hover { background: var(--surface-2, rgba(128,128,128,.08)); }
  .kh-conversation-row.active { background: var(--surface-2, rgba(128,128,128,.12)); }

  .kh-conversation-item { display: flex; align-items: center; flex: 1; min-width: 0; height: 38px; padding: 0 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; }
  .kh-conversation-item:hover, .kh-conversation-item.active { background: transparent; }
  .kh-conversation-title { display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 400; }
  .kh-conversation-pin { display: inline-flex; flex: 0 0 auto; color: var(--muted, #9298a5); }
  .kh-conversation-pin svg { display: block; width: 13px; height: 13px; }
  .kh-conversation-meta { display: none; }
  .kh-conversations-empty { margin: 0; padding: 8px 10px; color: var(--muted, #9298a5); font-size: 12px; line-height: 1.5; }

  .kh-conversation-menu-button { display: flex; flex: 0 0 34px; align-items: center; justify-content: center; width: 34px; height: 32px; margin-right: 3px; border: 0; border-radius: 7px; background: transparent; color: inherit; cursor: pointer; opacity: 0; transition: opacity .12s ease, background .12s ease; }
  .kh-conversation-row:hover .kh-conversation-menu-button,
  .kh-conversation-row:focus-within .kh-conversation-menu-button,
  .kh-conversation-menu-button[aria-expanded="true"] { opacity: 1; }
  .kh-conversation-menu-button:hover,
  .kh-conversation-menu-button[aria-expanded="true"] { background: var(--surface-2, rgba(128,128,128,.14)); }
  .kh-conversation-menu-button::before { content: ""; width: 3px; height: 3px; border-radius: 50%; background: currentColor; box-shadow: 0 -5px 0 currentColor, 0 5px 0 currentColor; }

  .kh-conversation-menu {
    position: fixed;
    z-index: 99999;
    top: 0;
    left: 0;
    right: auto;
    width: 184px;
    padding: 6px;
    border: 1px solid var(--border, rgba(128,128,128,.16));
    border-radius: 17px;
    background: var(--surface, #fff);
    color: var(--text, #202123);
    box-shadow: 0 8px 28px rgba(0,0,0,.16);
  }
  .kh-conversation-menu[hidden] { display: none; }
  .kh-conversation-menu-option {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 36px;
    padding: 8px 10px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: inherit;
    text-align: left;
    font: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  .kh-conversation-menu-option:hover { background: var(--surface-2, rgba(128,128,128,.10)); }
  .kh-menu-option-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: 0 0 16px; }
  .kh-menu-option-icon svg { width: 16px; height: 16px; display: block; }
  .kh-menu-option-label { flex: 1; }
  .kh-menu-option-shortcut { color: var(--muted, #9298a5); font-size: 11px; }
  .kh-conversation-menu-option.kh-delete-option,
  .kh-conversation-menu-option.kh-delete-option .kh-menu-option-icon { color: #e11d48; }
  .kh-conversation-row:has(.kh-conversation-menu:not([hidden])) { z-index: 101; }
  @media (hover: none) { .kh-conversation-menu-button { opacity: 1; } }
`;
document.head.appendChild(conversationStyles);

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

async function refreshConversationList() {
  try {
    const data = await api(`/api/conversations?session_id=${encodeURIComponent(sessionId)}`);
    conversationList.innerHTML = "";

    if (!data.conversations.length) {
      conversationList.innerHTML = '<p class="kh-conversations-empty">No saved conversations yet.</p>';
      return data.conversations;
    }

    data.conversations.forEach((conversation) => {
      const item = document.createElement("div");
      item.className = "kh-conversation-row" +
        (conversation.id === currentConversationId ? " active" : "");

      const button = document.createElement("button");
      button.type = "button";
      button.className = "kh-conversation-item";
      button.title = conversation.title || "New conversation";

      const title = document.createElement("span");
      title.className = "kh-conversation-title";

      if (conversation.is_pinned) {
        const pin = document.createElement("span");
        pin.className = "kh-conversation-pin";
        pin.title = "Pinned";
        pin.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 3 5 5-4 1-4 4-1 5-3-3-5 5"/><path d="m9 8 7 7"/></svg>';
        title.appendChild(pin);
      }

      const titleText = document.createElement("span");
      titleText.textContent = conversation.title || "New conversation";
      title.appendChild(titleText);
      button.appendChild(title);

      button.addEventListener("click", async () => {
        if (state.busy) {
          toast("Wait for the current answer to finish.");
          return;
        }
        try {
          await loadConversation(conversation.id);
          toggleRail(false);
        } catch (error) {
          toast(error.message);
        }
      });

      const menuButton = document.createElement("button");
      menuButton.type = "button";
      menuButton.className = "kh-conversation-menu-button";
      menuButton.title = "Conversation options";
      menuButton.setAttribute("aria-label", "Conversation options");
      menuButton.setAttribute("aria-expanded", "false");

      const menu = document.createElement("div");
      menu.className = "kh-conversation-menu";
      menu.hidden = true;

      function closeMenu() {
        menu.hidden = true;
        menu.remove();
        menuButton.setAttribute("aria-expanded", "false");
      }

      function addMenuOption(label, className, iconSvg, shortcut, handler) {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "kh-conversation-menu-option" + (className ? " " + className : "");
        option.setAttribute("aria-label", label);
        option.innerHTML = `<span class="kh-menu-option-icon">${iconSvg}</span><span class="kh-menu-option-label"></span><span class="kh-menu-option-shortcut"></span>`;
        option.querySelector(".kh-menu-option-label").textContent = label;
        option.querySelector(".kh-menu-option-shortcut").textContent = shortcut;
        option.addEventListener("click", async (event) => {
          event.stopPropagation();
          closeMenu();
          await handler();
        });
        menu.appendChild(option);
      }

      addMenuOption(conversation.is_pinned ? "Unpin" : "Pin", "", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m16 3 5 5-4 1-4 4-1 5-3-3-5 5"/><path d="m9 8 7 7"/></svg>', "P", async () => {
        try {
          const pinned = !Boolean(conversation.is_pinned);
          await api(
            `/api/conversations/${encodeURIComponent(conversation.id)}/pin?session_id=${encodeURIComponent(sessionId)}&is_pinned=${pinned}`,
            { method: "PATCH" }
          );
          await refreshConversationList();
          toast(pinned ? "Conversation pinned." : "Conversation unpinned.");
        } catch (error) {
          toast(error.message);
        }
      });

      addMenuOption("Rename", "", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m18 2 4 4L8 20l-5 1 1-5Z"/><path d="m14 6 4 4"/></svg>', "R", async () => {
        const newTitle = window.prompt("Rename conversation:", conversation.title || "New conversation");
        if (newTitle === null) return;
        const cleanTitle = newTitle.trim();
        if (!cleanTitle) {
          toast("Conversation title cannot be empty.");
          return;
        }
        try {
          await api(
            `/api/conversations/${encodeURIComponent(conversation.id)}/rename?session_id=${encodeURIComponent(sessionId)}&title=${encodeURIComponent(cleanTitle)}`,
            { method: "PATCH" }
          );
          await refreshConversationList();
          if (conversation.id === currentConversationId) {
            el.chatTitle.textContent = cleanTitle;
          }
          toast("Conversation renamed.");
        } catch (error) {
          toast(error.message);
        }
      });

      addMenuOption("Delete", "kh-delete-option", '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>', "", async () => {
        if (!window.confirm(`Delete "${conversation.title || "New conversation"}"? This cannot be undone.`)) {
          return;
        }
        try {
          await api(
            `/api/conversations/${encodeURIComponent(conversation.id)}?session_id=${encodeURIComponent(sessionId)}`,
            { method: "DELETE" }
          );
          if (conversation.id === currentConversationId) {
            currentConversationId = null;
            localStorage.removeItem("kh_active_conversation");
            localStorage.removeItem("kh_new_chat");
            window.location.reload();
            return;
          }
          await refreshConversationList();
          toast("Conversation deleted.");
        } catch (error) {
          toast(error.message);
        }
      });

      menuButton.addEventListener("click", (event) => {
        event.stopPropagation();

        document.querySelectorAll(".kh-conversation-menu").forEach((other) => {
          other.hidden = true;
          other.remove();
        });
        conversationList.querySelectorAll(".kh-conversation-menu-button").forEach((other) => {
          other.setAttribute("aria-expanded", "false");
        });

        const rect = menuButton.getBoundingClientRect();
        menu.style.position = "fixed";
        menu.style.top = `${Math.max(8, Math.min(rect.top - 5, window.innerHeight - 150))}px`;
        menu.style.left = `${Math.max(8, rect.right + 8)}px`;
        menu.style.right = "auto";
        menu.hidden = false;
        document.body.appendChild(menu);
        menuButton.setAttribute("aria-expanded", "true");
      });

      menu.addEventListener("click", (event) => event.stopPropagation());

      item.append(button, menuButton, menu);
      conversationList.appendChild(item);
    });

    return data.conversations;
  } catch (error) {
    conversationList.innerHTML = '<p class="kh-conversations-empty">Could not load conversations.</p>';
    console.error("Conversation list failed:", error);
    return [];
  }
}


document.addEventListener("click", () => {
  document.querySelectorAll(".kh-conversation-menu").forEach((menu) => {
    menu.hidden = true;
    menu.remove();
  });
  document.querySelectorAll(".kh-conversation-menu-button").forEach((button) => {
    button.setAttribute("aria-expanded", "false");
  });
});

async function loadConversation(conversationId) {
  const data = await api(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages?session_id=${encodeURIComponent(sessionId)}`
  );

  currentConversationId = conversationId;
  localStorage.setItem("kh_active_conversation", conversationId);
  if (window.KHSentiment) window.KHSentiment.setConversation(conversationId, sessionId);
  localStorage.removeItem("kh_new_chat");

  state.history = [];
  thread = null;
  el.messages.innerHTML = "";
  el.chatTitle.textContent = "Conversation";

  const conversations = await refreshConversationList();
  const selected = conversations.find((item) => item.id === conversationId);
  if (selected) {
    el.chatTitle.textContent = selected.title || "Conversation";
  }

  let lastQuestion = "";

  data.messages.forEach((message) => {
    state.history.push({
      role: message.role,
      content: message.content
    });

    if (message.role === "user") {
      lastQuestion = message.content;
      addUserMessage(message.content);
    } else {
      const node = document.createElement("div");
      node.className = "msg bot";
      ensureThread().appendChild(node);
      fillBotMessage(node, message.content, message.sources || [], lastQuestion);
    }
  });

  if (!data.messages.length) {
    thread = null;
    el.messages.appendChild(el.emptyState);
  }

  scrollToBottom();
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
      body: JSON.stringify({ session_id: sessionId, message: text, conversation_id: currentConversationId, history: state.history, doc_ids: selectedDocIds() }),
    });
    currentConversationId = data.conversation_id;
    if (window.KHSentiment) window.KHSentiment.setConversation(currentConversationId, sessionId);

    if (currentConversationId) {
      localStorage.setItem("kh_active_conversation", currentConversationId);
      localStorage.removeItem("kh_new_chat");
    }

    state.history.push(
      { role: "user", content: text },
      { role: "assistant", content: data.answer }
    );

    fillBotMessage(pending, data.answer, data.sources, text);
    await refreshConversationList();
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
  currentConversationId = null;
  localStorage.removeItem("kh_active_conversation");
  localStorage.setItem("kh_new_chat", "1");
  if (window.KHSentiment) window.KHSentiment.setConversation(null, sessionId);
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

  const conversations = await refreshConversationList();
  const explicitlyNewChat = localStorage.getItem("kh_new_chat") === "1";
  const savedConversationId = localStorage.getItem("kh_active_conversation");

  if (!explicitlyNewChat) {
    const conversationToRestore =
      conversations.find((item) => item.id === savedConversationId) || conversations[0];

    if (conversationToRestore) {
      try {
        await loadConversation(conversationToRestore.id);
      } catch (error) {
        console.error("Could not restore conversation:", error);
        localStorage.removeItem("kh_active_conversation");
        toast("Could not restore the previous conversation.");
      }
    }
  }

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
