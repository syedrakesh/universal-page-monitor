export function buildWebhookRequests(event, webhooksCfg) {
  const requests = [];
  if (!webhooksCfg) return requests;

  if (webhooksCfg.discord?.enabled && webhooksCfg.discord.webhookUrl) {
    const colorMap = {
      available: 0x22c55e,
      recovered: 0x0ea5e9,
      auth_expired: 0xf59e0b,
      challenge: 0xef4444,
      error: 0xef4444,
      test: 0x3b82f6,
    };
    requests.push({
      channel: "discord",
      url: webhooksCfg.discord.webhookUrl,
      body: {
        content: `**${event.title}** — ${event.message}`,
        embeds: [
          {
            title: event.title,
            description: `${event.message}\n\n[Open Task Page](${event.url})`,
            color: colorMap[event.eventType] ?? 0x64748b,
            footer: { text: `State: ${event.state} • ${event.timestamp}` },
          },
        ],
      },
    });
  }

  if (webhooksCfg.slack?.enabled && webhooksCfg.slack.webhookUrl) {
    requests.push({
      channel: "slack",
      url: webhooksCfg.slack.webhookUrl,
      body: {
        text: `*${event.title}*\n${event.message}\n<${event.url}|Open Page> (\`${event.state}\` @ ${event.timestamp})`,
      },
    });
  }

  if (
    webhooksCfg.telegram?.enabled &&
    webhooksCfg.telegram.botToken &&
    webhooksCfg.telegram.chatId
  ) {
    requests.push({
      channel: "telegram",
      url: `https://api.telegram.org/bot${webhooksCfg.telegram.botToken}/sendMessage`,
      body: {
        chat_id: webhooksCfg.telegram.chatId,
        text: `${event.title}\n${event.message}\n${event.url}\n(${event.state} @ ${event.timestamp})`,
        disable_web_page_preview: false,
      },
    });
  }

  if (webhooksCfg.generic?.enabled && webhooksCfg.generic.url) {
    requests.push({
      channel: "generic",
      url: webhooksCfg.generic.url,
      body: {
        event: event.eventType,
        pageId: event.pageId ?? null,
        pageName: event.pageName ?? null,
        title: event.title,
        message: event.message,
        reason: event.reason,
        state: event.state,
        url: event.url,
        timestamp: event.timestamp,
      },
    });
  }

  return requests;
}
