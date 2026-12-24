/** Сквозной путь: база → снимок со всеми версиями → ядро → стенд. Описание — docs/RESEARCH-PIPELINE.md. */
export * from "./dataset.js";
export { buildManifest, observationsCsv, parseManifest, sessionsCsv, writeDataset, type Manifest } from "./export.js";
export { AnalogsBridge, BRIDGE_VERSION, BridgeError, PREDICTOR_NAME, REQUIRED_QUANTILES } from "./bridge.js";
export { LAB_DIR, labArgs, runLab, type LabRun } from "./lab.js";
export { canonicalJson, sha256 } from "./hash.js";
