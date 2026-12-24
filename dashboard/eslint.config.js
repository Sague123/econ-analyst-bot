// Добавка к корневой конфигурации только для этой папки: глобальные имена браузера и Node.
import root from "../eslint.config.js";

const globals = (names) => Object.fromEntries(names.split(" ").map((n) => [n, "readonly"]));

export default [
  ...root,
  { files: ["web/**/*.js"], languageOptions: { globals: globals("document window location fetch ResizeObserver Intl URLSearchParams addEventListener matchMedia innerWidth innerHeight") } },
  { files: ["*.mjs", "adapter/**/*.js", "test/**/*.mjs", "docs/**/*.mjs"], languageOptions: { globals: globals("process URL fetch Buffer structuredClone") } },
];
