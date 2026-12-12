// Discord の Webhook へ送るアラート通知の中身（純関数。Alert Worker とテストで共有）。
// Webhook の URL は秘密情報なのでコードには書かない。Alert Worker の secret（DISCORD_WEBHOOK_URL）から読む。

export interface DiscordAlert {
  pair: string; // alerts.pair（価格アラート=ペア名 / RR好機="RR:XAU/USD" / 不調="system" / テスト送信="test" / ローリバ="RV:USD/JPY"）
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
  rolerev: 0x7c3aed, // ロールリバーサルのラインにタッチ（紫）
} as const;

export const alertKind = (pair: string): keyof typeof COLOR =>
  pair === 'system'
    ? 'system'
    : pair === 'test'
      ? 'test'
      : pair.startsWith('RR:')
        ? 'rr'
        : pair.startsWith('RV:')
          ? 'rolerev'
          : 'price';

const KIND_LABEL = { price: '相場の急変', rr: 'RR好機', system: 'システム', test: 'テスト送信', rolerev: 'ローリバ' } as const;

/** alerts.pair から通貨ペア（例 "RR:XAU/USD" → "XAU_USD"）。ペアでなければ null */
export const alertInstrument = (pair: string): string | null => {
  const m = /^(?:RR:|RV:)?([A-Z]{3})\/([A-Z]{3})$/.exec(pair);
  return m ? `${m[1]}_${m[2]}` : null;
};

/** タイトルのリンク先: ペアのアラートはそのペアの TF分析ページ（?view=mtf&pair=…）、それ以外はアプリのトップ */
export const alertLink = (appUrl: string, pair: string): string => {
  const inst = alertInstrument(pair);
  if (!inst) return appUrl;
  const u = new URL(appUrl);
  u.searchParams.set('view', 'mtf');
  u.searchParams.set('pair', inst);
  return u.toString();
};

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
// imageName を渡すと、同じメッセージに添付した画像（multipart の files[0]）を埋め込みの画像として表示する。
export const discordPayload = (a: DiscordAlert, appUrl?: string, imageName?: string) => {
  const kind = alertKind(a.pair);
  return {
    username: 'LotSizing アラート',
    embeds: [
      {
        title: a.title.slice(0, 256),
        description: a.body.slice(0, 4000),
        color: COLOR[kind],
        ...(appUrl ? { url: alertLink(appUrl, a.pair) } : {}),
        ...(imageName ? { image: { url: `attachment://${imageName}` } } : {}),
        footer: { text: KIND_LABEL[kind] },
        timestamp: new Date(a.ts).toISOString(),
      },
    ],
    allowed_mentions: { parse: [] as string[] }, // 本文の @everyone などで通知が飛ばないように
  };
};
