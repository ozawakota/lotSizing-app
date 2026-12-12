import { describe, it, expect } from 'vitest';
import { alertInstrument, alertKind, alertLink, discordPayload, isDiscordWebhookUrl } from '../discord';

describe('alertKind', () => {
  it('pair から種類を決める', () => {
    expect(alertKind('USD_JPY')).toBe('price');
    expect(alertKind('RR:XAU/USD')).toBe('rr');
    expect(alertKind('system')).toBe('system');
    expect(alertKind('test')).toBe('test');
    expect(alertKind('RV:USD/JPY')).toBe('rolerev');
  });
});

describe('alertInstrument / alertLink', () => {
  it('ペアのアラートはそのペアの TF分析ページへ、それ以外はトップへ', () => {
    expect(alertInstrument('GBP/JPY')).toBe('GBP_JPY');
    expect(alertInstrument('RR:XAU/USD')).toBe('XAU_USD');
    expect(alertInstrument('RV:USD/JPY')).toBe('USD_JPY');
    expect(alertInstrument('system')).toBeNull();
    expect(alertInstrument('test')).toBeNull();
    const app = 'https://ozawakota.github.io/lotSizing-app/';
    expect(alertLink(app, 'RR:EUR/USD')).toBe('https://ozawakota.github.io/lotSizing-app/?view=mtf&pair=EUR_USD');
    expect(alertLink(app, 'system')).toBe(app);
  });
});

describe('isDiscordWebhookUrl', () => {
  it('Discord の Webhook の URL だけ通す', () => {
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('https://discordapp.com/api/webhooks/1/abc')).toBe(true);
    expect(isDiscordWebhookUrl('http://discord.com/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://example.com/api/webhooks/1/abc')).toBe(false);
    expect(isDiscordWebhookUrl('https://discord.com/channels/1')).toBe(false);
    expect(isDiscordWebhookUrl('')).toBe(false);
    expect(isDiscordWebhookUrl(undefined)).toBe(false);
    expect(isDiscordWebhookUrl('not a url')).toBe(false);
  });
});

describe('discordPayload', () => {
  it('題・本文・色・時刻を埋め込みにし、メンションは飛ばさない', () => {
    const p = discordPayload({ pair: 'RR:XAU/USD', title: 'XAU/USD RR好機 1:3.1', body: '1時間足 ロング', ts: Date.UTC(2026, 11, 12, 3, 0) }, 'https://app.example/');
    expect(p.embeds[0]).toMatchObject({
      title: 'XAU/USD RR好機 1:3.1',
      description: '1時間足 ロング',
      color: 0x2563eb,
      url: 'https://app.example/?view=mtf&pair=XAU_USD',
      footer: { text: 'RR好機' },
      timestamp: '2026-12-12T03:00:00.000Z',
    });
    expect(p.allowed_mentions.parse).toEqual([]);
  });
  it('添付画像の名前を渡すと埋め込みに画像を出す', () => {
    const p = discordPayload({ pair: 'RV:USD/JPY', title: 't', body: 'b', ts: 0 }, undefined, 'chart.png');
    expect(p.embeds[0]).toMatchObject({ image: { url: 'attachment://chart.png' }, color: 0x7c3aed });
  });
  it('長すぎる題・本文は Discord の上限で切る', () => {
    const p = discordPayload({ pair: 'USD_JPY', title: 'a'.repeat(300), body: 'b'.repeat(5000), ts: 0 });
    expect(p.embeds[0].title).toHaveLength(256);
    expect(p.embeds[0].description).toHaveLength(4000);
    expect('url' in p.embeds[0]).toBe(false);
  });
});
