"""Tests for /api/gex endpoint, multi-strategy live options recommendations, and neutral/off-hours resilience."""

from datetime import date, timedelta
from unittest.mock import patch, MagicMock
import pandas as pd
import pytest
from fastapi.testclient import TestClient

import api
from api import app
from analysis.signals import BiasDirection, ConfidenceTier, TradeSignal


@pytest.fixture
def client():
    return TestClient(app)


def _mock_chain_dfs(spot: float = 100.0, dte: int = 21, offhours: bool = True):
    exp = (date.today() + timedelta(days=dte)).isoformat()
    bid_fn = (lambda px: 0.0) if offhours else (lambda px: round(px * 0.96, 2))
    ask_fn = (lambda px: 0.0) if offhours else (lambda px: round(px * 1.04, 2))

    calls_rows = [
        {
            "contractSymbol": f"MOCK{dte}C{int(k)}",
            "strike": float(k),
            "bid": bid_fn(px),
            "ask": ask_fn(px),
            "lastPrice": px,
            "volume": 250,
            "openInterest": oi,
            "impliedVolatility": 0.35,
            "dte": dte,
            "expiration": exp,
            "inTheMoney": k < spot,
        }
        for k, px, oi in [
            (95.0, 6.20, 400),
            (100.0, 3.10, 1200),
            (102.0, 2.15, 2200),
            (105.0, 1.15, 7500),  # Call wall
            (108.0, 0.55, 1800),
        ]
    ]
    puts_rows = [
        {
            "contractSymbol": f"MOCK{dte}P{int(k)}",
            "strike": float(k),
            "bid": bid_fn(px),
            "ask": ask_fn(px),
            "lastPrice": px,
            "volume": 180,
            "openInterest": oi,
            "impliedVolatility": 0.36,
            "dte": dte,
            "expiration": exp,
            "inTheMoney": k > spot,
        }
        for k, px, oi in [
            (92.0, 0.65, 900),
            (95.0, 1.35, 1500),
            (100.0, 3.00, 800),
            (105.0, 6.10, 200),
        ]
    ]
    return pd.DataFrame(calls_rows), pd.DataFrame(puts_rows), [(exp, dte)]


def test_gex_endpoint_returns_profile_and_walls(client):
    calls_df, puts_df, _ = _mock_chain_dfs(spot=100.0, dte=21, offhours=False)
    mock_chain = MagicMock(calls=calls_df, puts=puts_df)
    mock_quote = {"valid": True, "current_price": 100.0, "name": "Mock Inc.", "change": 1.0, "change_percent": 1.0}
    exp = calls_df["expiration"].iloc[0]

    with patch("data.price_data.get_current_quote", return_value=mock_quote), \
         patch("data.options_data.get_available_expirations", return_value=[exp]), \
         patch("yfinance.Ticker") as mock_ticker:
        mock_t = MagicMock()
        mock_t.option_chain.return_value = mock_chain
        mock_ticker.return_value = mock_t

        resp = client.get(f"/api/gex?ticker=MOCK&expiration={exp}")
        assert resp.status_code == 200
        body = resp.json()
        assert body["symbol"] == "MOCK"
        assert body["gex"] is not None
        assert body["gex"]["gex_regime"] == "POSITIVE_GAMMA"
        assert body["gex"]["call_wall"] == 105.0
        assert len(body["gex"]["strikes"]) > 0


def test_live_options_recommendations_offhours_returns_multiple_categories_and_gex():
    calls_df, puts_df, exps = _mock_chain_dfs(spot=100.0, dte=21, offhours=True)
    zdte_calls, zdte_puts, zdte_exps = _mock_chain_dfs(spot=100.0, dte=1, offhours=True)

    def fake_chains(sym, min_dte=14, max_dte=45):
        if max_dte <= 4:
            return zdte_calls, zdte_puts, zdte_exps
        return calls_df, puts_df, exps

    fake_hist = pd.DataFrame({"Close": [95.0 + i * 0.25 for i in range(60)]})

    with patch("api.get_current_quote", return_value={"valid": True, "current_price": 100.0, "change_percent": 1.2, "name": "Test"}), \
         patch("api.get_options_chains", side_effect=fake_chains), \
         patch("api.get_price_history", return_value=fake_hist), \
         patch("api.get_earnings_info", return_value={"is_blackout": False, "earnings_warning": False}), \
         patch("api.get_screener_cache") as mock_cache_fn:
        mock_cache = MagicMock()
        mock_cache.get_recommendations.return_value = {"items": [
            {"symbol": "NVDA", "name": "NVIDIA", "sector": "semiconductors", "score": 82.0, "action": "BUY"},
            {"symbol": "GLD", "name": "SPDR Gold", "sector": "commodities", "score": 74.0, "action": "HOLD"},
        ]}
        mock_cache_fn.return_value = mock_cache

        items = api._get_live_options_recommendations(force=True)
        assert len(items) >= 4
        cats = {it["strategy_category"] for it in items}
        assert "MOONSHOT" in cats
        assert "GEX_PLAY" in cats
        assert "ZERO_DTE" in cats
        assert cats.intersection({"DIRECTIONAL", "AI", "COMMODITIES"})
        assert all(it.get("quote_mode") == "last_trade" for it in items)
        assert all(it.get("gex_regime") in ("POSITIVE_GAMMA", "NEGATIVE_GAMMA", "NEUTRAL") for it in items)


def test_options_recommendations_endpoint_supports_gex_filter_and_sort(client):
    sample_items = [
        {
            "id": "opt-spy-500c",
            "symbol": "SPY",
            "name": "SPDR S&P 500",
            "stock_price": 500.0,
            "change_pct": 0.5,
            "bias": "BULLISH",
            "confidence_pct": 35.0,
            "strategy_label": "Delta 0.45 Call",
            "strategy_category": "DIRECTIONAL",
            "contract": "SPY261218C00500000",
            "contract_name": "SPY $500.00 CALL",
            "option_type": "CALL",
            "strike": 500.0,
            "expiration": "2026-12-18",
            "dte": 20,
            "delta": 0.45,
            "gamma": 0.03,
            "theta": -0.10,
            "vega": 0.25,
            "iv": 18.0,
            "bid": 0.0,
            "ask": 5.5,
            "price": 5.5,
            "volume": 1000,
            "open_interest": 5000,
            "breakeven": 505.5,
            "pop_pct": 48.0,
            "risk_reward_ratio": 2.0,
            "tp1_price": 8.25,
            "tp1_gain_pct": 50.0,
            "stop_loss_price": 2.75,
            "stop_loss_loss_pct": 50.0,
            "suggested_contracts": 1,
            "total_capital": 550.0,
            "max_risk": 275.0,
            "sector": "index",
            "sector_label": "Index",
            "rationale": [],
            "net_gex_millions": 12.4,
            "gex_regime": "POSITIVE_GAMMA",
            "quote_mode": "last_trade",
        },
        {
            "id": "gex-nvda-140c",
            "symbol": "NVDA",
            "name": "NVIDIA",
            "stock_price": 135.0,
            "change_pct": 1.2,
            "bias": "BULLISH",
            "confidence_pct": 72.0,
            "strategy_label": "GEX Pin Target $140",
            "strategy_category": "GEX_PLAY",
            "contract": "NVDA261218C00140000",
            "contract_name": "NVDA $140.00 CALL",
            "option_type": "CALL",
            "strike": 140.0,
            "expiration": "2026-12-18",
            "dte": 20,
            "delta": 0.42,
            "gamma": 0.06,
            "theta": -0.12,
            "vega": 0.20,
            "iv": 45.0,
            "bid": 4.0,
            "ask": 4.2,
            "price": 4.2,
            "volume": 2000,
            "open_interest": 8000,
            "breakeven": 144.2,
            "pop_pct": 51.0,
            "risk_reward_ratio": 2.3,
            "tp1_price": 6.3,
            "tp1_gain_pct": 50.0,
            "stop_loss_price": 2.1,
            "stop_loss_loss_pct": 50.0,
            "suggested_contracts": 2,
            "total_capital": 840.0,
            "max_risk": 420.0,
            "sector": "ai",
            "sector_label": "AI Ecosystem",
            "rationale": [],
            "net_gex_millions": 45.2,
            "gex_regime": "POSITIVE_GAMMA",
            "quote_mode": "live_quote",
        },
    ]

    with patch("api._get_live_options_recommendations", return_value=sample_items), \
         patch("api.get_current_quote", return_value={"valid": True, "current_price": 18.0}):
        # Default min_confidence=0 includes 35% confidence items
        resp_all = client.get("/api/options/recommendations")
        assert resp_all.status_code == 200
        assert resp_all.json()["total"] == 2

        resp_gex = client.get("/api/options/recommendations?category=GEX_PLAY&sort_by=gex")
        assert resp_gex.status_code == 200
        gex_items = resp_gex.json()["items"]
        assert len(gex_items) == 1
        assert gex_items[0]["symbol"] == "NVDA"


def test_stock_analysis_neutral_non_blackout_still_returns_gex_and_options(client):
    calls_df, puts_df, exps = _mock_chain_dfs(spot=100.0, dte=21, offhours=True)
    neutral_sig = TradeSignal(
        symbol="MOCK",
        bias=BiasDirection.NEUTRAL,
        combined_score=0.08,
        confidence=0.35,
        confidence_tier=ConfidenceTier.LOW,
        momentum_score=12.0,
        sentiment_score=0.0,
        is_earnings_blackout=False,
        rationale=["Sideways action"],
    )
    mock_mom = MagicMock(
        momentum_score=12.0, trend_description="Neutral", rsi=51.0,
        macd_hist=0.05, macd_line=0.1, macd_signal=0.05,
        sma_short=99.0, sma_long=98.0, volume_ratio=1.0,
        volume_confirmed=True, weekly_trend="Bullish", multi_timeframe_aligned=False,
    )
    with patch("api.get_current_quote", return_value={"valid": True, "current_price": 100.0, "name": "Mock", "change_percent": 0.2}), \
         patch("api.get_price_history", return_value=pd.DataFrame({"Close": [100.0] * 30})), \
         patch("api.get_candles_data", return_value=[]), \
         patch("api.get_earnings_info", return_value={"is_blackout": False, "earnings_warning": False}), \
         patch("api.analyze_momentum", return_value=mock_mom), \
         patch("api.get_company_news", return_value=[]), \
         patch("api.generate_signal", return_value=neutral_sig), \
         patch("api.get_options_chains", return_value=(calls_df, puts_df, exps)):
        resp = client.get("/api/stock-analysis?ticker=MOCK")
        assert resp.status_code == 200
        body = resp.json()
        assert body["gex"] is not None
        assert body["gex"]["gex_regime"] == "POSITIVE_GAMMA"
        assert len(body["options"]["single_leg"]) >= 1
