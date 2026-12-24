// Проверка окружения перед импортом и расчётом: node scripts/research-doctor.mjs
// Работает до npm ci: зависимости проекта подключаются, только если они установлены.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { totalmem } from "node:os";
import process from "node:process";

let failed = false;
const line = (ok, name, text) => {
  if (ok === false) failed = true;
  process.stdout.write(`${ok === null ? "—  " : ok ? "ок " : "НЕТ"}  ${name}: ${text}\n`);
};
const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim();
  } catch {
    return null;
  }
};
const atLeast = (v, want) => {
  const a = v.split(".").map(Number);
  for (const [i, w] of want.entries()) if (a[i] !== w) return a[i] > w;
  return true;
};

process.stdout.write(`${process.platform} ${process.arch}, память ${Math.round(totalmem() / 2 ** 30)} ГБ\n`);
line(atLeast(process.versions.node, [22, 12]), "Node.js", `${process.versions.node}, нужен 22.12 или новее`);
const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
const py = run(python, ["-c", "import platform; print(platform.python_version())"]);
line(py !== null && atLeast(py, [3, 10]), "Python", py ? `${py} (${python}), нужен 3.10 или новее` : `${python} не запускается; другой путь задаёт переменная PYTHON`);
const docker = run("docker", ["version", "--format", "{{.Server.Version}}"]);
line(docker === null ? null : true, "Docker", docker ?? "не запущен; нужен только для варианта с контейнером");
line(existsSync("node_modules/pg"), "Пакеты npm", existsSync("node_modules/pg") ? "установлены" : "выполните npm ci");

if (!process.env.DATABASE_URL && existsSync(".env")) process.loadEnvFile(".env");
if (!process.env.DATABASE_URL) line(false, "DATABASE_URL", "не задана: скопируйте .env.example в .env и заполните");
else if (existsSync("node_modules/pg")) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const { rows } = await client.query("select current_setting('server_version_num')::int as v, to_regclass('md_source_files') is not null as ready");
    line(rows[0].v >= 160000, "PostgreSQL", `${Math.floor(rows[0].v / 10000)}, нужен 16 или новее`);
    line(rows[0].ready ? true : null, "Схема базы", rows[0].ready ? "готова" : "миграции не применены: npm run research:data -- setup");
  } catch (err) {
    // Текст ошибки может содержать адрес базы, поэтому только код.
    line(false, "PostgreSQL", `нет подключения (${err.code ?? "ошибка"}): проверьте, что база запущена, и DATABASE_URL`);
  } finally {
    await client.end().catch(() => {});
  }
}
const ignored = run("git", ["check-ignore", "data/raw/x", ".env"]);
line(ignored?.split("\n").length === 2, "Git", "data/ и .env должны быть исключены");
const disk = statfsSync(".");
const free = (disk.bavail * disk.bsize) / 2 ** 30;
line(free >= 5, "Диск", `свободно ${free.toFixed(0)} ГБ, нужно от 5`);
line(existsSync("research/protocol-v1.json") && JSON.parse(readFileSync("research/protocol-v1.json", "utf8")).id === "v1", "Протокол", "research/protocol-v1.json");
process.stdout.write(failed ? "Есть проблемы: исправьте строки «НЕТ».\n" : "Окружение готово.\n");
process.exitCode = failed ? 1 : 0;
