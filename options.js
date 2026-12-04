import {
  createPageConfig,
  DEFAULT_CONFIG,
  mergeConfig,
  parseImportedConfig,
  serializeConfigForExport,
} from "./shared/defaults.js";
import {
  buildCsvReport,
  buildJsonReport,
  buildMarkdownReport,
  buildSummaryStats,
  triggerFileDownload,
} from "./shared/report.js";

const $ = (id) => document.getElementById(id);
let grantedOnLoad = new Set();
let currentPages = [];
let loadedConfig = DEFAULT_CONFIG;
let loadedState = null;

function showBanner(msg, isErr = false) {
  const banner = $("banner");
  banner.className = `status-banner ${isErr ? "err" : "ok"}`;
  banner.textContent = msg;
}

function nextPageId() {
  const existing = new Set(currentPages.map((p) => p.id));
  let idx = currentPages.length + 1;
  while (existing.has(`page-${idx}`)) {
    idx += 1;
  }
  return `page-${idx}`;
}

function makeField(labelText, inputEl, fullWidth = false) {
  const label = document.createElement("label");
  label.className = "field";
  if (fullWidth) label.style.gridColumn = "1 / -1";
  label.append(document.createTextNode(labelText), inputEl);
  return label;
}

function makeCheck(labelText, checked) {
  const label = document.createElement("label");
  label.className = "check";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(checked);
  label.append(input, document.createTextNode(` ${labelText}`));
  return { label, input };
}

function renderPagesList() {
  const container = $("pagesContainer");
  container.innerHTML = "";

  currentPages.forEach((page, index) => {
    const card = document.createElement("div");
    card.className = "page-card";
    card.dataset.pageId = page.id;

    const header = document.createElement("div");
    header.className = "header-row";
    header.style.marginBottom = "8px";

    const title = document.createElement("strong");
    title.textContent = `Page ${index + 1}: ${page.name || page.id}`;

    const controls = document.createElement("div");
    controls.className = "btn-row";

    const enabledWrap = makeCheck("Enabled", page.enabled);
    enabledWrap.label.style.margin = "0";
    enabledWrap.input.dataset.field = "enabled";
    enabledWrap.input.addEventListener("change", () => {
      page.enabled = enabledWrap.input.checked;
    });

    const dupBtn = document.createElement("button");
    dupBtn.className = "mini-btn";
    dupBtn.type = "button";
    dupBtn.textContent = "Duplicate";
    dupBtn.addEventListener("click", () => {
      syncPagesFromDom();
      const copy = createPageConfig(
        {
          ...page,
          id: nextPageId(),
          name: `${page.name || "Page"} (copy)`,
        },
        currentPages.length + 1
      );
      currentPages.push(copy);
      renderPagesList();
    });

    const removeBtn = document.createElement("button");
    removeBtn.className = "mini-btn danger";
    removeBtn.type = "button";
    removeBtn.textContent = "Remove";
    removeBtn.disabled = currentPages.length <= 1;
    removeBtn.addEventListener("click", () => {
      syncPagesFromDom();
      if (currentPages.length <= 1) return;
      currentPages.splice(index, 1);
      renderPagesList();
    });

    controls.append(enabledWrap.label, dupBtn, removeBtn);
    header.append(title, controls);

    const grid = document.createElement("div");
    grid.className = "field-grid";

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.dataset.field = "name";
    nameInput.value = page.name || "";
    nameInput.placeholder = "e.g. Store Restock or Task Queue";
    nameInput.addEventListener("input", () => {
      title.textContent = `Page ${index + 1}: ${nameInput.value.trim() || page.id}`;
    });

    const intervalInput = document.createElement("input");
    intervalInput.type = "number";
    intervalInput.min = "5";
    intervalInput.step = "1";
    intervalInput.dataset.field = "intervalSeconds";
    intervalInput.value = String(page.intervalSeconds ?? 60);

    const urlInput = document.createElement("input");
    urlInput.type = "url";
    urlInput.dataset.field = "url";
    urlInput.value = page.url || "";
    urlInput.placeholder = "https://example.com/page-to-watch";

    const phrasesInput = document.createElement("textarea");
    phrasesInput.rows = 3;
    phrasesInput.style.resize = "vertical";
    phrasesInput.dataset.field = "watchedPhrases";
    phrasesInput.value = (page.watchedPhrases || []).join("\n");

    const triggerSelect = document.createElement("select");
    triggerSelect.dataset.field = "triggerMode";
    triggerSelect.add(
      new Option(
        "Alert when phrase disappears (e.g. 'Out of stock' or 'You're all caught up' gone)",
        "when_absent"
      )
    );
    triggerSelect.add(
      new Option(
        "Alert when phrase appears (e.g. 'In Stock' or keyword shown)",
        "when_present"
      )
    );
    triggerSelect.value = page.triggerMode || "when_absent";

    const settleInput = document.createElement("input");
    settleInput.type = "number";
    settleInput.min = "0";
    settleInput.step = "0.5";
    settleInput.dataset.field = "settleDelaySeconds";
    settleInput.value = String(page.settleDelaySeconds ?? 2.5);

    const confirmDelayInput = document.createElement("input");
    confirmDelayInput.type = "number";
    confirmDelayInput.min = "0";
    confirmDelayInput.step = "0.5";
    confirmDelayInput.dataset.field = "confirmDelaySeconds";
    confirmDelayInput.value = String(page.confirmDelaySeconds ?? 4);

    grid.append(
      makeField("Page name", nameInput),
      makeField("Check interval (seconds)", intervalInput),
      makeField("Target URL", urlInput, true),
      makeField("Watched phrases (one per line)", phrasesInput, true),
      makeField("Trigger rule", triggerSelect, true),
      makeField("Settle delay after load (seconds)", settleInput),
      makeField("Re-check delay on change (seconds)", confirmDelayInput)
    );

    const flags = document.createElement("div");
    flags.style.marginTop = "6px";

    const caseWrap = makeCheck("Case-sensitive phrase match", page.caseSensitive);
    caseWrap.input.dataset.field = "caseSensitive";

    const confirmWrap = makeCheck(
      "Confirm once before alerting (prevents Next.js hydration false positives)",
      page.confirmOnChange
    );
    confirmWrap.input.dataset.field = "confirmOnChange";

    const reuseWrap = makeCheck("Reuse existing open tab for this URL", page.reuseExistingTab);
    reuseWrap.input.dataset.field = "reuseExistingTab";

    const autoOpenWrap = makeCheck("Auto-open background tab if none open", page.autoOpenTab);
    autoOpenWrap.input.dataset.field = "autoOpenTab";

    const focusWrap = makeCheck("Focus tab when alert triggers", page.focusTabOnAvailable);
    focusWrap.input.dataset.field = "focusTabOnAvailable";

    const strictUrlWrap = makeCheck(
      "Require same URL path (pause on off-page redirects)",
      page.strictUrlMatch !== false
    );
    strictUrlWrap.input.dataset.field = "strictUrlMatch";

    const authTextWrap = makeCheck(
      "Pause if page shows 'Sign in' / 'Log in' text",
      Boolean(page.detectAuthText)
    );
    authTextWrap.input.dataset.field = "detectAuthText";

    flags.append(
      caseWrap.label,
      confirmWrap.label,
      reuseWrap.label,
      autoOpenWrap.label,
      focusWrap.label,
      strictUrlWrap.label,
      authTextWrap.label
    );

    card.append(header, grid, flags);
    container.appendChild(card);
  });
}

function syncPagesFromDom() {
  const cards = [...$("pagesContainer").querySelectorAll(".page-card")];
  currentPages = cards.map((card, idx) => {
    const existing = currentPages[idx] || createPageConfig({}, idx + 1);
    const getVal = (field) => card.querySelector(`[data-field="${field}"]`)?.value ?? "";
    const getBool = (field) =>
      Boolean(card.querySelector(`[data-field="${field}"]`)?.checked);

    const phrases = getVal("watchedPhrases")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    return createPageConfig(
      {
        ...existing,
        id: card.dataset.pageId || existing.id,
        name: getVal("name").trim(),
        enabled: getBool("enabled"),
        url: getVal("url").trim(),
        watchedPhrases: phrases,
        triggerMode: getVal("triggerMode"),
        intervalSeconds: Number(getVal("intervalSeconds")),
        settleDelaySeconds: Number(getVal("settleDelaySeconds")),
        confirmDelaySeconds: Number(getVal("confirmDelaySeconds")),
        caseSensitive: getBool("caseSensitive"),
        confirmOnChange: getBool("confirmOnChange"),
        reuseExistingTab: getBool("reuseExistingTab"),
        autoOpenTab: getBool("autoOpenTab"),
        focusTabOnAvailable: getBool("focusTabOnAvailable"),
        strictUrlMatch: getBool("strictUrlMatch"),
        detectAuthText: getBool("detectAuthText"),
      },
      idx + 1
    );
  });
}

function populateForm(cfg) {
  currentPages = (cfg.pages || []).map((p, idx) => createPageConfig(p, idx + 1));
  renderPagesList();

  $("intervalSeconds").value = cfg.polling.intervalSeconds;
  $("minIntervalSeconds").value = cfg.polling.minIntervalSeconds;
  $("jitterRatio").value = cfg.polling.jitterRatio;
  $("backoffMultiplier").value = cfg.polling.backoffMultiplier;
  $("maxBackoffSeconds").value = cfg.polling.maxBackoffSeconds;
  $("alertCooldownSeconds").value = cfg.polling.alertCooldownSeconds;
  $("errorAlertThreshold").value = cfg.polling.errorAlertThreshold;
  $("pausedRetryMinutes").value = cfg.polling.pausedRetryMinutes;
  $("pausedRetryMaxMinutes").value = cfg.polling.pausedRetryMaxMinutes;
  $("allowAggressivePolling").checked = cfg.polling.allowAggressivePolling;
  $("pauseOnAuthRequired").checked = cfg.polling.pauseOnAuthRequired;
  $("pauseOnChallenge").checked = cfg.polling.pauseOnChallenge;
  $("autoRetryPaused").checked = cfg.polling.autoRetryPaused;
  $("pausedRetryBackoff").checked = cfg.polling.pausedRetryBackoff;
  $("notifyOnRecovery").checked = cfg.polling.notifyOnRecovery;
  $("activeHoursEnabled").checked = cfg.polling.activeHours.enabled;
  $("activeHoursStart").value = cfg.polling.activeHours.start;
  $("activeHoursEnd").value = cfg.polling.activeHours.end;

  $("desktopEnabled").checked = cfg.notifications.desktopEnabled;
  $("notifyOnAvailable").checked = cfg.notifications.notifyOnAvailable;
  $("notifyOnAuthExpired").checked = cfg.notifications.notifyOnAuthExpired;
  $("notifyOnError").checked = cfg.notifications.notifyOnError;
  $("soundEnabled").checked = cfg.notifications.soundEnabled;
  $("soundRepeat").value = cfg.notifications.soundRepeat;
  $("soundVolume").value = cfg.notifications.soundVolume;

  const wh = cfg.notifications.webhooks;
  $("discordEnabled").checked = wh.discord.enabled;
  $("discordUrl").value = wh.discord.webhookUrl;
  $("slackEnabled").checked = wh.slack.enabled;
  $("slackUrl").value = wh.slack.webhookUrl;
  $("telegramEnabled").checked = wh.telegram.enabled;
  $("telegramToken").value = wh.telegram.botToken;
  $("telegramChatId").value = wh.telegram.chatId;
  $("genericEnabled").checked = wh.generic.enabled;
  $("genericUrl").value = wh.generic.url;
}

function readForm() {
  syncPagesFromDom();
  return mergeConfig({
    pages: currentPages,
    polling: {
      intervalSeconds: Number($("intervalSeconds").value),
      minIntervalSeconds: Number($("minIntervalSeconds").value),
      jitterRatio: Number($("jitterRatio").value),
      backoffMultiplier: Number($("backoffMultiplier").value),
      maxBackoffSeconds: Number($("maxBackoffSeconds").value),
      alertCooldownSeconds: Number($("alertCooldownSeconds").value),
      errorAlertThreshold: Number($("errorAlertThreshold").value),
      pausedRetryMinutes: Number($("pausedRetryMinutes").value),
      pausedRetryMaxMinutes: Number($("pausedRetryMaxMinutes").value),
      allowAggressivePolling: $("allowAggressivePolling").checked,
      pauseOnAuthRequired: $("pauseOnAuthRequired").checked,
      pauseOnChallenge: $("pauseOnChallenge").checked,
      autoRetryPaused: $("autoRetryPaused").checked,
      pausedRetryBackoff: $("pausedRetryBackoff").checked,
      notifyOnRecovery: $("notifyOnRecovery").checked,
      activeHours: {
        enabled: $("activeHoursEnabled").checked,
        start: $("activeHoursStart").value || "08:00",
        end: $("activeHoursEnd").value || "23:00",
      },
    },
    notifications: {
      desktopEnabled: $("desktopEnabled").checked,
      notifyOnAvailable: $("notifyOnAvailable").checked,
      notifyOnAuthExpired: $("notifyOnAuthExpired").checked,
      notifyOnError: $("notifyOnError").checked,
      soundEnabled: $("soundEnabled").checked,
      soundRepeat: Number($("soundRepeat").value),
      soundVolume: Number($("soundVolume").value),
      webhooks: {
        discord: {
          enabled: $("discordEnabled").checked,
          webhookUrl: $("discordUrl").value.trim(),
        },
        slack: {
          enabled: $("slackEnabled").checked,
          webhookUrl: $("slackUrl").value.trim(),
        },
        telegram: {
          enabled: $("telegramEnabled").checked,
          botToken: $("telegramToken").value.trim(),
          chatId: $("telegramChatId").value.trim(),
        },
        generic: {
          enabled: $("genericEnabled").checked,
          url: $("genericUrl").value.trim(),
        },
      },
    },
  });
}

function collectNeededOrigins(cfg) {
  const origins = [];
  const rawUrls = [
    ...(cfg.pages || []).map((p) => p.url),
    cfg.notifications.webhooks.generic.enabled
      ? cfg.notifications.webhooks.generic.url
      : null,
  ];
  for (const rawUrl of rawUrls) {
    if (!rawUrl) continue;
    try {
      const originPattern = `${new URL(rawUrl).origin}/*`;
      if (!origins.includes(originPattern)) {
        origins.push(originPattern);
      }
    } catch {
      // validated by background
    }
  }
  return origins;
}

async function refreshGrantedOrigins(cfg) {
  if (!chrome.permissions?.contains) return;
  const next = new Set();
  for (const origin of collectNeededOrigins(cfg)) {
    try {
      if (await chrome.permissions.contains({ origins: [origin] })) {
        next.add(origin);
      }
    } catch {
      // ignore
    }
  }
  grantedOnLoad = next;
}

function renderReportSummary(cfg, state) {
  const el = $("reportSummary");
  if (!el) return;
  const stats = buildSummaryStats(cfg, state || {});
  el.textContent = `Recorded checks: ${stats.totalRecordedChecks} • Alerts triggered: ${stats.totalAlerts} • Errors/rate limits: ${stats.totalErrors}`;
}

async function load() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  const cfg = resp?.ok ? resp.config : DEFAULT_CONFIG;
  loadedConfig = cfg;
  loadedState = resp?.ok ? resp.state : null;
  populateForm(cfg);
  renderReportSummary(cfg, loadedState);
  await refreshGrantedOrigins(cfg);
}

$("addPageBtn").addEventListener("click", () => {
  syncPagesFromDom();
  const id = nextPageId();
  currentPages.push(
    createPageConfig(
      {
        id,
        name: `Page ${currentPages.length + 1}`,
        url: "https://example.com/page-to-watch",
        intervalSeconds: Number($("intervalSeconds").value) || 60,
      },
      currentPages.length + 1
    )
  );
  renderPagesList();
});

$("saveBtn").addEventListener("click", async () => {
  const cfg = readForm();
  const missingOrigins = collectNeededOrigins(cfg).filter(
    (o) => !grantedOnLoad.has(o)
  );
  let granted = true;
  if (missingOrigins.length > 0 && chrome.permissions?.request) {
    try {
      granted = await chrome.permissions.request({ origins: missingOrigins });
      if (granted) {
        missingOrigins.forEach((o) => grantedOnLoad.add(o));
      }
    } catch {
      granted = false;
    }
  }

  const resp = await chrome.runtime.sendMessage({ type: "SAVE_CONFIG", config: cfg });
  if (!resp?.ok) {
    showBanner(resp?.error || "Could not save settings.", true);
    return;
  }
  loadedConfig = resp.config || cfg;
  showBanner(
    granted
      ? "Settings saved."
      : "Settings saved (note: host permission for one or more custom URLs was not granted)."
  );
});

$("resetBtn").addEventListener("click", async () => {
  const resp = await chrome.runtime.sendMessage({ type: "RESET_CONFIG" });
  if (resp?.ok) {
    loadedConfig = resp.config;
    populateForm(resp.config);
    showBanner("Settings reset to defaults.");
  }
});

$("testNotifyBtn").addEventListener("click", async () => {
  const resp = await chrome.runtime.sendMessage({ type: "TEST_NOTIFY" });
  if (resp?.ok) {
    showBanner(`Test alert outcomes: ${JSON.stringify(resp.outcomes)}`);
  } else {
    showBanner(resp?.error || "Test failed.", true);
  }
});

async function exportCurrentReport(format) {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  const cfg = resp?.ok ? resp.config : loadedConfig;
  const st = resp?.ok ? resp.state : loadedState || { history: [] };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  if (format === "csv") {
    triggerFileDownload(
      `page-monitor-checks-${stamp}.csv`,
      buildCsvReport(st),
      "text/csv;charset=utf-8"
    );
  } else if (format === "json") {
    triggerFileDownload(
      `page-monitor-report-${stamp}.json`,
      buildJsonReport(cfg, st),
      "application/json;charset=utf-8"
    );
  } else {
    triggerFileDownload(
      `page-monitor-report-${stamp}.md`,
      buildMarkdownReport(cfg, st),
      "text/markdown;charset=utf-8"
    );
  }
  showBanner(`Exported ${format.toUpperCase()} report.`);
}

$("exportMdBtn").addEventListener("click", () => exportCurrentReport("md"));
$("exportCsvBtn").addEventListener("click", () => exportCurrentReport("csv"));
$("exportJsonBtn").addEventListener("click", () => exportCurrentReport("json"));
$("clearHistoryBtn").addEventListener("click", async () => {
  const resp = await chrome.runtime.sendMessage({ type: "CLEAR_HISTORY" });
  if (resp?.ok) {
    loadedState = resp.state;
    renderReportSummary(loadedConfig, loadedState);
    showBanner("Check history cleared.");
  }
});

$("exportConfigBtn").addEventListener("click", () => {
  const cfg = readForm();
  const includeSecrets = Boolean($("includeSecretsInExport")?.checked);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  triggerFileDownload(
    `universal-page-monitor-config-${stamp}.json`,
    serializeConfigForExport(cfg, { includeSecrets }),
    "application/json;charset=utf-8"
  );
  showBanner(
    includeSecrets
      ? "Exported full configuration (including webhook secrets)."
      : "Exported configuration (webhook secrets redacted)."
  );
});

$("importConfigBtn").addEventListener("click", () => {
  $("importConfigFile").value = "";
  $("importConfigFile").click();
});

$("importConfigFile").addEventListener("change", async (event) => {
  const file = event.target?.files?.[0];
  if (!file) return;
  try {
    const rawText = await file.text();
    const parsed = parseImportedConfig(rawText, loadedConfig);
    if (!parsed.ok) {
      showBanner(parsed.error || "Invalid configuration file.", true);
      return;
    }

    const importedCfg = parsed.config;
    const missingOrigins = collectNeededOrigins(importedCfg).filter(
      (o) => !grantedOnLoad.has(o)
    );
    let granted = true;
    if (missingOrigins.length > 0 && chrome.permissions?.request) {
      try {
        granted = await chrome.permissions.request({ origins: missingOrigins });
        if (granted) {
          missingOrigins.forEach((o) => grantedOnLoad.add(o));
        }
      } catch {
        granted = false;
      }
    }

    const resp = await chrome.runtime.sendMessage({
      type: "SAVE_CONFIG",
      config: importedCfg,
    });
    if (!resp?.ok) {
      showBanner(resp?.error || "Could not apply imported configuration.", true);
      return;
    }

    loadedConfig = resp.config || importedCfg;
    populateForm(loadedConfig);
    renderReportSummary(loadedConfig, loadedState);
    showBanner(
      granted
        ? `Imported configuration (${loadedConfig.pages.length} page${
            loadedConfig.pages.length === 1 ? "" : "s"
          }).`
        : `Imported ${loadedConfig.pages.length} page(s). Click 'Save Settings' to grant Chrome access for newly added URLs.`
    );
  } catch (err) {
    showBanner(`Import failed: ${err?.message || err}`, true);
  }
});

load();
