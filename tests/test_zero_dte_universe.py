from config import ZERO_DTE_UNIVERSE


def test_zero_dte_universe_covers_liquid_index_etfs_and_large_caps():
    assert {"SPY", "QQQ", "DIA", "IWM", "XLF", "TLT", "GLD"}.issubset(ZERO_DTE_UNIVERSE)
    assert {"AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA"}.issubset(ZERO_DTE_UNIVERSE)
    assert len(ZERO_DTE_UNIVERSE) >= 25
    assert len(ZERO_DTE_UNIVERSE) == len(set(ZERO_DTE_UNIVERSE))
