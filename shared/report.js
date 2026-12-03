function csvEscape(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildSummaryStats(config, state) {
  const history = Array.isArray(state?.history) ? state.history : [];
  const pages = Array.isArray(config?.pages) ? config.pages : [];

  const statsByPage = new Map();
  for (const page of pages) {
    const ps = state?.pageStates?.[page.id] || {};
    statsByPage.set(page.id, {
      pageId: page.id,
      pageName: page.name || page.url,
      url: page.url,
      enabled: Boolean(page.enabled),
      triggerMode: page.triggerMode || "when_absent",
      checks: 0,
      matches: 0,
      alerts: 0,
      errors: 0,
      totalElapsedMs: 0,
      avgElapsedMs: 0,
      lastState: ps.lastState || null,
      lastCheckedAt: ps.lastCheckedAt || null,
    });
  }

  let totalAlerts = 0;
  let totalErrors = 0;

  for (const item of history) {
    if (item.alerted) totalAlerts += 1;
    if (item.state === "transient_error" || item.state === "rate_limited") {
      totalErrors += 1;
    }

    const entry = statsByPage.get(item.pageId);
    if (!entry) continue;
    entry.checks += 1;
    if (item.state === "tasks_available") entry.matches += 1;
    if (item.alerted) entry.alerts += 1;
    if (item.state === "transient_error" || item.state === "rate_limited") {
      entry.errors += 1;
    }
    if (typeof item.elapsedMs === "number") {
      entry.totalElapsedMs += item.elapsedMs;
    }
  }

  const byPage = [...statsByPage.values()].map((entry) => ({
    ...entry,
    avgElapsedMs:
      entry.checks > 0 ? Math.round(entry.totalElapsedMs / entry.checks) : 0,
  }));

  return {
    generatedAt: new Date().toISOString(),
    running: Boolean(state?.running),
    pagesConfigured: pages.length,
    pagesEnabled: pages.filter((p) => p.enabled).length,
    totalRecordedChecks: history.length,
    totalAlerts,
    totalErrors,
    byPage,
  };
}

export function buildCsvReport(state) {
  const history = Array.isArray(state?.history) ? state.history : [];
  const headers = [
    "timestamp",
    "page_id",
    "page_name",
    "state",
    "trigger_mode",
    "http_status",
    "elapsed_ms",
    "alerted",
    "cooldown_remaining_sec",
    "reason",
  ];
  const rows = [headers.join(",")];
  for (const item of history) {
    rows.push(
      [
        item.timestamp ?? "",
        item.pageId ?? "",
        item.pageName ?? "",
        item.state ?? "",
        item.triggerMode ?? "",
        item.httpStatus ?? "",
        item.elapsedMs ?? "",
        Boolean(item.alerted),
        item.cooldownRemainingSec ?? 0,
        item.reason ?? "",
      ]
        .map(csvEscape)
        .join(",")
    );
  }
  return `${rows.join("\n")}\n`;
}

export function buildJsonReport(config, state) {
  const summary = buildSummaryStats(config, state);
  const safePages = (config?.pages || []).map((p) => ({
    id: p.id,
    name: p.name,
    url: p.url,
    enabled: p.enabled,
    watchedPhrases: p.watchedPhrases,
    triggerMode: p.triggerMode,
    intervalSeconds: p.intervalSeconds,
  }));

  return JSON.stringify(
    {
      reportVersion: 1,
      summary,
      polling: config?.polling || {},
      pages: safePages,
      history: Array.isArray(state?.history) ? state.history : [],
    },
    null,
    2
  );
}

export function buildMarkdownReport(config, state) {
  const summary = buildSummaryStats(config, state);
  const lines = [
    "# Universal Page Monitor — Check Report",
    "",
    `- **Generated:** ${summary.generatedAt}`,
    `- **Monitor status:** ${summary.running ? "Running" : "Stopped"}`,
    `- **Pages:** ${summary.pagesEnabled} enabled / ${summary.pagesConfigured} configured`,
    `- **Recorded checks:** ${summary.totalRecordedChecks}`,
    `- **Alerts triggered:** ${summary.totalAlerts}`,
    `- **Errors / rate limits:** ${summary.totalErrors}`,
    "",
    "## Per-Page Summary",
    "",
    "| Page | Enabled | Trigger Rule | Checks | Matches | Alerts | Errors | Avg Load | Last State |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const p of summary.byPage) {
    const safeName = String(p.pageName).replace(/\|/g, "\\|");
    lines.push(
      `| ${safeName} | ${p.enabled ? "Yes" : "No"} | ${p.triggerMode} | ${p.checks} | ${p.matches} | ${p.alerts} | ${p.errors} | ${p.avgElapsedMs}ms | ${p.lastState || "-"} |`
    );
  }

  const history = Array.isArray(state?.history) ? state.history : [];
  lines.push("", "## Recent Check Log", "");
  if (history.length === 0) {
    lines.push("_No checks recorded yet._");
  } else {
    lines.push(
      "| Timestamp | Page | State | HTTP | Elapsed | Alerted | Reason |",
      "| --- | --- | --- | ---: | ---: | --- | --- |"
    );
    for (const item of history) {
      const safePage = String(item.pageName || item.pageId || "").replace(/\|/g, "\\|");
      const safeReason = String(item.reason || "").replace(/\|/g, "\\|");
      lines.push(
        `| ${item.timestamp || "-"} | ${safePage} | ${item.state || "-"} | ${
          item.httpStatus ?? "-"
        } | ${item.elapsedMs ?? "-"}ms | ${item.alerted ? "Yes" : "No"} | ${safeReason} |`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function triggerFileDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
