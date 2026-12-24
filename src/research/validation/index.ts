/** Проверка ядра на настоящих рядах: каталог источников, протокол, прогон, отчёт. Описание — docs/VALIDATION.md. */
export * from "./catalog.js";
export * from "./protocol.js";
export { archivePeriods, BINANCE_VISION_URL, BinanceVisionClient } from "./binance-vision.js";
export { assertSealed, runProtocol, type Blocker, type ValidationOptions } from "./run.js";
export { manifestOf, renderValidation } from "./report.js";
export { renderView, viewData, type ViewData } from "./view.js";
