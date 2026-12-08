import { classifySnapshot, normalizeText, PageState, urlsMatchTarget } from "./shared/classifier.js";
import {
  DEFAULT_CONFIG,
  DEFAULT_PAGE_STATE,
  mergeConfig,
  migrateState,
  validateConfig,
} from "./shared/defaults.js";
import { buildWebhookRequests } from "./shared/notifier_payloads.js";
import {
  buildAlertCauseKey,
  computeNextDelaySeconds,
  computePausedRetryDelaySeconds,
  evaluateAlertPolicy,
  isWithinActiveHours,
  secondsUntilActiveWindow,
} from "./shared/polling.js";

const POLL_ALARM = "page_monitor_poll_alarm";
const MAX_HISTORY = 500;

let checkInFlight = false;
let runGeneration = 0;
const activeWaitAborters = new Set();
const tabStatusMap = new Map();
const tabErrorMap = new Map();
const tabActiveRequests = new Map();

function abortActiveRun() {
  runGeneration += 1;
  for (const abortFn of [...activeWaitAborters]) {
    try {
      abortFn();
    } catch {
      // ignore
    }
  }
  activeWaitAborters.clear();
}

function withTimeout(promise, ms, timeoutMessage = "Timed out") {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    }),
  ]);
}

function trackTabRequestStart(details) {
  if (details.tabId < 0) return;
  if (!["main_frame", "sub_frame", "xmlhttprequest"].includes(details.type)) return;
  let map = tabActiveRequests.get(details.tabId);
  if (!map) {
    map = new Map();
    tabActiveRequests.set(details.tabId, map);
  }
  map.set(details.requestId, { url: details.url, startedAt: Date.now() });
}

function trackTabRequestEnd(details) {
  const map = tabActiveRequests.get(details.tabId);
  if (map) {
    map.delete(details.requestId);
  }
}

function getActiveOriginRequestCount(tabId, targetUrl) {
  const map = tabActiveRequests.get(tabId);
  if (!map || map.size === 0) return 0;
  let targetOrigin = "";
  try {
    targetOrigin = new URL(targetUrl).origin.toLowerCase();
  } catch {
    return 0;
  }
  const now = Date.now();
  let count = 0;
  for (const [reqId, info] of map.entries()) {
    if (now - info.startedAt > 15000) {
      map.delete(reqId);
      continue;
    }
    try {
      if (new URL(info.url).origin.toLowerCase() === targetOrigin) {
        count += 1;
      }
    } catch {
      // ignore invalid URL
    }
  }
  return count;
}

chrome.webRequest.onBeforeRequest?.addListener(
  trackTabRequestStart,
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame", "sub_frame", "xmlhttprequest"] }
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    trackTabRequestEnd(details);
    if (details.tabId >= 0 && details.type === "main_frame") {
      tabStatusMap.set(details.tabId, details.statusCode);
      tabErrorMap.delete(details.tabId);
    }
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame", "sub_frame", "xmlhttprequest"] }
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    trackTabRequestEnd(details);
    if (details.tabId >= 0 && details.type === "main_frame") {
      tabErrorMap.set(details.tabId, details.error || "Network error");
      tabStatusMap.delete(details.tabId);
    }
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame", "sub_frame", "xmlhttprequest"] }
);

async function loadStorage() {
  const raw = await chrome.storage.local.get(["config", "state"]);
  const config = mergeConfig(raw.config);
  const state = migrateState(raw.state, config);
  return { config, state };
}

async function saveState(config, state) {
  await chrome.storage.local.set({ state });
  await updateBadge(config, state);
}

async function updateBadge(config, state) {
  let anyAvailable = false;
  let anyPaused = false;
  let anyCaughtUp = false;

  for (const page of config.pages) {
    if (!page.enabled) continue;
    const ps = state.pageStates[page.id];
    if (!ps) continue;
    if (ps.paused) anyPaused = true;
    if (ps.lastState === PageState.TASKS_AVAILABLE) anyAvailable = true;
    if (ps.lastState === PageState.CAUGHT_UP) anyCaughtUp = true;
  }

  let text = "";
  let color = "#64748b";
  if (anyAvailable) {
    text = "GO";
    color = "#16a34a";
  } else if (anyPaused) {
    text = "!";
    color = "#d97706";
  } else if (state.running && anyCaughtUp) {
    text = "OK";
    color = "#0284c7";
  } else if (state.running) {
    text = "...";
    color = "#475569";
  }

  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch {
    // Ignore badge updates if action isn't ready
  }
}

function sleep(ms, isAborted = () => false) {
  if (ms <= 0 || isAborted()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeWaitAborters.delete(done);
      resolve();
    };
    activeWaitAborters.add(done);
    const timer = setTimeout(done, ms);
  });
}

async function playSoundViaOffscreen(notificationsCfg) {
  if (!notificationsCfg.soundEnabled) return false;
  try {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
    });
    if (!existing || existing.length === 0) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play notification chime when queue status changes.",
      });
    }
    const resp = await chrome.runtime.sendMessage({
      type: "PLAY_CHIME",
      repeat: notificationsCfg.soundRepeat,
      volume: notificationsCfg.soundVolume,
    });
    return Boolean(resp?.ok);
  } catch {
    return false;
  }
}

function shouldSendDesktop(eventType, cfg) {
  if (!cfg.desktopEnabled) return false;
  if (eventType === "available") return cfg.notifyOnAvailable;
  if (eventType === "auth_expired" || eventType === "challenge") return cfg.notifyOnAuthExpired;
  if (eventType === "error") return cfg.notifyOnError;
  return true;
}

async function dispatchAlerts(event, notificationsCfg) {
  const outcomes = {};

  if (shouldSendDesktop(event.eventType, notificationsCfg)) {
    const notifId = `page_monitor::${event.pageId || "global"}::${Date.now()}`;
    try {
      await chrome.notifications.create(notifId, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: event.title,
        message: `${event.message}\n${event.url}`,
        priority: event.eventType === "available" ? 2 : 1,
        requireInteraction: event.eventType === "available",
      });
      outcomes.desktop = true;
    } catch {
      outcomes.desktop = false;
    }
  }

  if (
    notificationsCfg.soundEnabled &&
    ["available", "auth_expired", "challenge", "test"].includes(event.eventType)
  ) {
    outcomes.sound = await playSoundViaOffscreen(notificationsCfg);
  }

  for (const req of buildWebhookRequests(event, notificationsCfg.webhooks)) {
    try {
      const resp = await fetch(req.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req.body),
      });
      outcomes[req.channel] = resp.ok;
    } catch {
      outcomes[req.channel] = false;
    }
  }

  return outcomes;
}

async function focusTabAndWindow(tabId) {
  if (tabId === null || tabId === undefined) return null;
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab?.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  return tab;
}

async function openOrCreateTab(
  url,
  { active = false, allowCreateWindow = active } = {}
) {
  try {
    return await chrome.tabs.create({ url, active });
  } catch (err) {
    const wins =
      (await chrome.windows?.getAll?.({ windowTypes: ["normal"] }).catch(() => [])) ||
      [];
    const targetWin = wins.find((w) => w.focused) || wins[0];
    if (targetWin?.id !== undefined) {
      return await chrome.tabs.create({ windowId: targetWin.id, url, active });
    }
    if (allowCreateWindow && typeof chrome.windows?.create === "function") {
      const createdWin = await chrome.windows.create({ url, focused: active });
      return createdWin?.tabs?.[0] || null;
    }
    throw new Error(
      "No open Chrome browser window available to check tab."
    );
  }
}

async function findMonitoredTab(
  pageCfg,
  config,
  state,
  { allowCreateWindow = false } = {}
) {
  const ps = state.pageStates[pageCfg.id] || structuredClone(DEFAULT_PAGE_STATE);
  const claimedByOthers = new Set();
  for (const [otherId, otherState] of Object.entries(state.pageStates)) {
    if (otherId !== pageCfg.id && otherState?.monitoredTabId !== null && otherState?.monitoredTabId !== undefined) {
      claimedByOthers.add(otherState.monitoredTabId);
    }
  }

  if (ps.monitoredTabId !== null && ps.monitoredTabId !== undefined && !claimedByOthers.has(ps.monitoredTabId)) {
    try {
      const tab = await chrome.tabs.get(ps.monitoredTabId);
      if (tab) return { tab, newlyCreated: false };
    } catch {
      ps.monitoredTabId = null;
    }
  }

  if (pageCfg.reuseExistingTab) {
    const allTabs = await chrome.tabs.query({});
    const exactMatch = allTabs.find(
      (t) =>
        t.id !== undefined &&
        !claimedByOthers.has(t.id) &&
        t.url &&
        urlsMatchTarget(pageCfg.url, t.url)
    );
    if (exactMatch) return { tab: exactMatch, newlyCreated: false };
  }

  if (!pageCfg.autoOpenTab) {
    return { tab: null, newlyCreated: false };
  }

  const created = await openOrCreateTab(pageCfg.url, {
    active: false,
    allowCreateWindow,
  });
  return { tab: created, newlyCreated: true };
}

function triggerAndWaitForTabLoad(tabId, actionFn, timeoutMs, isAborted = () => false) {
  if (isAborted()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let sawLoading = false;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(hardTimer);
      clearTimeout(fallbackTimer);
      activeWaitAborters.delete(abortWait);
      resolve(ok);
    };

    const abortWait = () => finish(false);
    activeWaitAborters.add(abortWait);

    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId !== tabId) return;
      if (changeInfo.status === "loading") {
        sawLoading = true;
      } else if (changeInfo.status === "complete") {
        finish(true);
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    const hardTimer = setTimeout(() => finish(false), timeoutMs);
    const fallbackTimer = setTimeout(async () => {
      if (sawLoading || settled) return;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.status === "complete") finish(true);
      } catch {
        finish(false);
      }
    }, Math.min(3000, timeoutMs));

    Promise.resolve()
      .then(actionFn)
      .catch(() => finish(false));
  });
}

async function readTabDom(tabId) {
  const runScript = async () => {
    const results = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({
          finalUrl: window.location.href,
          title: document.title || "",
          readyState: document.readyState || "complete",
          hasBusy: Boolean(
            document.querySelector('[aria-busy="true"], [role="progressbar"]')
          ),
          bodyText: document.body
            ? document.body.innerText || document.body.textContent || ""
            : "",
        }),
      }),
      10000,
      "Timed out reading page content"
    );
    return (
      results?.[0]?.result || {
        finalUrl: "",
        title: "",
        readyState: "complete",
        hasBusy: false,
        bodyText: "",
      }
    );
  };

  try {
    return await runScript();
  } catch {
    await sleep(350);
    return await runScript();
  }
}

async function captureSettledSnapshot(
  tabId,
  pageCfg,
  httpStatus,
  started,
  fallbackUrl,
  isAborted = () => false
) {
  const settleMs = Math.max(0, pageCfg.settleDelaySeconds * 1000);
  let dom = await readTabDom(tabId);
  let snapshot = {
    requestedUrl: pageCfg.url,
    finalUrl: dom.finalUrl || fallbackUrl || pageCfg.url,
    httpStatus,
    title: dom.title,
    bodyText: dom.bodyText,
    error: null,
    elapsedMs: Date.now() - started,
  };

  // For real polling checks (settleMs >= 500), wait until DOM & same-origin XHRs settle.
  const maxExtraWaitMs = settleMs >= 500 ? 10000 : 0;
  const extraStart = Date.now();
  let prevNorm = normalizeText(dom.bodyText);

  while (!isAborted() && Date.now() - extraStart < maxExtraWaitMs) {
    const state = classifySnapshot(snapshot, pageCfg).state;
    const activeXhr = getActiveOriginRequestCount(tabId, pageCfg.url);
    const busy =
      dom.readyState === "loading" ||
      dom.readyState === "interactive" ||
      Boolean(dom.hasBusy) ||
      activeXhr > 0 ||
      state === PageState.LOADING;

    if (
      (pageCfg.triggerMode || "when_absent") === "when_absent" &&
      state === PageState.CAUGHT_UP &&
      dom.readyState === "complete" &&
      !dom.hasBusy
    ) {
      break;
    }

    await sleep(750, isAborted);
    if (isAborted()) break;
    const nextDom = await readTabDom(tabId);
    const nextNorm = normalizeText(nextDom.bodyText);
    const changed = nextNorm !== prevNorm;

    dom = nextDom;
    prevNorm = nextNorm;
    snapshot = {
      requestedUrl: pageCfg.url,
      finalUrl: dom.finalUrl || fallbackUrl || pageCfg.url,
      httpStatus,
      title: dom.title,
      bodyText: dom.bodyText,
      error: null,
      elapsedMs: Date.now() - started,
    };

    if (!busy && !changed && getActiveOriginRequestCount(tabId, pageCfg.url) === 0) {
      break;
    }
  }

  return snapshot;
}

async function fetchSnapshot(
  pageCfg,
  config,
  state,
  isAborted = () => false,
  { manual = false } = {}
) {
  const started = Date.now();
  const ps = state.pageStates[pageCfg.id];
  let tab = null;

  try {
    const found = await findMonitoredTab(pageCfg, config, state, {
      allowCreateWindow: manual,
    });
    tab = found.tab;
    const newlyCreated = found.newlyCreated;

    if (!tab || tab.id === undefined) {
      return {
        requestedUrl: pageCfg.url,
        finalUrl: pageCfg.url,
        httpStatus: null,
        title: "",
        bodyText: "",
        error: "No monitored tab open and autoOpenTab is disabled.",
        elapsedMs: Date.now() - started,
      };
    }

    ps.monitoredTabId = tab.id;
    const timeoutMs = pageCfg.navigationTimeoutSeconds * 1000;

    if (newlyCreated) {
      if (tab.status !== "complete") {
        await triggerAndWaitForTabLoad(
          tab.id,
          () => Promise.resolve(),
          timeoutMs,
          isAborted
        );
      }
    } else {
      tabStatusMap.delete(tab.id);
      tabErrorMap.delete(tab.id);
      tabActiveRequests.delete(tab.id);
      await triggerAndWaitForTabLoad(
        tab.id,
        () =>
          tab.url && urlsMatchTarget(pageCfg.url, tab.url)
            ? chrome.tabs.reload(tab.id)
            : chrome.tabs.update(tab.id, { url: pageCfg.url }),
        timeoutMs,
        isAborted
      );
    }

    if (isAborted()) {
      return {
        requestedUrl: pageCfg.url,
        finalUrl: tab.url || pageCfg.url,
        httpStatus: null,
        title: "",
        bodyText: "",
        error: "Stopped",
        elapsedMs: Date.now() - started,
      };
    }

    const settleMs = Math.max(0, pageCfg.settleDelaySeconds * 1000);
    if (settleMs > 0) {
      await sleep(settleMs, isAborted);
    }
    if (isAborted()) {
      return {
        requestedUrl: pageCfg.url,
        finalUrl: tab.url || pageCfg.url,
        httpStatus: null,
        title: "",
        bodyText: "",
        error: "Stopped",
        elapsedMs: Date.now() - started,
      };
    }

    const netError = tabErrorMap.get(tab.id) || null;
    const httpStatus = tabStatusMap.get(tab.id) ?? null;

    if (netError) {
      return {
        requestedUrl: pageCfg.url,
        finalUrl: pageCfg.url,
        httpStatus: null,
        title: "",
        bodyText: "",
        error: netError,
        elapsedMs: Date.now() - started,
      };
    }

    return await captureSettledSnapshot(
      tab.id,
      pageCfg,
      httpStatus,
      started,
      tab.url,
      isAborted
    );
  } catch (err) {
    return {
      requestedUrl: pageCfg.url,
      finalUrl: tab?.url || pageCfg.url,
      httpStatus:
        tab?.id !== undefined ? (tabStatusMap.get(tab.id) ?? null) : null,
      title: "",
      bodyText: "",
      error: err?.message || String(err),
      elapsedMs: Date.now() - started,
    };
  }
}

async function dispatchIfAllowed(ps, config, payload, causeDetails, nowMs) {
  const causeKey = buildAlertCauseKey(payload.eventType, causeDetails);
  const policy = evaluateAlertPolicy(
    ps,
    causeKey,
    config.polling,
    nowMs,
    payload.eventType
  );
  if (!policy.shouldAlert) {
    return {
      alerted: false,
      cooldownRemainingSec: policy.cooldownRemainingSec,
      alertSuppressedReason: policy.suppressedReason,
    };
  }
  await dispatchAlerts(payload, config.notifications);
  ps.lastAlertedAt = nowMs;
  ps.lastAlertedEvent = payload.eventType;
  ps.lastAlertedKey = causeKey;
  return {
    alerted: true,
    cooldownRemainingSec: 0,
    alertSuppressedReason: null,
  };
}

async function checkSinglePage(
  pageCfg,
  config,
  state,
  { manual = false, isAborted = () => false } = {}
) {
  if (isAborted()) return null;
  if (!state.pageStates[pageCfg.id]) {
    state.pageStates[pageCfg.id] = structuredClone(DEFAULT_PAGE_STATE);
  }
  const ps = state.pageStates[pageCfg.id];
  const prevState = ps.lastState;
  const wasPaused = Boolean(!manual && ps.paused);

  let snapshot = await fetchSnapshot(pageCfg, config, state, isAborted, {
    manual,
  });
  if (isAborted()) return null;
  let result = classifySnapshot(snapshot, pageCfg);

  if (
    result.state === PageState.TASKS_AVAILABLE &&
    prevState !== PageState.TASKS_AVAILABLE &&
    pageCfg.confirmOnChange &&
    pageCfg.confirmDelaySeconds > 0
  ) {
    await sleep(pageCfg.confirmDelaySeconds * 1000, isAborted);
    if (isAborted()) return null;
    if (ps.monitoredTabId !== null && ps.monitoredTabId !== undefined) {
      try {
        snapshot = await captureSettledSnapshot(
          ps.monitoredTabId,
          pageCfg,
          snapshot.httpStatus,
          Date.now() - snapshot.elapsedMs,
          snapshot.finalUrl,
          isAborted
        );
      } catch {
        snapshot = await fetchSnapshot(pageCfg, config, state, isAborted, {
          manual,
        });
      }
    } else {
      snapshot = await fetchSnapshot(pageCfg, config, state, isAborted, {
        manual,
      });
    }
    if (isAborted()) return null;
    result = classifySnapshot(snapshot, pageCfg);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  ps.lastCheckedAt = nowIso;
  if (prevState !== result.state) {
    ps.lastChangedAt = nowIso;
  }
  ps.lastState = result.state;
  ps.lastReason = result.reason;
  ps.lastHttpStatus = snapshot.httpStatus;
  ps.lastFinalUrl = snapshot.finalUrl;
  ps.lastExcerpt = result.excerpt;

  const label = pageCfg.name || pageCfg.url;
  const phrases = pageCfg.watchedPhrases || [];
  let alerted = false;
  let cooldownRemainingSec = 0;
  let alertSuppressedReason = null;

  if (
    result.state === PageState.TRANSIENT_ERROR ||
    result.state === PageState.RATE_LIMITED
  ) {
    if (wasPaused) {
      ps.paused = true;
      ps.pausedRetryCount = (ps.pausedRetryCount || 0) + 1;
    } else {
      ps.consecutiveErrors += 1;
    }
  } else if (result.state === PageState.LOADING) {
    if (wasPaused) {
      ps.paused = true;
      ps.pausedRetryCount = (ps.pausedRetryCount || 0) + 1;
    } else {
      ps.consecutiveErrors = 0;
    }
  } else if (result.state === PageState.CAUGHT_UP) {
    ps.consecutiveErrors = 0;
    ps.paused = false;
    ps.pausedReason = null;
    ps.pausedRetryCount = 0;
    if (wasPaused && config.polling.notifyOnRecovery) {
      await dispatchAlerts(
        {
          eventType: "recovered",
          pageId: pageCfg.id,
          pageName: label,
          title: `[${label}] Recovered — Monitoring Resumed`,
          message: "Page returned to normal state; regular monitoring resumed.",
          url: pageCfg.url,
          state: result.state,
          timestamp: nowIso,
          reason: result.reason,
        },
        config.notifications
      );
      ps.lastAlertedAt = nowMs;
      ps.lastAlertedEvent = "recovered";
      ps.lastAlertedKey = buildAlertCauseKey("recovered");
      alerted = true;
    } else {
      ps.lastAlertedEvent = null;
      ps.lastAlertedKey = null;
    }
  } else if (result.state === PageState.TASKS_AVAILABLE) {
    ps.consecutiveErrors = 0;
    ps.paused = false;
    ps.pausedReason = null;
    ps.pausedRetryCount = 0;
    const isReversed = pageCfg.triggerMode === "when_present";
    const matched = result.matchedPhrase || phrases[0] || "";
    const outcome = await dispatchIfAllowed(
      ps,
      config,
      {
        eventType: "available",
        pageId: pageCfg.id,
        pageName: label,
        title: isReversed
          ? `[${label}] Watched Phrase Found!`
          : `[${label}] Watched Phrase Disappeared!`,
        message: isReversed
          ? `Matched "${matched}" on the page.`
          : phrases.length > 1
          ? `None of (${phrases.map((p) => `"${p}"`).join(", ")}) are shown.`
          : `"${phrases[0] || "Watched text"}" is no longer shown.`,
        url: pageCfg.url,
        state: result.state,
        timestamp: nowIso,
        reason: result.reason,
      },
      {
        triggerMode: pageCfg.triggerMode,
        matchedPhrase: matched,
        reason: result.reason,
      },
      nowMs
    );
    alerted = outcome.alerted;
    cooldownRemainingSec = outcome.cooldownRemainingSec;
    alertSuppressedReason = outcome.alertSuppressedReason;
    if (pageCfg.focusTabOnAvailable && ps.monitoredTabId) {
      try {
        await focusTabAndWindow(ps.monitoredTabId);
      } catch {
        // ignore
      }
    }
  }

  const gateSpecs = {
    [PageState.AUTH_REQUIRED]: {
      eventType: "auth_expired",
      title: `[${label}] Login Required — Paused`,
      message: "Sign in or accept terms in this tab, then click Start/Resume.",
      pauseFlag: "pauseOnAuthRequired",
    },
    [PageState.CHALLENGE_OR_BLOCKED]: {
      eventType: "challenge",
      title: `[${label}] Verification Required — Paused`,
      message: "Complete the browser check manually in this tab, then click Resume.",
      pauseFlag: "pauseOnChallenge",
    },
  };

  const gate = gateSpecs[result.state];
  if (gate) {
    ps.consecutiveErrors = 0;
    if (!wasPaused) {
      const outcome = await dispatchIfAllowed(
        ps,
        config,
        {
          eventType: gate.eventType,
          pageId: pageCfg.id,
          pageName: label,
          title: gate.title,
          message: gate.message,
          url: pageCfg.url,
          state: result.state,
          timestamp: nowIso,
          reason: result.reason,
        },
        { reason: result.reason },
        nowMs
      );
      alerted = outcome.alerted;
      cooldownRemainingSec = outcome.cooldownRemainingSec;
      alertSuppressedReason = outcome.alertSuppressedReason;
    }
    if (config.polling[gate.pauseFlag]) {
      ps.paused = true;
      ps.pausedReason = result.reason;
      ps.pausedRetryCount = wasPaused ? (ps.pausedRetryCount || 0) + 1 : 1;
    }
  } else if (
    !wasPaused &&
    (result.state === PageState.TRANSIENT_ERROR ||
      result.state === PageState.RATE_LIMITED) &&
    ps.consecutiveErrors >= config.polling.errorAlertThreshold
  ) {
    const outcome = await dispatchIfAllowed(
      ps,
      config,
      {
        eventType: "error",
        pageId: pageCfg.id,
        pageName: label,
        title: `[${label}] Repeated Errors`,
        message: `${ps.consecutiveErrors} consecutive errors: ${result.reason}`,
        url: pageCfg.url,
        state: result.state,
        timestamp: nowIso,
        reason: result.reason,
      },
      { reason: result.reason },
      nowMs
    );
    alerted = outcome.alerted;
    cooldownRemainingSec = outcome.cooldownRemainingSec;
    alertSuppressedReason = outcome.alertSuppressedReason;
  }

  if (state.running && pageCfg.enabled) {
    if (ps.paused) {
      if (config.polling.autoRetryPaused) {
        const retrySec = computePausedRetryDelaySeconds(
          ps.pausedRetryCount,
          config.polling
        );
        ps.nextCheckAt = Date.now() + retrySec * 1000;
      } else {
        ps.nextCheckAt = null;
      }
    } else {
      const delaySec = computeNextDelaySeconds(
        result.state,
        ps.consecutiveErrors,
        config.polling,
        Math.random,
        pageCfg.intervalSeconds
      );
      ps.nextCheckAt = Date.now() + delaySec * 1000;
    }
  } else {
    ps.nextCheckAt = null;
  }

  state.history.unshift({
    pageId: pageCfg.id,
    pageName: label,
    timestamp: nowIso,
    state: result.state,
    triggerMode: pageCfg.triggerMode,
    httpStatus: snapshot.httpStatus,
    elapsedMs: snapshot.elapsedMs,
    alerted,
    cooldownRemainingSec,
    alertSuppressedReason,
    reason: result.reason,
  });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(0, MAX_HISTORY);
  }

  return { pageId: pageCfg.id, result, snapshot, alerted };
}

async function clearAllAlarms() {
  if (typeof chrome.alarms.clearAll === "function") {
    await chrome.alarms.clearAll();
  } else {
    await chrome.alarms.clear(POLL_ALARM);
  }
}

async function scheduleNextAlarm(config, state) {
  await clearAllAlarms();
  if (!state.running) return;

  const activeTimes = [];
  for (const page of config.pages) {
    if (!page.enabled) continue;
    const ps = state.pageStates[page.id];
    if (!ps) continue;
    if (ps.paused) {
      if (!config.polling.autoRetryPaused) {
        ps.nextCheckAt = null;
        continue;
      }
      if (!ps.nextCheckAt) {
        const retrySec = computePausedRetryDelaySeconds(
          ps.pausedRetryCount || 1,
          config.polling
        );
        ps.nextCheckAt = Date.now() + retrySec * 1000;
      }
      activeTimes.push(ps.nextCheckAt);
      continue;
    }
    if (!ps.nextCheckAt) {
      const delaySec = computeNextDelaySeconds(
        ps.lastState || PageState.CAUGHT_UP,
        ps.consecutiveErrors || 0,
        config.polling,
        Math.random,
        page.intervalSeconds
      );
      ps.nextCheckAt = Date.now() + delaySec * 1000;
    }
    activeTimes.push(ps.nextCheckAt);
  }

  if (activeTimes.length === 0) {
    const anyEnabledPaused = config.pages.some(
      (p) => p.enabled && state.pageStates[p.id]?.paused
    );
    if (anyEnabledPaused || !config.pages.some((p) => p.enabled)) {
      state.running = false;
    }
    return;
  }

  const earliest = Math.min(...activeTimes);
  await chrome.alarms.create(POLL_ALARM, { when: Math.max(Date.now() + 1000, earliest) });
}

async function performChecks({ manual = false, forceAll = false, targetPageId = null } = {}) {
  if (checkInFlight) {
    return { skipped: true, reason: "Check already in progress" };
  }
  const myGen = runGeneration;
  const isAborted = () => myGen !== runGeneration;
  checkInFlight = true;
  try {
    const { config, state } = await loadStorage();

    if (!manual && !state.running) {
      await clearAllAlarms();
      return { skipped: true, reason: "Monitor stopped" };
    }

    if (!manual && state.running && !isWithinActiveHours(config.polling.activeHours)) {
      const waitSec = Math.min(
        300,
        Math.max(30, secondsUntilActiveWindow(config.polling.activeHours))
      );
      const wakeAt = Date.now() + waitSec * 1000;
      for (const page of config.pages) {
        if (page.enabled && state.pageStates[page.id] && !state.pageStates[page.id].paused) {
          state.pageStates[page.id].nextCheckAt = wakeAt;
        }
      }
      await chrome.alarms.create(POLL_ALARM, { when: wakeAt });
      await saveState(config, state);
      return { skipped: true, reason: "Outside active hours" };
    }

    if (state.running) {
      // Pre-arm a safety alarm before navigating so slow loads cannot strand the loop if SW sleeps.
      await chrome.alarms.create(POLL_ALARM, { when: Date.now() + 90_000 });
    }

    const nowMs = Date.now();
    const outcomes = [];
    for (const page of config.pages) {
      if (isAborted()) break;
      if (targetPageId && page.id !== targetPageId) continue;
      if (!targetPageId && !page.enabled) continue;
      const ps = state.pageStates[page.id];
      if (!manual && ps?.paused && !config.polling.autoRetryPaused) continue;
      const isDue =
        manual ||
        forceAll ||
        (ps?.paused
          ? Boolean(ps.nextCheckAt && ps.nextCheckAt <= nowMs + 5000)
          : !ps?.nextCheckAt || ps.nextCheckAt <= nowMs + 5000);
      if (!isDue) continue;
      if (manual && ps) {
        ps.paused = false;
        ps.pausedReason = null;
        ps.pausedRetryCount = 0;
      }
      const outcome = await checkSinglePage(page, config, state, {
        manual,
        isAborted,
      });
      if (outcome) outcomes.push(outcome);
    }

    if (isAborted()) {
      await clearAllAlarms();
      return { aborted: true, outcomes };
    }

    // Re-read running flag so STOP_MONITOR during an in-flight check is never overwritten.
    const latest = await loadStorage();
    state.running = latest.state.running;
    if (!state.running) {
      for (const ps of Object.values(state.pageStates)) {
        ps.nextCheckAt = null;
      }
      await clearAllAlarms();
      await saveState(config, state);
      return { aborted: true, outcomes };
    }

    await scheduleNextAlarm(config, state);
    await saveState(config, state);
    return { outcomes };
  } finally {
    checkInFlight = false;
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) {
    void performChecks({ manual: false }).catch((err) => {
      console.error("Background alarm check failed:", err);
    });
  }
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  try {
    const { config, state } = await loadStorage();
    const parts = String(notificationId).split("::");
    const pageId = parts.length >= 2 ? parts[1] : null;
    const page = config.pages.find((p) => p.id === pageId) || config.pages[0];
    if (!page) return;
    const ps = state.pageStates[page.id];
    if (ps?.monitoredTabId) {
      try {
        await focusTabAndWindow(ps.monitoredTabId);
        return;
      } catch {
        // Tab closed; open fresh tab below
      }
    }
    const created = await openOrCreateTab(page.url, {
      active: true,
      allowCreateWindow: true,
    });
    if (ps && created?.id !== undefined) {
      ps.monitoredTabId = created.id;
      await saveState(config, state);
    }
  } catch (err) {
    console.error("Notification click handler failed:", err);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const { config, state } = await loadStorage();
  await chrome.storage.local.set({ config, state });
  if (state.running) {
    await scheduleNextAlarm(config, state);
    await saveState(config, state);
  } else {
    await updateBadge(config, state);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const { config, state } = await loadStorage();
  await updateBadge(config, state);
  if (state.running) {
    await scheduleNextAlarm(config, state);
    await saveState(config, state);
  }
});

function applyPageEnabledState(state, page, enabled, nowMs = Date.now()) {
  page.enabled = Boolean(enabled);
  const ps = state.pageStates[page.id];
  if (!ps) return;
  ps.paused = false;
  ps.pausedReason = null;
  ps.pausedRetryCount = 0;
  ps.nextCheckAt = page.enabled && state.running ? nowMs + 1500 : null;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "GET_STATUS": {
        const data = await loadStorage();
        let alarm = await chrome.alarms.get?.(POLL_ALARM);
        if (data.state.running && !checkInFlight && !alarm) {
          await scheduleNextAlarm(data.config, data.state);
          await saveState(data.config, data.state);
          alarm = await chrome.alarms.get?.(POLL_ALARM);
        }
        return {
          ok: true,
          ...data,
          checkInFlight,
          alarmScheduledAt: alarm?.scheduledTime ?? null,
        };
      }
      case "START_MONITOR": {
        abortActiveRun();
        const { config, state } = await loadStorage();
        const err = validateConfig(config);
        if (err) return { ok: false, error: err };
        if (!config.pages.some((p) => p.enabled)) {
          return { ok: false, error: "Enable at least one page before starting." };
        }
        state.running = true;
        for (const page of config.pages) {
          if (page.enabled && state.pageStates[page.id]) {
            state.pageStates[page.id].paused = false;
            state.pageStates[page.id].pausedReason = null;
            state.pageStates[page.id].pausedRetryCount = 0;
          }
        }
        await scheduleNextAlarm(config, state);
        await saveState(config, state);
        void performChecks({ manual: true, forceAll: true }).catch((err) => {
          console.error("Start monitor check failed:", err);
        });
        return { ok: true, started: true, config, state, checkInFlight };
      }
      case "STOP_MONITOR": {
        abortActiveRun();
        const { config, state } = await loadStorage();
        state.running = false;
        for (const ps of Object.values(state.pageStates)) {
          ps.paused = false;
          ps.pausedReason = null;
          ps.pausedRetryCount = 0;
          ps.nextCheckAt = null;
        }
        await clearAllAlarms();
        await saveState(config, state);
        return { ok: true, config, state, checkInFlight: false };
      }
      case "CHECK_NOW": {
        const outcome = await performChecks({
          manual: true,
          forceAll: true,
          targetPageId: message.pageId || null,
        });
        const { config, state } = await loadStorage();
        return { ok: true, outcome, config, state, checkInFlight };
      }
      case "OPEN_TAB": {
        const { config, state } = await loadStorage();
        const page =
          config.pages.find((p) => p.id === message.pageId) || config.pages[0];
        if (!page) return { ok: false, error: "Page not found" };
        const ps = state.pageStates[page.id];
        const { tab } = await findMonitoredTab(page, config, state, {
          allowCreateWindow: true,
        });
        if (tab?.id !== undefined) {
          ps.monitoredTabId = tab.id;
          await focusTabAndWindow(tab.id);
        } else {
          const created = await openOrCreateTab(page.url, {
            active: true,
            allowCreateWindow: true,
          });
          ps.monitoredTabId = created?.id ?? null;
        }
        await saveState(config, state);
        return { ok: true };
      }
      case "TOGGLE_PAGE": {
        const { config, state } = await loadStorage();
        const page = config.pages.find((p) => p.id === message.pageId);
        if (!page) return { ok: false, error: "Page not found" };
        applyPageEnabledState(state, page, Boolean(message.enabled));
        await chrome.storage.local.set({ config });
        await scheduleNextAlarm(config, state);
        await saveState(config, state);
        return { ok: true, config, state };
      }
      case "TOGGLE_ALL_PAGES": {
        const { config, state } = await loadStorage();
        const enabled = Boolean(message.enabled);
        const nowMs = Date.now();
        for (const page of config.pages) {
          applyPageEnabledState(state, page, enabled, nowMs);
        }
        await chrome.storage.local.set({ config });
        await scheduleNextAlarm(config, state);
        await saveState(config, state);
        return { ok: true, config, state };
      }
      case "SET_TRIGGER_MODE": {
        const { config, state } = await loadStorage();
        const page =
          config.pages.find((p) => p.id === message.pageId) || config.pages[0];
        if (!page) return { ok: false, error: "Page not found" };
        page.triggerMode =
          message.triggerMode === "when_present" ? "when_present" : "when_absent";
        await chrome.storage.local.set({ config });
        const ps = state.pageStates[page.id];
        if (ps) {
          ps.lastState = null;
          ps.lastReason = null;
          ps.lastAlertedEvent = null;
          ps.lastAlertedKey = null;
        }
        await saveState(config, state);
        return { ok: true, config, state };
      }
      case "TEST_NOTIFY": {
        const { config } = await loadStorage();
        const first = config.pages[0];
        const outcomes = await dispatchAlerts(
          {
            eventType: "test",
            pageId: first?.id || "test",
            pageName: first?.name || "Test",
            title: "Test Alert — Universal Page Monitor",
            message: "Desktop, sound, and enabled webhook notifications are active.",
            url: first?.url || "https://example.com",
            state: "test",
            timestamp: new Date().toISOString(),
            reason: "Manual test alert",
          },
          config.notifications
        );
        return { ok: true, outcomes };
      }
      case "SAVE_CONFIG": {
        const { config: prevCfg, state: prevRawState } = await loadStorage();
        const merged = mergeConfig(message.config);
        const err = validateConfig(merged);
        if (err) return { ok: false, error: err };
        await chrome.storage.local.set({ config: merged });

        const prevById = new Map(prevCfg.pages.map((p) => [p.id, p]));
        const nextState = migrateState(prevRawState, merged);
        for (const page of merged.pages) {
          const old = prevById.get(page.id);
          const ps = nextState.pageStates[page.id];
          if (!old || !ps) continue;
          const ruleChanged =
            old.url !== page.url ||
            old.triggerMode !== page.triggerMode ||
            JSON.stringify(old.watchedPhrases) !== JSON.stringify(page.watchedPhrases);
          if (ruleChanged) {
            ps.lastState = null;
            ps.lastReason = null;
            ps.lastAlertedEvent = null;
            ps.lastAlertedKey = null;
            ps.paused = false;
            ps.pausedReason = null;
            ps.pausedRetryCount = 0;
          }
          if (ps.paused && !merged.polling.autoRetryPaused) {
            ps.nextCheckAt = null;
          }
          if (!old.enabled && page.enabled) {
            applyPageEnabledState(nextState, page, true);
          } else if (!page.enabled) {
            ps.nextCheckAt = null;
          }
        }
        await scheduleNextAlarm(merged, nextState);
        await saveState(merged, nextState);
        return { ok: true, config: merged, state: nextState };
      }
      case "RESET_CONFIG": {
        abortActiveRun();
        const defaults = structuredClone(DEFAULT_CONFIG);
        const nextState = migrateState({}, defaults);
        await clearAllAlarms();
        await chrome.storage.local.set({ config: defaults });
        await saveState(defaults, nextState);
        return { ok: true, config: defaults, state: nextState };
      }
      case "CLEAR_HISTORY": {
        const { config, state } = await loadStorage();
        state.history = [];
        await saveState(config, state);
        return { ok: true, state };
      }
      default:
        return { ok: false, error: "Unknown message type" };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
