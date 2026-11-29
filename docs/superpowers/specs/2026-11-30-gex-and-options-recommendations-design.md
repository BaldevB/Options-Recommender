# Gamma Exposure (GEX) & Live Options Recommendations Expansion — Design Spec

**Date:** 2026-11-30  
**Scope:** Fix empty options recommendations across the screening pipeline, introduce a quantitative Dealer Gamma Exposure (GEX) engine, and integrate GEX-driven trade selection and visualization across the backend and Next.js UI—while preserving Stock Picks Pro (`/stocks`), Paper Portfolio, Strategy Builder, IV Cockpit, Watchlist, and the Calibration panel.

---

## 1. Problem Diagnosis

1. **Empty Options Recommendations Feed:**
   - `api._get_live_options_recommendations()` currently screens at most 6 tickers (`symbols_to_screen[:6]`), emits only a single `DIRECTIONAL` leg per ticker, and leaves `MOONSHOT`, `ZERO_DTE`, `COMMODITIES`, and `AI` category filters unpopulated in the Best Options feed.
   - `options.suggester.rank_and_filter_contracts()`, `build_high_risk_setup()`, and `build_zero_dte_setup()` reject any contract where `bid < 0.02` or `ask <= bid` even in fallback mode. Outside regular US market hours (or over weekends), `yfinance` frequently returns `bid = 0.0, ask = 0.0` while populating `lastPrice`, causing the entire feed to return `[]`.
   - `EdgeModelConfig.max_quote_age_days = 4` combined with `min_confidence = 40.0` and strict `NEUTRAL` signal rejection in `suggest_options()` and `/api/high-confidence` suppresses valid setups whenever momentum is mild or quotes are from Friday's close.
2. **Missing Gamma Exposure (GEX):**
   - No module calculates dealer Gamma Exposure (`call_gex`, `put_gex`, `net_gex`), Call Wall, Put Wall, Zero-Gamma (GEX Flip) level, or Positive vs. Negative GEX regime.
   - Options recommendations do not incorporate dealer gamma positioning (pinning/mean-reversion vs. breakout acceleration) or wall targets into strike/structure selection.

---

## 2. Preserved Features & Scope Boundaries

Explicitly preserved per user direction:
- **Stock Picks Pro (`/stocks`)** and its stock screener APIs (`/api/stocks/*`)
- **Paper Portfolio** (`PaperTradingTracker`, `/api/paper-quotes`)
- **Multi-Leg Strategy Builder** (`MultiLegStrategyBuilder`)
- **IV Cockpit** (`VolatilityCockpit`, `/api/volatility-cockpit`)
- **Starred Watchlist** (`StarredWatchlistView`, `/api/watchlist-summary`)
- **Calibration Panel** (`CalibrationPanel`, `analysis/rec_journal.py`)

Unchanged test invariants:
- `data.options_data._clean_chain_df()` MUST NOT fabricate `bid`/`ask` from `lastPrice` (preserves `test_clean_chain_df_does_not_fabricate_bid_ask_from_last_price`).
- `data.options_data.filter_expirations_by_dte()` MUST strictly respect `[min_dte, max_dte]` (preserves `test_filter_expirations_by_dte_respects_boundaries_strictly`).
- `api._get_live_options_recommendations()` MUST NOT return hardcoded/fabricated demo contracts when market data fails across all tickers (preserves `test_empty_live_screen_returns_no_fabricated_contracts` and `test_empty_live_screen_explains_why`).

---

## 3. Architecture & Quantitative Design

### 3.1 Dealer Gamma Exposure Engine (`options/gex.py`)

Create a standalone, pure-Python/numpy module `options/gex.py` that computes dealer Gamma Exposure from `calls_df`, `puts_df`, and `spot_price`.

**Dealer GEX Model (per strike):**
Using standard dealer-positioning convention (dealers net long calls, net short puts):
- For each contract row with valid `strike > 0`, `openInterest > 0`, `dte >= 0`, `iv = impliedVolatility` (clamped to `[0.05, 5.0]`, fallback `0.30` if `<= 0`):
  - Compute Black-Scholes `gamma` via `calculate_black_scholes_greeks(spot, strike, dte, iv, is_call, risk_free_rate)`.
  - Dollar GEX per 1% spot move:
    $$\text{Call GEX}_K = +\Gamma_K \cdot \text{OI}_{\text{call}, K} \cdot 100 \cdot S^2 \cdot 0.01$$
    $$\text{Put GEX}_K = -\Gamma_K \cdot \text{OI}_{\text{put}, K} \cdot 100 \cdot S^2 \cdot 0.01$$
    $$\text{Net GEX}_K = \text{Call GEX}_K + \text{Put GEX}_K$$
    $$\text{Total Abs GEX}_K = |\text{Call GEX}_K| + |\text{Put GEX}_K|$$

**Aggregate `GexProfile` fields:**
- `spot_price: float`
- `total_net_gex: float` (dollars per 1% move)
- `total_net_gex_millions: float` (`round(total_net_gex / 1e6, 2)`)
- `total_call_gex: float`, `total_put_gex: float`, `total_abs_gex: float`
- `gex_regime: str` — `"POSITIVE_GAMMA"` if `net_ratio > 0.05`, `"NEGATIVE_GAMMA"` if `net_ratio < -0.05`, else `"NEUTRAL"` where `net_ratio = total_net_gex / total_abs_gex` (if `total_abs_gex > 0`).
- `call_wall: Optional[float]` — strike with maximum positive `call_gex`
- `put_wall: Optional[float]` — strike with most negative `put_gex`
- `max_gamma_strike: Optional[float]` — strike with maximum `abs_gex`
- `zero_gamma_level: Optional[float]` — GEX Flip price where the cumulative net GEX profile (or spot-bracketing net GEX curve) crosses zero closest to `spot_price`, linearly interpolated between adjacent strikes (`None` if no sign change).
- `spot_vs_flip: str` — `"ABOVE_FLIP"`, `"BELOW_FLIP"`, or `"AT_FLIP"` / `"UNKNOWN"`
- `strategy_bias: str` — actionable options takeaway explaining whether pinning/spreads (`POSITIVE_GAMMA`) or directional breakout/high-gamma single legs (`NEGATIVE_GAMMA`) are favored.
- `strikes: List[Dict[str, Any]]` — sorted strike ladder entries with `strike`, `call_gex`, `put_gex`, `net_gex`, `call_oi`, `put_oi`, `is_call_wall`, `is_put_wall`, `is_max_gamma`.

### 3.2 Contract Screening Resilience & GEX Integration (`options/suggester.py`)

1. **Three-Tier Quote Qualification (Preserving Live Bid/Ask Priority):**
   - **Tier 1 (Strict Live Quotes):** `bid >= filter_cfg.min_bid`, `ask > bid`, volume/OI/spread/delta filters, and quote age `<= max_age`.
   - **Tier 2 (Relaxed Live Quotes):** When Tier 1 yields 0 contracts, relax to `bid >= 0.02`, `ask > bid`, `volume >= 1` or `openInterest >= 10`, `spread <= 25%`, `abs_delta in [0.18, 0.70]`.
   - **Tier 3 (Off-Hours / Last-Trade Fallback):** ONLY when Tier 1 & Tier 2 yield 0 contracts AND rows exist with `lastPrice >= 0.05` and (`openInterest >= 10` or `volume >= 5`) and `abs_delta in [0.18, 0.70]`:
     - Use `lastPrice` as the synthetic reference entry price (`ask = lastPrice`, `bid = lastPrice`, `mid = lastPrice`, `spread = 0.0`) inside the ranker (never mutating `_clean_chain_df`).
     - Tag `quote_mode = "last_trade"` on `OptionSuggestion` (vs `"live_quote"`) and append a clear warning: `"After-hours / thin quote: sized using last traded price; confirm live bid/ask before routing."`
   - Apply the same Tier 3 `lastPrice` fallback to `build_high_risk_setup()` and `build_zero_dte_setup()` so Moonshot and 0DTE setups also remain available outside market hours.
   - Preserve `audit["rejected_stale"]` counting in Tier 1 so existing stale-quote audit tests pass.

2. **GEX-Aware Scoring & Warnings:**
   - Add optional `gex_profile: Optional[GexProfile] = None` to `suggest_options()` and `rank_and_filter_contracts()`.
   - When `gex_profile` is present:
     - Populate `gex_regime`, `call_wall`, `put_wall`, `zero_gamma_level`, and `gex_note` on `OptionSuggestion` / `ScreeningResult`.
     - **Positive GEX (`POSITIVE_GAMMA`):** Give a modest ranking bonus (+4 pts) to contracts whose target/strike sits at or inside the Call Wall (for Calls) / Put Wall (for Puts), and warn if breakeven sits beyond the Call Wall / Put Wall (overhead resistance / support pinning). Emphasize vertical debit spreads.
     - **Negative GEX (`NEGATIVE_GAMMA`):** Give a modest ranking bonus (+4 pts) to higher-gamma contracts (`gamma` acceleration) and note breakout potential when spot is below/near Zero-Gamma Flip.

### 3.3 Expanding Recommendations Volume & Categories (`api.py`)

1. **`_get_live_options_recommendations()` Multi-Strategy Universe Scanner:**
   - Expand screening pool beyond 6 tickers to a curated 18-ticker multi-sector liquid pool (combining screener cache leaders + mega-caps/ETFs + AI leaders + Commodities + High-Risk Beta + 0DTE leaders), fetched concurrently via `ThreadPoolExecutor(max_workers=6)`.
   - If `screener_cache` returns no `BUY` rows, include directional leans from momentum/GEX instead of starving the feed.
   - For each screened ticker, emit **multiple distinct recommendation cards** when qualified:
     - **Directional Core** (`DIRECTIONAL`, `AI`, or `COMMODITIES` based on ticker universe, up to top 2 distinct contracts per ticker)
     - **Asymmetric Moonshot** (`MOONSHOT` from `screening.high_risk_setup`)
     - **0DTE / Front-Cycle Scalp** (`ZERO_DTE` for `ZERO_DTE_UNIVERSE` tickers using `min_dte=0, max_dte=3` so front-weekly plays work on non-daily days too)
     - **GEX Regime Play** (`GEX_PLAY` when a ticker has strong `POSITIVE_GAMMA` wall magnet/spread or `NEGATIVE_GAMMA` flip breakout setup)
   - Enrich every recommendation item with GEX fields (`gex_regime`, `net_gex_millions`, `call_wall`, `put_wall`, `zero_gamma_level`, `gex_signal`, `quote_mode`).
   - Change `GET /api/options/recommendations` default `min_confidence` from `40.0` to `0.0` (while keeping `min_confidence` query param functional), and support `category=GEX_PLAY` alongside `ALL`, `DIRECTIONAL`, `MOONSHOT`, `ZERO_DTE`, `AI`, `COMMODITIES`, plus `sort_by=gex` / `gamma`.
   - Preserve exact failure behavior: if every screened symbol raises/fails to return valid quotes, return `[]` and populate `_LIVE_OPTIONS_STATUS` with reasons.

2. **New & Enriched Endpoints:**
   - `GET /api/gex?ticker=NVDA&expiration=...`: Returns full `GexProfile` (Net GEX, regime, Call Wall, Put Wall, Zero-Gamma Flip, strategy bias, strike-by-strike GEX ladder, available expirations).
   - `GET /api/options-chain`: Include `gex` profile inside `analytics` / top-level `gex` field using the selected expiration's chain.
   - `GET /api/stock-analysis` and `GET /api/options/recommend`: Compute and attach `gex` summary; in `/api/stock-analysis`, if technical signal is `NEUTRAL` (and NOT in earnings blackout), still derive a GEX-aware directional lean or neutral-lean fallback option idea labeled `"GEX / Mild Lean"` so the Terminal never shows an unhelpful blank panel when options exist.
   - `GET /api/zero-dte`: Try `min_dte=0, max_dte=1`; if no expirations exist (e.g., weekend or non-daily ticker), automatically fall back to front-cycle `min_dte=0, max_dte=4` (labeled `"Front-Cycle"`).

### 3.4 Frontend UI Updates

1. **`BestOptionsHome.tsx`:**
   - Add **GEX Plays** (`GEX_PLAY`) category chip and display live counts per category chip so users can jump straight to populated strategies.
   - Add **GEX Regime / Walls** pill strip on each recommendation card (`+GEX Pin` / `-GEX Vol`, Call Wall, Put Wall, Flip) and an amber **`After-Hours (Last Trade)`** badge whenever `quote_mode === "last_trade"`.
   - Add `Gamma Exposure (GEX)` sort option.
2. **`OptionsChainMatrix.tsx`:**
   - Add a **Dealer Gamma Exposure (GEX) Cockpit** section showing Net GEX ($M per 1% move), GEX Regime badge, Call Wall, Put Wall, Zero-Gamma Flip, strategy bias, and an SVG/Tailwind **Net GEX Strike Histogram** highlighting Spot, Call Wall, Put Wall, and Zero-Gamma Flip.
   - Show a compact `Net GEX` column in the strike matrix.
3. **`frontend/src/app/page.tsx`:**
   - Display a **GEX Regime & Key Levels** strip in the Terminal view (`data.gex`) with Call Wall, Put Wall, Zero-Gamma Flip, and tactical implication.
   - Keep all existing tabs (`Best Options`, `Terminal`, `Chain Matrix`, `IV Cockpit`, `Strategy Builder`, `Watchlist`, `AI Picks`, `High-Risk`, `0DTE Flash`, `Paper Portfolio`, and `/stocks` switcher) working seamlessly.

---

## 4. Testing Strategy

- **`tests/test_gex.py`:** Unit tests for `compute_gex_profile` covering positive GEX regime, negative GEX regime, Call Wall / Put Wall identification, Zero-Gamma Flip interpolation, `dte=0` safety, zero-OI/empty chain handling, and GEX-aware ranking/warnings in `suggest_options`.
- **`tests/test_live_options_feed.py` & `tests/test_options_recommendations_expansion.py`:** Verify after-hours `lastPrice` fallback produces recommendations (`quote_mode="last_trade"`), multi-category output (`DIRECTIONAL`, `MOONSHOT`, `ZERO_DTE`, `GEX_PLAY`, `AI`, `COMMODITIES`), `GET /api/gex` endpoint, and `NEUTRAL`-signal GEX fallback in `/api/stock-analysis` — while keeping all 100 existing tests green.
- **Frontend verification:** `npm run build` inside `frontend/` succeeds cleanly with zero TypeScript or bundling errors.
