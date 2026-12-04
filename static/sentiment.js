/* sentiment.js - sentiment dashboard, charts and message badges.
   Talks only to GET /api/sentiment/summary and GET /api/sentiment/trends, and reads the
   "sentiment" field of the chat response (via KHSentiment.onMessage, called from script.js). */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;

  const KEYS = ["positive", "negative", "neutral"];
  const NAMES = { positive: "Positive", negative: "Negative", neutral: "Neutral" };
  const SHORT = { positive: "Pos", negative: "Neg", neutral: "Neu" };
  const CLASS = { positive: "pos", negative: "neg", neutral: "neu" };
  const COLORS = { positive: "#22c55e", negative: "#ef4444", neutral: "#f59e0b" };
  const LIMITS = { "5min": 24, hour: 24, day: 7 };
  const REFRESH_MS = 30000;
  const DEFAULT_NOTE = "Only sentiment counts are stored. Message text and user identities are never saved.";

  let interval = "5min";
  let donut = null;
  let trend = null;
  let inflight = false;
  let again = false;
  let activeConversationId = localStorage.getItem("kh_active_conversation") || null;
  let activeSessionId = localStorage.getItem("rag_session_id") || null;
  let refreshVersion = 0;

  // ------------------------------------------------------------ helpers
  const css = (name, fallback) => getComputedStyle(root).getPropertyValue(name).trim() || fallback;
  const signed = (n) => (n > 0 ? "+" : "") + Number(n).toFixed(2);

  function setNote(text) { $("insNote").textContent = text || DEFAULT_NOTE; }

  async function getJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url + " failed (" + res.status + ")");
    return res.json();
  }

  // ------------------------------------------------------------ charts
  function themeColors() {
    return { text: css("--muted", "#888"), grid: css("--line", "rgba(128,128,128,0.2)"), card: css("--card", "#fff") };
  }

  function ensureCharts() {
    if (typeof window.Chart !== "function") return false;
    const c = themeColors();
    window.Chart.defaults.font.family = css("--font", "system-ui, sans-serif");

    if (!donut) {
      donut = new window.Chart($("sentDonut"), {
        type: "doughnut",
        data: {
          labels: KEYS.map((k) => NAMES[k]),
          datasets: [{ data: [0, 0, 0], backgroundColor: KEYS.map((k) => COLORS[k]), borderColor: c.card, borderWidth: 3, hoverOffset: 6 }],
        },
        options: {
          responsive: true, maintainAspectRatio: false, cutout: "68%",
          plugins: { legend: { display: false } },
        },
      });
    }
    if (!trend) {
      trend = new window.Chart($("sentTrend"), {
        type: "line",
        data: {
          labels: [],
          datasets: KEYS.map((k) => ({
            label: NAMES[k], data: [], borderColor: COLORS[k], backgroundColor: COLORS[k],
            tension: 0.35, borderWidth: 2.5, pointRadius: 2.5, pointHoverRadius: 5,
          })),
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          plugins: { legend: { position: "bottom", labels: { usePointStyle: true, boxWidth: 8, color: c.text } } },
          scales: {
            x: { grid: { display: false }, ticks: { color: c.text, maxTicksLimit: 6, maxRotation: 0 } },
            y: { beginAtZero: true, grid: { color: c.grid }, ticks: { color: c.text, precision: 0 } },
          },
        },
      });
    }
    return true;
  }

  function applyTheme() {
    const c = themeColors();
    if (donut) { donut.data.datasets[0].borderColor = c.card; donut.update("none"); }
    if (trend) {
      const o = trend.options;
      o.plugins.legend.labels.color = c.text;
      o.scales.x.ticks.color = c.text;
      o.scales.y.ticks.color = c.text;
      o.scales.y.grid.color = c.grid;
      trend.update("none");
    }
  }

  // ------------------------------------------------------------ rendering
  function renderSummary(s) {
    $("sentTotal").textContent = Number(s.total).toLocaleString();
    KEYS.forEach((k) => {
      $("stat" + SHORT[k] + "Count").textContent = s.counts[k];
      $("stat" + SHORT[k] + "Pct").textContent = Number(s.percentages[k]).toFixed(1) + "%";
    });
    $("sentAvg").textContent = s.average_score === null ? "Average score: n/a" : "Average score: " + signed(s.average_score);

    // dominant mood shown in the middle of the doughnut
    let main = "No data";
    let color = "";
    if (s.total > 0) {
      const sorted = KEYS.map((k) => [k, s.counts[k]]).sort((a, b) => b[1] - a[1]);
      if (sorted[0][1] === sorted[1][1]) { main = "Mixed"; }
      else { main = NAMES[sorted[0][0]]; color = COLORS[sorted[0][0]]; }
    }
    $("donutMain").textContent = main;
    $("donutMain").style.color = color;

    if (donut) {
      const ds = donut.data.datasets[0];
      if (s.total === 0) {
        donut.data.labels = ["No data"];
        ds.data = [1];
        ds.backgroundColor = [css("--soft", "#dddddd")];
        donut.options.plugins.tooltip = { enabled: false };
      } else {
        donut.data.labels = KEYS.map((k) => NAMES[k]);
        ds.data = KEYS.map((k) => s.counts[k]);
        ds.backgroundColor = KEYS.map((k) => COLORS[k]);
        donut.options.plugins.tooltip = { enabled: true };
      }
      donut.update();
    }
  }

  function labelFor(iso, iv) {
    const d = new Date(iso);
    return iv === "day"
      ? d.toLocaleDateString([], { day: "2-digit", month: "short" })
      : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function renderTrends(t) {
    if (!trend) return;
    trend.data.labels = t.points.map((p) => labelFor(p.bucket, t.interval));
    KEYS.forEach((k, i) => { trend.data.datasets[i].data = t.points.map((p) => p[k]); });
    trend.update();
  }

  // ------------------------------------------------------------ data loading
  async function refresh() {
    if (inflight) { again = true; return; }
    inflight = true;
    const version = ++refreshVersion;
    const conversationId = activeConversationId;
    const sessionId = activeSessionId;
    try {
      const chartsOk = ensureCharts();
      const params = new URLSearchParams();
      if (conversationId) params.set("conversation_id", conversationId);
      if (sessionId) params.set("session_id", sessionId);
      params.set("interval", interval);
      params.set("limit", LIMITS[interval]);

      const summaryParams = new URLSearchParams(params);
      summaryParams.delete("interval");
      summaryParams.delete("limit");

      const [summary, trends] = await Promise.all([
        getJSON("/api/sentiment/summary?" + summaryParams.toString()),
        getJSON("/api/sentiment/trends?" + params.toString()),
      ]);
      if (version !== refreshVersion) return;
      renderSummary(summary);
      renderTrends(trends);
      setNote(chartsOk ? "" : "Charts could not load (Chart.js is loaded from the internet). The numbers above still update.");
    } catch (err) {
      if (version === refreshVersion) {
        setNote("Could not load sentiment data. Retrying automatically.");
      }
    } finally {
      inflight = false;
      if (again) { again = false; refresh(); }
    }
  }

  function setConversation(conversationId, sessionId) {
    activeConversationId = conversationId || null;
    activeSessionId = sessionId || activeSessionId;
    refreshVersion++;
    again = false;
    refresh();
  }

  // ------------------------------------------------------------ badge under user messages
  function badge(userNode, mood) {
    if (!userNode || !mood || !NAMES[mood.label]) return;
    if (userNode.querySelector(".sent-badge")) return;
    const el = document.createElement("div");
    el.className = "sent-badge " + CLASS[mood.label];
    const icons = {
      positive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/></svg>',
      negative: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 16s1.5-2 4-2 4 2 4 2M9 9h.01M15 9h.01"/></svg>',
      neutral: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 15h8M9 9h.01M15 9h.01"/></svg>'
    };
    const icon = document.createElement("span");
    icon.className = "sent-badge-icon";
    icon.innerHTML = icons[mood.label];
    const label = document.createElement("span");
    label.textContent = NAMES[mood.label];
    el.append(icon, label);
    el.title = "Sentiment: " + NAMES[mood.label] + " | Score: " + signed(mood.score);
    userNode.appendChild(el);
    const box = $("messages");
    box.scrollTop = box.scrollHeight;
  }

  function onMessage(userNode, mood) {
    badge(userNode, mood);
    refresh();
  }

  // ------------------------------------------------------------ mobile drawer
  const panel = $("insights");
  const rail = $("rail");
  const scrim = $("scrim");

  function syncScrim() {
    scrim.hidden = !(panel.classList.contains("open") || rail.classList.contains("open"));
  }
  function toggleInsights(open) {
    if (open && typeof toggleRail === "function") toggleRail(false);
    panel.classList.toggle("open", open);
    $("insightsBtn").setAttribute("aria-expanded", String(open));
    syncScrim();
    if (open) { setTimeout(() => { if (donut) donut.resize(); if (trend) trend.resize(); }, 260); }
  }

  $("insightsBtn").addEventListener("click", () => toggleInsights(true));
  $("insightsClose").addEventListener("click", () => toggleInsights(false));
  scrim.addEventListener("click", () => toggleInsights(false));
  $("railOpen").addEventListener("click", () => toggleInsights(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") toggleInsights(false); });
  window.addEventListener("resize", () => { if (window.innerWidth > 820) toggleInsights(false); });


  // ------------------------------------------------------------ trend range + theme + polling
  $("trendRange").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-interval]");
    if (!btn) return;
    interval = btn.dataset.interval;
    $("trendRange").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
    refresh();
  });

  new MutationObserver(applyTheme).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

  window.KHSentiment = { onMessage: onMessage, badge: badge, refresh: refresh, setConversation: setConversation };
  refresh();
})();
