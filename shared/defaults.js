export const DEFAULT_PAGE_FIELDS = {
  id: "page-1",
  name: "Watched Page",
  enabled: true,
  url: "https://example.com/status",
  watchedPhrases: ["You're all caught up"],
  triggerMode: "when_absent", // "when_absent" | "when_present"
  caseSensitive: false,
  strictUrlMatch: true,
  detectAuthText: false,
  intervalSeconds: 60,
  authUrlPatterns: ["/sign-in", "/login", "clerk.", "accounts.dev", "/terms"],
  authTextPatterns: [
    "sign in",
    "log in",
    "continue with",
  ],
  sessionGateTextPatterns: [
    "session expired",
    "please accept the terms",
  ],
  challengeTextPatterns: [
    "verify you are human",
    "just a moment",
    "checking your browser",
    "enable javascript and cookies",
  ],
  loadingTextPatterns: [
    "loading...",
    "loading tasks",
    "loading samples",
    "please wait",
  ],
  minRenderedChars: 20,
  confirmOnChange: true,
  confirmDelaySeconds: 4,
  settleDelaySeconds: 2.5,
  navigationTimeoutSeconds: 30,
  reuseExistingTab: true,
  autoOpenTab: true,
  focusTabOnAvailable: false,
};

export const DEFAULT_CONFIG = {
  pages: [structuredClone(DEFAULT_PAGE_FIELDS)],
  polling: {
    intervalSeconds: 60,
    minIntervalSeconds: 30,
    allowAggressivePolling: false,
    jitterRatio: 0.25,
    backoffMultiplier: 2.0,
    maxBackoffSeconds: 900,
    activeHours: {
      enabled: false,
      start: "08:00",
      end: "23:00",
    },
    pauseOnAuthRequired: true,
    pauseOnChallenge: true,
    autoRetryPaused: true,
    pausedRetryMinutes: 15,
    pausedRetryMaxMinutes: 60,
    pausedRetryBackoff: false,
    notifyOnRecovery: false,
    alertRepeatMode: "once", // "once" | "cooldown" | "every_check"
    alertCooldownSeconds: 1800,
    errorAlertThreshold: 3,
  },
  notifications: {
    desktopEnabled: true,
    notifyOnAvailable: true,
    notifyOnAuthExpired: true,
    notifyOnError: true,
    soundEnabled: true,
    soundRepeat: 2,
    soundVolume: 0.7,
    webhooks: {
      discord: { enabled: false, webhookUrl: "" },
      slack: { enabled: false, webhookUrl: "" },
      telegram: { enabled: false, botToken: "", chatId: "" },
      generic: { enabled: false, url: "" },
    },
  },
};

export const DEFAULT_PAGE_STATE = {
  paused: false,
  pausedReason: null,
  pausedRetryCount: 0,
  lastState: null,
  lastReason: null,
  lastHttpStatus: null,
  lastFinalUrl: null,
  lastExcerpt: "",
  lastCheckedAt: null,
  lastChangedAt: null,
  nextCheckAt: null,
  lastAlertedAt: null,
  lastAlertedEvent: null,
  lastAlertedKey: null,
  consecutiveErrors: 0,
  monitoredTabId: null,
};

export const DEFAULT_STATE = {
  running: false,
  pageStates: {},
  history: [],
};

export function createPageConfig(partial = {}, fallbackIndex = 1) {
  const base = structuredClone(DEFAULT_PAGE_FIELDS);
  if (partial && typeof partial === "object") {
    const normalized = { ...partial };
    if (
      !Array.isArray(normalized.watchedPhrases) &&
      Array.isArray(normalized.caughtUpPhrases)
    ) {
      normalized.watchedPhrases = normalized.caughtUpPhrases;
    }
    delete normalized.caughtUpPhrases;
    Object.assign(base, normalized);
  }
  if (!base.id) {
    base.id = `page-${fallbackIndex}`;
  }
  if (!base.name || !String(base.name).trim()) {
    base.name = derivePageName(base.url, fallbackIndex);
  }
  return base;
}

export function derivePageName(rawUrl, fallbackIndex = 1) {
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split("/").filter(Boolean);
    return parts.at(-1) || parsed.host || `Page ${fallbackIndex}`;
  } catch {
    return `Page ${fallbackIndex}`;
  }
}

export function mergeConfig(partial) {
  const base = structuredClone(DEFAULT_CONFIG);
  if (!partial || typeof partial !== "object") {
    return base;
  }

  if (Array.isArray(partial.pages) && partial.pages.length > 0) {
    base.pages = partial.pages.map((p, idx) => createPageConfig(p, idx + 1));
  } else if (partial.target && typeof partial.target === "object") {
    // Migrate legacy single-target configuration cleanly.
    base.pages = [
      createPageConfig(
        {
          id: "page-1",
          name: derivePageName(partial.target.url, 1),
          intervalSeconds:
            partial.polling?.intervalSeconds ?? DEFAULT_PAGE_FIELDS.intervalSeconds,
          ...partial.target,
        },
        1
      ),
    ];
  }

  if (partial.polling) {
    Object.assign(base.polling, partial.polling);
    if (
      partial.polling.alertRepeatMode === undefined &&
      Number(partial.polling.alertCooldownSeconds) > 0
    ) {
      // Preserve cooldown behavior for older imported configs with explicit positive cooldowns.
      base.polling.alertRepeatMode = "cooldown";
    }
    if (partial.polling.activeHours) {
      base.polling.activeHours = {
        ...base.polling.activeHours,
        ...partial.polling.activeHours,
      };
    }
  }

  if (partial.notifications) {
    Object.assign(base.notifications, partial.notifications);
    if (partial.notifications.webhooks) {
      for (const key of ["discord", "slack", "telegram", "generic"]) {
        if (partial.notifications.webhooks[key]) {
          base.notifications.webhooks[key] = {
            ...base.notifications.webhooks[key],
            ...partial.notifications.webhooks[key],
          };
        }
      }
    }
  }

  return base;
}

export function migrateState(rawState, config) {
  const state = {
    ...structuredClone(DEFAULT_STATE),
    pageStates: {},
    history: Array.isArray(rawState?.history) ? [...rawState.history] : [],
    running: Boolean(rawState?.running),
  };

  const validIds = new Set(config.pages.map((p) => p.id));
  if (rawState?.pageStates && typeof rawState.pageStates === "object") {
    for (const [pageId, ps] of Object.entries(rawState.pageStates)) {
      if (validIds.has(pageId)) {
        state.pageStates[pageId] = { ...structuredClone(DEFAULT_PAGE_STATE), ...ps };
      }
    }
  } else if (rawState && rawState.lastState !== undefined && config.pages.length > 0) {
    // Migrate legacy single-page state fields to page-1.
    const firstId = config.pages[0].id;
    state.pageStates[firstId] = {
      ...structuredClone(DEFAULT_PAGE_STATE),
      paused: Boolean(rawState.pausedReason),
      pausedReason: rawState.pausedReason ?? null,
      lastState: rawState.lastState ?? null,
      lastReason: rawState.lastReason ?? null,
      lastHttpStatus: rawState.lastHttpStatus ?? null,
      lastFinalUrl: rawState.lastFinalUrl ?? null,
      lastExcerpt: rawState.lastExcerpt ?? "",
      lastCheckedAt: rawState.lastCheckedAt ?? null,
      lastChangedAt: rawState.lastChangedAt ?? null,
      nextCheckAt: rawState.nextCheckAt ?? null,
      lastAlertedAt: rawState.lastAlertedAt ?? null,
      lastAlertedEvent: rawState.lastAlertedEvent ?? null,
      lastAlertedKey: rawState.lastAlertedKey ?? null,
      consecutiveErrors: rawState.consecutiveErrors ?? 0,
      monitoredTabId: rawState.monitoredTabId ?? null,
    };
  }

  for (const page of config.pages) {
    if (!state.pageStates[page.id]) {
      state.pageStates[page.id] = structuredClone(DEFAULT_PAGE_STATE);
    }
  }
  return state;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validateConfig(cfg) {
  if (!Array.isArray(cfg.pages) || cfg.pages.length === 0) {
    return "At least one monitored page must be configured.";
  }

  const seenIds = new Set();
  for (let i = 0; i < cfg.pages.length; i += 1) {
    const page = cfg.pages[i];
    const label = page.name || `Page ${i + 1}`;
    if (!page.id || seenIds.has(page.id)) {
      return `Duplicate or missing page ID for '${label}'.`;
    }
    seenIds.add(page.id);
    if (!page.url || !/^https?:\/\//i.test(page.url)) {
      return `[${label}] Target URL must start with http:// or https://`;
    }
    if (!Array.isArray(page.watchedPhrases) || page.watchedPhrases.length === 0) {
      return `[${label}] At least one watched phrase is required.`;
    }
    if (!["when_absent", "when_present"].includes(page.triggerMode)) {
      return `[${label}] Trigger mode must be 'when_absent' or 'when_present'.`;
    }
    const pageInterval = page.intervalSeconds ?? cfg.polling.intervalSeconds;
    if (!(pageInterval > 0)) {
      return `[${label}] Check interval must be > 0 seconds.`;
    }
    if (!cfg.polling.allowAggressivePolling && pageInterval < cfg.polling.minIntervalSeconds) {
      return `[${label}] Check interval (${pageInterval}s) is below the ${cfg.polling.minIntervalSeconds}s guardrail. Increase interval or enable aggressive polling.`;
    }
    if (cfg.polling.maxBackoffSeconds < pageInterval) {
      return `[${label}] Max backoff (${cfg.polling.maxBackoffSeconds}s) must be >= page interval (${pageInterval}s).`;
    }
  }

  if (cfg.polling.intervalSeconds <= 0) {
    return "Default check interval must be > 0 seconds.";
  }
  if (!cfg.polling.allowAggressivePolling && cfg.polling.intervalSeconds < cfg.polling.minIntervalSeconds) {
    return `Default check interval (${cfg.polling.intervalSeconds}s) is below the ${cfg.polling.minIntervalSeconds}s guardrail.`;
  }
  if (cfg.polling.jitterRatio < 0 || cfg.polling.jitterRatio >= 1) {
    return "Jitter ratio must be between 0.0 and 0.99.";
  }
  if (cfg.polling.backoffMultiplier < 1) {
    return "Backoff multiplier must be >= 1.0.";
  }
  if (cfg.polling.maxBackoffSeconds < cfg.polling.intervalSeconds) {
    return "Max backoff must be >= default check interval.";
  }
  if (!["once", "cooldown", "every_check"].includes(cfg.polling.alertRepeatMode)) {
    return "Alert repeat mode must be 'once', 'cooldown', or 'every_check'.";
  }
  if (!(cfg.polling.alertCooldownSeconds >= 0)) {
    return "Alert cooldown must be >= 0 seconds.";
  }
  if (
    cfg.polling.alertRepeatMode === "cooldown" &&
    !(cfg.polling.alertCooldownSeconds > 0)
  ) {
    return "Repeat cooldown must be > 0 seconds when repeat-after-cooldown mode is selected.";
  }
  if (!(cfg.polling.pausedRetryMinutes >= 1)) {
    return "Paused retry interval must be >= 1 minute.";
  }
  if (!(cfg.polling.pausedRetryMaxMinutes >= cfg.polling.pausedRetryMinutes)) {
    return "Max paused retry interval must be >= paused retry interval.";
  }
  if (cfg.polling.activeHours.enabled) {
    if (!HHMM_RE.test(cfg.polling.activeHours.start) || !HHMM_RE.test(cfg.polling.activeHours.end)) {
      return "Active hours must use 24-hour HH:MM format.";
    }
  }

  const wh = cfg.notifications.webhooks;
  if (wh.discord.enabled && !wh.discord.webhookUrl) {
    return "Discord webhook is enabled without a webhook URL.";
  }
  if (wh.slack.enabled && !wh.slack.webhookUrl) {
    return "Slack webhook is enabled without a webhook URL.";
  }
  if (wh.telegram.enabled && (!wh.telegram.botToken || !wh.telegram.chatId)) {
    return "Telegram webhook requires both Bot Token and Chat ID.";
  }
  if (wh.generic.enabled && !wh.generic.url) {
    return "Generic webhook is enabled without a URL.";
  }
  return null;
}

export function serializeConfigForExport(config, { includeSecrets = false } = {}) {
  const normalized = mergeConfig(config);
  const copy = structuredClone(normalized);
  if (!includeSecrets && copy.notifications?.webhooks) {
    copy.notifications.webhooks = {
      discord: { enabled: false, webhookUrl: "" },
      slack: { enabled: false, webhookUrl: "" },
      telegram: { enabled: false, botToken: "", chatId: "" },
      generic: { enabled: false, url: "" },
    };
  }
  return JSON.stringify(
    {
      configVersion: 1,
      exportedAt: new Date().toISOString(),
      secretsRedacted: !includeSecrets,
      config: copy,
    },
    null,
    2
  );
}

export function parseImportedConfig(rawText, existingConfig = null) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, error: `Invalid JSON file: ${err?.message || err}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Configuration JSON must be an object." };
  }

  const candidate =
    parsed.config && typeof parsed.config === "object" ? parsed.config : parsed;
  if (
    !candidate.pages &&
    !candidate.target &&
    !candidate.polling &&
    !candidate.notifications
  ) {
    return {
      ok: false,
      error: "File does not look like a Universal Page Monitor configuration.",
    };
  }

  const merged = mergeConfig(candidate);
  if (
    parsed.secretsRedacted === true &&
    existingConfig?.notifications?.webhooks &&
    !candidate.notifications?.webhooks?.discord?.webhookUrl &&
    !candidate.notifications?.webhooks?.slack?.webhookUrl &&
    !candidate.notifications?.webhooks?.telegram?.botToken &&
    !candidate.notifications?.webhooks?.generic?.url
  ) {
    merged.notifications.webhooks = structuredClone(
      existingConfig.notifications.webhooks
    );
  }

  const validationError = validateConfig(merged);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  return { ok: true, config: merged };
}
