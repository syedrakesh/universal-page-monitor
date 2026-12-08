import {
  buildCsvReport,
  buildJsonReport,
  buildMarkdownReport,
  triggerFileDownload,
} from "./shared/report.js";

const els = {
  runPill: document.getElementById("runPill"),
  summaryLine: document.getElementById("summaryLine"),
  banner: document.getElementById("banner"),
  toggleBtn: document.getElementById("toggleBtn"),
  checkAllBtn: document.getElementById("checkAllBtn"),
  testNotifyBtn: document.getElementById("testNotifyBtn"),
  optionsBtn: document.getElementById("optionsBtn"),
  addPageShortcutBtn: document.getElementById("addPageShortcutBtn"),
  exportCsvBtn: document.getElementById("exportCsvBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  exportMdBtn: document.getElementById("exportMdBtn"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),
  pagesList: document.getElementById("pagesList"),
  historyList: document.getElementById("historyList"),
};

let latestConfig = null;
let latestState = null;
let refreshInFlight = false;
let refreshQueued = false;

async function sendMessageWithTimeout(message, timeoutMs = 8000) {
  let timer;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message).finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Request timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function formatStateLabel(state, triggerMode = "when_absent") {
  const isReversed = triggerMode === "when_present";
  const labels = {
    caught_up: isReversed ? "Waiting (Absent)" : "Waiting (Present)",
    tasks_available: isReversed ? "MATCHED (Found)" : "MATCHED (Gone)",
    auth_required: "Login Needed",
    challenge_or_blocked: "Verification Needed",
    rate_limited: "Rate Limited",
    loading: "Loading",
    transient_error: "Error",
  };
  return labels[state] || state || "Not checked";
}

function statePillClass(state, paused) {
  if (paused || state === "auth_required" || state === "challenge_or_blocked") {
    return "pill warn";
  }
  if (state === "tasks_available") return "pill available";
  if (state === "rate_limited" || state === "transient_error") return "pill error";
  if (state === "caught_up") return "pill running";
  return "pill";
}

function showBanner(msg, isErr = false) {
  if (!msg) {
    els.banner.className = "status-banner";
    els.banner.textContent = "";
    return;
  }
  els.banner.className = `status-banner ${isErr ? "err" : "ok"}`;
  els.banner.textContent = msg;
}

function formatCountdown(nextCheckAt) {
  if (!nextCheckAt) return "-";
  const sec = Math.max(0, Math.round((nextCheckAt - Date.now()) / 1000));
  if (sec === 0) return "due now";
  if (sec >= 120) return `in ${Math.round(sec / 60)}m`;
  return `in ${sec}s`;
}

function formatPageMetaText(page, ps, config, running) {
  const interval = page.intervalSeconds ?? config.polling.intervalSeconds;
  const jitterPct = Math.round(config.polling.jitterRatio * 100);
  if (page.enabled && running && ps?.paused) {
    if (config.polling.autoRetryPaused) {
      return `Paused • Retry: ${formatCountdown(ps.nextCheckAt)}`;
    }
    return `Every ${interval}s (±${jitterPct}%) • Auto-retry off`;
  }
  const nextStr =
    page.enabled && running && !ps?.paused
      ? ` • Next: ${formatCountdown(ps?.nextCheckAt)}`
      : "";
  return `Every ${interval}s (±${jitterPct}%)${nextStr}`;
}

function renderPages(config, state, busy) {
  els.pagesList.innerHTML = "";
  const pages = config.pages || [];
  if (pages.length === 0) {
    const p = document.createElement("div");
    p.className = "muted";
    p.textContent = "No pages configured.";
    els.pagesList.appendChild(p);
    return;
  }

  for (const page of pages) {
    const ps = state.pageStates?.[page.id] || {};
    const triggerMode = page.triggerMode || "when_absent";

    const card = document.createElement("div");
    card.className = "page-card";

    const topRow = document.createElement("div");
    topRow.className = "header-row";

    const titleWrap = document.createElement("label");
    titleWrap.className = "check";
    titleWrap.style.margin = "0";
    titleWrap.style.fontWeight = "600";

    const toggleInput = document.createElement("input");
    toggleInput.type = "checkbox";
    toggleInput.checked = Boolean(page.enabled);
    toggleInput.disabled = busy;
    toggleInput.addEventListener("change", () =>
      runAction("TOGGLE_PAGE", { pageId: page.id, enabled: toggleInput.checked })
    );

    const nameSpan = document.createElement("span");
    nameSpan.textContent = page.name || page.url;
    titleWrap.append(toggleInput, nameSpan);

    const pill = document.createElement("span");
    pill.className = page.enabled
      ? statePillClass(ps.lastState, ps.paused)
      : "pill";
    pill.textContent = !page.enabled
      ? "Disabled"
      : ps.paused
      ? "Paused"
      : formatStateLabel(ps.lastState, triggerMode);

    topRow.append(titleWrap, pill);

    const urlDiv = document.createElement("div");
    urlDiv.className = "page-url";
    urlDiv.title = page.url;
    urlDiv.textContent = page.url;

    const metaDiv = document.createElement("div");
    metaDiv.className = "muted";
    metaDiv.style.marginTop = "4px";
    metaDiv.dataset.pageCountdown = page.id;
    metaDiv.textContent = formatPageMetaText(page, ps, config, state.running);

    const triggerSelect = document.createElement("select");
    triggerSelect.style.marginTop = "6px";
    triggerSelect.style.padding = "3px 6px";
    triggerSelect.style.fontSize = "11.5px";
    triggerSelect.disabled = busy;
    const optAbsent = new Option("Alert when phrase disappears", "when_absent");
    const optPresent = new Option(
      "Alert when phrase appears (reversed)",
      "when_present"
    );
    triggerSelect.add(optAbsent);
    triggerSelect.add(optPresent);
    triggerSelect.value = triggerMode;
    triggerSelect.addEventListener("change", async () => {
      const nextMode = triggerSelect.value;
      const resp = await chrome.runtime.sendMessage({
        type: "SET_TRIGGER_MODE",
        pageId: page.id,
        triggerMode: nextMode,
      });
      if (!resp?.ok) {
        showBanner(resp?.error || "Could not update trigger rule", true);
      } else {
        showBanner(
          `[${page.name}] ${
            nextMode === "when_present"
              ? "Reversed: alerts when phrase appears."
              : "Default: alerts when phrase disappears."
          }`
        );
      }
      await refresh();
    });

    const phrases = page.watchedPhrases || [];
    const phrasesDiv = document.createElement("div");
    phrasesDiv.className = "muted";
    phrasesDiv.style.marginTop = "4px";
    phrasesDiv.style.fontSize = "11px";
    phrasesDiv.textContent = `Phrases (${phrases.length}): ${phrases
      .map((p) => `"${p}"`)
      .join(" | ")}`;

    const reasonDiv = document.createElement("div");
    reasonDiv.className = "muted";
    reasonDiv.style.marginTop = "3px";
    reasonDiv.style.fontSize = "11px";
    if (ps.lastExcerpt) reasonDiv.title = `Page text excerpt: ${ps.lastExcerpt}`;
    reasonDiv.textContent = ps.pausedReason
      ? `Paused: ${ps.pausedReason}`
      : ps.lastReason || "";

    const btnRow = document.createElement("div");
    btnRow.className = "btn-row";
    btnRow.style.marginTop = "6px";

    const checkBtn = document.createElement("button");
    checkBtn.className = "mini-btn";
    checkBtn.textContent = "Check";
    checkBtn.disabled = busy;
    checkBtn.addEventListener("click", () =>
      runAction("CHECK_NOW", { pageId: page.id })
    );

    const openBtn = document.createElement("button");
    openBtn.className = "mini-btn";
    openBtn.textContent = "Open Tab";
    openBtn.addEventListener("click", () =>
      runAction("OPEN_TAB", { pageId: page.id })
    );

    btnRow.append(checkBtn, openBtn);
    card.append(topRow, urlDiv, metaDiv, phrasesDiv, triggerSelect);
    if (reasonDiv.textContent) card.append(reasonDiv);
    card.append(btnRow);
    els.pagesList.appendChild(card);
  }
}

function render(config, state, busy) {
  latestConfig = config;
  latestState = state;

  const totalPages = config.pages?.length || 0;
  const enabledList = (config.pages || []).filter((p) => p.enabled);
  const enabledPages = enabledList.length;
  const pausedCount = enabledList.filter(
    (p) => state.pageStates?.[p.id]?.paused
  ).length;
  const anyPaused = pausedCount > 0;
  const allPaused = enabledPages > 0 && pausedCount === enabledPages;

  els.summaryLine.textContent = `${enabledPages} of ${totalPages} page${
    totalPages === 1 ? "" : "s"
  } enabled • ±${Math.round(config.polling.jitterRatio * 100)}% jitter${
    state.running ? " • Alarm armed" : ""
  }`;

  if (state.running) {
    els.runPill.textContent = allPaused
      ? "Retrying"
      : anyPaused
      ? "Partial"
      : "Running";
    els.runPill.className = anyPaused ? "pill warn" : "pill running";
    els.toggleBtn.textContent = "Stop Monitor";
    els.toggleBtn.className = "danger";
  } else if (anyPaused) {
    els.runPill.textContent = "Paused";
    els.runPill.className = "pill paused";
    els.toggleBtn.textContent = "Resume Monitor";
    els.toggleBtn.className = "primary";
  } else {
    els.runPill.textContent = "Stopped";
    els.runPill.className = "pill";
    els.toggleBtn.textContent = "Start Monitor";
    els.toggleBtn.className = "primary";
  }

  // Always allow Stop Monitor even while a background check is in flight.
  els.toggleBtn.disabled = Boolean(busy && !state.running);
  els.checkAllBtn.disabled = busy;

  renderPages(config, state, busy);

  const items = (state.history || []).slice(0, 10);
  els.historyList.innerHTML = "";
  if (items.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No checks recorded yet.";
    els.historyList.appendChild(li);
    return;
  }

  for (const item of items) {
    const li = document.createElement("li");
    li.className = "history-item";
    if (item.reason) li.title = item.reason;
    const timeStr = new Date(item.timestamp).toLocaleTimeString();
    const statusStr = item.httpStatus ?? "-";
    const alertTag = item.alerted
      ? " • ALERTED"
      : item.cooldownRemainingSec > 0
      ? ` • cooldown ${item.cooldownRemainingSec}s`
      : item.alertSuppressedReason === "same_cause"
      ? " • muted (same cause)"
      : "";
    const errDetail =
      item.state === "transient_error" && item.reason
        ? ` — ${item.reason}`
        : "";
    const pagePrefix = item.pageName ? `[${item.pageName}] ` : "";
    li.textContent = `[${timeStr}] ${pagePrefix}${formatStateLabel(
      item.state,
      item.triggerMode
    )} (HTTP ${statusStr}, ${item.elapsedMs}ms)${alertTag}${errDetail}`;
    els.historyList.appendChild(li);
  }
}

async function refresh() {
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;
  try {
    const resp = await sendMessageWithTimeout({ type: "GET_STATUS" }, 5000);
    if (resp?.ok) {
      render(resp.config, resp.state, Boolean(resp.checkInFlight));
    }
  } catch (err) {
    showBanner(String(err?.message || err), true);
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refresh();
    }
  }
}

async function runAction(type, payload = {}, successMsg = "") {
  showBanner("");
  if (type !== "STOP_MONITOR") {
    els.toggleBtn.disabled = true;
  }
  els.checkAllBtn.disabled = true;
  try {
    const resp = await sendMessageWithTimeout(
      { type, ...payload },
      type === "CHECK_NOW" ? 60000 : 8000
    );
    if (!resp?.ok) {
      showBanner(resp?.error || "Action failed", true);
      await refresh();
    } else {
      if (resp.config && resp.state) {
        render(resp.config, resp.state, Boolean(resp.checkInFlight));
      } else {
        await refresh();
      }
      if (successMsg) {
        showBanner(successMsg, false);
      }
    }
  } catch (err) {
    showBanner(String(err?.message || err), true);
    await refresh();
  }
}

els.toggleBtn.addEventListener("click", () => {
  const action = latestState?.running ? "STOP_MONITOR" : "START_MONITOR";
  runAction(action);
});

els.checkAllBtn.addEventListener("click", () => runAction("CHECK_NOW"));
els.testNotifyBtn.addEventListener("click", () =>
  runAction("TEST_NOTIFY", {}, "Test alert dispatched.")
);
els.clearHistoryBtn.addEventListener("click", () => runAction("CLEAR_HISTORY"));
els.optionsBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());
els.addPageShortcutBtn.addEventListener("click", () => chrome.runtime.openOptionsPage());

function exportReport(format) {
  if (!latestConfig || !latestState) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  if (format === "csv") {
    triggerFileDownload(
      `page-monitor-checks-${stamp}.csv`,
      buildCsvReport(latestState),
      "text/csv;charset=utf-8"
    );
  } else if (format === "json") {
    triggerFileDownload(
      `page-monitor-report-${stamp}.json`,
      buildJsonReport(latestConfig, latestState),
      "application/json;charset=utf-8"
    );
  } else {
    triggerFileDownload(
      `page-monitor-report-${stamp}.md`,
      buildMarkdownReport(latestConfig, latestState),
      "text/markdown;charset=utf-8"
    );
  }
  showBanner(`Exported ${format.toUpperCase()} report.`);
}

els.exportCsvBtn.addEventListener("click", () => exportReport("csv"));
els.exportJsonBtn.addEventListener("click", () => exportReport("json"));
els.exportMdBtn.addEventListener("click", () => exportReport("md"));

chrome.storage.onChanged.addListener((_changes, areaName) => {
  if (!areaName || areaName === "local") {
    refresh();
  }
});

setInterval(() => {
  if (!latestConfig || !latestState?.running) return;
  for (const page of latestConfig.pages || []) {
    const ps = latestState.pageStates?.[page.id];
    const el = els.pagesList.querySelector(`[data-page-countdown="${page.id}"]`);
    if (el && page.enabled && ps) {
      el.textContent = formatPageMetaText(
        page,
        ps,
        latestConfig,
        latestState.running
      );
    }
  }
}, 1000);

refresh();
