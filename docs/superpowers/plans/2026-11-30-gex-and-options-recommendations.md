# Gamma Exposure (GEX) & Options Recommendations Expansion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix empty options recommendations across live and off-hours chains, build a quantitative Dealer Gamma Exposure (GEX) engine, and surface GEX levels, profiles, and GEX-driven options ideas across the backend and Next.js UI while preserving Stock Picks Pro (`/stocks`), Paper Portfolio, Strategy Builder, IV Cockpit, Watchlist, and Calibration.

**Architecture:** Add a pure-Python/numpy `options/gex.py` module computing dealer Call GEX, Put GEX, Net GEX, Call Wall, Put Wall, Zero-Gamma Flip, and GEX regime; integrate a 3-tier quote qualification fallback (live strict -> live relaxed -> off-hours `lastPrice` labeled `last_trade`) and GEX-aware scoring into `options/suggester.py`; expand `api.py` to screen a multi-sector 18-ticker pool emitting Directional, Moonshot, 0DTE/Front-Cycle, AI, Commodities, and GEX recommendations plus `/api/gex`; and render GEX visualizations and badges in `BestOptionsHome.tsx`, `OptionsChainMatrix.tsx`, and `page.tsx`.

**Tech Stack:** Python 3.12, FastAPI, pandas, numpy, yfinance, pytest, Next.js 14, React 18, TypeScript, Tailwind CSS.

**Spec:** [2026-11-30-gex-and-options-recommendations-design.md](../specs/2026-11-30-gex-and-options-recommendations-design.md)

## Global Constraints

- `data.options_data._clean_chain_df` MUST NOT fabricate `bid`/`ask` from `lastPrice`.
- `data.options_data.filter_expirations_by_dte` MUST strictly respect `[min_dte, max_dte]`.
- `api._get_live_options_recommendations` MUST return `[]` with descriptive `_LIVE_OPTIONS_STATUS` when all market data lookups fail (no hardcoded demo contract prices).
- Preserve Stock Picks Pro (`/stocks`), Paper Portfolio, Strategy Builder, IV Cockpit, Watchlist, and Calibration Panel.
- All Python commands must use `.venv\Scripts\python.exe`.

## Review Focus

- Empty / zero-OI / zero-IV / `dte=0` option chains passed into `compute_gex_profile` must return a valid neutral `GexProfile` without division-by-zero or NaN propagation.
- Off-hours chains where `bid=0, ask=0` and `lastPrice > 0` must qualify via the `last_trade` fallback in `rank_and_filter_contracts`, `build_high_risk_setup`, and `build_zero_dte_setup`, clearly tagged `quote_mode="last_trade"`, while live `bid/ask` contracts still take strict priority during market hours.
- Stale-quote rejection (`audit["rejected_stale"] > 0`) in strict live screening must remain intact when `last_trade_age_days=10`.
- Zero-Gamma Flip calculation when Net GEX has multiple or zero sign crossings must return the crossing nearest spot (or `None` when monotonic/all-zero).
- Frontend components must safely handle `gex === null` or missing `quote_mode` for backward compatibility.

---

### Task 1: Dealer Gamma Exposure Engine (`options/gex.py`)

**Files:**
- Create: `options/gex.py`
- Test: `tests/test_gex.py`

**Interfaces:**
- Produces:
  - `GexStrikeLevel` (dataclass)
  - `GexProfile` (dataclass with `.to_dict()`)
  - `compute_gex_profile(spot_price: float, calls_df: pd.DataFrame, puts_df: pd.DataFrame, risk_free_rate: float = 0.045, max_strikes_around_spot: int = 40) -> GexProfile`

- [ ] **Step 1: Write failing tests in `tests/test_gex.py`**
  - Test positive GEX dominance (high call OI above spot, low put OI -> `POSITIVE_GAMMA`, `call_wall` detected, `total_net_gex > 0`).
  - Test negative GEX dominance (high put OI below spot -> `NEGATIVE_GAMMA`, `put_wall` detected, `total_net_gex < 0`).
  - Test `zero_gamma_level` interpolation between negative put-wall strikes and positive call-wall strikes.
  - Test `dte=0`, missing/zero IV, zero OI, and empty DataFrames return clean `GexProfile` without NaNs.
- [ ] **Step 2: Run `pytest tests/test_gex.py -v` and confirm failure**
- [ ] **Step 3: Implement `options/gex.py`**
  - Reuse Black-Scholes gamma from `options.suggester.calculate_black_scholes_greeks` (or vectorized/scalar helper avoiding circular imports).
  - Compute per-strike `call_gex`, `put_gex`, `net_gex`, `abs_gex`, `call_oi`, `put_oi`, `call_wall`, `put_wall`, `max_gamma_strike`, interpolated `zero_gamma_level`, `spot_vs_flip`, `gex_regime`, and `strategy_bias`.
- [ ] **Step 4: Run `pytest tests/test_gex.py -v` and confirm pass**

---

### Task 2: Off-Hours `last_trade` Fallback & GEX-Aware Screening (`options/suggester.py`)

**Files:**
- Modify: `options/suggester.py`
- Test: `tests/test_gex.py`, `tests/test_eligibility_and_risk.py`, `tests/test_edge_model.py`

**Interfaces:**
- Consumes: `GexProfile` from `options/gex.py`
- Produces:
  - `OptionSuggestion.quote_mode: str = "live_quote"` (`"live_quote"` or `"last_trade"`)
  - `OptionSuggestion.gex_regime`, `gex_note`
  - `HighRiskTradeSetup.quote_mode: str = "live_quote"`
  - `ZeroDteTradeSetup.quote_mode: str = "live_quote"`
  - `ScreeningResult.gex_profile: Optional[Dict[str, Any]] = None`
  - Updated `rank_and_filter_contracts(..., gex_profile=None)` and `suggest_options(..., gex_profile=None)`

- [ ] **Step 1: Write failing tests for off-hours `lastPrice` fallback and GEX-aware scoring**
  - Chain with `bid=0.0, ask=0.0, lastPrice=3.20, openInterest=250` produces an `OptionSuggestion` with `quote_mode == "last_trade"` and `ask == 3.20` and warning mentioning `last traded price`.
  - Chain with `bid=3.10, ask=3.30` prefers `live_quote` and ignores `last_trade` tier.
  - `build_high_risk_setup` and `build_zero_dte_setup` work with `bid=0, ask=0, lastPrice=1.40`.
  - `suggest_options(..., gex_profile=pos_gex)` attaches `gex_profile` and surfaces Call Wall / spread guidance.
- [ ] **Step 2: Run new tests to verify failure**
- [ ] **Step 3: Implement 3-tier quote qualification and GEX scoring/annotations in `options/suggester.py`**
- [ ] **Step 4: Run `pytest tests/test_gex.py tests/test_eligibility_and_risk.py tests/test_edge_model.py -v` and confirm all pass**

---

### Task 3: Chain Matrix GEX Analytics & `/api/gex` Endpoint (`data/options_data.py`, `api.py`)

**Files:**
- Modify: `data/options_data.py`
- Modify: `api.py`
- Test: `tests/test_options_chain_matrix.py`, `tests/test_options_recommendations_expansion.py`

**Interfaces:**
- Produces:
  - `get_options_chain_matrix` returns `gex` dict at top level and summary levels (`net_gex_millions`, `gex_regime`, `call_wall`, `put_wall`, `zero_gamma_level`) inside `analytics`, plus per-strike `net_gex`, `call_gex`, `put_gex` on each row of `strikes`.
  - `GET /api/gex?ticker=...&expiration=...` returning full GEX profile & strike levels.

- [ ] **Step 1: Write failing tests for GEX in `get_options_chain_matrix` and `GET /api/gex`**
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Integrate `compute_gex_profile` into `data/options_data.py` (`get_options_chain_matrix`) and add `/api/gex` in `api.py`**
- [ ] **Step 4: Run tests and confirm pass**

---

### Task 4: Fix Empty Options Recommendations & Multi-Strategy + GEX Feed (`api.py`)

**Files:**
- Modify: `api.py`
- Test: `tests/test_live_options_feed.py`, `tests/test_options_recommendations_expansion.py`, `tests/test_audit_fixes.py`

**Interfaces:**
- Produces:
  - Expanded `_get_live_options_recommendations()` scanning a diverse 18-ticker multi-sector pool concurrently, yielding `DIRECTIONAL`, `AI`, `COMMODITIES`, `MOONSHOT`, `ZERO_DTE`, and `GEX_PLAY` recommendations with `gex_*` and `quote_mode` fields.
  - `GET /api/options/recommendations` with `min_confidence: float = 0.0`, `category` including `GEX_PLAY`, and `sort_by` including `gex` / `gamma`.
  - `GET /api/stock-analysis` and `GET /api/options/recommend` enriched with `gex` profile and a GEX/momentum fallback lean when `signal.bias == NEUTRAL` (and not earnings blackout).
  - `GET /api/zero-dte` supporting front-cycle fallback (`0..4` DTE) when `0..1` DTE has no listings.

- [ ] **Step 1: Write failing tests in `tests/test_options_recommendations_expansion.py`**
  - Verify `_get_live_options_recommendations(force=True)` on mocked chains with off-hours `bid=0, lastPrice=2.5` returns multiple categories (`DIRECTIONAL`, `MOONSHOT`, `GEX_PLAY`, `ZERO_DTE`) and GEX metadata.
  - Verify `GET /api/options/recommendations?category=GEX_PLAY` and `sort_by=gex` work.
  - Verify `GET /api/stock-analysis` with neutral momentum (no blackout) attaches `gex` and still surfaces GEX-aligned options rather than empty options.
  - Verify existing `test_empty_live_screen_explains_why` and `test_empty_live_screen_returns_no_fabricated_contracts` still pass.
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Update `api.py`**
- [ ] **Step 4: Run full pytest suite (`pytest -q`) and confirm all pass**

---

### Task 5: Next.js UI — GEX Visualizations, GEX Plays Filter & Badges (`BestOptionsHome.tsx`, `OptionsChainMatrix.tsx`, `page.tsx`)

**Files:**
- Modify: `frontend/src/components/BestOptionsHome.tsx`
- Modify: `frontend/src/components/OptionsChainMatrix.tsx`
- Modify: `frontend/src/app/page.tsx`

- [ ] **Step 1: Update `BestOptionsHome.tsx`**
  - Add `GEX_PLAY` ("Gamma Exposure (GEX)") category pill with live category counts, GEX sort option, GEX Regime / Call Wall / Put Wall / Flip strip on each card, and `After-Hours (Last Trade)` badge when `quote_mode === "last_trade"`.
- [ ] **Step 2: Update `OptionsChainMatrix.tsx`**
  - Add Dealer Gamma Exposure (GEX) panel: 4 KPI tiles (Net GEX & Regime, Call Wall, Put Wall, Zero-Gamma Flip + Strategy Bias) + interactive SVG/bar Net GEX Profile across strikes + `Net GEX` column in the strike table.
- [ ] **Step 3: Update `frontend/src/app/page.tsx`**
  - Add compact Dealer GEX strip in Terminal view (`data.gex`) showing regime, Call Wall, Put Wall, Zero-Gamma Flip, and tactical guidance.
  - Verify all kept tabs (`/stocks`, Paper Portfolio, Strategy Builder, IV Cockpit, Watchlist, Calibration) remain untouched and wired cleanly.
- [ ] **Step 4: Run `npm run build` in `frontend/` and verify TypeScript & Next.js build passes cleanly**

---

### Task 6: Final End-to-End Verification

- [ ] **Step 1: Run full backend test suite (`pytest -v`)**
- [ ] **Step 2: Run `npm run build` in `frontend/`**
- [ ] **Step 3: Smoke-test API endpoints via `TestClient` / Python script to verify live/mocked JSON payloads**
