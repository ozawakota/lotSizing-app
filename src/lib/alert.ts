// 相場変動通知（外貨ex 準拠）の純粋ドメインロジック。
// 仕様: 対象ペアの Bid レートについて「過去15分以内の高値 − 安値 ≥ しきい値」で発火。
// 発火後はそのペアの測定を休止（クールダウン）する。既定 15 分、ペアごとに cooldownMs で変えられる。
//
// しきい値はペアごとに持つ:
//  - FX は 25pips（JPY クロス=0.01/pip、ドルストレート=0.0001/pip）。
//  - XAU/USD（ゴールド）は pip 概念が合わないため「ドル」で判定（1単位=1ドル、しきい値=ドル）。
//    価格が高く（数千ドル）8ドル（約0.2%）では鳴りすぎたため、20ドル（約0.5%）・休止 60 分にしている。
//
// Worker(Cron 毎分) が OANDA practice から Bid を取得し、本モジュールで判定する。
// 判定は副作用のない純関数に閉じ込め、Worker・テストから共有する。

export type AlertPair = 'GBP/JPY' | 'XAU/USD' | 'AUD/USD' | 'GBP/USD';

interface PairConfig {
  oanda: string; // OANDA v20 の instrument 名（pricing の instruments に渡す）
  pipSize: number; // 1 pip（または1単位）あたりの価格差
  thresholdPips: number; // 発火しきい値（pipSize 単位の個数）
  unit: 'pips' | '円' | 'ドル'; // 通知文の単位表記
  digits: number; // 通知文でのレート表示小数桁
  cooldownMs?: number; // 発火後の測定休止（省略時 COOLDOWN_MS）
}

// 対象ペアと判定設定。ここを編集すれば対象の増減・しきい値変更ができる。
export const PAIR_CONFIG: Record<AlertPair, PairConfig> = {
  'GBP/JPY': { oanda: 'GBP_JPY', pipSize: 0.01, thresholdPips: 25, unit: 'pips', digits: 3 },
  'XAU/USD': { oanda: 'XAU_USD', pipSize: 1, thresholdPips: 20, unit: 'ドル', digits: 2, cooldownMs: 60 * 60 * 1000 },
  'AUD/USD': { oanda: 'AUD_USD', pipSize: 0.0001, thresholdPips: 25, unit: 'pips', digits: 5 },
  'GBP/USD': { oanda: 'GBP_USD', pipSize: 0.0001, thresholdPips: 25, unit: 'pips', digits: 5 },
};

export const ALERT_PAIRS = Object.keys(PAIR_CONFIG) as AlertPair[];

// OANDA instrument 名の逆引き/一括取得用（例: GBP/JPY → GBP_JPY）。
export const OANDA_INSTRUMENT: Record<AlertPair, string> = Object.fromEntries(
  (Object.entries(PAIR_CONFIG) as [AlertPair, PairConfig][]).map(([pair, cfg]) => [pair, cfg.oanda]),
) as Record<AlertPair, string>;

export const WINDOW_MS = 15 * 60 * 1000; // 相場変動の測定窓（15分）
export const COOLDOWN_MS = 15 * 60 * 1000; // 発火後の測定休止（15分）

// 1サンプル（epoch ミリ秒の時刻と、その時点の Bid）。
export interface Sample {
  ts: number;
  bid: number;
}

// 窓外（now から windowMs より古い）サンプルを落とす。
export function pruneWindow(samples: Sample[], now: number, windowMs = WINDOW_MS): Sample[] {
  return samples.filter((s) => now - s.ts <= windowMs);
}

// 窓内の高安差を pip（XAU/JPY は円）単位で返す。サンプルが2未満なら 0。
export function rangePips(samples: Sample[], pair: AlertPair): number {
  if (samples.length < 2) return 0;
  let hi = -Infinity;
  let lo = Infinity;
  for (const s of samples) {
    if (s.bid > hi) hi = s.bid;
    if (s.bid < lo) lo = s.bid;
  }
  return (hi - lo) / PAIR_CONFIG[pair].pipSize;
}

// 1ペア1回分の判定入力（新サンプル取得前の窓とクールダウン状態）。
export interface EvalInput {
  pair: AlertPair;
  samples: Sample[]; // 既存の窓（新サンプル追加前）
  newSample: Sample; // 今回取得したサンプル
  cooldownUntil: number | null; // クールダウン明けの epoch ms（なければ null）
  now: number;
}

// 判定結果。samples / cooldownUntil は次回に永続化すべき新状態。
export interface EvalResult {
  samples: Sample[];
  cooldownUntil: number | null;
  triggered: boolean;
  rangePips: number;
  high: number;
  low: number;
}

// 15分/しきい値 判定の本体（純関数）。
// - クールダウン中: サンプルを捨て、窓は空のまま（＝測定休止）。
// - 発火: クールダウンを開始し、窓をリセット。
// - それ以外: 窓に追加して保持。
export function evaluate(input: EvalInput): EvalResult {
  const { pair, samples, newSample, now } = input;
  const inCooldown = input.cooldownUntil != null && now < input.cooldownUntil;
  if (inCooldown) {
    return {
      samples: [],
      cooldownUntil: input.cooldownUntil,
      triggered: false,
      rangePips: 0,
      high: newSample.bid,
      low: newSample.bid,
    };
  }

  const windowed = pruneWindow([...samples, newSample], now);
  const rp = rangePips(windowed, pair);
  const high = Math.max(...windowed.map((s) => s.bid));
  const low = Math.min(...windowed.map((s) => s.bid));

  if (rp >= PAIR_CONFIG[pair].thresholdPips) {
    return { samples: [], cooldownUntil: now + (PAIR_CONFIG[pair].cooldownMs ?? COOLDOWN_MS), triggered: true, rangePips: rp, high, low };
  }
  return { samples: windowed, cooldownUntil: null, triggered: false, rangePips: rp, high, low };
}

// プッシュ通知の本文を組み立てる。
//   FX     : "GBP/JPY が15分で25pips変動（190.000 → 190.250）"
//   ゴールド: "XAU/USD が15分で8ドル変動（2650.00 → 2658.00）"
export function formatAlertBody(pair: AlertPair, high: number, low: number): string {
  const cfg = PAIR_CONFIG[pair];
  const amount = Math.round((high - low) / cfg.pipSize);
  return `${pair} が15分で${amount}${cfg.unit}変動（${low.toFixed(cfg.digits)} → ${high.toFixed(cfg.digits)}）`;
}

// 通知タイトル。ロック画面で一目で「どのペアがどれだけ動いたか」分かるようにする。
//   例: "GBP/JPY 急変動 25pips" / "XAU/USD 急変動 8ドル"
export function formatAlertTitle(pair: AlertPair, high: number, low: number): string {
  const cfg = PAIR_CONFIG[pair];
  const amount = Math.round((high - low) / cfg.pipSize);
  return `${pair} 急変動 ${amount}${cfg.unit}`;
}

// ---------------------------------------------------------------------------
// Web Push エンドポイントの検証
// ---------------------------------------------------------------------------
// 購読で受け取った endpoint はそのまま保存され、Cron が全購読へ POST する。
// 任意 URL を許すと「サーバーに任意ホストへリクエストさせる（SSRF/リクエスト強制）」
// 余地が生まれるため、保存前に「https かつ主要ブラウザの push サービスのホスト」に限定する。
// 末尾一致（サブドメインを許容）で判定する。
const PUSH_ENDPOINT_HOSTS = [
  'fcm.googleapis.com', // Chrome / Edge / Android (FCM)
  'android.googleapis.com', // 旧 GCM/FCM
  'push.services.mozilla.com', // Firefox（updates.push.services.mozilla.com 等）
  'push.apple.com', // Safari / WebKit（web.push.apple.com 等）
  'notify.windows.com', // Windows 通知サービス(WNS)
  'push.microsoft.com', // 新 WNS
];

// endpoint が https かつ既知の push サービスのホストかを判定する純関数。
export function isValidPushEndpoint(endpoint: unknown): boolean {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return PUSH_ENDPOINT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}
