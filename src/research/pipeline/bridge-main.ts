import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { AnalogsBridge } from "./bridge.js";
import { parseManifest } from "./export.js";

/** node dist/research/pipeline/bridge-main.js --manifest <файл>. В stdout — только ответы протокола. */
async function main(): Promise<void> {
  const [flag, file] = process.argv.slice(2);
  if (flag !== "--manifest" || !file) throw new Error("нужен --manifest <файл>");
  const bridge = new AnalogsBridge(parseManifest(JSON.parse(readFileSync(file, "utf8"))));
  for await (const line of createInterface({ input: process.stdin })) {
    let reply: Record<string, unknown>;
    try {
      const message = JSON.parse(line) as { type?: unknown };
      if (message.type === "close") return;
      reply = bridge.handle(message);
    } catch (err) {
      reply = { error: err instanceof Error ? err.message : String(err) };
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
