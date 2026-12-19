/// <reference types="@cloudflare/workers-types" />
// 相場変動通知 Alert Worker（外貨ex 準拠）。
//
// - scheduled(): 毎分 Yahoo Finance(FX3ペア) と gold-api(XAU/USD) から価格を取得し、
//   ペアごとに 15分/25pips を判定（判定ロジックは ../../src/lib/alert.ts を共有）。発火したら
//   alerts に記録し、全購読へ「ペイロードレス Web Push」を送る。
// - fetch(): クライアント向け API。
//     POST /subscribe   … 購読を登録
//     POST /unsubscribe … 購読を解除
//     GET  /recent      … 直近2分のアラート（SW が push 受信時に引く）
//     GET  /alerts?limit=30 … アプリ内「最近のアラート」履歴（新しい順）
//     GET  /vapidPublicKey … VAPID 公開鍵（任意・デバッグ用）
// - Discord: secret の DISCORD_WEBHOOK_URL があれば、記録したアラート（相場の急変・RR好機・不調）を Discord にも送る。
//   ロールリバーサル（ローリバ）のラインへのタッチは Discord にだけ送る（runRoleRevDetection）。
//
// Web Push はペイロード暗号化(RFC8291)を避け、空ボディ＋VAPID署名のみで送信する。
// SW は push 受信をトリガに /recent を取得し、tag=ペア で重複を排除して通知表示する。
import {
  ALERT_PAIRS,
  evaluate,
  formatAlertBody,
  formatAlertTitle,
  isValidPushEndpoint,
  type AlertPair,
  type Sample,
} from '../../src/lib/alert';
import {
  computeStructure,
  pipSize,
  scanStructuralRrAll,
  scoreRoleReversal,
  typicalSpreadPips,
  RR_MIN, // 1:2.5 以上（TF分析ページと共通の基準）
  YAHOO_SYMBOL as SL_YAHOO_SYMBOL,
  YAHOO_INTERVAL as SL_YAHOO_INTERVAL,
  type Candle,
  type RoleReversal,
  type RrSetup,
  type SlDirection,
  type SlStructure,
  type SlTimeframe,
} from '../../src/lib/stoploss';
// 個人投資家（Myfxbook）建玉の偏りによる逆張りフィルタ（RR好機通知）。判定はフロントと共有。
// RR好機の方向は TF分析ページと同じくダウ理論で決める。
import { analyzeDow, dowDirection } from '../../src/lib/dow';
import { instrumentToFlowPair, retailBias, type FlowSnapshot, type PairFlow, type RetailBias } from '../../src/lib/flow';
// 出来高フィルタ（RR好機通知）。CME先物の出来高から参加度/ダイバージェンスを判定。計算はフロントと共有。
import { computeVolumeIndicators, RVOL_LABEL, VOLUME_SOURCES } from '../../src/lib/volume';
import { isNyWeekendClosed, isQuoteStale, quoteAgeLabel, yahooLastTradeMs } from '../../src/lib/quoteFreshness';
// Discord の Webhook へのアラート通知（中身の組み立てはフロントのテストと共有）。
import { discordPayload, isDiscordWebhookUrl } from '../../src/lib/discord';
// ロールリバーサルのラインへのタッチ判定・通知文（フロントのテストと共有）。
import { averageRange, formatRoleReversalAlert, isAlertableLine, lineTolerance, touchesLine } from '../../src/lib/roleReversalAlert';
// 通知に添えるチャート画像（PNG を自前で描く。外部の画像サービスは使わない）。
import { C as CHART_COLOR, encodePng, renderChart } from '../../src/lib/chartPng';
// ローリバの信用度の「注文の集中」（推定オーダーブック）。
import { estimateOrderBook } from '../../src/lib/estimatedBook';
import type { BookSide } from '../../src/lib/orderBook';

interface Env {
  DB: D1Database;
  VAPID_PUBLIC_KEY: string; // var（base64url, 65バイト非圧縮点）
  VAPID_PRIVATE_KEY: string; // secret（base64url, 32バイト d 値）
  VAPID_SUBJECT: string; // var（例 mailto:you@example.com）
  STRENGTH?: Fetcher; // Service Binding（currency-strength Worker。/flow の建玉を取る。未設定なら建玉フィルタなし）
  DISCORD_WEBHOOK_URL?: string; // secret（Discord の Webhook の URL）。未設定なら Discord には送らない
}

const APP_URL = 'https://ozawakota.github.io/lotSizing-app/';

// アラートを記録し（アプリ内の履歴・Web Push の元）、Discord にも送る。
// Discord への送信に失敗しても、記録と Web Push は止めない。
// png を渡すと Discord にはチャート画像つきで送る（アプリ内の履歴・Web Push は文字だけ）。
const recordAlert = async (env: Env, pair: string, title: string, body: string, ts: number, png?: Uint8Array): Promise<void> => {
  await env.DB.prepare('INSERT INTO alerts (pair, title, body, created_at) VALUES (?, ?, ?, ?)').bind(pair, title, body, ts).run();
  await sendDiscord(env, { pair, title, body, ts }, png);
};

// 結果: 'sent' / 'unset'（secret 未設定・URL が Discord の Webhook ではない）/ 'HTTP 404' などの失敗理由
// png を渡すと chart.png として添付し、埋め込みの画像に出す（multipart/form-data）。
const sendDiscord = async (
  env: Env,
  a: { pair: string; title: string; body: string; ts: number },
  png?: Uint8Array,
): Promise<string> => {
  if (!isDiscordWebhookUrl(env.DISCORD_WEBHOOK_URL)) return 'unset';
  try {
    let init: RequestInit;
    if (png) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(discordPayload(a, APP_URL, 'chart.png')));
      form.append('files[0]', new Blob([png], { type: 'image/png' }), 'chart.png');
      init = { method: 'POST', body: form };
    } else {
      init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(discordPayload(a, APP_URL)) };
    }
    const res = await fetch(env.DISCORD_WEBHOOK_URL, init);
    if (res.ok) return 'sent';
    console.error(`Discord 通知失敗: HTTP ${res.status}`); // URL はログに出さない
    return `HTTP ${res.status}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('Discord 通知失敗:', msg);
    return msg;
  }
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: CORS_HEADERS });

// POST /discord-test: Discord にテスト通知を1件送る（GitHub Actions の discord-test から実行）。
// 決まった文面（＋USD/JPY 1時間足のチャート画像）だけを送り、5分に1回まで（いたずらで連投されないように）。アラートの履歴には残さない。
const DISCORD_TEST_INTERVAL_MS = 5 * 60 * 1000;
const handleDiscordTest = async (env: Env): Promise<Response> => {
  if (!isDiscordWebhookUrl(env.DISCORD_WEBHOOK_URL)) {
    return json({ ok: false, error: 'DISCORD_WEBHOOK_URL が未設定か、Discord の Webhook の URL ではありません' }, 412);
  }
  const now = Date.now();
  const last = Number((await getMeta(env, 'discord_test_at')) ?? '0');
  if (now - last < DISCORD_TEST_INTERVAL_MS) {
    return json({ ok: false, error: `テスト送信は5分に1回までです（あと${Math.ceil((DISCORD_TEST_INTERVAL_MS - (now - last)) / 1000)}秒）` }, 429);
  }
  await setMeta(env, 'discord_test_at', String(now));
  // 本番の通知と同じ方法でチャート画像を描いて添える（USD/JPY 1時間足の実データ＋ローリバのライン）。描けなければ文字だけ。
  const chart = await testChart();
  const result = await sendDiscord(
    env,
    {
      pair: 'test',
      title: 'テスト送信',
      body:
        'LotSizing のアラート通知のテストです。これが見えていれば、相場の急変・RR好機・ローリバ・通知システムの不調のアラートも Discord に届きます。' +
        (chart ? `\n画像: ${chart.note}` : '\n（チャート画像は作れませんでした）'),
      ts: now,
    },
    chart?.png,
  );
  return result === 'sent' ? json({ ok: true, chart: !!chart }) : json({ ok: false, error: `Discord への送信に失敗: ${result}` }, 502);
};

// POST /discord-test?kind=rolerev: ローリバのタッチ通知を本番と同じ形（紫・TF分析へのリンク・ライン＋帯のチャート）で1件送る。
// タッチしていなくても、いまのブレイク済みのラインで作る（タイトルに【テスト】）。5分に1回まで（通常のテストと共通）。
const handleRoleRevTest = async (env: Env): Promise<Response> => {
  if (!isDiscordWebhookUrl(env.DISCORD_WEBHOOK_URL)) {
    return json({ ok: false, error: 'DISCORD_WEBHOOK_URL が未設定か、Discord の Webhook の URL ではありません' }, 412);
  }
  const now = Date.now();
  const last = Number((await getMeta(env, 'discord_test_at')) ?? '0');
  if (now - last < DISCORD_TEST_INTERVAL_MS) {
    return json({ ok: false, error: `テスト送信は5分に1回までです（あと${Math.ceil((DISCORD_TEST_INTERVAL_MS - (now - last)) / 1000)}秒）` }, 429);
  }
  await setMeta(env, 'discord_test_at', String(now));
  // ブレイク済みのラインがある最初のペア・時間足を探す（足の取得は最大 4ペア×2足）
  for (const inst of RV_INSTRUMENTS) {
    const symbol = SL_YAHOO_SYMBOL[inst];
    if (!symbol) continue;
    let book: BookSide | null = null; // 1時間足から作り、4時間足のラインにも使う
    for (const tf of RV_TFS) {
      try {
        const { candles, currentRate } = await fetchCandles(symbol, SL_YAHOO_INTERVAL[tf]);
        if (tf === '1h') book = rvBook(candles, currentRate, inst);
        const rr = scoreRoleReversal(candles, computeStructure(candles, currentRate), { instrument: inst, orderBook: book });
        if (!isAlertableLine(rr)) continue;
        const line: RvLine = { rr, tol: lineTolerance(averageRange(candles.slice(-80)), pipSize(inst)) };
        const digits = RV_DIGITS[inst] ?? 5;
        const disp = RR_DISPLAY[inst] ?? inst;
        const { title, body } = formatRoleReversalAlert({ pair: disp, tfLabel: RR_TF_LABEL[tf], rr, price: currentRate, digits });
        let png: Uint8Array | undefined;
        try {
          png = await encodePng(renderChart({ candles: candles.slice(-60), level: rr.level, tol: line.tol, price: currentRate }), deflateZlib);
        } catch (e) {
          console.error('ローリバのテスト: チャート画像の作成失敗:', e);
        }
        const result = await sendDiscord(
          env,
          { pair: `RV:${disp}`, title: `【テスト】${title}`, body: `${body}\n（テスト送信: 実際にはタッチしていなくても、いまのラインで作っています）`, ts: now },
          png,
        );
        return result === 'sent'
          ? json({ ok: true, chart: !!png, pair: disp, tf })
          : json({ ok: false, error: `Discord への送信に失敗: ${result}` }, 502);
      } catch (e) {
        console.error(`ローリバのテスト: ${inst} ${tf} 失敗:`, e);
      }
    }
  }
  return json({ ok: false, error: 'いまはブレイク済みのローリバのラインが見つかりませんでした（時間をおいて再実行してください）' }, 404);
};

const testChart = async (): Promise<{ png: Uint8Array; note: string } | null> => {
  try {
    const inst = 'USD_JPY';
    const { candles, currentRate } = await fetchCandles(SL_YAHOO_SYMBOL[inst], SL_YAHOO_INTERVAL['1h']);
    const rr = scoreRoleReversal(candles, computeStructure(candles, currentRate), {
      instrument: inst,
      orderBook: rvBook(candles, currentRate, inst),
    });
    const line = isAlertableLine(rr) ? { level: rr.level, tol: lineTolerance(averageRange(candles.slice(-80)), pipSize(inst)) } : null;
    const img = renderChart({ candles: candles.slice(-60), price: currentRate, ...(line ?? {}) });
    const png = await encodePng(img, deflateZlib);
    const note = `USD/JPY 1時間足 直近60本・現在 ${currentRate.toFixed(3)}${line ? `・ローリバのライン ${line.level.toFixed(3)}（紫）` : '（ブレイク済みのローリバのラインなし）'}`;
    return { png, note };
  } catch (e) {
    console.error('テスト送信: チャート画像の作成失敗:', e);
    return null;
  }
};

const RECENT_WINDOW_MS = 15 * 60 * 1000; // /recent が返す直近アラートの範囲（push 配信遅延を吸収）
// 価格取得がこの回数（分）連続で失敗したら「健全性通知」を一度だけ送る。
// 単発の瞬断で誤報しないよう、まとまった障害のみを対象にする。
const FEED_FAIL_ALERT_AFTER = 10;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

// ---------------------------------------------------------------------------
// 価格取得（キーレス無料ソースのハイブリッド）:
//   - FX 3ペア … Yahoo Finance v8/chart の regularMarketPrice（スポット）
//   - XAU/USD  … gold-api.com のスポット金価格（USD/oz）
// OANDA の実 Bid から last/spot 価格に変わるが、しきい値（25pips/$8）は
// スプレッド誤差より十分大きく、変動検知の用途では問題ない。市場休止時は
// 価格が据え置かれ高安差≒0 となり誤発火しない。
// 1ソースでも成功すれば部分結果を返し、全滅時のみ throw（健全性通知の対象）。
// ---------------------------------------------------------------------------
// Yahoo のシンボル（FX のみ。XAU/USD は gold-api を使う）。
const YAHOO_SYMBOL: Partial<Record<AlertPair, string>> = {
  'GBP/JPY': 'GBPJPY=X',
  'AUD/USD': 'AUDUSD=X',
  'GBP/USD': 'GBPUSD=X',
};

// Yahoo は既定の fetch UA だと弾かれることがあるためブラウザ UA を付与。
const UA = 'Mozilla/5.0 (compatible; lotsizing-alert/1.0)';

const fetchYahooPrice = async (symbol: string): Promise<number> => {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1m&range=1d`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} (${symbol})`);
  const data = (await res.json()) as {
    chart?: { result?: { meta?: { regularMarketPrice?: number } }[] };
  };
  const price = data.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (typeof price !== 'number' || !Number.isFinite(price)) {
    throw new Error(`Yahoo: price 不正 (${symbol})`);
  }
  return price;
};

const fetchGoldPrice = async (): Promise<number> => {
  const res = await fetch('https://api.gold-api.com/price/XAU');
  if (!res.ok) throw new Error(`GoldAPI HTTP ${res.status}`);
  const data = (await res.json()) as { price?: number };
  const price = Number(data.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error('GoldAPI: price 不正');
  return price;
};

const fetchBids = async (_env: Env): Promise<Partial<Record<AlertPair, number>>> => {
  // 各ペアを並行取得。1つの失敗が他を巻き込まないよう allSettled で集約。
  const tasks = ALERT_PAIRS.map(async (pair): Promise<[AlertPair, number]> => {
    const price = pair === 'XAU/USD'
      ? await fetchGoldPrice()
      : await fetchYahooPrice(YAHOO_SYMBOL[pair]!);
    return [pair, price];
  });
  const results = await Promise.allSettled(tasks);

  const out: Partial<Record<AlertPair, number>> = {};
  const errors: string[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled') out[r.value[0]] = r.value[1];
    else errors.push(String(r.reason));
  }

  // 全ペア失敗（ネットワーク断/全ソース障害）のみ throw → 健全性通知の対象。
  if (Object.keys(out).length === 0) {
    throw new Error(`価格取得が全滅: ${errors.join(' | ').slice(0, 200)}`);
  }
  return out;
};

// ---------------------------------------------------------------------------
// 毎分の検知。失敗したペアは状態を更新せず前回値を保持。
// ---------------------------------------------------------------------------
interface PairStateRow {
  samples: string;
  cooldown_until: number | null;
}

const runDetection = async (env: Env): Promise<void> => {
  const now = Date.now();

  // 価格取得が全滅（ネットワーク断等）した場合のみ健全性通知の対象。
  // 一部ペアのみ失敗した場合は部分結果で継続し、失敗ペアは状態維持。
  let bids: Partial<Record<AlertPair, number>>;
  try {
    bids = await fetchBids(env);
  } catch (e) {
    await recordFeedFailure(env, String(e));
    throw e;
  }
  await clearFeedFailure(env);

  let anyTriggered = false;

  for (const pair of ALERT_PAIRS) {
    const bid = bids[pair];
    if (bid == null) continue; // 取得失敗/市場休止 → 状態維持

    const row = await env.DB.prepare('SELECT samples, cooldown_until FROM pair_state WHERE pair = ?')
      .bind(pair)
      .first<PairStateRow>();
    const samples: Sample[] = row ? (JSON.parse(row.samples) as Sample[]) : [];
    const cooldownUntil = row ? row.cooldown_until : null;

    const r = evaluate({ pair, samples, newSample: { ts: now, bid }, cooldownUntil, now });

    await env.DB.prepare(
      'INSERT INTO pair_state (pair, samples, cooldown_until) VALUES (?, ?, ?) ' +
        'ON CONFLICT(pair) DO UPDATE SET samples = excluded.samples, cooldown_until = excluded.cooldown_until',
    )
      .bind(pair, JSON.stringify(r.samples), r.cooldownUntil)
      .run();

    if (r.triggered) {
      const title = formatAlertTitle(pair, r.high, r.low);
      const body = formatAlertBody(pair, r.high, r.low);
      await recordAlert(env, pair, title, body, now);
      anyTriggered = true;
    }
  }

  if (anyTriggered) await sendPushToAll(env);
};

// ---------------------------------------------------------------------------
// RR≥1:2.5 構造的好機の検知（Jev不使用・完全無料）。Yahoo足だけで構造的RRを評価し、
// 好機があれば価格アラートと同じ基盤で Push する。15分ごと・クールダウン2時間。
// 粒度: 各ペアで条件を満たした時間足を「TFごとに全件」通知する（最良1件への集約はしない）。
// 個人投資家の建玉（Myfxbook, /flow）を逆張り指標として加味する:
//   同じ向きに 65% 以上偏っている setup は見送り、逆向きに 60% 以上偏っていれば「逆張り支持」と本文に付記。
//   建玉が取れないときは従来どおり通知する（フィルタは補助なので通知を止めない）。
// ---------------------------------------------------------------------------
const RR_INSTRUMENTS = ['XAU_USD', 'USD_JPY', 'EUR_USD', 'GBP_USD'];
// 構造を取る足（短い→長い）。15m〜1h の利確目標は上位足のスイング、一番長い 4h は自分の直近の高値・安値
// （rrTargetSwings）。通知対象は 15m/30m/1h/4h。
const RR_TFS: SlTimeframe[] = ['15m', '30m', '1h', '4h'];
const RR_SCAN_INTERVAL_MS = 15 * 60 * 1000; // 走査間隔（毎分 scheduled の中でゲート）
const RR_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 同「ペア＋TF＋方向」の再通知休止
// ペアごとの絞り込み。perDirection=true のペアは、時間足をまとめて「ペア＋方向」で1件（長い足を優先）にし、休止も方向単位で cooldownMs。
// XAU/USD は値動きが大きく、同じ局面で時間足ごとに何件も届いて多すぎたため。
const RR_PAIR_RULE: Record<string, { perDirection: boolean; cooldownMs: number }> = {
  XAU_USD: { perDirection: true, cooldownMs: 4 * 60 * 60 * 1000 },
};
const RR_DISPLAY: Record<string, string> = { XAU_USD: 'XAU/USD', USD_JPY: 'USD/JPY', EUR_USD: 'EUR/USD', GBP_USD: 'GBP/USD' };
const RR_TF_LABEL: Record<SlTimeframe, string> = { '15m': '15分足', '30m': '30分足', '1h': '1時間足', '4h': '4時間足' };
// 出来高の取得元（CME先物。XAU は GC=F、6J=F はスポットの逆数クォートなので invert）。
// FXスポット(=X)には出来高が無いため、setup が出たペア/TF のときだけ先物足を引いて判定する。
const RR_VOLUME_SYMBOL: Record<string, { symbol: string; invert: boolean }> = Object.fromEntries(
  VOLUME_SOURCES.filter((s) => s.symbol).map((s) => [s.instrument, { symbol: s.symbol as string, invert: s.invert }]),
);

// Yahoo chart から OHLC ロウソク足＋現在値を取得（キーレス）。
// lastAt は最後に価格が付いた時刻（epoch ミリ秒・不明なら null）。休場中の止まった足を判定しないために使う。
const fetchCandles = async (
  symbol: string,
  interval: string,
  range = '1mo',
): Promise<{ candles: Candle[]; currentRate: number; lastAt: number | null }> => {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} (${symbol})`);
  const r = (
    (await res.json()) as {
      chart?: {
        result?: {
          meta?: { regularMarketPrice?: number; regularMarketTime?: number };
          timestamp?: (number | null)[];
          indicators?: {
            quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[] }[];
          };
        }[];
      };
    }
  ).chart?.result?.[0];
  const q = r?.indicators?.quote?.[0];
  const opens = q?.open ?? [];
  const highs = q?.high ?? [];
  const lows = q?.low ?? [];
  const closes = q?.close ?? [];
  const candles: Candle[] = [];
  for (let i = 0; i < closes.length; i++) {
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    const o = opens[i];
    if (typeof h === 'number' && typeof l === 'number' && typeof c === 'number') {
      candles.push(typeof o === 'number' ? { open: o, high: h, low: l, close: c } : { high: h, low: l, close: c });
    }
  }
  const currentRate = Number(r?.meta?.regularMarketPrice);
  if (candles.length === 0 || !Number.isFinite(currentRate)) throw new Error(`Yahoo: 足不足 (${symbol})`);
  return { candles, currentRate, lastAt: yahooLastTradeMs(r?.meta, r?.timestamp) };
};

// currency-strength Worker の /flow（毎時更新の KV キャッシュ）から個人投資家の建玉を取得。失敗は null。
// 同一アカウントの workers.dev 間の通常 fetch は Cloudflare に拒否される（error 1042）ため Service Binding 経由で呼ぶ。
const fetchRetailFlow = async (env: Env): Promise<Map<string, PairFlow> | null> => {
  if (!env.STRENGTH) return null;
  try {
    const res = await env.STRENGTH.fetch('https://currency-strength/flow'); // ホスト名は任意（binding 先に直接届く）
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = (await res.json()) as Partial<FlowSnapshot>;
    if (!Array.isArray(snap.pairs)) throw new Error('pairs なし');
    return new Map(snap.pairs.map((p) => [p.pair, p]));
  } catch (e) {
    console.error('RR検知: 建玉(/flow)取得失敗（フィルタなしで続行）:', e);
    return null;
  }
};

const RETAIL_LABEL: Record<RetailBias['verdict'], string> = { supports: '逆張り支持', neutral: '偏りなし', against: '群集と同方向' };

// ---- TF分析ページ(/mtf)の RR 判定による確認 ----
// 通知の判定を TF分析ページの RR にそろえるため、構造スキャンで候補が出たペアだけ /mtf を引き、
// ページ上で「狙える（✓）」になっている TF・方向のときだけ通知する（Jev のブレイク確率条件も含めて一致）。
// /mtf の作り直しは Jev・Workers AI を使うので、結果はペアごとに RR_CONFIRM_TTL_MS 再利用して呼び出しを抑える。
const RR_CONFIRM_TTL_MS = 2 * 60 * 60 * 1000;
type PageRr = Record<string, RrSetup>; // `${tf}:${direction}` → ページで qualifies の setup

const pageRrFor = async (env: Env, inst: string, now: number): Promise<PageRr | null> => {
  const key = `rr_mtf:${inst}`;
  const cached = await getMeta(env, key);
  if (cached) {
    try {
      const c = JSON.parse(cached) as { at: number; rr: PageRr };
      if (now - c.at < RR_CONFIRM_TTL_MS) return c.rr;
    } catch {
      // 壊れていれば取り直す
    }
  }
  if (!env.STRENGTH) return null;
  try {
    const res = await env.STRENGTH.fetch(`https://currency-strength/mtf?instrument=${encodeURIComponent(inst)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { error?: string; timeframes?: { tf: SlTimeframe; rr: RrSetup | null }[] };
    if (body.error || !Array.isArray(body.timeframes)) throw new Error(body.error ?? 'timeframes なし');
    const rr: PageRr = {};
    for (const t of body.timeframes) if (t.rr?.qualifies) rr[`${t.tf}:${t.rr.direction}`] = t.rr;
    await setMeta(env, key, JSON.stringify({ at: now, rr }));
    return rr;
  } catch (e) {
    console.error(`RR検知: ${inst} の TF分析(/mtf)取得失敗（構造判定のみで続行）:`, e);
    return null;
  }
};

// 走査したら true（同じ回にローリバの走査を重ねず、1回あたりの外部リクエスト数の上限 50 に収めるため）。
const runRrDetection = async (env: Env): Promise<boolean> => {
  const now = Date.now();
  // 週末の休場中（NY 時間の金曜17時〜日曜17時）は、足も取らずに見送る（価格の時刻による判定の念押し）。
  if (isNyWeekendClosed(now)) return false;
  // 15分ゲート（毎分 scheduled されても走査は15分に1回）。
  const last = Number((await getMeta(env, 'rr_last_run')) ?? '0');
  if (now - last < RR_SCAN_INTERVAL_MS) return false;
  await setMeta(env, 'rr_last_run', String(now));

  let anyTriggered = false;
  // 建玉は setup が見つかったときだけ1回取得する（毎回の無駄な取得を避ける）。
  let flow: Map<string, PairFlow> | null | undefined;
  for (const inst of RR_INSTRUMENTS) {
    try {
      const symbol = SL_YAHOO_SYMBOL[inst];
      if (!symbol) continue;
      const tfStructures: { tf: SlTimeframe; structure: SlStructure; candles: Candle[]; direction: SlDirection | null }[] = [];
      let stale = false;
      for (const tf of RR_TFS) {
        const { candles, currentRate, lastAt } = await fetchCandles(symbol, SL_YAHOO_INTERVAL[tf]);
        // 休場中（週末・祝日・金の毎日の休み）は足が止まっていて、同じ好機が休みのたびに繰り返し届くため見送る。
        // 最初の足（15分足）で分かるので、残りの足は取らない。
        if (isQuoteStale(lastAt, now)) {
          console.log(`RR検知: ${inst} は価格が ${quoteAgeLabel(lastAt!, now)}から止まっている（休場中）ため見送り`);
          stale = true;
          break;
        }
        // 方向は TF分析ページと同じくダウ理論（確定足のスイング）で決める。レンジ・転換の兆しは対象外。損切りは構造的ライン。
        const direction = dowDirection(analyzeDow(candles.slice(0, -1)));
        tfStructures.push({ tf, structure: computeStructure(candles, currentRate), candles, direction });
      }
      if (stale) continue;
      // 条件を満たしたTFを全件通知（最良1件に集約しない＝粒度を上げる）。
      // ペアごとの一般的なスプレッドをリスクに足しリワードから引いた、実質 RR で判定する。
      const setups = scanStructuralRrAll(tfStructures, inst, RR_MIN, typicalSpreadPips(inst));
      const disp = RR_DISPLAY[inst] ?? inst;
      let pageRr: PageRr | null | undefined; // TF分析の判定（候補が出たときだけ取得）
      const rule = RR_PAIR_RULE[inst];
      const notifiedDirs = new Set<string>(); // perDirection のペア: この回に通知した方向
      // perDirection のペアは長い足から見る（同じ方向で最初に条件を満たした1件だけ通知）。
      const ordered = rule?.perDirection ? [...setups].reverse() : setups;
      for (const setup of ordered) {
        if (rule?.perDirection && notifiedDirs.has(setup.direction)) continue;
        // クールダウン判定（通常は ペア＋TF＋方向 ごとに RR_COOLDOWN_MS。perDirection のペアは ペア＋方向 ごとに rule.cooldownMs）。
        const cdKey = rule?.perDirection ? `rr_cd:${inst}:${setup.direction}` : `rr_cd:${inst}:${setup.tf}:${setup.direction}`;
        const cdUntil = Number((await getMeta(env, cdKey)) ?? '0');
        if (now < cdUntil) continue;

        // TF分析ページの RR で「狙える（✓）」になっていなければ見送る。取得できないときは構造判定のみで通知。
        if (pageRr === undefined) pageRr = await pageRrFor(env, inst, now);
        if (pageRr && !pageRr[`${setup.tf}:${setup.direction}`]) {
          console.log(`RR検知: ${inst} ${setup.tf} ${setup.direction} は TF分析の RR 条件を満たさないため見送り`);
          continue;
        }
        const unconfirmed = pageRr ? '' : '（TF分析の確認なし）';

        // 個人投資家の建玉が同じ向きに偏っていれば見送る（クールダウンは付けず、次回走査で再評価）。
        if (flow === undefined) flow = await fetchRetailFlow(env);
        const fp = instrumentToFlowPair(inst);
        const pf = fp && flow ? flow.get(fp) : undefined;
        const bias = pf ? retailBias(pf, setup.direction) : null;
        if (bias?.verdict === 'against') {
          console.log(`RR検知: ${inst} ${setup.tf} ${setup.direction} は個人建玉が同方向${bias.sameSidePct}%のため見送り`);
          continue;
        }

        // 出来高フィルタ: setup の TF の先物出来高が「少ない(rvol=low)」または価格とOBVのダイバージェンス
        // なら、動きの裏付けが弱いとみなして見送る。取得不可・対象外（クロス円等）はフィルタなしで続行。
        let volNote = '';
        const vsym = RR_VOLUME_SYMBOL[inst];
        if (vsym) {
          try {
            const { candles: fc } = await fetchCandles(vsym.symbol, SL_YAHOO_INTERVAL[setup.tf]);
            const vi = computeVolumeIndicators(fc.slice(0, -1), vsym.invert); // 形成中の足は除外
            if (vi) {
              if (vi.rvolLevel === 'low' || vi.divergence) {
                console.log(
                  `RR検知: ${inst} ${setup.tf} ${setup.direction} は出来高が弱い(rvol=${vi.rvolLevel}/divergence=${vi.divergence})ため見送り`,
                );
                continue;
              }
              volNote = `／出来高${RVOL_LABEL[vi.rvolLevel]}(rvol${vi.rvol.toFixed(1)})`;
            }
          } catch (e) {
            console.error(`RR検知: ${inst} ${setup.tf} 出来高取得失敗（出来高フィルタなしで続行）:`, e);
          }
        }

        const dirJa = setup.direction === 'long' ? 'ロング' : 'ショート';
        const title = `${disp} RR好機 1:${setup.rr.toFixed(1)}`;
        const retail = pf && bias ? `／個人 買い${Math.round(pf.longPct)}%・売り${Math.round(pf.shortPct)}%（${RETAIL_LABEL[bias.verdict]}）` : '';
        const body = `${RR_TF_LABEL[setup.tf]} ${dirJa}／リスク${setup.riskPips}pips・リワード${setup.rewardPips}pips が狙えます（スプレッド${setup.spreadPips}pips込み）${retail}${volNote}${unconfirmed}`;
        // pair 欄に "RR:" を付け、価格アラート(tag=pair)と別タグにして通知が衝突しないようにする。
        // Discord にはその時間足のチャート（損切り=赤の破線・利確目標=緑の破線・現在値=点線）を添える。足は取得済みのものを使う。
        const tfCandles = tfStructures.find((t) => t.tf === setup.tf)?.candles;
        const png = isDiscordWebhookUrl(env.DISCORD_WEBHOOK_URL) && tfCandles ? await rrChart(tfCandles, setup) : null;
        await recordAlert(env, `RR:${disp}`, title, body, now, png ?? undefined);
        await setMeta(env, cdKey, String(now + (rule?.cooldownMs ?? RR_COOLDOWN_MS)));
        notifiedDirs.add(setup.direction);
        anyTriggered = true;
      }
    } catch (e) {
      console.error(`RR検知 失敗 ${inst}:`, e);
    }
  }
  if (anyTriggered) await sendPushToAll(env, true); // RR有効の購読のみへ
  return true;
};

// ---------------------------------------------------------------------------
// ロールリバーサル（ローリバ）のラインへのタッチ → Discord にだけ通知（アプリの履歴・Web Push には出さない）。
// - ラインは TF分析と同じ scoreRoleReversal で、1時間足・4時間足のブレイク済みのライン（state が none 以外）。
//   足の取得を減らすため、ラインは 30分ごとに求め直して meta に控える。
// - 5分ごとに 5分足の直近2本（形成中を含む）を見て、高値〜安値がライン ± 許容幅に掛かったら通知。
// - 同じペア・時間足・ラインは 4時間に1回まで。Discord が未設定なら何もしない（足も取らない）。
// - 週末（NY 時間の金曜17時〜日曜17時）と、最後に価格が付いてから30分を超えているとき（休場中）は見送る
//   （quoteFreshness.ts）。RR好機も同じ。
// - その時間足の直近60本のチャート画像（ライン・許容幅・現在値つき）を添えて送る（chartPng.ts）。
// ---------------------------------------------------------------------------
const RV_INSTRUMENTS = RR_INSTRUMENTS; // XAU/USD・USD/JPY・EUR/USD・GBP/USD
const RV_TFS: SlTimeframe[] = ['1h', '4h'];
const RV_SCAN_INTERVAL_MS = 5 * 60 * 1000;
const RV_LINES_TTL_MS = 30 * 60 * 1000;
const RV_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const RV_DIGITS: Record<string, number> = { XAU_USD: 2, USD_JPY: 3, EUR_USD: 5, GBP_USD: 5 };
interface RvLine {
  rr: RoleReversal;
  tol: number; // タッチとみなす許容幅（価格）
}

// ローリバの「注文の集中」用の推定オーダーブック（TF分析・/orderbook と同じ estimateOrderBook。1時間足の構造から）。
// 個人の建玉の偏りは使わない（足だけで作る）。作れなければ null（信用度の配点から外れる）。
const rvBook = (h1: Candle[], price: number, inst: string): BookSide | null => {
  try {
    return estimateOrderBook(h1.slice(0, -1), price, inst);
  } catch {
    return null;
  }
};

const loadRvLines = async (env: Env, now: number): Promise<Record<string, RvLine>> => {
  const cached = await getMeta(env, 'rv_lines');
  if (cached) {
    try {
      const c = JSON.parse(cached) as { at: number; lines: Record<string, RvLine> };
      if (now - c.at < RV_LINES_TTL_MS) return c.lines;
    } catch {
      // 壊れていれば求め直す
    }
  }
  const lines: Record<string, RvLine> = {};
  for (const inst of RV_INSTRUMENTS) {
    const symbol = SL_YAHOO_SYMBOL[inst];
    if (!symbol) continue;
    let book: BookSide | null = null; // 1時間足から作り、4時間足のラインにも使う（RV_TFS は 1h → 4h の順）
    for (const tf of RV_TFS) {
      try {
        const { candles, currentRate } = await fetchCandles(symbol, SL_YAHOO_INTERVAL[tf]);
        if (tf === '1h') book = rvBook(candles, currentRate, inst);
        const rr = scoreRoleReversal(candles, computeStructure(candles, currentRate), { instrument: inst, orderBook: book });
        if (isAlertableLine(rr)) {
          lines[`${inst}:${tf}`] = { rr, tol: lineTolerance(averageRange(candles.slice(-80)), pipSize(inst)) };
        }
      } catch (e) {
        console.error(`ローリバ: ${inst} ${tf} のライン算出失敗:`, e);
      }
    }
  }
  await setMeta(env, 'rv_lines', JSON.stringify({ at: now, lines }));
  return lines;
};

// タッチした時間足の直近60本のチャート（ライン・許容幅・現在値つき）。描けなければ null（文字だけで送る）。
const deflateZlib = async (data: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
const roleRevChart = async (symbol: string, tf: SlTimeframe, line: RvLine, price: number): Promise<Uint8Array | null> => {
  try {
    const { candles } = await fetchCandles(symbol, SL_YAHOO_INTERVAL[tf]);
    const img = renderChart({ candles: candles.slice(-60), level: line.rr.level, tol: line.tol, price });
    return await encodePng(img, deflateZlib);
  } catch (e) {
    console.error('ローリバ: チャート画像の作成失敗（文字だけで送る）:', e);
    return null;
  }
};

// RR好機のチャート（直近60本＋損切り・利確目標・現在値）。描けなければ null（文字だけで送る）。
const rrChart = async (candles: Candle[], setup: RrSetup): Promise<Uint8Array | null> => {
  try {
    const img = renderChart({
      candles: candles.slice(-60),
      price: setup.entry,
      marks: [
        { price: setup.stop, color: CHART_COLOR.down, dash: 6 },
        { price: setup.target, color: CHART_COLOR.up, dash: 6 },
      ],
    });
    return await encodePng(img, deflateZlib);
  } catch (e) {
    console.error('RR検知: チャート画像の作成失敗（文字だけで送る）:', e);
    return null;
  }
};

const runRoleRevDetection = async (env: Env): Promise<void> => {
  if (!isDiscordWebhookUrl(env.DISCORD_WEBHOOK_URL)) return;
  const now = Date.now();
  // 週末の休場中（NY 時間の金曜17時〜日曜17時）は、ラインも足も取らずに見送る。
  if (isNyWeekendClosed(now)) return;
  const last = Number((await getMeta(env, 'rv_last_run')) ?? '0');
  if (now - last < RV_SCAN_INTERVAL_MS) return;
  await setMeta(env, 'rv_last_run', String(now));

  const lines = await loadRvLines(env, now);
  for (const inst of RV_INSTRUMENTS) {
    const targets = RV_TFS.map((tf) => ({ tf, line: lines[`${inst}:${tf}`] })).filter((t) => t.line);
    if (!targets.length) continue;
    const symbol = SL_YAHOO_SYMBOL[inst];
    if (!symbol) continue;
    try {
      const { candles, currentRate, lastAt } = await fetchCandles(symbol, '5m', '1d');
      // 休場中は「直近2本」が最後の取引日の引け際の足のまま変わらず、同じタッチが4時間ごとに届くため見送る。
      if (isQuoteStale(lastAt, now)) {
        console.log(`ローリバ検知: ${inst} は価格が ${quoteAgeLabel(lastAt!, now)}から止まっている（休場中）ため見送り`);
        continue;
      }
      const recent = candles.slice(-2); // 直前の確定足と形成中の足（5分ごとの走査の間をカバー）
      const digits = RV_DIGITS[inst] ?? 5;
      for (const { tf, line } of targets) {
        if (!touchesLine(recent, line!.rr.level, line!.tol)) continue;
        const cdKey = `rv_cd:${inst}:${tf}:${line!.rr.level.toFixed(digits)}`;
        if (now < Number((await getMeta(env, cdKey)) ?? '0')) continue;
        const disp = RR_DISPLAY[inst] ?? inst;
        const { title, body } = formatRoleReversalAlert({
          pair: disp,
          tfLabel: RR_TF_LABEL[tf],
          rr: line!.rr as Parameters<typeof formatRoleReversalAlert>[0]['rr'],
          price: currentRate,
          digits,
        });
        const png = await roleRevChart(symbol, tf, line!, currentRate);
        const result = await sendDiscord(env, { pair: `RV:${disp}`, title, body, ts: now }, png ?? undefined);
        if (result === 'sent') await setMeta(env, cdKey, String(now + RV_COOLDOWN_MS));
      }
    } catch (e) {
      console.error(`ローリバ検知 失敗 ${inst}:`, e);
    }
  }
};

// ---------------------------------------------------------------------------
// フィード健全性（連続失敗の検知 → 自分へ通知）。meta テーブルに状態を保持。
// ---------------------------------------------------------------------------
const getMeta = async (env: Env, key: string): Promise<string | null> => {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first<{ value: string }>();
  return row ? row.value : null;
};

const setMeta = async (env: Env, key: string, value: string): Promise<void> => {
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value)
    .run();
};

// 取得失敗を記録。連続 FEED_FAIL_ALERT_AFTER 回で健全性通知を一度だけ送る。
const recordFeedFailure = async (env: Env, detail: string): Promise<void> => {
  const count = Number((await getMeta(env, 'feed_fail_count')) ?? '0') + 1;
  await setMeta(env, 'feed_fail_count', String(count));
  const alerted = (await getMeta(env, 'feed_alerted')) === '1';
  if (count >= FEED_FAIL_ALERT_AFTER && !alerted) {
    await recordAlert(
      env,
      'system',
      '通知システムの不調',
      '相場変動通知のデータ取得に失敗しています。価格ソース（Yahoo/gold-api）の稼働状況を確認してください。',
      Date.now(),
    );
    await sendPushToAll(env);
    await setMeta(env, 'feed_alerted', '1');
  }
  console.error(`価格取得失敗（${count}回連続）: ${detail}`);
};

// 取得成功時に失敗状態をリセット（不要な書込は避ける）。
const clearFeedFailure = async (env: Env): Promise<void> => {
  const count = await getMeta(env, 'feed_fail_count');
  if (count && count !== '0') await setMeta(env, 'feed_fail_count', '0');
  if ((await getMeta(env, 'feed_alerted')) === '1') await setMeta(env, 'feed_alerted', '0');
};

// ---------------------------------------------------------------------------
// Web Push（ペイロードレス・VAPID署名）。失効した購読は削除する。
// ---------------------------------------------------------------------------
interface SubscriptionRow {
  endpoint: string;
}

// onlyRrEnabled=true のときは rr_enabled=1 の購読にのみ送る（RR好機通知用）。
const sendPushToAll = async (env: Env, onlyRrEnabled = false): Promise<void> => {
  const sql = onlyRrEnabled
    ? 'SELECT endpoint FROM subscriptions WHERE rr_enabled = 1'
    : 'SELECT endpoint FROM subscriptions';
  const subs = await env.DB.prepare(sql).all<SubscriptionRow>();
  for (const sub of subs.results ?? []) {
    try {
      const aud = new URL(sub.endpoint).origin;
      const jwt = await makeVapidJwt(env, aud);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          TTL: '1800', // 端末オフライン/doze を跨いでも push サービスが30分保持
          Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
        },
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
      }
    } catch (e) {
      console.error('push 送信失敗:', e);
    }
  }
};

// VAPID の ES256 JWT を Web Crypto で署名して返す。
const makeVapidJwt = async (env: Env, audience: string): Promise<string> => {
  const header = strToB64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = strToB64url(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: env.VAPID_SUBJECT,
    }),
  );
  const unsigned = `${header}.${payload}`;
  const key = await importVapidPrivateKey(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsigned),
  );
  // Web Crypto の ECDSA 署名は raw r||s（64バイト）＝ JWT が要求する形式そのまま。
  return `${unsigned}.${bytesToB64url(new Uint8Array(sig))}`;
};

// web-push 形式の鍵（公開=65バイト非圧縮点, 秘密=32バイト d）を JWK にして取り込む。
const importVapidPrivateKey = (publicB64: string, privateB64: string): Promise<CryptoKey> => {
  const pub = b64urlToBytes(publicB64); // 0x04 || X(32) || Y(32)
  const d = privateB64;
  const x = bytesToB64url(pub.slice(1, 33));
  const y = bytesToB64url(pub.slice(33, 65));
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
};

// ---------------------------------------------------------------------------
// base64url ヘルパ
// ---------------------------------------------------------------------------
const b64urlToBytes = (input: string): Uint8Array => {
  let s = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad) s += '='.repeat(4 - pad);
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

const bytesToB64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const strToB64url = (str: string): string => bytesToB64url(new TextEncoder().encode(str));

// ---------------------------------------------------------------------------
// クライアント向け API
// ---------------------------------------------------------------------------
interface SubscribeBody {
  endpoint?: string;
  keys?: { p256dh?: string; auth?: string };
  rrEnabled?: boolean; // RR好機通知を受け取るか（省略時 true）
}

const handleSubscribe = async (req: Request, env: Env): Promise<Response> => {
  const body = (await req.json()) as SubscribeBody;
  if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
    return new Response(JSON.stringify({ error: 'invalid subscription' }), { status: 400, headers: CORS_HEADERS });
  }
  // endpoint は保存後に Cron が POST するため、既知の push サービス(https)のみ許可する（SSRF/リクエスト強制の防止）。
  if (!isValidPushEndpoint(body.endpoint)) {
    return new Response(JSON.stringify({ error: 'invalid endpoint' }), { status: 400, headers: CORS_HEADERS });
  }
  const rr = body.rrEnabled === false ? 0 : 1;
  await env.DB.prepare(
    'INSERT INTO subscriptions (endpoint, p256dh, auth, created_at, rr_enabled) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, rr_enabled = excluded.rr_enabled',
  )
    .bind(body.endpoint, body.keys.p256dh, body.keys.auth, Date.now(), rr)
    .run();
  return new Response(JSON.stringify({ ok: true }), { headers: CORS_HEADERS });
};

// RR好機通知の購読ごと ON/OFF を更新（トグル用。購読自体は維持）。
const handleRrPref = async (req: Request, env: Env): Promise<Response> => {
  const body = (await req.json()) as { endpoint?: string; enabled?: boolean };
  if (!body.endpoint) {
    return new Response(JSON.stringify({ error: 'endpoint required' }), { status: 400, headers: CORS_HEADERS });
  }
  await env.DB.prepare('UPDATE subscriptions SET rr_enabled = ? WHERE endpoint = ?')
    .bind(body.enabled === false ? 0 : 1, body.endpoint)
    .run();
  return new Response(JSON.stringify({ ok: true }), { headers: CORS_HEADERS });
};

const handleUnsubscribe = async (req: Request, env: Env): Promise<Response> => {
  const body = (await req.json()) as { endpoint?: string };
  if (!body.endpoint) {
    return new Response(JSON.stringify({ error: 'endpoint required' }), { status: 400, headers: CORS_HEADERS });
  }
  await env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ?').bind(body.endpoint).run();
  return new Response(JSON.stringify({ ok: true }), { headers: CORS_HEADERS });
};

const handleRecent = async (env: Env): Promise<Response> => {
  const since = Date.now() - RECENT_WINDOW_MS;
  const rows = await env.DB.prepare(
    'SELECT id, pair, title, body FROM alerts WHERE created_at >= ? ORDER BY created_at ASC',
  )
    .bind(since)
    .all<{ id: number; pair: string; title: string | null; body: string }>();
  return new Response(JSON.stringify(rows.results ?? []), { headers: CORS_HEADERS });
};

// アプリ内「最近のアラート」履歴。新しい順に最大 limit 件（既定30・上限100）。
const handleAlerts = async (env: Env, url: URL): Promise<Response> => {
  const n = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '30', 10) || 30, 1), 100);
  const rows = await env.DB.prepare(
    'SELECT id, pair, title, body, created_at FROM alerts ORDER BY created_at DESC LIMIT ?',
  )
    .bind(n)
    .all<{ id: number; pair: string; title: string | null; body: string; created_at: number }>();
  return new Response(JSON.stringify(rows.results ?? []), { headers: CORS_HEADERS });
};

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          await runDetection(env); // 相場変動（毎分）
        } catch (e) {
          console.error('検知 失敗（前回状態を保持）:', e);
        }
        let rrRan = false;
        try {
          rrRan = await runRrDetection(env); // RR好機（15分ゲート・完全無料）
        } catch (e) {
          rrRan = true; // 途中まで走った可能性があるので、この回はローリバを重ねない
          console.error('RR検知 失敗:', e);
        }
        if (!rrRan) {
          try {
            await runRoleRevDetection(env); // ローリバのラインへのタッチ（5分ゲート・Discord のみ）
          } catch (e) {
            console.error('ローリバ検知 失敗:', e);
          }
        }
      })(),
    );
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    const { pathname } = new URL(req.url);

    if (req.method === 'POST' && pathname === '/subscribe') return handleSubscribe(req, env);
    if (req.method === 'POST' && pathname === '/unsubscribe') return handleUnsubscribe(req, env);
    if (req.method === 'POST' && pathname === '/rr-pref') return handleRrPref(req, env);
    if (req.method === 'POST' && pathname === '/discord-test') {
      return new URL(req.url).searchParams.get('kind') === 'rolerev' ? handleRoleRevTest(env) : handleDiscordTest(env);
    }
    if (req.method === 'GET' && pathname === '/recent') return handleRecent(env);
    if (req.method === 'GET' && pathname === '/alerts') return handleAlerts(env, new URL(req.url));
    if (req.method === 'GET' && pathname === '/vapidPublicKey') {
      return new Response(JSON.stringify({ publicKey: env.VAPID_PUBLIC_KEY }), { headers: CORS_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: CORS_HEADERS });
  },
};
