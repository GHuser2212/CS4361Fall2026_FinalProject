# Sample market data

Real CME futures bars for testing the parser and the engine. Regular trading hours only
(09:30 to 16:00 New York time). Prices are rounded to the 0.25 tick.

| File | Contract | Bars | Time column |
|---|---|---|---|
| `NQ1_1m_2026-12-01_RTH.csv` | Nasdaq-100 E-mini (NQ), front month | 390 x 1 min | ISO 8601 with offset |
| `ES1_1m_2026-12-01_RTH.csv` | S&P 500 E-mini (ES), front month | 390 x 1 min | ISO 8601 with offset |
| `NQ1_5m_2026-11-30_to_12-02_RTH.csv` | NQ, 3 sessions | 234 x 5 min | Unix seconds (TradingView default) |

Columns: `time,open,high,low,close,Volume` (the TradingView "Export chart data" layout).
Source: Yahoo Finance `NQ=F` / `ES=F` 1-minute history; the 5-minute file was built from the 1-minute bars.
For a class project only, not for redistribution.

They are in the dataset dropdown under "Real data", or load them with LOAD CSV.
