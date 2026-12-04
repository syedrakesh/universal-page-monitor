import { PageState } from "./classifier.js";

export function computeNextDelaySeconds(
  state,
  consecutiveErrors,
  pollingCfg,
  randFn = Math.random,
  intervalOverride = null
) {
  const floor = pollingCfg.allowAggressivePolling
    ? 5
    : pollingCfg.minIntervalSeconds;
  const effectiveInterval =
    intervalOverride !== null && intervalOverride !== undefined
      ? intervalOverride
      : pollingCfg.intervalSeconds;

  if (state === PageState.LOADING) {
    return Math.min(effectiveInterval, Math.max(floor, 30));
  }

  let base = effectiveInterval;
  if (state === PageState.RATE_LIMITED || state === PageState.TRANSIENT_ERROR) {
    const exponent = Math.max(0, consecutiveErrors - 1);
    base = Math.min(
      pollingCfg.maxBackoffSeconds,
      effectiveInterval * Math.pow(pollingCfg.backoffMultiplier, exponent)
    );
  }

  let delay = base;
  if (pollingCfg.jitterRatio > 0) {
    const factor = 1 + (randFn() * 2 - 1) * pollingCfg.jitterRatio;
    delay = base * factor;
  }

  return Math.max(floor, Math.round(delay * 100) / 100);
}

function parseMinutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

export function isWithinActiveHours(activeHours, now = new Date()) {
  if (!activeHours || !activeHours.enabled) return true;
  const startMin = parseMinutes(activeHours.start);
  const endMin = parseMinutes(activeHours.end);
  if (startMin === endMin) return true;
  const currentMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

export function secondsUntilActiveWindow(activeHours, now = new Date()) {
  if (isWithinActiveHours(activeHours, now)) return 0;
  const startMin = parseMinutes(activeHours.start);
  const target = new Date(now);
  target.setHours(Math.floor(startMin / 60), startMin % 60, 0, 0);
  if (target <= now) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(0, Math.round((target.getTime() - now.getTime()) / 1000));
}

export function shouldAlertAvailable(state, prevState, cooldownSeconds, nowMs = Date.now()) {
  if (prevState !== PageState.TASKS_AVAILABLE) {
    return true;
  }
  if (state.lastAlertedEvent !== "available" || !state.lastAlertedAt) {
    return true;
  }
  return nowMs - state.lastAlertedAt >= cooldownSeconds * 1000;
}

export function computePausedRetryDelaySeconds(
  pausedRetryCount,
  pollingCfg,
  randFn = Math.random
) {
  const baseMin = Math.max(1, Number(pollingCfg.pausedRetryMinutes ?? 15));
  const maxMin = Math.max(baseMin, Number(pollingCfg.pausedRetryMaxMinutes ?? 60));
  let baseSec = baseMin * 60;
  if (pollingCfg.pausedRetryBackoff) {
    const exp = Math.max(0, Number(pausedRetryCount || 0) - 1);
    baseSec = Math.min(maxMin * 60, baseSec * Math.pow(2, exp));
  }
  const jitter = Math.min(0.15, Math.max(0, Number(pollingCfg.jitterRatio ?? 0)));
  const factor = jitter > 0 ? 1 + (randFn() * 2 - 1) * jitter : 1;
  return Math.max(60, Math.round(baseSec * factor));
}
