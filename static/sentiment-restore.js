/* sentiment-restore.js
   Keeps a sentiment badge under every user message, including messages re-drawn from saved conversations
   (page refresh, Previous conversations, New chat, switching chats). Sentiment is cached in the browser by a
   hash of the message text (no text stored); unseen messages are classified once via /api/sentiment/analyze. */
(function () {
  "use strict";

  var KEY = "kh_sentiment_cache_v1";
  var MAX_ENTRIES = 3000;
  var BATCH = 50;
  var RETRY_MS = 30000;

  var cache = loadCache();
  var timer = null;
  var busy = false;
  var retryAt = 0;

  function loadCache() {
    try {
      var o = JSON.parse(localStorage.getItem(KEY) || "{}");
      return o && typeof o === "object" ? o : {};
    } catch (e) { return {}; }
  }

  function saveCache() {
    try {
      var keys = Object.keys(cache);
      if (keys.length > MAX_ENTRIES) {
        keys.slice(0, keys.length - MAX_ENTRIES).forEach(function (k) { delete cache[k]; });
      }
      localStorage.setItem(KEY, JSON.stringify(cache));
    } catch (e) { }
  }

  function hash(str) {
    var h1 = 0xdeadbeef, h2 = 0x41c6ce57, ch;
    for (var i = 0; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return "h" + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  function getMood(text) {
    var e = cache[hash(text)];
    return e ? { label: e.l, score: e.s } : null;
  }

  function putMood(text, mood) {
    if (!text || !mood || !mood.label) return;
    cache[hash(text)] = { l: mood.label, s: mood.score };
  }

  function textOf(node) {
    var bubble = node.querySelector(".bubble");
    if (bubble) return bubble.textContent.trim();
    var clone = node.cloneNode(true);
    var b = clone.querySelector(".sent-badge");
    if (b) b.remove();
    return clone.textContent.trim();
  }

  function skipForNow(node) {
    var next = node.nextElementSibling;
    return !!(next && next.classList.contains("bot") && (next.querySelector(".typing") || next.classList.contains("error")));
  }

  function show(node, mood) {
    if (window.KHSentiment && typeof window.KHSentiment.badge === "function") {
      window.KHSentiment.badge(node, mood);
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(scan, 120);
  }

  function scan() {
    timer = null;
    var nodes = document.querySelectorAll("#messages .msg.user");
    var missing = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (node.querySelector(".sent-badge") || skipForNow(node)) continue;
      var text = textOf(node);
      if (!text) continue;
      var mood = getMood(text);
      if (mood) show(node, mood);
      else if (missing.indexOf(text) < 0) missing.push(text);
    }
    if (missing.length) classify(missing);
  }

  function classify(texts) {
    if (busy || Date.now() < retryAt) return;
    busy = true;
    var chunk = texts.slice(0, BATCH);
    fetch("/api/sentiment/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: chunk }),
    })
      .then(function (res) {
        if (!res.ok) throw new Error("analyze failed (" + res.status + ")");
        return res.json();
      })
      .then(function (data) {
        var results = data.results || [];
        chunk.forEach(function (t, i) { putMood(t, results[i]); });
        saveCache();
        busy = false;
        schedule();
      })
      .catch(function () {
        busy = false;
        retryAt = Date.now() + RETRY_MS;
        setTimeout(schedule, RETRY_MS);
      });
  }

  var K = window.KHSentiment;
  if (K && typeof K.onMessage === "function" && !K.__restoreHooked) {
    var original = K.onMessage;
    K.onMessage = function (userNode, mood) {
      try {
        if (mood && userNode) {
          var t = textOf(userNode);
          if (t) { putMood(t, mood); saveCache(); }
        }
      } catch (e) { }
      return original.apply(this, arguments);
    };
    K.__restoreHooked = true;
  }

  new MutationObserver(schedule).observe(document.getElementById("messages") || document.body, { childList: true, subtree: true });
  schedule();
})();