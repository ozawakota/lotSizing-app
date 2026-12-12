// Discord の Webhook へ送るアラート通知の中身（純関数。Alert Worker とテストで共有）。
// Webhook の URL は秘密情報なのでコードには書かない。Alert Worker の secret（DISCORD_WEBHOOK_URL）から読む。

export interface DiscordAlert {
  pair: string; // alerts.pair（価格アラート=ペア名 / RR好機="RR:XAU/USD" / 不調="system" / テスト送信="test"）
  title: string;
  body: string;
  ts: number; // 発生時刻（epoch ms）
}

// 種類ごとの色（埋め込みの左の線）
const COLOR = {
  price: 0xf59e0b, // 相場の急変（アンバー）
  rr: 0x2563eb, // RR好機（青）
  system: 0xdc2626, // 通知システムの不調（赤）
  test: 0x6b7280, // テスト送信（グレー）
} as const;

export const alertKind = (pair: string): keyof typeof COLOR =>
  pair === 'system' ? 'system' : pair === 'test' ? 'test' : pair.startsWith('RR:') ? 'rr' : 'price';

const KIND_LABEL = { price: '相場の急変', rr: 'RR好機', system: 'システム', test: 'テスト送信' } as const;

/** Discord の Webhook の URL か（https の discord.com / discordapp.com の /api/webhooks/ だけ通す） */
export const isDiscordWebhookUrl = (url: string | undefined | null): url is string => {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      ['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'].includes(u.hostname) &&
      u.pathname.startsWith('/api/webhooks/')
    );
  } catch {
    return false;
  }
};

/** Webhook に POST する JSON（埋め込み1件。題・本文・種類・時刻） */
export const discordPayload = (a: DiscordAlert, appUrl?: string) => {
  const kind = alertKind(a.pair);
  return {
    username: 'LotSizing アラート',
    embeds: [
      {
        title: a.title.slice(0, 256),
        description: a.body.slice(0, 4000),
        color: COLOR[kind],
        ...(appUrl ? { url: appUrl } : {}),
        footer: { text: KIND_LABEL[kind] },
        timestamp: new Date(a.ts).toISOString(),
      },
    ],
    allowed_mentions: { parse: [] as string[] }, // 本文の @everyone などで通知が飛ばないように
  };
};
