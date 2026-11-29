"""Unit tests for the Dealer Gamma Exposure (GEX) engine and GEX-aware screening."""

import pandas as pd
import pytest

from options.gex import compute_gex_profile, GexProfile
from options.suggester import (
    rank_and_filter_contracts,
    suggest_options,
    build_high_risk_setup,
    build_zero_dte_setup,
)
from analysis.signals import TradeSignal, BiasDirection, ConfidenceTier
from config import OptionsFilterConfig, RiskManagementConfig, HighRiskOptionsFilterConfig, ZeroDteOptionsFilterConfig


def _make_chain_pair(spot: float = 100.0, call_oi_map=None, put_oi_map=None, dte: int = 14, iv: float = 0.30):
    call_oi_map = call_oi_map or {}
    put_oi_map = put_oi_map or {}
    calls = []
    for k, oi in call_oi_map.items():
        calls.append({
            "contractSymbol": f"TESTC{int(k)}",
            "strike": float(k),
            "dte": dte,
            "expiration": "2026-12-18",
            "bid": 2.0,
            "ask": 2.2,
            "lastPrice": 2.1,
            "volume": 200,
            "openInterest": oi,
            "impliedVolatility": iv,
        })
    puts = []
    for k, oi in put_oi_map.items():
        puts.append({
            "contractSymbol": f"TESTP{int(k)}",
            "strike": float(k),
            "dte": dte,
            "expiration": "2026-12-18",
            "bid": 2.0,
            "ask": 2.2,
            "lastPrice": 2.1,
            "volume": 200,
            "openInterest": oi,
            "impliedVolatility": iv,
        })
    return pd.DataFrame(calls), pd.DataFrame(puts)


def test_gex_positive_gamma_regime_and_call_wall():
    calls_df, puts_df = _make_chain_pair(
        spot=100.0,
        call_oi_map={95: 500, 100: 1500, 105: 8000, 110: 2000},
        put_oi_map={90: 400, 95: 600, 100: 500},
    )
    prof = compute_gex_profile(100.0, calls_df, puts_df)
    assert isinstance(prof, GexProfile)
    assert prof.gex_regime == "POSITIVE_GAMMA"
    assert prof.total_net_gex > 0
    assert prof.call_wall == 105.0
    assert prof.max_gamma_strike == 105.0
    assert "positive" in prof.strategy_bias.lower() or "pin" in prof.strategy_bias.lower()


def test_gex_negative_gamma_regime_and_put_wall():
    calls_df, puts_df = _make_chain_pair(
        spot=100.0,
        call_oi_map={100: 300, 105: 500},
        put_oi_map={90: 2000, 95: 9000, 100: 3000},
    )
    prof = compute_gex_profile(100.0, calls_df, puts_df)
    assert prof.gex_regime == "NEGATIVE_GAMMA"
    assert prof.total_net_gex < 0
    assert prof.put_wall == 95.0
    assert prof.max_gamma_strike == 95.0
    assert "negative" in prof.strategy_bias.lower() or "breakout" in prof.strategy_bias.lower()


def test_gex_zero_gamma_flip_interpolation():
    # Equal OI and symmetric distance around spot=100 at 95 (put) and 105 (call) -> flip ~ 100
    calls_df, puts_df = _make_chain_pair(
        spot=100.0,
        call_oi_map={105: 5000},
        put_oi_map={95: 5000},
    )
    prof = compute_gex_profile(100.0, calls_df, puts_df)
    assert prof.zero_gamma_level is not None
    assert 95.0 < prof.zero_gamma_level < 105.0


def test_gex_handles_zero_dte_zero_iv_and_empty_chains():
    empty_prof = compute_gex_profile(100.0, pd.DataFrame(), pd.DataFrame())
    assert empty_prof.gex_regime == "NEUTRAL"
    assert empty_prof.total_net_gex == 0.0
    assert empty_prof.call_wall is None
    assert empty_prof.put_wall is None
    assert empty_prof.zero_gamma_level is None

    calls_df, puts_df = _make_chain_pair(
        spot=100.0,
        call_oi_map={100: 1000, 105: 0},
        put_oi_map={95: 500},
        dte=0,
        iv=0.0,
    )
    prof = compute_gex_profile(100.0, calls_df, puts_df)
    assert prof.total_abs_gex > 0
    assert prof.call_wall == 100.0
    assert prof.put_wall == 95.0


def test_rank_and_filter_offhours_last_price_fallback():
    """When bid/ask are 0.0 (off-hours yfinance), valid lastPrice + OI contracts qualify as last_trade."""
    df = pd.DataFrame([
        {
            "contractSymbol": "NVDA261218C00102000",
            "strike": 102.0,
            "dte": 21,
            "expiration": "2026-12-18",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 3.40,
            "volume": 0,
            "openInterest": 450,
            "impliedVolatility": 0.35,
        }
    ])
    suggestions, audit = rank_and_filter_contracts(
        df, option_type="CALL", spot_price=100.0, filter_cfg=OptionsFilterConfig(), risk_cfg=RiskManagementConfig()
    )
    assert len(suggestions) == 1
    sug = suggestions[0]
    assert sug.quote_mode == "last_trade"
    assert sug.ask == 3.40
    assert sug.mid_price == 3.40
    assert any("last traded price" in w.lower() for w in sug.risk_warnings)


def test_rank_and_filter_prefers_live_quotes_over_last_trade():
    df = pd.DataFrame([
        {
            "contractSymbol": "LIVE_C102",
            "strike": 102.0,
            "dte": 21,
            "expiration": "2026-12-18",
            "bid": 3.30,
            "ask": 3.50,
            "lastPrice": 3.40,
            "volume": 120,
            "openInterest": 500,
            "impliedVolatility": 0.35,
        },
        {
            "contractSymbol": "STALE_C100",
            "strike": 100.0,
            "dte": 21,
            "expiration": "2026-12-18",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 4.90,
            "volume": 0,
            "openInterest": 900,
            "impliedVolatility": 0.35,
        },
    ])
    suggestions, _ = rank_and_filter_contracts(
        df, option_type="CALL", spot_price=100.0, filter_cfg=OptionsFilterConfig(), risk_cfg=RiskManagementConfig()
    )
    assert len(suggestions) == 1
    assert suggestions[0].contract_symbol == "LIVE_C102"
    assert suggestions[0].quote_mode == "live_quote"


def test_high_risk_and_zero_dte_offhours_last_price_fallback():
    otm_df = pd.DataFrame([
        {
            "contractSymbol": "SPY261218C00106000",
            "strike": 106.0,
            "dte": 14,
            "expiration": "2026-12-18",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 1.25,
            "volume": 10,
            "openInterest": 800,
            "impliedVolatility": 0.35,
        },
        {
            "contractSymbol": "SPY261218C00110000",
            "strike": 110.0,
            "dte": 14,
            "expiration": "2026-12-18",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 0.45,
            "volume": 5,
            "openInterest": 400,
            "impliedVolatility": 0.35,
        },
    ])
    hr = build_high_risk_setup(
        otm_df, "CALL", spot_price=100.0,
        high_risk_cfg=HighRiskOptionsFilterConfig(),
        risk_cfg=RiskManagementConfig(),
    )
    assert hr is not None
    assert hr.quote_mode == "last_trade"
    assert hr.ask > 0

    zdte_df = pd.DataFrame([
        {
            "contractSymbol": "SPY261130C00100000",
            "strike": 100.0,
            "dte": 0,
            "expiration": "2026-11-30",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 1.40,
            "volume": 500,
            "openInterest": 2000,
            "impliedVolatility": 0.25,
        },
        {
            "contractSymbol": "SPY261130C00102000",
            "strike": 102.0,
            "dte": 0,
            "expiration": "2026-11-30",
            "bid": 0.0,
            "ask": 0.0,
            "lastPrice": 0.45,
            "volume": 300,
            "openInterest": 1500,
            "impliedVolatility": 0.25,
        },
    ])
    z = build_zero_dte_setup(
        zdte_df, "CALL", spot_price=100.0,
        zero_dte_cfg=ZeroDteOptionsFilterConfig(),
        risk_cfg=RiskManagementConfig(),
        symbol="SPY",
    )
    assert z is not None
    assert z.quote_mode == "last_trade"
    assert z.scalp_ask == 1.40


def test_suggest_options_attaches_gex_profile_and_notes():
    calls_df, puts_df = _make_chain_pair(
        spot=100.0,
        call_oi_map={100: 1000, 102: 2500, 105: 8000},
        put_oi_map={95: 400, 98: 300},
        dte=21,
        iv=0.35,
    )
    sig = TradeSignal(
        symbol="TEST",
        bias=BiasDirection.BULLISH,
        combined_score=0.65,
        confidence=0.65,
        confidence_tier=ConfidenceTier.HIGH,
        momentum_score=0.65,
        sentiment_score=0.1,
        is_earnings_blackout=False,
    )
    res = suggest_options(sig, 100.0, calls_df, puts_df)
    assert res.gex_profile is not None
    assert res.gex_profile["gex_regime"] == "POSITIVE_GAMMA"
    assert res.gex_profile["call_wall"] == 105.0
    assert res.single_leg_suggestions
    assert res.single_leg_suggestions[0].gex_regime == "POSITIVE_GAMMA"
