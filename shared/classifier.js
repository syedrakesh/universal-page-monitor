export const PageState = Object.freeze({
  CAUGHT_UP: "caught_up",
  TASKS_AVAILABLE: "tasks_available",
  AUTH_REQUIRED: "auth_required",
  CHALLENGE_OR_BLOCKED: "challenge_or_blocked",
  RATE_LIMITED: "rate_limited",
  LOADING: "loading",
  TRANSIENT_ERROR: "transient_error",
});

export function normalizeText(text) {
  if (!text) return "";
  return String(text)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function urlsMatchTarget(requestedUrl, finalUrl) {
  try {
    const req = new URL(requestedUrl);
    const fin = new URL(finalUrl);
    const normHost = (h) => h.toLowerCase().replace(/^www\./, "");
    if (normHost(req.host) !== normHost(fin.host)) {
      return false;
    }
    const reqPath = req.pathname.replace(/\/+$/, "");
    const finPath = fin.pathname.replace(/\/+$/, "");
    if (!reqPath) return true;
    return finPath === reqPath || finPath.startsWith(`${reqPath}/`);
  } catch {
    return false;
  }
}

function findFirstMatch(haystack, patterns, caseSensitive) {
  const target = caseSensitive ? haystack : haystack.toLowerCase();
  for (const pattern of patterns || []) {
    const needle = normalizeText(pattern);
    if (!needle) continue;
    const cmp = caseSensitive ? needle : needle.toLowerCase();
    if (target.includes(cmp)) {
      return pattern;
    }
  }
  return null;
}

export function classifySnapshot(snapshot, targetCfg) {
  if (snapshot.error) {
    return {
      state: PageState.TRANSIENT_ERROR,
      reason: `Navigation error: ${snapshot.error}`,
      matchedPhrase: null,
      excerpt: String(snapshot.error).slice(0, 240),
    };
  }

  const normBody = normalizeText(snapshot.bodyText);
  const normTitle = normalizeText(snapshot.title);
  const combined = `${normTitle} ${normBody}`.trim();
  const excerpt = normBody.slice(0, 240);
  const lowerUrl = String(snapshot.finalUrl || "").toLowerCase();

  if (snapshot.httpStatus === 429) {
    return {
      state: PageState.RATE_LIMITED,
      reason: "HTTP 429 Too Many Requests",
      matchedPhrase: null,
      excerpt,
    };
  }

  const challengeMatch = findFirstMatch(
    combined,
    targetCfg.challengeTextPatterns,
    false
  );
  if (challengeMatch || lowerUrl.includes("challenges.cloudflare.com")) {
    return {
      state: PageState.CHALLENGE_OR_BLOCKED,
      reason: "Human verification / anti-bot challenge detected",
      matchedPhrase: challengeMatch,
      excerpt,
    };
  }

  if (snapshot.httpStatus === 401) {
    return {
      state: PageState.AUTH_REQUIRED,
      reason: "HTTP 401 Unauthorized",
      matchedPhrase: null,
      excerpt,
    };
  }

  for (const urlPat of targetCfg.authUrlPatterns || []) {
    if (lowerUrl.includes(String(urlPat).toLowerCase())) {
      return {
        state: PageState.AUTH_REQUIRED,
        reason: `Redirected to auth/gate URL matching '${urlPat}'`,
        matchedPhrase: urlPat,
        excerpt,
      };
    }
  }

  if (snapshot.httpStatus === 403) {
    return {
      state: combined.toLowerCase().includes("cloudflare")
        ? PageState.CHALLENGE_OR_BLOCKED
        : PageState.AUTH_REQUIRED,
      reason: "HTTP 403 Forbidden",
      matchedPhrase: null,
      excerpt,
    };
  }

  if (snapshot.httpStatus !== null && snapshot.httpStatus !== undefined && snapshot.httpStatus >= 400) {
    return {
      state: PageState.TRANSIENT_ERROR,
      reason: `HTTP ${snapshot.httpStatus}`,
      matchedPhrase: null,
      excerpt,
    };
  }

  if (targetCfg.strictUrlMatch !== false && !urlsMatchTarget(snapshot.requestedUrl, snapshot.finalUrl)) {
    return {
      state: PageState.AUTH_REQUIRED,
      reason: `Redirected away from target URL to '${snapshot.finalUrl}'`,
      matchedPhrase: null,
      excerpt,
    };
  }

  const triggerMode =
    targetCfg.triggerMode === "when_present" ? "when_present" : "when_absent";
  const phrases = targetCfg.watchedPhrases ?? targetCfg.caughtUpPhrases ?? [];
  const phraseMatch = findFirstMatch(
    normBody,
    phrases,
    Boolean(targetCfg.caseSensitive)
  );

  if (triggerMode === "when_present") {
    if (phraseMatch) {
      return {
        state: PageState.TASKS_AVAILABLE,
        reason: `Matched watched phrase '${phraseMatch}'`,
        matchedPhrase: phraseMatch,
        excerpt,
      };
    }
  } else if (phraseMatch) {
    return {
      state: PageState.CAUGHT_UP,
      reason: `Matched caught-up phrase '${phraseMatch}'`,
      matchedPhrase: phraseMatch,
      excerpt,
    };
  }

  const gateMatch = findFirstMatch(
    combined,
    targetCfg.sessionGateTextPatterns ?? ["session expired", "please accept the terms"],
    false
  );
  if (gateMatch) {
    return {
      state: PageState.AUTH_REQUIRED,
      reason: `Page shows session/terms gate '${gateMatch}'`,
      matchedPhrase: gateMatch,
      excerpt,
    };
  }

  if (targetCfg.detectAuthText) {
    const authTextMatch = findFirstMatch(combined, targetCfg.authTextPatterns, false);
    if (authTextMatch) {
      return {
        state: PageState.AUTH_REQUIRED,
        reason: `Page shows authentication prompt '${authTextMatch}'`,
        matchedPhrase: authTextMatch,
        excerpt,
      };
    }
  }

  const loadingMatch = findFirstMatch(combined, targetCfg.loadingTextPatterns, false);
  if (normBody.length < (targetCfg.minRenderedChars ?? 20) || loadingMatch) {
    return {
      state: PageState.LOADING,
      reason: loadingMatch
        ? `Loading indicator detected: '${loadingMatch}'`
        : `Page appears still loading (${normBody.length} chars)`,
      matchedPhrase: loadingMatch,
      excerpt,
    };
  }

  if (triggerMode === "when_present") {
    return {
      state: PageState.CAUGHT_UP,
      reason: "Watched phrase not present yet",
      matchedPhrase: null,
      excerpt,
    };
  }

  return {
    state: PageState.TASKS_AVAILABLE,
    reason: "Authenticated page rendered without caught-up phrase",
    matchedPhrase: null,
    excerpt,
  };
}
