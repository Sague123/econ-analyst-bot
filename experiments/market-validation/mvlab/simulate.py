"""Учебная симуляция: во что превращаются прогнозы после издержек. Не стратегия и не обещание.

Правила простые и заданы заранее:
- сигнал 1, если прогноз по точке выше издержек на вход и выход, иначе 0; отказ — тоже 0;
- решение принято после закрытия, поэтому сделка — на закрытии следующей сессии;
- прогноз на h сессий держится h сессий: позиция — среднее последних h сигналов;
- только покупка, без плеча; деньги вне позиции дохода не дают;
- издержки — (комиссия + проскальзывание) за каждое изменение позиции, выход в конце тоже платный.

Не учтены: налоги, дивиденды, влияние заявки на цену, неисполнение, разница закрытия и сделки.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Any

from mvlab.config import EvalConfig
from mvlab.contracts import Forecast
from mvlab.data import Dataset
from mvlab.engine import Row


def _prices(dataset: Dataset, instrument: str, last: datetime) -> dict[datetime, float]:
    """Первая опубликованная цена каждого закрытия, известная к концу периода."""
    prices: dict[datetime, float] = {}
    for obs in dataset.series[instrument]:  # уже по available_at
        if obs.observed_at <= last:
            prices.setdefault(obs.observed_at, obs.value)
    return prices


def _run(positions: Sequence[float], closes: Sequence[float], cost: float) -> dict[str, Any]:
    """positions[i] держится от closes[i] до closes[i + 1]."""
    equity = peak = 1.0
    drawdown = turnover = paid = 0.0
    held = 0.0
    trades = 0
    for i, target in enumerate(positions):
        change = abs(target - held)
        if change > 1e-12:
            trades += 1
            turnover += change
            paid += change * cost
            equity *= 1 - change * cost
        equity *= 1 + target * (closes[i + 1] / closes[i] - 1)
        held = target
        peak = max(peak, equity)
        drawdown = max(drawdown, 1 - equity / peak)
    if held > 1e-12:
        trades += 1
        turnover += held
        paid += held * cost
        equity *= 1 - held * cost
        drawdown = max(drawdown, 1 - equity / peak)
    return {
        "total_return": equity - 1,
        "max_drawdown": drawdown,
        "trades": trades,
        "turnover": turnover,
        "costs_paid": paid,
        "average_position": sum(positions) / len(positions) if positions else 0.0,
    }


def simulate(
    dataset: Dataset, instrument: str, rows: Sequence[Row], names: Sequence[str], config: EvalConfig
) -> dict[str, Any] | None:
    if config.fee_bps is None or not rows:
        return None
    cost = (config.fee_bps + config.slippage_bps) / 10_000
    first, last = rows[0].base_at, max(r.outcome_at for r in rows if r.outcome_at)
    assert first is not None
    prices = _prices(dataset, instrument, last)
    calendar = dataset.sessions.get(instrument) or sorted(prices)
    sessions = [s for s in calendar if first <= s <= last]
    # Сессия без цены сделкой быть не может: позиция переносится до следующей известной цены.
    traded = [s for s in sessions if s in prices]
    closes = [prices[s] for s in traded]
    if len(closes) < 3 or any(c <= 0 for c in closes):
        return None
    hold = config.horizon_sessions or max(
        1, round(config.horizon_days * len(traded) / max(1, (last - first).days))
    )
    by_base = {r.base_at: r for r in rows}

    def path(signal: Callable[[Forecast], float]) -> Callable[[str], list[float]]:
        def build(name: str) -> list[float]:
            raw = [signal(by_base[s].forecasts[name]) if s in by_base else 0.0 for s in traded]
            # сигнал сессии i исполняется на закрытии i + 1
            return [
                sum(raw[max(0, i - hold) : i]) / hold if i else 0.0 for i in range(len(traded) - 1)
            ]

        return build

    threshold = math.log1p(2 * cost)
    build = path(lambda f: 1.0 if f.point is not None and f.point > threshold else 0.0)
    strategies = {name: _run(build(name), closes, cost) for name in names}
    always = [0.0] + [1.0] * (len(traded) - 2)
    return {
        "period": [traded[1].isoformat(), traded[-1].isoformat()],
        "sessions": len(traded) - 1,
        "hold_sessions": hold,
        "cost_bps_per_side": config.fee_bps + config.slippage_bps,
        "strategies": {"buy_and_hold": _run(always, closes, cost), **strategies},
    }
