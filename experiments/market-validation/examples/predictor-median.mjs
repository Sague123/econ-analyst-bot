// Пример внешнего предиктора на Node: повторяет базовую модель historical_median.
// Нужен как образец протокола (см. mvlab/external.py) для ядра на TypeScript.
import process from "node:process";
import { createInterface } from "node:readline";

const LEVELS = [0.5, 0.8, 0.9];
let targets = [];

function quantile(ordered, q) {
  const position = q * (ordered.length - 1);
  const low = Math.floor(position);
  const high = Math.min(low + 1, ordered.length - 1);
  return ordered[low] + (ordered[high] - ordered[low]) * (position - low);
}

function forecast() {
  const n = targets.length;
  const middle = Math.floor(n / 2);
  return {
    point: n % 2 ? targets[middle] : (targets[middle - 1] + targets[middle]) / 2,
    p_up: (targets.filter((y) => y > 0).length + 1) / (n + 2),
    intervals: LEVELS.map((level) => ({
      level,
      low: quantile(targets, (1 - level) / 2),
      high: quantile(targets, (1 + level) / 2),
    })),
  };
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "close") break;
  let reply;
  if (message.type === "hello") {
    reply = { name: "node_median", version: "1" };
  } else if (message.type === "fit") {
    targets = message.examples.map((e) => e.target).sort((a, b) => a - b);
    reply = { ok: true };
  } else if (message.type === "predict") {
    reply = forecast();
  } else {
    reply = { error: `неизвестное сообщение ${message.type}` };
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}
