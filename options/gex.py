"""Dealer Gamma Exposure (GEX) analytics engine.

Computes strike-by-strike dealer Gamma Exposure (Calls +GEX, Puts -GEX),
Call Wall, Put Wall, Max Gamma Strike, Zero-Gamma Flip level, and regime
classification from live or delayed option chains.
"""

from dataclasses import dataclass, field, asdict
import math
from typing import Any, Dict, List, Optional

import pandas as pd


def _bs_gamma(
    spot: float,
    strike: float,
    dte: int,
    iv: float,
    risk_free_rate: float = 0.045,
) -> float:
    """Analytical Black-Scholes gamma per share (identical for European calls and puts)."""
    if spot <= 0 or strike <= 0 or dte < 0:
        return 0.0
    t = max((dte if dte > 0 else 0.5) / 365.0, 0.0005)
    sigma = float(iv) if iv and not math.isnan(iv) and iv > 0 else 0.30
    sigma = max(0.05, min(sigma, 5.0))
    sqrt_t = math.sqrt(t)
    try:
        d1 = (math.log(spot / strike) + (risk_free_rate + 0.5 * sigma * sigma) * t) / (sigma * sqrt_t)
        pdf_d1 = (1.0 / math.sqrt(2.0 * math.pi)) * math.exp(-0.5 * d1 * d1)
        gamma = pdf_d1 / (spot * sigma * sqrt_t)
        return gamma if math.isfinite(gamma) else 0.0
    except Exception:
        return 0.0


@dataclass
class GexStrikeLevel:
    strike: float
    call_gex: float
    put_gex: float
    net_gex: float
    abs_gex: float
    call_oi: int
    put_oi: int
    is_call_wall: bool = False
    is_put_wall: bool = False
    is_max_gamma: bool = False


@dataclass
class GexProfile:
    spot_price: float
    total_net_gex: float
    total_net_gex_millions: float
    total_call_gex: float
    total_put_gex: float
    total_abs_gex: float
    gex_regime: str              # POSITIVE_GAMMA | NEGATIVE_GAMMA | NEUTRAL
    call_wall: Optional[float]
    put_wall: Optional[float]
    max_gamma_strike: Optional[float]
    zero_gamma_level: Optional[float]
    spot_vs_flip: str            # ABOVE_FLIP | BELOW_FLIP | AT_FLIP | UNKNOWN
    strategy_bias: str
    strikes: List[Dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def _safe_float(val: Any, default: float = 0.0) -> float:
    try:
        v = float(val)
        return v if math.isfinite(v) else default
    except (TypeError, ValueError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    try:
        v = float(val)
        return int(v) if math.isfinite(v) and v > 0 else default
    except (TypeError, ValueError):
        return default


def _compute_zero_gamma_flip(
    sorted_levels: List[Dict[str, Any]],
    spot_price: float,
) -> Optional[float]:
    """Find the strike level where strike-level net GEX crosses zero closest to spot."""
    nonzero = [lvl for lvl in sorted_levels if lvl["abs_gex"] > 0 and lvl["net_gex"] != 0.0]
    if len(nonzero) < 2:
        return None

    crossings: List[float] = []
    for i in range(len(nonzero) - 1):
        a = nonzero[i]
        b = nonzero[i + 1]
        g1 = a["net_gex"]
        g2 = b["net_gex"]
        if (g1 < 0 < g2) or (g1 > 0 > g2):
            k1 = a["strike"]
            k2 = b["strike"]
            frac = abs(g1) / (abs(g1) + abs(g2))
            crossings.append(round(k1 + (k2 - k1) * frac, 2))

    if not crossings:
        return None
    return min(crossings, key=lambda x: abs(x - spot_price))


def compute_gex_profile(
    spot_price: float,
    calls_df: Optional[pd.DataFrame],
    puts_df: Optional[pd.DataFrame],
    risk_free_rate: float = 0.045,
    max_strikes_around_spot: int = 40,
) -> GexProfile:
    """Calculate Dealer Gamma Exposure (GEX) profile from option chains.

    Uses standard dealer positioning convention:
    - Dealers assumed net long Calls (+Gamma) and net short Puts (-Gamma).
    - Dollar GEX per 1% move = +/- Gamma * OI * 100 * Spot^2 * 0.01.
    """
    if spot_price <= 0:
        return GexProfile(
            spot_price=0.0,
            total_net_gex=0.0,
            total_net_gex_millions=0.0,
            total_call_gex=0.0,
            total_put_gex=0.0,
            total_abs_gex=0.0,
            gex_regime="NEUTRAL",
            call_wall=None,
            put_wall=None,
            max_gamma_strike=None,
            zero_gamma_level=None,
            spot_vs_flip="UNKNOWN",
            strategy_bias="Insufficient price data to compute dealer gamma exposure.",
            strikes=[],
        )

    by_strike: Dict[float, Dict[str, Any]] = {}

    def _accumulate(df: Optional[pd.DataFrame], is_call: bool) -> None:
        if df is None or df.empty or "strike" not in df.columns:
            return
        for _, row in df.iterrows():
            strike = _safe_float(row.get("strike"))
            if strike <= 0:
                continue
            oi = _safe_int(row.get("openInterest", row.get("open_interest", 0)))
            dte = max(0, _safe_int(row.get("dte", 14), 14))
            iv = _safe_float(row.get("impliedVolatility", 0.30), 0.30)
            if iv > 5.0:
                iv = iv / 100.0

            entry = by_strike.setdefault(
                strike,
                {
                    "strike": strike,
                    "call_gex": 0.0,
                    "put_gex": 0.0,
                    "call_oi": 0,
                    "put_oi": 0,
                },
            )
            if oi <= 0:
                continue
            gamma = _bs_gamma(spot_price, strike, dte, iv, risk_free_rate)
            gex_val = gamma * oi * 100.0 * (spot_price ** 2) * 0.01
            if is_call:
                entry["call_gex"] += gex_val
                entry["call_oi"] += oi
            else:
                entry["put_gex"] -= gex_val
                entry["put_oi"] += oi

    _accumulate(calls_df, is_call=True)
    _accumulate(puts_df, is_call=False)

    if not by_strike:
        return GexProfile(
            spot_price=round(spot_price, 2),
            total_net_gex=0.0,
            total_net_gex_millions=0.0,
            total_call_gex=0.0,
            total_put_gex=0.0,
            total_abs_gex=0.0,
            gex_regime="NEUTRAL",
            call_wall=None,
            put_wall=None,
            max_gamma_strike=None,
            zero_gamma_level=None,
            spot_vs_flip="UNKNOWN",
            strategy_bias="No open interest data available for GEX profile.",
            strikes=[],
        )

    levels: List[Dict[str, Any]] = []
    total_call_gex = 0.0
    total_put_gex = 0.0
    total_abs_gex = 0.0

    for strike in sorted(by_strike.keys()):
        item = by_strike[strike]
        cg = item["call_gex"]
        pg = item["put_gex"]
        ng = cg + pg
        ag = abs(cg) + abs(pg)
        total_call_gex += cg
        total_put_gex += pg
        total_abs_gex += ag
        levels.append({
            "strike": round(strike, 2),
            "call_gex": round(cg, 2),
            "put_gex": round(pg, 2),
            "net_gex": round(ng, 2),
            "abs_gex": round(ag, 2),
            "call_oi": item["call_oi"],
            "put_oi": item["put_oi"],
            "is_call_wall": False,
            "is_put_wall": False,
            "is_max_gamma": False,
        })

    call_candidates = [lvl for lvl in levels if lvl["call_gex"] > 0]
    put_candidates = [lvl for lvl in levels if lvl["put_gex"] < 0]
    abs_candidates = [lvl for lvl in levels if lvl["abs_gex"] > 0]

    call_wall = max(call_candidates, key=lambda x: x["call_gex"])["strike"] if call_candidates else None
    put_wall = min(put_candidates, key=lambda x: x["put_gex"])["strike"] if put_candidates else None
    max_gamma_strike = max(abs_candidates, key=lambda x: x["abs_gex"])["strike"] if abs_candidates else None

    for lvl in levels:
        if call_wall is not None and lvl["strike"] == call_wall:
            lvl["is_call_wall"] = True
        if put_wall is not None and lvl["strike"] == put_wall:
            lvl["is_put_wall"] = True
        if max_gamma_strike is not None and lvl["strike"] == max_gamma_strike:
            lvl["is_max_gamma"] = True

    total_net_gex = total_call_gex + total_put_gex
    total_net_gex_m = round(total_net_gex / 1_000_000.0, 2)
    net_ratio = (total_net_gex / total_abs_gex) if total_abs_gex > 0 else 0.0

    if net_ratio > 0.05:
        gex_regime = "POSITIVE_GAMMA"
    elif net_ratio < -0.05:
        gex_regime = "NEGATIVE_GAMMA"
    else:
        gex_regime = "NEUTRAL"

    zero_gamma_level = _compute_zero_gamma_flip(levels, spot_price)
    if zero_gamma_level is None:
        spot_vs_flip = "UNKNOWN"
    elif abs(spot_price - zero_gamma_level) / max(spot_price, 1e-6) <= 0.0025:
        spot_vs_flip = "AT_FLIP"
    elif spot_price > zero_gamma_level:
        spot_vs_flip = "ABOVE_FLIP"
    else:
        spot_vs_flip = "BELOW_FLIP"

    cw_str = f"${call_wall:.2f}" if call_wall is not None else "N/A"
    pw_str = f"${put_wall:.2f}" if put_wall is not None else "N/A"
    flip_str = f"${zero_gamma_level:.2f}" if zero_gamma_level is not None else "N/A"

    if gex_regime == "POSITIVE_GAMMA":
        strategy_bias = (
            f"Positive GEX (pinning / dampened vol): Dealers hedge against swings. "
            f"Favor defined-risk debit spreads or targets toward Call Wall {cw_str}; "
            f"Put Wall support at {pw_str}."
        )
    elif gex_regime == "NEGATIVE_GAMMA":
        strategy_bias = (
            f"Negative GEX (breakout / expanded vol): Dealers hedge with momentum. "
            f"High-gamma single-leg Calls/Puts and OTM moonshots favored if price extends past Flip {flip_str} / Put Wall {pw_str}."
        )
    else:
        strategy_bias = (
            f"Balanced GEX around Flip {flip_str}: Watch Call Wall {cw_str} and Put Wall {pw_str} for breakout direction."
        )

    # Trim strikes list to strikes nearest spot for concise UI charts
    if len(levels) > max_strikes_around_spot:
        levels_sorted_by_dist = sorted(levels, key=lambda x: abs(x["strike"] - spot_price))
        kept_strikes = {x["strike"] for x in levels_sorted_by_dist[:max_strikes_around_spot]}
        # Always include walls so they remain visible on the chart
        for wall in (call_wall, put_wall, max_gamma_strike):
            if wall is not None:
                kept_strikes.add(wall)
        trimmed_levels = [lvl for lvl in levels if lvl["strike"] in kept_strikes]
    else:
        trimmed_levels = levels

    return GexProfile(
        spot_price=round(spot_price, 2),
        total_net_gex=round(total_net_gex, 2),
        total_net_gex_millions=total_net_gex_m,
        total_call_gex=round(total_call_gex, 2),
        total_put_gex=round(total_put_gex, 2),
        total_abs_gex=round(total_abs_gex, 2),
        gex_regime=gex_regime,
        call_wall=call_wall,
        put_wall=put_wall,
        max_gamma_strike=max_gamma_strike,
        zero_gamma_level=zero_gamma_level,
        spot_vs_flip=spot_vs_flip,
        strategy_bias=strategy_bias,
        strikes=trimmed_levels,
    )
