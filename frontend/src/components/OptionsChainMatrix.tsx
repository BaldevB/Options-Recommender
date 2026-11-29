"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import {
  RefreshCw,
  AlertCircle,
  Search,
  Crosshair,
  TrendingUp,
  TrendingDown,
  Layers,
  Shield,
  HelpCircle,
  Copy,
  Check,
  Zap,
  Wallet,
  CheckCircle2,
  Activity,
  BarChart3,
} from "lucide-react";

const PayoffChart = dynamic(() => import("@/components/PayoffChart"), {
  ssr: false,
});
import { addOrConsolidatePosition, PaperTradePosition } from "../utils/paperSettlement";

interface OptionsChainMatrixProps {
  ticker: string;
  equity: number;
  riskPct: number;
}

export default function OptionsChainMatrix({
  ticker,
  equity,
  riskPct,
}: OptionsChainMatrixProps) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedExp, setSelectedExp] = useState<string>("");
  const [strikeRange, setStrikeRange] = useState<"near" | "all" | "itm" | "otm">("near");
  const [strikeSearch, setStrikeSearch] = useState<string>("");
  const [inspectedOption, setInspectedOption] = useState<any>(null);
  const [copied, setCopied] = useState(false);
  const [chainContracts, setChainContracts] = useState<number>(1);
  const [chainPaperToast, setChainPaperToast] = useState<string | null>(null);

  // Only the latest chain request may update state (ticker/expiration can change mid-flight)
  const chainRequestId = useRef(0);

  // Fetch options chain matrix from API
  const fetchChain = async (exp?: string) => {
    const requestId = ++chainRequestId.current;
    const isCurrent = () => requestId === chainRequestId.current;
    setLoading(true);
    setError(null);
    try {
      const url = `/api/options-chain?ticker=${encodeURIComponent(ticker)}${
        exp ? `&expiration=${encodeURIComponent(exp)}` : ""
      }`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Failed to load options chain for ${ticker}`);
      const json = await res.json();
      if (!isCurrent()) return;
      // Always retain returned data (name, spot price, expirations list)
      setData(json);
      if (json.selected_expiration) {
        setSelectedExp(json.selected_expiration);
      }
      if (json.error && (!json.strikes || json.strikes.length === 0)) {
        setError(json.error);
        return;
      }

      // Default inspected option to ATM Call if none selected or ticker changed
      if (json.strikes && json.strikes.length > 0) {
        const atmRow =
          json.strikes.find((s: any) => s.is_atm) ||
          json.strikes[Math.floor(json.strikes.length / 2)];
        if (atmRow?.call) {
          setInspectedOption({
            ...atmRow.call,
            strike: atmRow.strike,
            type: "CALL",
            dte: json.dte,
            expiration: json.selected_expiration,
            spotPrice: json.current_price,
          });
        }
      }
    } catch (err: any) {
      if (!isCurrent()) return;
      console.error(err);
      setError(err.message || "Failed to load options chain matrix");
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  useEffect(() => {
    // Drop the previous ticker's contract so a paper buy can't mix tickers
    setInspectedOption(null);
    fetchChain();
  }, [ticker]);

  const handleExpirationChange = (newExp: string) => {
    setSelectedExp(newExp);
    fetchChain(newExp);
  };

  // Filter strikes based on user selection
  const filteredStrikes = useMemo(() => {
    if (!data?.strikes || data.strikes.length === 0) return [];
    let list = [...data.strikes];

    // Search filter: direct search across strikes
    if (strikeSearch.trim()) {
      const term = strikeSearch.trim();
      const num = parseFloat(term);
      return list.filter((s) => {
        if (!isNaN(num) && Math.abs(s.strike - num) <= 15) return true;
        return s.strike.toString().includes(term);
      });
    }

    const atmIndex = list.findIndex((s) => s.is_atm);
    const validAtmIndex = atmIndex !== -1 ? atmIndex : Math.floor(list.length / 2);

    if (strikeRange === "near") {
      const start = Math.max(0, validAtmIndex - 10);
      const end = Math.min(list.length, validAtmIndex + 11);
      return list.slice(start, end);
    } else if (strikeRange === "itm") {
      const isPut = inspectedOption?.type === "PUT";
      return isPut
        ? list.filter((s) => s.is_itm_put || s.is_atm)
        : list.filter((s) => s.is_itm_call || s.is_atm);
    } else if (strikeRange === "otm") {
      const isPut = inspectedOption?.type === "PUT";
      return isPut
        ? list.filter((s) => !s.is_itm_put || s.is_atm)
        : list.filter((s) => !s.is_itm_call || s.is_atm);
    }

    return list;
  }, [data?.strikes, strikeRange, strikeSearch, inspectedOption?.type]);

  const analytics = data?.analytics || {};
  const gex = data?.gex || null;
  const spotPrice = data?.current_price || 0;

  const visibleGexStrikes = useMemo(() => {
    if (!gex?.strikes || gex.strikes.length === 0) return [];
    const list = [...gex.strikes];
    if (list.length <= 16) return list;
    let closestIdx = 0;
    let minDiff = Infinity;
    list.forEach((s: any, idx: number) => {
      const diff = Math.abs(s.strike - spotPrice);
      if (diff < minDiff) {
        minDiff = diff;
        closestIdx = idx;
      }
    });
    const start = Math.max(0, closestIdx - 7);
    return list.slice(start, Math.min(list.length, start + 15));
  }, [gex?.strikes, spotPrice]);

  const handleSelectContract = (row: any, type: "CALL" | "PUT") => {
    const contractData = type === "CALL" ? row.call : row.put;
    if (!contractData) return;
    setInspectedOption({
      ...contractData,
      strike: row.strike,
      type,
      dte: data?.dte || 0,
      expiration: data?.selected_expiration,
      spotPrice,
    });
  };

  const handleCopySymbol = (sym: string) => {
    if (!sym) return;
    navigator.clipboard.writeText(sym);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // Calculate position sizing for inspected contract
  const sizing = useMemo(() => {
    if (!inspectedOption) return { contracts: 1, totalRisk: 0, stopLoss: 0, breakeven: 0 };
    const ask = inspectedOption.ask || inspectedOption.mid || 1;
    const maxLossOne = ask * 100;
    const budget = equity * (riskPct / 100.0);
    const count = Math.max(1, Math.floor(budget / maxLossOne));
    const totalRisk = count * maxLossOne;
    const stopLoss = Math.max(0.01, ask * 0.5);
    const isCall = inspectedOption.type === "CALL";
    const breakeven = isCall ? inspectedOption.strike + ask : inspectedOption.strike - ask;
    return { contracts: count, totalRisk, stopLoss, breakeven };
  }, [inspectedOption, equity, riskPct]);

useEffect(() => {
    if (sizing.contracts) {
      setChainContracts(sizing.contracts);
    }
  }, [sizing.contracts]);

  const handlePaperTradeInspected = () => {
    if (!inspectedOption) return;
    try {
      const askPx = inspectedOption.ask || inspectedOption.mid || 1;
      const cost = askPx * 100 * chainContracts;
      const balanceStr = localStorage.getItem("options_paper_balance");
      const balance = balanceStr ? parseFloat(balanceStr) : 10000;
      if (cost > balance) {
        alert(`Insufficient virtual funds ($${balance.toFixed(2)}) for total cost of $${cost.toFixed(2)}.`);
        return;
      }
      const savedStr = localStorage.getItem("options_paper_positions");
      const positions = savedStr ? JSON.parse(savedStr) : [];
      const newPos: PaperTradePosition = {
        id: `pos-${Date.now()}`,
        ticker: ticker.toUpperCase(),
        contract: inspectedOption.contract,
        optionType: inspectedOption.type,
        strike: inspectedOption.strike,
        expiration: inspectedOption.expiration,
        dte: inspectedOption.dte || 30,
        entryPrice: askPx,
        contracts: chainContracts,
        totalCost: cost,
        enteredAt: new Date().toISOString(),
        currentPrice: askPx,
        status: "OPEN",
        targetProfitPrice: askPx * 1.5,
        stopLossPrice: askPx * 0.5,
        notes: "Executed from Chain Matrix Inspector",
      };
      const { updatedPositions, consolidated, totalQty, weightedPrice } = addOrConsolidatePosition(
        positions,
        newPos
      );
      localStorage.setItem("options_paper_positions", JSON.stringify(updatedPositions));
      localStorage.setItem("options_paper_balance", (balance - cost).toString());
      const toastMsg = consolidated
        ? `Consolidated into existing position: now holding ${totalQty}x ${ticker} $${inspectedOption.strike} ${inspectedOption.type} (avg entry $${weightedPrice.toFixed(2)})!`
        : `Bought ${chainContracts}x ${ticker} $${inspectedOption.strike} ${inspectedOption.type} for $${cost.toFixed(2)}!`;
      setChainPaperToast(toastMsg);
      setTimeout(() => setChainPaperToast(null), 4000);
    } catch (e) {
      console.error(e);
    }
  };

  return (
    <div className="space-y-6">
      {/* ----------------- TOP CONTROLS & EXPIRATIONS BAR ----------------- */}
      <div className="rounded-2xl border border-slate-800 bg-gradient-to-r from-[#0d1627] via-[#091120] to-[#0a1426] p-5 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-4">
          <div className="flex items-center space-x-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-cyan-500/20 text-cyan-400 border border-cyan-500/30">
              <Layers className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h2 className="text-xl font-black text-white">
                  {ticker} <span className="text-cyan-400">Options Chain</span>
                </h2>
                <span className="text-base font-bold text-slate-300">
                  ${spotPrice.toFixed(2)}
                </span>
                <span
                  className={`text-xs font-semibold ${
                    (data?.change_pct || 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                  }`}
                >
                  {(data?.change_pct || 0) >= 0 ? "+" : ""}
                  {(data?.change_pct || 0).toFixed(2)}%
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Full Strike Ladder &bull; Black-Scholes Greeks (&Delta;, &Gamma;, &Theta;, &nu;) &bull; Max Pain &bull; Expected Move
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={() => fetchChain(selectedExp)}
              disabled={loading}
              className="flex items-center space-x-1.5 rounded-lg border border-slate-700 bg-[#121c2e] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-cyan-400" : ""}`} />
              <span>Refresh Chain</span>
            </button>
          </div>
        </div>

        {/* Expirations Horizontally Scrollable Pills */}
        <div className="mt-4 flex items-center space-x-2 overflow-x-auto pb-1 text-xs">
          <span className="shrink-0 font-semibold text-slate-400 uppercase tracking-wider text-[11px]">
            Expirations:
          </span>
          {data?.available_expirations?.map((expItem: any) => {
            const isSelected = expItem.expiration === selectedExp;
            return (
              <button
                key={expItem.expiration}
                onClick={() => handleExpirationChange(expItem.expiration)}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                  isSelected
                    ? "bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/30"
                    : "bg-[#111a2c] text-slate-300 hover:bg-slate-800 hover:text-white border border-slate-800"
                }`}
              >
                {expItem.expiration}
                <span
                  className={`ml-1.5 text-[10px] ${
                    isSelected ? "text-slate-900" : "text-cyan-400 font-normal"
                  }`}
                >
                  ({expItem.dte}d)
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ----------------- ANALYTICS STRIP (EXPECTED MOVE, MAX PAIN, PCR) ----------------- */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {/* Expected Move */}
        <div className="rounded-xl border border-cyan-500/30 bg-[#0c1424] p-3.5 shadow-lg">
          <div className="flex items-center justify-between text-[11px] text-cyan-400 font-semibold uppercase tracking-wider">
            <span>🎯 Expected Move</span>
            <span className="rounded bg-cyan-950 px-1.5 py-0.5 text-[10px] text-cyan-300">
              {data?.dte} DTE
            </span>
          </div>
          <div className="mt-1 text-lg font-black text-white">
            &plusmn;${analytics.expected_move?.toFixed(2) || "0.00"}
            <span className="ml-1 text-xs font-semibold text-cyan-300">
              (&plusmn;{analytics.expected_move_pct?.toFixed(1) || "0.0"}%)
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-400 font-mono">
            Range: ${analytics.expected_range_low != null ? analytics.expected_range_low.toFixed(2) : spotPrice.toFixed(2)} &ndash; ${analytics.expected_range_high != null ? analytics.expected_range_high.toFixed(2) : spotPrice.toFixed(2)}
          </div>
        </div>

        {/* Max Pain Strike */}
        <div className="rounded-xl border border-purple-500/30 bg-[#140e24] p-3.5 shadow-lg">
          <div className="flex items-center justify-between text-[11px] text-purple-400 font-semibold uppercase tracking-wider">
            <span>📌 Max Pain Strike</span>
            <span className="rounded bg-purple-950 px-1.5 py-0.5 text-[10px] text-purple-300">
              Expiry Pin
            </span>
          </div>
          <div className="mt-1 text-lg font-black text-white">
            ${analytics.max_pain?.toFixed(2) || "0.00"}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            {spotPrice > (analytics.max_pain || 0)
              ? `$${(spotPrice - (analytics.max_pain || 0)).toFixed(2)} above Max Pain`
              : `$${((analytics.max_pain || 0) - spotPrice).toFixed(2)} below Max Pain`}
          </div>
        </div>

        {/* Put / Call Ratio */}
        <div className="rounded-xl border border-indigo-500/30 bg-[#0d1226] p-3.5 shadow-lg">
          <div className="flex items-center justify-between text-[11px] text-indigo-400 font-semibold uppercase tracking-wider">
            <span>⚖️ Put / Call Ratio</span>
            <span className="rounded bg-indigo-950 px-1.5 py-0.5 text-[10px] text-indigo-300">
              Sentiment
            </span>
          </div>
          <div className="mt-1 text-lg font-black text-white">
            {analytics.pcr_volume?.toFixed(2) || "1.00"}
            <span className="ml-2 text-xs font-semibold text-slate-400">
              (OI: {analytics.pcr_oi?.toFixed(2) || "1.00"})
            </span>
          </div>
          <div className="mt-1 text-[11px] font-semibold text-indigo-300">
            {analytics.pcr_bias || "Neutral"}
          </div>
        </div>

        {/* Total Volumes */}
        <div className="rounded-xl border border-slate-800 bg-[#0c1322] p-3.5 shadow-lg">
          <div className="flex items-center justify-between text-[11px] text-slate-400 font-semibold uppercase tracking-wider">
            <span>📊 Total Chain Volume</span>
            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
              Flow
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between text-xs">
            <span className="font-bold text-emerald-400">
              Calls: {analytics.total_call_volume?.toLocaleString() || 0}
            </span>
            <span className="font-bold text-rose-400">
              Puts: {analytics.total_put_volume?.toLocaleString() || 0}
            </span>
          </div>
          <div className="mt-1.5 text-[10px] text-slate-400 flex justify-between">
            <span>Call OI: {analytics.total_call_oi?.toLocaleString() || 0}</span>
            <span>Put OI: {analytics.total_put_oi?.toLocaleString() || 0}</span>
          </div>
        </div>
      </div>

      {/* ----------------- DEALER GAMMA EXPOSURE (GEX) PROFILE ----------------- */}
      {gex && (
        <div className="rounded-2xl border border-purple-500/35 bg-gradient-to-br from-[#110e24] via-[#0b1324] to-[#080d18] p-5 shadow-2xl">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3.5">
            <div className="flex items-center space-x-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-purple-500/20 text-purple-300 border border-purple-500/35">
                <Activity className="h-4 w-4" />
              </div>
              <div>
                <div className="flex items-center space-x-2">
                  <h3 className="text-sm font-black uppercase tracking-wider text-white">
                    Dealer Gamma Exposure (GEX) Profile
                  </h3>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[10px] font-black border ${
                      gex.gex_regime === "POSITIVE_GAMMA"
                        ? "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        : gex.gex_regime === "NEGATIVE_GAMMA"
                        ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
                        : "bg-slate-800 text-slate-300 border-slate-700"
                    }`}
                  >
                    {gex.gex_regime === "POSITIVE_GAMMA"
                      ? "+GEX PINNING REGIME"
                      : gex.gex_regime === "NEGATIVE_GAMMA"
                      ? "-GEX VOLATILITY EXPANSION"
                      : "NEUTRAL GAMMA"}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-300">{gex.strategy_bias}</p>
              </div>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-slate-800 bg-[#080d18] p-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Net GEX (All Strikes)</div>
              <div className={`mt-1 text-lg font-black font-mono ${(gex.total_net_gex_millions || 0) >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                {(gex.total_net_gex_millions || 0) >= 0 ? "+" : ""}
                {(gex.total_net_gex_millions || 0).toFixed(2)}M
              </div>
              <div className="mt-0.5 text-[10px] text-slate-400">Dealer Net Gamma / 1% Move</div>
            </div>

            <div className="rounded-xl border border-emerald-500/30 bg-[#081512] p-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Call Wall (Resistance)</div>
              <div className="mt-1 text-lg font-black font-mono text-white">
                {gex.call_wall != null ? `$${gex.call_wall.toFixed(2)}` : "N/A"}
              </div>
              <div className="mt-0.5 text-[10px] text-emerald-300/80">
                Max Positive Gamma Magnet
              </div>
            </div>

            <div className="rounded-xl border border-rose-500/30 bg-[#170b11] p-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-rose-400">Put Wall (Support)</div>
              <div className="mt-1 text-lg font-black font-mono text-white">
                {gex.put_wall != null ? `$${gex.put_wall.toFixed(2)}` : "N/A"}
              </div>
              <div className="mt-0.5 text-[10px] text-rose-300/80">
                Max Negative Gamma Support
              </div>
            </div>

            <div className="rounded-xl border border-amber-500/30 bg-[#171209] p-3">
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-400">Zero-Gamma Flip</div>
              <div className="mt-1 text-lg font-black font-mono text-white">
                {gex.zero_gamma_level != null ? `$${gex.zero_gamma_level.toFixed(2)}` : "N/A"}
              </div>
              <div className="mt-0.5 text-[10px] text-amber-300/90 font-semibold">
                Spot vs Flip: {gex.spot_vs_flip ? gex.spot_vs_flip.replace("_", " ") : "N/A"}
              </div>
            </div>
          </div>

          {/* Strike-by-Strike Net GEX Bar Visualization */}
          {visibleGexStrikes.length > 0 && (() => {
            const maxAbs = Math.max(
              1e-6,
              ...visibleGexStrikes.map((s: any) => Math.abs(s.net_gex || 0))
            );
            return (
              <div className="mt-4 rounded-xl border border-slate-800/90 bg-[#070c16] p-3.5">
                <div className="mb-2.5 flex items-center justify-between text-[11px] text-slate-400">
                  <span className="flex items-center space-x-1.5 font-bold uppercase tracking-wider text-purple-300">
                    <BarChart3 className="h-3.5 w-3.5 text-purple-400" />
                    <span>Net Gamma Exposure by Strike (Spot ${spotPrice.toFixed(2)})</span>
                  </span>
                  <div className="flex items-center space-x-3 text-[10px]">
                    <span className="text-emerald-400">■ +GEX (Call Wall / Pin)</span>
                    <span className="text-rose-400">■ -GEX (Put Wall / Accel)</span>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 text-[11px] font-mono">
                  {visibleGexStrikes.map((lvl: any) => {
                    const val = lvl.net_gex || 0;
                    const pct = Math.min(100, Math.round((Math.abs(val) / maxAbs) * 100));
                    const isPos = val >= 0;
                    const isCW = gex.call_wall != null && Math.abs(lvl.strike - gex.call_wall) < 0.01;
                    const isPW = gex.put_wall != null && Math.abs(lvl.strike - gex.put_wall) < 0.01;
                    const isMG = gex.max_gamma_strike != null && Math.abs(lvl.strike - gex.max_gamma_strike) < 0.01;
                    const isNearSpot = Math.abs(lvl.strike - spotPrice) <= Math.max(0.5, spotPrice * 0.008);
                    return (
                      <div key={lvl.strike} className={`flex items-center space-x-2 rounded px-2 py-1 ${isNearSpot ? "bg-amber-500/10 border border-amber-500/30" : "bg-[#0b1220]"}`}>
                        <span className="w-14 shrink-0 font-bold text-white">${lvl.strike.toFixed(0)}</span>
                        <div className="flex-1 h-2 rounded-full bg-slate-800/90 overflow-hidden">
                          <div
                            className={`h-full rounded-full ${isPos ? "bg-emerald-500" : "bg-rose-500"}`}
                            style={{ width: `${Math.max(4, pct)}%` }}
                          />
                        </div>
                        <span className={`w-16 shrink-0 text-right ${isPos ? "text-emerald-400" : "text-rose-400"}`}>
                          {isPos ? "+" : ""}{(val / 1e6).toFixed(2)}M
                        </span>
                        <span className="w-8 shrink-0 text-right text-[9px] font-sans font-black">
                          {isCW ? <span className="text-emerald-300">CW</span> : isPW ? <span className="text-rose-300">PW</span> : isMG ? <span className="text-purple-300">MG</span> : ""}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* ----------------- FILTER AND SEARCH BAR ----------------- */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800/80 bg-[#0a101d] px-4 py-2.5 text-xs">
        <div className="flex items-center space-x-2">
          <span className="text-slate-400 font-semibold">Strike Filter:</span>
          {(
            [
              { id: "near", label: "Near ATM (&plusmn;10)" },
              { id: "all", label: "All Strikes" },
              { id: "itm", label: "ITM Only" },
              { id: "otm", label: "OTM Only" },
            ] as const
          ).map((filter) => (
            <button
              key={filter.id}
              onClick={() => setStrikeRange(filter.id)}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
                strikeRange === filter.id
                  ? "bg-slate-700 text-white"
                  : "bg-slate-900 text-slate-400 hover:text-white"
              }`}
            >
              {filter.label}
            </button>
          ))}
        </div>

        <div className="flex items-center space-x-4">
          <div className="relative w-44">
            <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              placeholder="Search strike..."
              value={strikeSearch}
              onChange={(e) => setStrikeSearch(e.target.value)}
              className="w-full rounded-md border border-slate-800 bg-[#080d18] py-1 pl-8 pr-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Color legend */}
          <div className="hidden items-center space-x-3 text-[11px] text-slate-400 sm:flex">
            <span className="flex items-center space-x-1">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              <span>Call ITM</span>
            </span>
            <span className="flex items-center space-x-1">
              <span className="h-2 w-2 rounded-full bg-rose-500" />
              <span>Put ITM</span>
            </span>
            <span className="flex items-center space-x-1">
              <span className="h-2 w-2 rounded-full bg-amber-400" />
              <span>ATM Strike</span>
            </span>
          </div>
        </div>
      </div>

      {/* ----------------- MAIN OPTIONS CHAIN LADDER TABLE ----------------- */}
      <div className="rounded-2xl border border-slate-800 bg-[#090e1a] shadow-2xl overflow-hidden">
        {loading ? (
          <div className="flex h-72 items-center justify-center">
            <div className="text-center text-slate-400 text-sm">
              <RefreshCw className="mx-auto mb-2 h-6 w-6 animate-spin text-cyan-400" />
              Loading complete option chain matrix for {ticker} ({selectedExp})...
            </div>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center p-12 text-center">
            <div className="rounded-full bg-rose-500/10 p-3 text-rose-400 mb-3 border border-rose-500/20">
              <AlertCircle className="h-6 w-6" />
            </div>
            <h4 className="text-base font-bold text-white mb-1">Options Chain Unavailable</h4>
            <p className="text-sm text-rose-300 max-w-md mb-4">{error}</p>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <button
                onClick={() => fetchChain(selectedExp)}
                disabled={loading}
                className="flex items-center space-x-2 rounded-lg bg-cyan-500 px-4 py-2 text-xs font-bold text-slate-950 shadow-lg shadow-cyan-500/20 hover:bg-cyan-400 transition"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                <span>Retry Fetching Chain</span>
              </button>
              {data?.available_expirations && data.available_expirations.length > 1 && (
                <div className="flex items-center space-x-1.5 text-xs text-slate-400">
                  <span>or try:</span>
                  {data.available_expirations.slice(0, 3).map((expItem: any) => (
                    <button
                      key={expItem.expiration}
                      onClick={() => handleExpirationChange(expItem.expiration)}
                      className="rounded bg-slate-800 px-2 py-1 text-xs text-cyan-300 hover:bg-slate-700 font-mono"
                    >
                      {expItem.expiration}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : filteredStrikes.length === 0 ? (
          <div className="flex flex-col items-center justify-center p-12 text-center">
            <p className="text-sm text-slate-400 mb-3">No strikes matching your current filter.</p>
            <button
              onClick={() => {
                setStrikeSearch("");
                setStrikeRange("all");
              }}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-cyan-300 hover:bg-slate-700 transition"
            >
              Reset Filters (Show All Strikes)
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-center text-xs border-collapse">
              <thead>
                {/* Top Header Label */}
                <tr className="border-b border-slate-800 bg-[#0c1424] text-[11px] uppercase font-bold tracking-wider">
                  <th colSpan={7} className="py-2 text-emerald-400 bg-emerald-950/20 border-r border-slate-800">
                    CALLS (Click to inspect)
                  </th>
                  <th colSpan={2} className="py-2 text-white bg-slate-900 border-r border-l border-slate-800">
                    STRIKE / NET GEX
                  </th>
                  <th colSpan={7} className="py-2 text-rose-400 bg-rose-950/20 border-l border-slate-800">
                    PUTS (Click to inspect)
                  </th>
                </tr>

                {/* Column Headers */}
                <tr className="border-b border-slate-800 bg-[#070c17] text-[10px] text-slate-400 font-mono uppercase">
                  {/* Calls columns */}
                  <th className="py-2 px-1 text-right">Delta</th>
                  <th className="py-2 px-1 text-right">Gamma</th>
                  <th className="py-2 px-1 text-right">Theta</th>
                  <th className="py-2 px-1 text-right">IV%</th>
                  <th className="py-2 px-1 text-right">Vol</th>
                  <th className="py-2 px-1 text-right">OI</th>
                  <th className="py-2 px-2 text-right border-r border-slate-800">Bid / Ask</th>

                  {/* Strike center column */}
                  <th className="py-2 px-3 text-center bg-slate-900/60 text-white font-bold border-l border-slate-800">
                    Strike
                  </th>
                  <th className="py-2 px-2 text-center bg-slate-900/60 text-purple-300 font-bold border-r border-slate-800">
                    Net GEX
                  </th>

                  {/* Puts columns */}
                  <th className="py-2 px-2 text-left border-l border-slate-800">Bid / Ask</th>
                  <th className="py-2 px-1 text-left">OI</th>
                  <th className="py-2 px-1 text-left">Vol</th>
                  <th className="py-2 px-1 text-left">IV%</th>
                  <th className="py-2 px-1 text-left">Theta</th>
                  <th className="py-2 px-1 text-left">Gamma</th>
                  <th className="py-2 px-1 text-left">Delta</th>
                </tr>
              </thead>

              <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                {filteredStrikes.map((row: any) => {
                  const isAtm = row.is_atm;
                  const isMaxPain = Math.abs(row.strike - (analytics.max_pain || 0)) < 0.01;
                  const c = row.call;
                  const p = row.put;

                  const isInspectedCall =
                    inspectedOption &&
                    inspectedOption.type === "CALL" &&
                    inspectedOption.strike === row.strike;
                  const isInspectedPut =
                    inspectedOption &&
                    inspectedOption.type === "PUT" &&
                    inspectedOption.strike === row.strike;

                  return (
                    <tr
                      key={row.strike}
                      className={`transition ${
                        isAtm
                          ? "bg-amber-950/20 border-y border-amber-500/40"
                          : "hover:bg-slate-800/40"
                      }`}
                    >
                      {/* CALL SIDE */}
                      {c ? (
                        <>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className={`py-2 px-1 text-right font-bold cursor-pointer ${
                              isInspectedCall
                                ? "bg-cyan-500/30 text-cyan-200"
                                : row.is_itm_call
                                ? "bg-emerald-950/25 text-emerald-300"
                                : "text-slate-300"
                            }`}
                          >
                            {c.delta > 0 ? "+" : ""}
                            {c.delta.toFixed(3)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className="py-2 px-1 text-right text-slate-400 cursor-pointer"
                          >
                            {c.gamma.toFixed(3)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className="py-2 px-1 text-right text-rose-300/80 cursor-pointer"
                          >
                            ${c.theta.toFixed(2)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className="py-2 px-1 text-right text-slate-300 cursor-pointer"
                          >
                            {c.iv_pct.toFixed(1)}%
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className="py-2 px-1 text-right text-slate-400 cursor-pointer"
                          >
                            {c.volume.toLocaleString()}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className="py-2 px-1 text-right text-slate-400 cursor-pointer"
                          >
                            {c.open_interest.toLocaleString()}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "CALL")}
                            className={`py-2 px-2 text-right border-r border-slate-800 font-semibold cursor-pointer ${
                              isInspectedCall ? "bg-cyan-500/30 text-white" : "text-cyan-300"
                            }`}
                          >
                            ${c.bid.toFixed(2)} / ${c.ask.toFixed(2)}
                          </td>
                        </>
                      ) : (
                        <td colSpan={7} className="border-r border-slate-800 text-slate-600">
                          -
                        </td>
                      )}

                      {/* STRIKE CENTER COLUMN */}
                      <td
                        className={`py-2 px-2 font-bold text-center border-l border-slate-800 ${
                          isAtm
                            ? "bg-amber-500/20 text-amber-300 font-black"
                            : isMaxPain
                            ? "bg-purple-900/30 text-purple-200"
                            : "bg-[#0c1322] text-white"
                        }`}
                      >
                        <div className="flex items-center justify-center space-x-1">
                          <span>${row.strike.toFixed(2)}</span>
                          {isAtm && (
                            <span className="rounded bg-amber-400 px-1 py-0.2 text-[9px] font-black text-slate-950">
                              ATM
                            </span>
                          )}
                          {isMaxPain && (
                            <span className="rounded bg-purple-500 px-1 py-0.2 text-[9px] font-black text-white">
                              PAIN
                            </span>
                          )}
                        </div>
                      </td>

                      {/* NET GEX CENTER COLUMN */}
                      <td className="py-2 px-2 text-center bg-[#0c1322] border-r border-slate-800 font-mono text-[10px]">
                        <div className="flex items-center justify-center space-x-1">
                          {row.net_gex !== undefined && row.net_gex !== null ? (
                            <span className={row.net_gex >= 0 ? "text-emerald-400 font-semibold" : "text-rose-400 font-semibold"}>
                              {row.net_gex >= 0 ? "+" : ""}
                              {Math.abs(row.net_gex) >= 1e6
                                ? `${(row.net_gex / 1e6).toFixed(2)}M`
                                : `${(row.net_gex / 1e3).toFixed(0)}K`}
                            </span>
                          ) : (
                            <span className="text-slate-600">-</span>
                          )}
                          {row.is_call_wall && (
                            <span className="rounded bg-emerald-500/20 border border-emerald-500/40 px-1 text-[8px] font-black text-emerald-300">
                              CW
                            </span>
                          )}
                          {row.is_put_wall && (
                            <span className="rounded bg-rose-500/20 border border-rose-500/40 px-1 text-[8px] font-black text-rose-300">
                              PW
                            </span>
                          )}
                          {!row.is_call_wall && !row.is_put_wall && row.is_max_gamma && (
                            <span className="rounded bg-purple-500/20 border border-purple-500/40 px-1 text-[8px] font-black text-purple-300">
                              MG
                            </span>
                          )}
                        </div>
                      </td>

                      {/* PUT SIDE */}
                      {p ? (
                        <>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className={`py-2 px-2 text-left border-l border-slate-800 font-semibold cursor-pointer ${
                              isInspectedPut ? "bg-cyan-500/30 text-white" : "text-rose-300"
                            }`}
                          >
                            ${p.bid.toFixed(2)} / ${p.ask.toFixed(2)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className="py-2 px-1 text-left text-slate-400 cursor-pointer"
                          >
                            {p.open_interest.toLocaleString()}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className="py-2 px-1 text-left text-slate-400 cursor-pointer"
                          >
                            {p.volume.toLocaleString()}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className="py-2 px-1 text-left text-slate-300 cursor-pointer"
                          >
                            {p.iv_pct.toFixed(1)}%
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className="py-2 px-1 text-left text-rose-300/80 cursor-pointer"
                          >
                            ${p.theta.toFixed(2)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className="py-2 px-1 text-left text-slate-400 cursor-pointer"
                          >
                            {p.gamma.toFixed(3)}
                          </td>
                          <td
                            onClick={() => handleSelectContract(row, "PUT")}
                            className={`py-2 px-1 text-left font-bold cursor-pointer ${
                              isInspectedPut
                                ? "bg-cyan-500/30 text-cyan-200"
                                : row.is_itm_put
                                ? "bg-rose-950/25 text-rose-300"
                                : "text-slate-300"
                            }`}
                          >
                            {p.delta.toFixed(3)}
                          </td>
                        </>
                      ) : (
                        <td colSpan={7} className="border-l border-slate-800 text-slate-600">
                          -
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ----------------- CONTRACT INSPECTOR & PAYOFF PROFILE ----------------- */}
      {inspectedOption && (
        <div className="rounded-2xl border border-cyan-500/40 bg-gradient-to-br from-[#0a1426] via-[#091122] to-[#0d172a] p-6 shadow-2xl">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/80 pb-4">
            <div>
              <div className="flex items-center space-x-2">
                <span
                  className={`rounded px-2.5 py-0.5 text-xs font-black uppercase tracking-wider ${
                    inspectedOption.type === "CALL"
                      ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                      : "bg-rose-500/20 text-rose-400 border border-rose-500/30"
                  }`}
                >
                  {inspectedOption.type} CONTRACT
                </span>
                <span className="text-sm font-bold text-white font-mono">
                  ${inspectedOption.strike.toFixed(2)} STRIKE
                </span>
                <span className="text-xs text-slate-400">
                  Exp: {inspectedOption.expiration} ({inspectedOption.dte}d DTE)
                </span>
              </div>
              <h3 className="mt-1.5 flex items-center space-x-2 text-base font-bold text-slate-200 font-mono">
                <span>{inspectedOption.contract}</span>
                <button
                  onClick={() => handleCopySymbol(inspectedOption.contract)}
                  className="rounded p-1 text-slate-400 hover:text-white"
                  title="Copy contract symbol"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                </button>
              </h3>
            </div>

            <div className="flex items-center space-x-4 text-xs">
              <div className="text-right">
                <div className="text-slate-400">Bid / Ask</div>
                <div className="text-base font-bold text-white">
                  ${inspectedOption.bid.toFixed(2)} / ${inspectedOption.ask.toFixed(2)}
                </div>
              </div>
              <div className="text-right">
                <div className="text-slate-400">Mid Price</div>
                <div className="text-base font-bold text-cyan-400">
                  ${inspectedOption.mid.toFixed(2)}
                </div>
              </div>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Greeks & Risk Breakdown */}
            <div className="space-y-4">
              {/* Greeks Cockpit */}
              <div className="rounded-xl border border-slate-800 bg-[#070d18] p-4">
                <h4 className="mb-3 text-xs font-bold uppercase tracking-wider text-cyan-400">
                  Black-Scholes Greeks Cockpit
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="rounded-lg bg-[#0e1628] p-2.5">
                    <span className="text-[10px] text-slate-400 block">Delta (&Delta;)</span>
                    <strong className="text-sm font-mono text-cyan-300">
                      {inspectedOption.delta > 0 ? "+" : ""}
                      {inspectedOption.delta.toFixed(3)}
                    </strong>
                    <span className="text-[10px] text-slate-500 block mt-0.5">
                      ~{Math.round(Math.abs(inspectedOption.delta) * 100)} share equiv
                    </span>
                  </div>

                  <div className="rounded-lg bg-[#0e1628] p-2.5">
                    <span className="text-[10px] text-slate-400 block">Gamma (&Gamma;)</span>
                    <strong className="text-sm font-mono text-indigo-300">
                      {inspectedOption.gamma.toFixed(4)}
                    </strong>
                    <span className="text-[10px] text-slate-500 block mt-0.5">&Delta; per $1 move</span>
                  </div>

                  <div className="rounded-lg bg-[#0e1628] p-2.5">
                    <span className="text-[10px] text-slate-400 block">Theta (&Theta;)</span>
                    <strong className="text-sm font-mono text-rose-400">
                      ${inspectedOption.theta.toFixed(3)}
                    </strong>
                    <span className="text-[10px] text-slate-500 block mt-0.5">Decay per day</span>
                  </div>

                  <div className="rounded-lg bg-[#0e1628] p-2.5">
                    <span className="text-[10px] text-slate-400 block">Vega (&nu;)</span>
                    <strong className="text-sm font-mono text-amber-300">
                      ${inspectedOption.vega.toFixed(3)}
                    </strong>
                    <span className="text-[10px] text-slate-500 block mt-0.5">Per 1% IV shift</span>
                  </div>
                </div>
              </div>

              {/* Sizing & Capital Plan */}
              <div className="rounded-xl border border-slate-800 bg-[#070d18] p-4 text-xs">
                <h4 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-300">
                  Disciplined Trade Sizing (Equity: ${equity.toLocaleString()} &bull; Risk: {riskPct}%)
                </h4>
                <div className="grid grid-cols-2 gap-2 text-slate-300">
                  <div>
                    Suggested Sizing:{" "}
                    <strong className="text-cyan-400 font-bold">
                      {sizing.contracts} Contract{sizing.contracts > 1 ? "s" : ""}
                    </strong>
                  </div>
                  <div>
                    Max Capital Risk:{" "}
                    <strong className="text-rose-400 font-bold">
                      ${sizing.totalRisk.toFixed(0)}
                    </strong>
                  </div>
                  <div>
                    Breakeven at Expiry:{" "}
                    <strong className="text-amber-400 font-bold">
                      ${sizing.breakeven.toFixed(2)}
                    </strong>
                  </div>
                  <div>
                    50% Stop-Loss:{" "}
                    <strong className="text-white font-bold">
                      ${sizing.stopLoss.toFixed(2)}
                    </strong>
                  </div>
                </div>

                {/* Paper Trade with Amount of Contracts Controls */}
                <div className="mt-3 pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center space-x-2">
                    <span className="text-[11px] font-semibold text-slate-300">Contracts:</span>
                    <div className="flex items-center rounded border border-slate-700 bg-slate-900 px-1 py-0.5">
                      <button
                        type="button"
                        onClick={() => setChainContracts((c) => Math.max(1, c - 1))}
                        className="h-5 w-5 rounded bg-slate-800 text-xs font-bold text-slate-200 hover:text-white"
                      >
                        -
                      </button>
                      <input
                        type="number"
                        min="1"
                        max="500"
                        value={chainContracts}
                        onChange={(e) => setChainContracts(Math.max(1, parseInt(e.target.value) || 1))}
                        className="h-5 w-10 bg-transparent text-center font-mono text-xs font-bold text-cyan-300 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setChainContracts((c) => Math.min(500, c + 1))}
                        className="h-5 w-5 rounded bg-slate-800 text-xs font-bold text-slate-200 hover:text-white"
                      >
                        +
                      </button>
                    </div>
                    <span className="text-[11px] font-mono text-slate-400">
                      = ${(chainContracts * 100 * (inspectedOption.ask || inspectedOption.mid || 1)).toFixed(2)}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={handlePaperTradeInspected}
                    className="flex items-center space-x-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 active:scale-95 px-3 py-1.5 text-xs font-black text-slate-950 transition shadow-sm"
                  >
                    <Wallet className="h-3.5 w-3.5" />
                    <span>Paper Trade ({chainContracts}x)</span>
                  </button>
                </div>

                {chainPaperToast && (
                  <div className="mt-2 flex items-center space-x-1.5 text-[11px] text-emerald-400 font-bold bg-emerald-950/40 border border-emerald-500/30 rounded-lg p-2">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>{chainPaperToast}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Interactive Expiration Payoff Curve */}
            <div>
              <PayoffChart
                spotPrice={spotPrice}
                strike={inspectedOption.strike}
                askPrice={inspectedOption.ask || inspectedOption.mid || 1}
                optionType={inspectedOption.type}
                breakeven={sizing.breakeven}
                contracts={sizing.contracts}
                dte={inspectedOption.dte || data?.dte || 30}
                iv={inspectedOption.iv_pct || 35.0}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
