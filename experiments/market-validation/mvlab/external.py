"""Предиктор во внешнем процессе (например, TypeScript-ядро): JSON по строке на сообщение.

Протокол (стенд -> процесс, на каждое сообщение один ответ):
  hello   {contract_version, seed, history_limit}      -> {name, version, params?}
  fit     {observations: [...], examples: [...]}       -> {ok: true}
  predict {snapshot: {instrument, as_of, history, context}}
                                                       -> {point, p_up, intervals,
                                                           raw_frequency?: {share, n}}
                                                        или {abstain_reason};
                                                        meta? — основания, в журнал прогнозов
  close   {}                                           -> процесс завершается

В fit снимки не дублируются: snapshot примера восстанавливается как наблюдения
с available_at <= as_of, по каждому observed_at — старшая ревизия, не больше
history_limit последних. Будущего относительно обучения в observations нет.

Дополнение к версии 1 (старые предикторы его не заметят): поле vintages в fit и в snapshot —
заменённые значения и отзывы, известные к тому времени; value: null — значение отозвано,
и до следующей ревизии его нет. Если отзывов в данных нет, без поля можно обойтись.

Каждое из полей point, p_up, intervals может быть null, но не все три. p_up — только вероятность,
за которую модель отвечает: по ней считается Brier. Доля случаев в выборке — это raw_frequency,
в метрики она не идёт. Ключи point, p_up и intervals обязательны: забытое поле — ошибка, а не null.
Прежний ответ {point, p_up, intervals} с числами читается как раньше.
"""

from __future__ import annotations

import contextlib
import json
import queue
import subprocess
import threading
from collections.abc import Mapping, Sequence
from typing import Any

from mvlab.contracts import (
    CONTRACT_VERSION,
    Forecast,
    Interval,
    Observation,
    PredictorFactory,
    RawFrequency,
    Snapshot,
    TrainingExample,
    Version,
)

_NUMBERS = ("point", "p_up", "intervals", "raw_frequency")


class ExternalError(RuntimeError):
    pass


def encode(obs: Version) -> dict[str, Any]:
    return {
        "series_id": obs.series_id,
        "observed_at": obs.observed_at.isoformat(),
        "available_at": obs.available_at.isoformat(),
        "value": obs.value if isinstance(obs, Observation) else None,
        "volume": obs.volume if isinstance(obs, Observation) else None,
        "source": obs.source,
        "revision": obs.revision,
    }


def decode_forecast(payload: Mapping[str, Any]) -> Forecast:
    meta = payload.get("meta")
    if meta is not None and not isinstance(meta, dict):
        raise ExternalError("meta предиктора — не объект")
    if payload.get("abstain_reason") is not None:
        if any(payload.get(k) is not None for k in _NUMBERS):
            raise ExternalError("предиктор прислал и отказ, и числа")
        return Forecast.abstain(str(payload["abstain_reason"]), meta)
    try:
        point, p_up, intervals = payload["point"], payload["p_up"], payload["intervals"]
        raw = payload.get("raw_frequency")
        return Forecast(
            None if point is None else float(point),
            None if p_up is None else float(p_up),
            tuple(
                Interval(float(i["level"]), float(i["low"]), float(i["high"]))
                for i in intervals or ()
            ),
            meta=meta,
            raw_frequency=None if raw is None else RawFrequency(float(raw["share"]), int(raw["n"])),
        )
    except (KeyError, TypeError, ValueError) as error:
        raise ExternalError(f"некорректный ответ предиктора: {error!r}") from error


class SubprocessPredictor:
    def __init__(
        self, command: Sequence[str], seed: int, history_limit: int, timeout: float = 120.0
    ) -> None:
        self._timeout = timeout
        self._process = subprocess.Popen(
            list(command),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        self._lines: queue.Queue[str] = queue.Queue()
        self._reader = threading.Thread(target=self._pump, daemon=True)
        self._reader.start()
        try:
            hello = self._call(
                {
                    "type": "hello",
                    "contract_version": CONTRACT_VERSION,
                    "seed": seed,
                    "history_limit": history_limit,
                }
            )
            self.name = str(hello["name"])
            self.version = str(hello["version"])
        except (ExternalError, KeyError, ValueError):
            self._process.kill()
            self.close()
            raise
        self._params: dict[str, Any] = dict(hello.get("params") or {})
        self._params["command"] = list(command)

    @property
    def params(self) -> Mapping[str, object]:
        return self._params

    def _pump(self) -> None:
        assert self._process.stdout is not None
        for line in self._process.stdout:
            self._lines.put(line)
        self._lines.put("")

    def _call(self, message: dict[str, Any]) -> dict[str, Any]:
        assert self._process.stdin is not None
        try:
            self._process.stdin.write(json.dumps(message) + "\n")
            self._process.stdin.flush()
            line = self._lines.get(timeout=self._timeout)
        except (OSError, queue.Empty) as error:
            self._process.kill()
            raise ExternalError(f"предиктор не ответил на {message['type']}: {error!r}") from error
        if not line:
            raise ExternalError(f"предиктор завершился на {message['type']}")
        reply = json.loads(line)
        if not isinstance(reply, dict) or "error" in reply:
            raise ExternalError(f"ошибка предиктора на {message['type']}: {reply}")
        return reply

    def fit(self, train: Sequence[TrainingExample]) -> None:
        # Соседние снимки делят одни и те же объекты: сначала дешёвый отсев по id, потом по ключу.
        shown: dict[int, Version] = {
            id(o): o
            for e in train
            for series in (e.snapshot.history, *e.snapshot.context.values())
            for o in series
        }
        earlier = {id(v): v for e in train for v in e.snapshot.vintages}
        unique = {(o.series_id, o.observed_at, o.revision): o for o in shown.values()}
        superseded = {(v.series_id, v.observed_at, v.revision): v for v in earlier.values()}
        self._call(
            {
                "type": "fit",
                "observations": [encode(unique[k]) for k in sorted(unique)],
                "vintages": [encode(superseded[k]) for k in sorted(superseded)],
                "examples": [
                    {
                        "instrument": e.snapshot.instrument,
                        "as_of": e.snapshot.as_of.isoformat(),
                        "target": e.target,
                        "label_known_at": e.label_known_at.isoformat(),
                    }
                    for e in train
                ],
            }
        )

    def predict(self, snapshot: Snapshot) -> Forecast:
        reply = self._call(
            {
                "type": "predict",
                "snapshot": {
                    "instrument": snapshot.instrument,
                    "as_of": snapshot.as_of.isoformat(),
                    "history": [encode(o) for o in snapshot.history],
                    "context": {k: [encode(o) for o in v] for k, v in snapshot.context.items()},
                    "vintages": [encode(v) for v in snapshot.vintages],
                },
            }
        )
        return decode_forecast(reply)

    def close(self) -> None:
        if self._process.poll() is None and self._process.stdin is not None:
            try:
                self._process.stdin.write('{"type": "close"}\n')
                self._process.stdin.close()
                self._process.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                self._process.kill()
        self._process.wait()
        if self._process.stdin is not None and not self._process.stdin.closed:
            with contextlib.suppress(OSError):  # процесс уже умер, буфер некуда сбросить
                self._process.stdin.close()
        self._reader.join(timeout=10)
        if self._process.stdout is not None:
            self._process.stdout.close()


def external_factory(command: Sequence[str], history_limit: int) -> PredictorFactory:
    return lambda seed: SubprocessPredictor(command, seed, history_limit)
