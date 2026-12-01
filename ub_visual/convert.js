"use strict";


const statusLine = $("convert-status");
const download = $("debug-download");
let requestId = 0;
let activeParser;
let localUrl;
let presets = [];

function setStatus(text, error = false) {
  statusLine.textContent = text;
  statusLine.classList.toggle("error", error);
}

function setMode(mode) {
  document.querySelectorAll("[data-mode]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.mode === mode)));
  document.querySelectorAll("[data-mode-panel]").forEach(panel => panel.hidden = panel.dataset.modePanel !== mode);
}
document.querySelectorAll("[data-mode]").forEach(button => button.onclick = () => setMode(button.dataset.mode));

function parseInBrowser(text) {
  if (location.protocol === "file:" || typeof Worker === "undefined") return analyzeText(text);
  return new Promise((resolve, reject) => {
    const worker = new Worker("ub.js");
    function finish(callback, value) {
      worker.terminate();
      activeParser = null;
      callback(value);
    }
    activeParser = () => finish(reject, new Error("已切换日志"));
    worker.onmessage = event => event.data.error ? finish(reject, new Error(event.data.error)) : finish(resolve, event.data.result);
    worker.onerror = event => finish(reject, new Error(event.message || "日志解析失败"));
    worker.postMessage(text);
  });
}

async function requestAnalysis(message, getSource) {
  const id = ++requestId;
  activeParser?.();
  setStatus(message);
  try {
    const item = await getSource();
    if (id !== requestId) return;
    if (!item.text.trim()) throw new Error("文件为空，请选择包含 ATC 记录的日志。");
    setStatus("正在解析分配记录、算子和切块…");
    const parsed = await parseInBrowser(item.text);
    if (id !== requestId) return;

    load(item, parsed);
    // Retain the indexed lines for viewing, release the original text.
    delete item.text;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl = item.file ? URL.createObjectURL(item.file) : null;
    download.href = localUrl || item.log;
    download.hidden = false;
    $("debug-open").hidden = false;
    $("network-panel").open = false;
    $("source-picker").hidden = true;
    $("source-change").setAttribute("aria-expanded", "false");
    setStatus(item.note || "");
  } catch (error) {
    if (id === requestId) setStatus(error.message + ($("workspace").hidden ? "" : " 下方保留上次解析结果。"), true);
  }
}

async function fetchText(url) {
  const result = await fetch(url);
  if (!result.ok) throw new Error("无法读取 Debug 日志（HTTP " + result.status + "）。");
  return result.text();
}

function importLog(file) {
  if (!file) return;
  requestAnalysis("正在读取 " + file.name + "…", async () => ({path: file.name, text: await file.text(), file}));
}

$("log").onchange = event => {
  importLog(event.target.files[0]);
  event.target.value = "";
};
$("source-change").onclick = () => {
  const picker = $("source-picker");
  picker.hidden = !picker.hidden;
  $("source-change").setAttribute("aria-expanded", String(!picker.hidden));
};
const drop = $("drop-zone");
for (const type of ["dragover", "dragleave", "drop"]) {
  drop.addEventListener(type, event => {
    event.preventDefault();
    drop.classList.toggle("drag", type === "dragover");
    if (type === "drop") importLog(event.dataTransfer.files[0]);
  });
}

function showPreset() {
  const preset = presets.find(item => item.id === $("presets").value);
  if (!preset) return;
  const log = "/api/presets/" + preset.id + "/log";
  return requestAnalysis("正在读取样例日志…", async () => ({
    path: "样例 · " + preset.name, rate: preset.rate, log,
    text: await fetchText(log)
  }));
}
async function initPresets() {
  try {
    const response = await fetch("/api/presets");
    if (!response.ok) throw new Error();
    presets = await response.json();
    if (!presets.length) throw new Error();
    for (const item of presets) $("presets").add(new Option(item.name, item.id));
    $("presets").onchange = () => $("preset-detail").textContent = presets.find(item => item.id === $("presets").value).detail;
    $("presets").onchange();
    $("preset-open").disabled = false;
    $("preset-open").onclick = showPreset;
    if (!requestId) await showPreset();
  } catch {
    $("preset-detail").textContent = "当前无法读取预置样例，可直接导入 mapper_debug.log。";
  }
}
initPresets();
