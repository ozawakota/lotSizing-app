# FX Lot Size Calculator

A mobile-first web app that helps forex traders size positions from account balance, risk tolerance, and live exchange rates. This glossary defines the domain language shared across the calculator and any auxiliary services (e.g. price-move alerting).

## Language

### Pricing & market data

**Pip**:
The standard unit of price change for a currency pair. For **USD/JPY**, 1 pip = 0.01 yen (so 25 pips = 0.25 yen). The sub-pip 0.001 unit is a _pipette_ and is **not** used as the pip in this project.
_Avoid_: point, tick (when you mean pip)

**Spot price**:
The current single quoted rate for a pair (e.g. USD/JPY = 150.27). Distinct from OHLC candle data — a spot price is one number at one instant, with no open/high/low/close.
_Avoid_: rate, quote (when precision matters)

**Rate source**:
An external provider of exchange rates. Providers differ in **freshness** (how stale the number is) and **granularity** (how often it updates). GOOGLEFINANCE-via-GAS and ExchangeRate-API are treated as _display-grade_ (delayed / daily) — adequate for the calculator, **not** for detecting minute-scale moves.

**Market session** (取引セッション):
One of the three major FX trading windows the app tracks — **Tokyo**, **London**, **New York**. Each has an **open** and **close** boundary expressed in that session's *local* time (so DST is handled automatically): Tokyo 09:00–18:00 JST, London 08:00–17:00 local, New York 08:00–17:00 local (BabyPips convention). A session is either **open** or **closed** at a given instant.
_Avoid_: market, timezone, city clock (a session is a market-activity window, not merely a place's wall-clock time)

**Session overlap**:
An interval when two sessions are simultaneously open (notably London↔New York). Overlaps are when liquidity and volatility are highest, so they matter to a trader deciding position size.
_Avoid_: rush hour, peak (too informal)

### Price-move alerting

**Price-move alert**:
A push notification sent to the user when one of the **alert pairs** (GBP/JPY, GBP/USD, AUD/USD, XAU/USD) moves sharply. It is a server-side concern: the monitoring runs independently of any open browser tab.
_Avoid_: notification, signal (too generic)

**Rolling 15-minute range**:
The trigger metric — the **high − low** of the **Spot price** over the **past 15 minutes**, measured on a **rolling** window sampled by polling (about once a minute). It is **not** aligned to fixed 15-minute candle boundaries and is **not** "now vs. 15 minutes ago": a move up and back within the window still counts.
_Avoid_: 15-minute candle, 15分足 (implies fixed candle boundaries); "Rolling 5-minute move" (superseded — the window is 15 minutes and the metric is the range, not a two-point difference).

**Alert threshold**:
The range size that fires an alert, set per pair: **25 pips** for FX pairs (0.25 yen for GBP/JPY; 0.0025 for GBP/USD and AUD/USD), and **20 dollars** for XAU/USD (gold does not use pips; 8 dollars fired too often at gold's price level).

**Alert cooldown**:
After a pair fires, that pair is not measured again for a while, so one sharp move does not produce repeated alerts: **15 minutes** by default, **60 minutes** for XAU/USD.

### Currency strength

**Currency strength** (通貨強弱):
An **OANDA-style cumulative momentum score** (per ADR-0005): for each of the app's **8 currencies**, the **sum of its log changes against each of the other 7** (derived via JPY cross), **accumulated from a chosen start point** with the start fixed at **0**. Positive = bought/strengthening, negative = sold/weakening. Scores are relative and sum to ~0 at every point — a currency is "strong" only relative to the others, never in absolute terms. Distinct from a **Spot price** (one rate at one instant) and a **Rolling 15-minute range** (a single-pair spike metric).
_Avoid_: momentum, trend, index (too generic); "strong currency" as an absolute claim; "average % change" (superseded — it is now a **sum of log changes**).

**Strength start point** (起点):
The 0-baseline the cumulative plot is measured from. One of **4時間前 / 当日 / 年初** (`4h` / `today` / `year`), matching OANDA's selector. `4h` and `today` are read from the 15-minute series; `year` from the daily series.
_Avoid_: "window" (the metric is now a running cumulative from a start point, not a single fixed window).

**Strength refresh**:
A **Cloudflare Worker** with two Cron jobs fetches the 7 X/JPY series from **Twelve Data** (key in a Worker secret) and caches them in **Workers KV**: the **15-minute** series every **2 hours** (covers `4h`+`today`), the **daily** series **once a day** (covers `year`). This keeps usage within the Twelve Data free tier (~91 credits/day). The client reads the cached series, computes the cumulative strength for the selected start point in the browser, renders a **0-based line chart**, and **auto-refreshes hourly while open** (plus a manual button). No GAS; the SPA stays on GitHub Pages.
_Avoid_: "hourly recompute", "single snapshot" (superseded — see ADR-0005); "GAS" (deliberately not used).

## Flagged ambiguities

- **"毎時" (hourly) → now a cumulative-from-start-point view.** Design history: ADR-0002 (GAS cron, rejected — "no GAS") → ADR-0003 (keyless daily, on-demand — rejected — "want hourly-moving values") → ADR-0004 (Cloudflare Worker snapshot per hour) → **ADR-0005 (current): OANDA-style cumulative log strength on Cloudflare, start point 4時間前/当日/年初, line chart.** The client auto-refreshes hourly while open, but the metric is now a running cumulative from a **Strength start point**, not a single-hour window.

- **"15-minute candle" (15分足)** — In common trading language this implies OHLC candle data on fixed boundaries. In *this* project the trigger is a **Rolling 15-minute range**: the high − low over the past 15 minutes from now, not a fixed candle. When someone says "15分足で25pips動いたら", they mean the rolling range, not a confirmed candle's range. (Earlier versions of this glossary described a 5-minute two-point difference; that is no longer the rule.)

## Example dialogue

> **Trader:** ポンド円が15分足で25pips動いたら通知して。
> **Dev:** 「15分足」でも、確定ローソクではなく、**今から過去15分間の高値−安値**で判定します。25 pips = 0.25円ですね。一度鳴ったら、そのペアは15分間休止します。
> **Trader:** それでいい。データはどこから？
> **Dev:** GOOGLEFINANCE経由は15〜20分遅延なので使えません。分単位で更新される**スポット価格のRate source**が別途必要です。
