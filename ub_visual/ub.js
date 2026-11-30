"use strict";

const $ = id => document.getElementById(id);
const BANK = 0x20000;
const CAPACITY = 8 * BANK;
const hex = value => "0x" + value.toString(16).toUpperCase();
const kib = value => (value / 1024).toLocaleString("zh-CN", {maximumFractionDigits: 2}) + " KiB";
const typeNames = {0: "输入", 2: "权重", 3: "输出", input: "输入", output: "输出", para: "参数"};
const color = type => ({0: "input", 2: "weight", 3: "output", input: "input", output: "output", para: "para"}[type] || "other");
const typeName = type => typeNames[type] || "类型 " + type;

function parseLog(lines) {
  const frames = [];
  let bankFrame, nodeFrame, bank, node, last, round, m2m = false;
  let ddr = false;
  for (const [line, text] of lines) {
    let match;
    if ((match = text.match(/trying fusion time\[(\d+)\].*?rowProdNumBase: (\d+) bufIncreCnt: (\d+)/))) {
      round = {id: +match[1], rows: +match[2], increment: +match[3], success: false};
    } else if ((match = text.match(/fusion time\[(\d+)\] success/))) {
      if (round?.id === +match[1]) {
        round.success = true;
        round.successLine = line;
      }
    } else if (text.includes("pick m2m:")) {
      m2m = true;
    }
    if ((match = text.match(/\[PrintMem\]\[\d+\] bg (\d+) isUsed:/))) {
      bank = +match[1];
      if (bank === 0) {
        bankFrame = {kind: "bank", line, round, banks: [], records: [], used: null};
      }
      if (bankFrame && bank < 8) bankFrame.banks[bank] = {};
    } else if (bankFrame && (match = text.match(/\[PrintMem\]\[\d+\] bg \d+ load: (\d+), store: (\d+), para: (\d+)/))) {
      if (bankFrame.banks[bank]) Object.assign(bankFrame.banks[bank], {load: +match[1], store: +match[2], para: +match[3]});
    } else if (bankFrame && (match = text.match(/\[PrintMem\]\[\d+\] type: (\d+), start: (0x[\da-f]+), end: (0x[\da-f]+), size: (0x[\da-f]+), nodeId: (\d+)/i))) {
      const [, type, start, end, size, id] = match;
      if (+end - +start === +size && +size > 0 && +end <= CAPACITY) {
        const item = {type, start: +start, end: +end, node: +id, line};
        if (!bankFrame.records.some(record => ["type", "start", "end", "node"].every(key => record[key] === item[key]))) {
          bankFrame.records.push(item);
        }
      }
    } else if (bankFrame && bank === 7 && (match = text.match(/\[PrintMem\]\[\d+\] ub total use size: (0x[\da-f]+), rate: ([\d.]+)/i))) {
      bankFrame.used = +match[1];
      bankFrame.rate = parseFloat(match[2]);
      if (bankFrame.banks.filter(Boolean).length === 8) frames.push(bankFrame);
      bankFrame = null;
    }

    if (/\[PrintUbMemInfo\]\[\d+\]\s+print ubmemInfo/i.test(text)) {
      nodeFrame = {kind: "node", line, records: [], banks: [], used: null, m2m, ddrCount: 0};
      node = null;
      last = null;
    } else if (nodeFrame && (match = text.match(/\[PrintUbMemInfo\]\[\d+\] node: (\d+), name: /))) {
      node = +match[1];
      last = null;
    } else if (nodeFrame && node !== null && (match = text.match(/\[PrintUbMemInfo\]\[\d+\] (\w+)Buf:\s+m2m: (\d+), ddr: (\d+), addr: (0x[\da-f]+), size: (0x[\da-f]+), producerId: (\d+), life: (\d+), reuseId: (\d+)/i))) {
      const [, type, shared, external, start, size, producer, life, reuse] = match;
      const end = +start + +size;
      ddr = external === "1";
      last = null;
      if (ddr && +size) nodeFrame.ddrCount++;
      if (!ddr && +size > 0 && end <= CAPACITY) {
        last = {type, start: +start, end, producer: +producer, life: +life, reuse: +reuse, shared: shared === "1", node, consumers: [], line};
        nodeFrame.records.push(last);
      }
    } else if (nodeFrame && last && (match = text.match(/\[PrintUbMemInfo\]\[\d+\] \w+Buf:\s+consumerId: (\d+)/))) {
      last.consumers.push(+match[1]);
    } else if (nodeFrame && /\[PrintUbMemInfo\]\[\d+\] free space size:/.test(text)) {
      if (nodeFrame.records.length) frames.push(nodeFrame);
      nodeFrame = null;
    }
  }
  return frames;
}

function groupRecords(records) {
  const unique = new Map();
  for (const entry of records) {
    const key = entry.shared
      ? [entry.start, entry.end, entry.producer, entry.reuse].join("/")
      : entry.line;
    if (!unique.has(key)) unique.set(key, {...entry, refs: []});
    const group = unique.get(key);
    group.refs.push(entry);
    if (entry.type === "output") Object.assign(group, {type: entry.type, node: entry.node, line: entry.line});
  }
  return [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function unionSize(records, from, to) {
  let size = 0, right = from;
  for (const record of records) {
    const start = Math.max(record.start, from, right);
    const end = Math.min(record.end, to);
    if (end > start) {
      size += end - start;
      right = end;
    }
  }
  return size;
}

function splitBank(records, index) {
  const from = index * BANK, to = from + BANK;
  const laneEnds = [];
  const slices = [];
  for (const record of records) {
    const start = Math.max(record.start, from), end = Math.min(record.end, to);
    if (start >= end) continue;
    let lane = laneEnds.findIndex(right => right <= start);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = end;
    slices.push({record, start, end, lane});
  }
  return {slices, lanes: Math.max(1, laneEnds.length)};
}

const frameSelect = typeof document === "undefined" ? null : $("frame");
let frames = [], source, selected;
let operators, activeFrame, rawLines;

function describe(frame) {
  if (frame.kind === "node") return (frame.m2m ? "M2M 选择后的节点记录" : "节点分配记录") + " · L" + frame.line;
  const round = frame.round;
  return (round ? "融合尝试 " + round.id + " · 行积 " + round.rows + " · 增量 " + round.increment +
    (round.success ? " · 成功" : "") : "Bank 分配快照") + " · " + kib(frame.used) + " · L" + frame.line;
}

function analyzeText(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const numbered = lines.map((value, i) => [i + 1, value]);
  return {lines, frames: parseLog(numbered), operators: parseOperators(numbered), stages: stageIndex(numbered)};
}

function load(sample, parsed) {
  source = sample;
  frames = parsed.frames;
  operators = parsed.operators;
  rawLines = parsed.lines;
  source.network = parseNetwork(parsed.frames, parsed.operators);
  $("network-main").replaceChildren();
  drawSubnet($("network-main"));
  stagedLines = parsed.stages;
  frameSelect.replaceChildren();
  frames.forEach((frame, index) => frameSelect.add(new Option(describe(frame), index)));
  frameSelect.disabled = !frames.length;
  const match = frames.findIndex(frame => frame.kind === "bank" && frame.round?.success &&
    sample.rate != null && Math.abs(frame.rate - sample.rate) < 0.000002);
  const finalNode = frames.reduce((index, frame, i) => frame.kind === "node" && frame.m2m ? i : index, -1);
  frameSelect.value = String(match >= 0 ? match : finalNode >= 0 ? finalNode : frames.length - 1);
  $("source-path").textContent = sample.path;
  $("import-status").textContent = rawLines.length.toLocaleString("zh-CN") + " 行 · " + (frames.length ? frames.length + " 份 UB 分配记录" : "未找到完整的 UB 分配记录。可查看日志原文，或导入 log_level=3 的 mapper_debug.log。");
  selected = null;
  $("workspace").hidden = false;
  $("operator").replaceChildren();
  switchView("map");
  switchLevel("ub");
  updateOperators();
}

function addText(parent, tag, value, className) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = value;
  parent.append(el);
  return el;
}

function updateOperators() {
  activeFrame = frameSelect.disabled ? null : frames[Number(frameSelect.value)];
  const select = $("operator");
  const previousOperator = select.value || "none";
  select.replaceChildren();
  const nodes = [...new Set(activeFrame?.records.map(record => record.node) || [])].sort((a, b) => a - b);
  for (const id of nodes) select.add(new Option((operators.names.get(id) || "节点") + " · #" + id, String(id)));
  if (nodes.length) select.add(new Option("全部算子", "all"));
  if (nodes.includes(Number(previousOperator))) select.value = previousOperator;
  select.disabled = !nodes.length;
  selected = null;
  render();
}

function originalButton(parent, line, label = "第 " + line + " 行 · 查看原文") {
  const button = addText(parent, "button", label, "original-link");
  button.type = "button";
  button.onclick = () => openOriginal(line);
}

const LOG_STAGES = [
  ["all", "全部日志"],
  ["setup", "模型读取与编译准备"],
  ["tiling", "切块与融合"],
  ["memory", "UB 缓冲区分配"],
  ["instructions", "指令生成"],
  ["parameters", "参数与 OM 生成"],
];
let stagedLines, logPage = 0, logTarget = null;
let ramRecords = [], ramLayouts = new Map(), selectedWord = 0;
const LOG_PAGE = 140;
const RAM_WORD = 8, RAM_COUNT = 16, RAM_DEPTH = 1024;
const RAM_ROW = RAM_WORD * RAM_COUNT;

function stageIndex(lines) {
  const grouped = new Map(LOG_STAGES.map(([key]) => [key, []]));
  grouped.set("all", lines.map(([line]) => line));
  let stage = "setup", finalStage;
  for (const [line, value] of lines) {
    if (value.includes("[StartParameterGeneration]") || /begin (?:parameter|binary code) generating/.test(value)) finalStage = "parameters";
    else if (value.includes("[StartStageAllocMemAndInstGen]") && /begin .*instruction generating/.test(value)) finalStage = "instructions";
    if (value.startsWith("[")) {
      if (/\[(PrintMem|PrintUbMemInfo|PrintSpace|AllocInputBuf|AllocOutputBuf|AllocUnifiedParaBuf|AllocParaBuf|GetBgIndex|CheckBgConflict)\]/.test(value)) stage = "memory";
      else if (/\[(PrintFuisonParserDebugInfo|ParseDepthFusionNet|PrintDebugInfo|InitCmptTilingInfo|GetC1IntervalAlignBytesInner|CalcLenNoneOverlap)\]|trying fusion time|nNormal=/.test(value)) stage = "tiling";
      else if (finalStage) stage = finalStage;
      else if (/\[(GenInstForBlock|VarchInstBase\w*|GetGplpSize)\]/.test(value)) stage = "instructions";
      else if (/Alloc|Fusion|Tiling/.test(value)) stage = "tiling";
    }
    grouped.get(stage).push(line);
  }
  return grouped;
}

const LOG_HIGHLIGHTS = [
  ["warning", String.raw`\b(?:fatal|error|failed|failure|exceeds|warn(?:ing)?|doesn't support)\b`],
  ["success", String.raw`\bsuccess\b`],
  ["memory", String.raw`\b(?:AllocInputBuf|AllocOutputBuf|PrintUbMemInfo|GetUbBufSizeFromBlockNode|total buffer size|CORE_RAM_TOTAL_SIZE|C1Pitch|m_isC1PitchInterval|m_c1PitchIntervalAlignBytes|reuseId)\b`],
  ["tiling", String.raw`\b(?:fusion time|rowProdNumBase|bufIncreCnt|pieceNum|requiredLength|ConfigMultiRowProdBase|ConfigRingBufferInfo)\b`],
  ["compute", String.raw`\b(?:VarchInstBase(?:Mmad|VsltcAfterCube|Dld|Dstr|Dtrans)|MMAD|VsltcAfterCube|cube out quant)\b`],
];

function highlightLog(row, value, keyword) {
  const literal = keyword.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const alternatives = LOG_HIGHLIGHTS.map(([style, expression]) => "(?<" + style + ">" + expression + ")");
  if (keyword) alternatives.unshift("(?<match>" + literal + ")");
  const pattern = new RegExp(alternatives.join("|"), "gi");
  let end = 0;
  for (const hit of value.matchAll(pattern)) {
    row.append(value.slice(end, hit.index));
    const style = Object.keys(hit.groups).find(key => hit.groups[key] !== undefined);
    addText(row, "mark", hit[0], "log-" + style);
    end = hit.index + hit[0].length;
  }
  row.append(value.slice(end));
}

function showLogPage({preserveScroll = false} = {}) {
  const lines = stagedLines.get($("log-stage").value) || [];
  const from = logPage * LOG_PAGE;
  const shown = lines.slice(from, from + LOG_PAGE);
  const original = $("log-original");
  const scrollTop = original.scrollTop;
  const scrollLeft = original.scrollLeft;
  const keyword = $("log-keyword").value.trim();
  original.replaceChildren();
  let current;
  let previous = from > 0 ? lines[from - 1] : 0;
  for (const n of shown) {
    if (n > previous + 1) addText(original, "span", "… 原文 " + (previous + 1) + "–" + (n - 1) + " 行由阶段筛选隐藏 …", "log-line log-skipped");
    const row = addText(original, "span", String(n).padStart(7) + "   ", "log-line");
    highlightLog(row, rawLines[n - 1] ?? "", keyword);
    if (n === logTarget) {
      row.classList.add("current");
      current = row;
    }
    previous = n;
  }
  const filtered = $("log-stage").value !== "all";
  if (shown.length && filtered && from + shown.length === lines.length && previous < rawLines.length) {
    addText(original, "span", "… 原文 " + (previous + 1) + "–" + rawLines.length + " 行由阶段筛选隐藏 …", "log-line log-skipped");
  }
  $("log-window").textContent = shown.length ? "原文第 " + shown[0] + "–" + shown.at(-1) +
    " 行 · 本页显示 " + shown.length + " 行 · 当前视图共 " + lines.length + " 行" +
    (filtered ? " · 原始日志共 " + rawLines.length + " 行，行号保留原值" : " · 原始日志完整分页") : "当前阶段没有记录。";
  $("log-prev").disabled = logPage === 0;
  $("log-next").disabled = from + LOG_PAGE >= lines.length;
  original.scrollTop = preserveScroll ? scrollTop : 0;
  original.scrollLeft = preserveScroll ? scrollLeft : 0;
  if (!preserveScroll) current?.scrollIntoView({block: "center"});
}

function openOriginal(line) {
  const total = rawLines?.length || 0;
  if (!total) return;
  const number = $("jump-line");
  number.max = total;
  $("log-stage").value = "all";
  logTarget = Number.isInteger(line) && line >= 1 && line <= total ? line : null;
  logPage = logTarget ? Math.floor((logTarget - 1) / LOG_PAGE) : 0;
  number.value = logTarget || 1;
  if (!$("log-dialog").open) $("log-dialog").showModal();
  showLogPage();
}

function ramLocation(address) {
  const offset = address % BANK;
  return {bg: Math.floor(address / BANK), ram: Math.floor(offset / RAM_WORD) % RAM_COUNT,
          depth: Math.floor(offset / RAM_ROW), byte: offset % RAM_WORD};
}

function laneOffset(offset, ram) {
  return Math.floor(offset / RAM_ROW) * RAM_WORD +
    Math.min(RAM_WORD, Math.max(0, offset % RAM_ROW - ram * RAM_WORD));
}

function ramHead(parent, label) {
  const row = addText(parent, "div", "", "ram-matrix-row");
  addText(row, "small", label, "ram-axis");
  for (let i = 0; i < RAM_COUNT; i++) addText(row, "small", "RAM" + i, "ram-axis");
}

function selectRam(address, move = false) {
  const location = ramLocation(address);
  selectedWord = address - location.byte;
  $("ram-bg").value = location.bg;
  $("ram-depth").value = Math.max(0, location.depth - 1);
  renderBgOverview();
  if (!$("ram-detail").closest("[hidden]")) focusDepth();
  renderBytes();
  if (move) {
    switchView("map");
    switchLevel("bg");
    $("ram-detail").scrollIntoView({block: "nearest"});
  }
}

function switchLevel(level) {
  document.querySelectorAll("[data-level-panel]").forEach(panel => panel.hidden = panel.dataset.levelPanel !== level);
  document.querySelectorAll("[data-level]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.level === level)));
  if (level === "bg") focusDepth();
}

function switchView(view) {
  document.querySelectorAll("[data-view-panel]").forEach(panel => panel.hidden = panel.dataset.viewPanel !== view);
  document.querySelectorAll("[data-view]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
}

function renderRamOverview() {
  const strip = $("ub-strip");
  strip.replaceChildren();
  const map = $("banks");
  map.replaceChildren();
  const used = unionSize(ramRecords, 0, CAPACITY);
  $("ub-total").textContent = kib(used) + " / 1,024 KiB 已覆盖 · " + (100 * used / CAPACITY).toFixed(2) + "%";
  for (let bg = 0; bg < 8; bg++) {
    const base = bg * BANK;
    const bytes = unionSize(ramRecords, base, base + BANK);
    const region = addText(strip, "button", "", "strip-bank");
    region.type = "button";
    region.title = "BG" + bg + " · 分配地址覆盖 " + kib(bytes);
    region.setAttribute("aria-label", region.title);
    region.onclick = () => selectBg(bg);
    const {slices, lanes} = splitBank(ramRecords, bg);
    for (const {record, start, end, lane} of slices) {
      const segment = addText(region, "span", "", color(record.type));
      segment.style.setProperty("--x", 100 * (start - base) / BANK + "%");
      segment.style.setProperty("--w", 100 * (end - start) / BANK + "%");
      segment.style.setProperty("--h", 100 / lanes + "%");
      segment.style.setProperty("--y", 100 * lane / lanes + "%");
    }
    const button = addText(map, "button", "", "bg-card");
    button.type = "button";
    button.dataset.bg = bg;
    addText(button, "strong", "BG" + bg);
    const meter = addText(button, "div", "", "bg-meter");
    meter.setAttribute("aria-hidden", "true");
    addText(meter, "span", "").style.width = 100 * bytes / BANK + "%";
    addText(button, "small", (100 * bytes / BANK).toFixed(1) + "%");
    addText(button, "small", kib(bytes));
    button.onclick = () => selectBg(bg);
  }
}

function selectBg(bg) {
  const base = bg * BANK;
  const slice = splitBank(ramRecords, bg).slices[0];
  selectRam(slice?.start ?? base);
  switchLevel("bg");
}

function renderBgOverview() {
  const bg = Number($("ram-bg").value), base = bg * BANK;
  $("banks").querySelectorAll("button").forEach(card =>
    card.setAttribute("aria-pressed", String(Number(card.dataset.bg) === bg)));
  $("bg-title").textContent = "BG" + bg + " · " + hex(base) + "–" + hex(base + BANK - 1) + " · 128 KiB";
}
function ramCell(address) {
  const {matching, gaps} = ramWord(address, ramRecords, ramLayouts);
  const record = matching[0];
  const bytes = unionSize(gaps.sort((a, b) => a.start - b.start), address, address + RAM_WORD);
  const state = matching.length > 1 ? "overlap" : bytes === RAM_WORD ? "gap" : bytes ? "mixed " + color(record.type) :
    record ? "allocated " + color(record.type) : "";
  return {matching, record, bytes, state};
}
function ramWord(address, records, layouts) {
  const end = address + RAM_WORD;
  const matching = records.filter(record => record.start < end && record.end > address);
  const addressParts = [];
  for (const [record, item] of layouts) {
    const data = item.w * item.c0;
    if (item.pitch <= data || record.start >= end || record.end <= address) continue;
    const start = Math.max(address, record.start);
    const c1 = Math.floor((start - record.start) / item.pitch);
    for (let block = c1; block <= c1 + 1; block++) {
      const lo = Math.max(start, record.start + block * item.pitch + data);
      const hi = Math.min(end, record.end, record.start + (block + 1) * item.pitch);
      if (lo < hi) addressParts.push({start: lo, end: hi, line: item.line});
    }
  }
  return {matching, gaps: addressParts};
}

function renderRamDetail() {
  const detail = $("ram-detail");
  detail.replaceChildren();
  const bg = Number($("ram-bg").value);
  ramHead(detail, "深度 / 行起址");
  const space = addText(detail, "div", "");
  space.style.height = RAM_DEPTH * 32 + "px";
  const visible = addText(space, "div", "");
  let previous = -1;
  function paint() {
    const depth = Math.max(0, Math.min(RAM_DEPTH - 1, Math.floor(detail.scrollTop / 32)));
    if (previous === depth) return;
    previous = depth;
    visible.replaceChildren();
    visible.style.transform = "translateY(" + depth * 32 + "px)";
    const count = Math.ceil(detail.clientHeight / 32) + 3;
    for (let d = depth; d < Math.min(RAM_DEPTH, depth + count); d++) {
      const base = bg * BANK + d * RAM_ROW;
      const row = addText(visible, "div", "", "ram-matrix-row");
      addText(row, "span", d + " · " + hex(base), "ram-label");
      for (let ram = 0; ram < RAM_COUNT; ram++) {
        const address = base + ram * RAM_WORD;
        const {matching, record, bytes, state} = ramCell(address);
        const word = addText(row, "button", hex(address), "ram-word " + state);
        word.type = "button";
        word.title = hex(address) + "–" + hex(address + RAM_WORD - 1) +
          (record ? " · " + matching.map(item => typeName(item.type)).join(" / ") : "") +
          (bytes ? " · " + bytes + " B 间隙" : "");
        if (record) word.dataset.line = record.line;
        word.setAttribute("aria-pressed", String(address === selectedWord));
        word.onclick = () => {
          selectedWord = address;
          for (const cell of detail.querySelectorAll(".ram-word")) cell.setAttribute("aria-pressed", String(cell === word));
          renderBytes();
          $("ram-depth").value = d;
        };
      }
    }
  }
  detail.onscroll = paint;
  paint();
}

function focusDepth() {
  renderRamDetail();
  $("ram-detail").scrollTop = Number($("ram-depth").value) * 32;
  $("ram-detail").onscroll();
}

function renderBytes() {
  const location = ramLocation(selectedWord);
  $("word-title").textContent = "BG" + location.bg + " · RAM" + location.ram + " · 深度 " + location.depth +
    " · " + hex(selectedWord) + "–" + hex(selectedWord + RAM_WORD - 1) + "（含末字节）";
  const grid = $("word-bytes"), sourcePanel = $("word-source");
  grid.replaceChildren();
  sourcePanel.replaceChildren();
  const {matching, gaps} = ramWord(selectedWord, ramRecords, ramLayouts);
  for (let offset = 0; offset < RAM_WORD; offset++) {
    const addr = selectedWord + offset;
    const gap = gaps.some(item => addr >= item.start && addr < item.end);
    const owners = matching.filter(item => addr >= item.start && addr < item.end);
    const state = owners.length > 1 ? "overlap" : gap ? "gap" : owners.length ? "allocated " + color(owners[0].type) : "";
    const cell = addText(grid, "div", "", "byte " + state);
    addText(cell, "strong", hex(addr));
    addText(cell, "small", owners.length > 1 ? "多条记录" : gap ? "间隙" : owners.length ? typeName(owners[0].type) : "未记录");
  }
  for (const item of matching) {
    originalButton(sourcePanel, item.line, (operators.names.get(item.node) || "#" + item.node) + " · " + typeName(item.type) + " · " + hex(item.start) + " 至 " + hex(item.end) + "（不含）");
    sourcePanel.append(document.createElement("br"));
  }
  if (gaps.length) originalButton(sourcePanel, gaps[0].line, "查看间隙日志原文");
  else if (!matching.length) addText(sourcePanel, "small", "当前记录没有覆盖这个存储格。");
}

function recordLayout(record) {
  if (!["3", "output"].includes(record.type)) return null;
  return (operators.layouts.get(record.node) || []).findLast(item => {
    if (item.buffer?.start !== record.start || item.buffer.end !== record.end) return false;
    const bytes = item.w * item.c0;
    return item.dtype === "S8" && bytes > 0 && item.c1 > 0 && item.pitch >= bytes &&
      item.rowPitch === item.c1 * item.pitch && item.h * item.rowPitch === record.end - record.start;
  });
}

function showCompute(id, layouts) {
  const panel = $("compute");
  panel.replaceChildren();
  const name = operators.names.get(id);
  const blocks = operators.instructions.get(name) || [];
  if (!Number.isInteger(id) || !blocks.length) {
    addText(panel, "p", Number.isInteger(id) ? "当前日志没有该算子的指令生成段。" : "选择单个算子查看指令。");
    return;
  }
  addText(panel, "p", name + " · 按编译日志行号排列。每行等高，表示指令生成事件。板端耗时、并行和等待需运行时 trace。");
  const label = addText(panel, "label", "指令生成段");
  const select = addText(label, "select", "");
  blocks.forEach((block, i) => select.add(new Option("第 " + (i + 1) + " 段 · 原文 L" + block.line, i)));
  const detail = addText(panel, "div", "");
  const labels = {MMAD:"矩阵乘加", VSLTCAFTERCUBE:"Cube 输出后的向量处理", DLD:"加载", DSTR:"写回", DTRANS:"搬运"};
  const lane = kind => kind === "MMAD" ? 1 : kind.startsWith("V") ? 2 : 0;
  function display() {
    detail.replaceChildren();
    const block = blocks[Number(select.value)];
    originalButton(detail, block.line, "查看指令生成段原文");
    const counts = [0, 0, 0];
    for (const event of block.events) counts[lane(event.kind)]++;
    if (!block.events.length) {
      addText(detail, "p", "该段没有可识别的 Cube、Vector 或搬运指令。");
      return;
    }
    const wrapper = addText(detail, "div", "", "table-scroll compute-scroll");
    const table = addText(wrapper, "table", "", "compute-table");
    const head = table.createTHead().insertRow();
    for (const [index, title] of ["日志行", "数据搬运", "Cube", "Vector"].entries()) {
      addText(head, "th", title + (index ? " · " + counts[index - 1] + " 条" : ""));
    }
    const body = table.createTBody();
    for (const event of block.events) {
      const row = body.insertRow();
      row.insertCell().textContent = "L" + event.line;
      const cells = counts.map(() => row.insertCell());
      const cell = cells[lane(event.kind)];
      cell.className = ["compute-move", "compute-cube", "compute-vector"][lane(event.kind)];
      originalButton(cell, event.line, labels[event.kind] ? labels[event.kind] + " · " + event.kind : event.kind);
    }
  }
  select.onchange = display;
  display();
  for (const [record, layout] of layouts) {
    const gap = layout.pitch - layout.w * layout.c0;
    const row = addText(panel, "p", "当前分配记录的输出 [" + hex(record.start) + ", " + hex(record.end) +
      ") · C1Pitch " + layout.pitch + " B · 每块间隙 " + gap + " B。");
    const jump = addText(row, "button", gap ? "定位首个 UB 间隙" : "定位输出缓冲区");
    jump.onclick = () => selectRam(record.start + (gap ? layout.w * layout.c0 : 0), true);
  }
}

function showEvidence(id, layouts) {
  const panel = $("operator-evidence");
  panel.replaceChildren();
  if (!Number.isInteger(id)) return;
  const blocks = operators.instructions.get(operators.names.get(id)) || [];
  const instruction = new Map(blocks.flatMap(block => [...block.kinds]));
  for (const [key, label] of [["MMAD", "Cube 矩阵乘加（MMAD）"], ["VSLTCAFTERCUBE", "Cube 后的 Vector 处理（VsltcAfterCube）"]]) {
    if (!instruction.has(key)) continue;
    const row = addText(panel, "p", label + " · ");
    originalButton(row, instruction.get(key));
  }
  if (!layouts.size) {
    addText(panel, "p", "当前分配记录没有可与输出缓冲区地址、尺寸对应的 C1Pitch 数据。");
  } else if ([...layouts.values()].every(item => item.pitch === item.w * item.c0)) {
    addText(panel, "p", "已核对的 UB 输出通道块连续排列，未插入间隙。");
  } else {
    addText(panel, "p", "输出通道块之间有 C1Pitch 间隙。空间图列出了首个间隙的字节地址。");
  }
}

function showGaps(layouts) {
  const panel = $("gap-addresses");
  panel.replaceChildren();
  if (!layouts.size) {
    addText(panel, "p", "此分配记录缺少可与输出地址核对的 C1Pitch 布局，间隙大小未知。");
  }
  for (const [record, item] of layouts) {
    const bytes = item.w * item.c0;
    const gap = item.pitch - bytes;

    addText(panel, "h3", (operators.names.get(record.node) || "算子 #" + record.node) + " · 输出通道块布局");
    addText(panel, "p", "输出地址 [" + hex(record.start) + ", " + hex(record.end) + ")" +
      " · 每块 " + bytes + " B 数据 + " + gap + " B 间隙 · C1Pitch " + item.pitch + " B。");
    if (!gap) {
      addText(panel, "p", "通道块连续排列，每块数据填满整个跨距。");
      originalButton(panel, item.line, "查看 C1Pitch 日志原文");
      continue;
    }
    drawPitch(panel, Math.min(2, item.c1), bytes, gap, record.start);
    const count = (record.end - record.start) / item.pitch;
    const label = addText(panel, "label", "选择间隙序号（1–" + count + "）");
    const number = addText(label, "input", "");
    Object.assign(number, {type: "number", min: 1, max: count, value: 1, step: 1});
    const caption = addText(panel, "p", "");
    const jump = addText(panel, "button", "在 RAM 中定位", "original-link gap-jump");
    jump.type = "button";
    function gapStart() { return record.start + (number.valueAsNumber - 1) * item.pitch + bytes; }
    number.oninput = () => {
      jump.disabled = !Number.isInteger(number.valueAsNumber) || !number.checkValidity();
      if (jump.disabled) { caption.textContent = "请输入范围内的整数序号。"; return; }
      const first = gapStart(), last = first + gap - 1;
      const start = ramLocation(first), end = ramLocation(last);
      caption.textContent = hex(first) + "–" + hex(last) + "（含末字节） · BG" + start.bg +
        " / 深度 " + start.depth + " / RAM" + start.ram + " 到 BG" + end.bg +
        " / 深度 " + end.depth + " / RAM" + end.ram;
    };
    number.oninput();
    jump.onclick = () => selectRam(gapStart(), true);
    addText(panel, "span", "　");
    originalButton(panel, item.line, "查看 C1Pitch 日志原文");
  }
}

function tiles(parent, label, parts) {
  if (!parts.length) return;
  const row = addText(parent, "div", "", "tile-row");
  addText(row, "strong", label);
  const kinds = {first: "首块", middle: "中间块", last: "尾块", normal: "常规块"};
  const captions = parts.map(part => kinds[part.name] + " " + part.count + " 块，每块 " + part.length);
  addText(row, "p", captions.join(" + "));
  const strip = addText(row, "div", "", "tile-strip");
  for (const part of parts) {
    const show = Math.min(12, part.count);
    for (let i = 0; i < show; i++) {
      const quantity = i === show - 1 && part.count > show ? part.count - i : 1;
      const tile = addText(strip, "div", quantity > 1 ? "×" + quantity : String(part.length), "tile" + (part.name === "last" ? " last" : ""));
      tile.style.flex = String(part.length * quantity);
      tile.title = quantity + " 块，每块 " + part.length;
    }
  }
}

function parseNetwork(frames, operators) {
  const nodes = [...operators.names].sort(([a], [b]) => a - b).map(([id, key]) => ({id, key}));
  const edges = new Map();
  function connect(from, to) {
    if (from !== to && operators.names.has(from) && operators.names.has(to)) edges.set(from + "/" + to, [from, to]);
  }
  for (const frame of frames) {
    if (frame.kind !== "node") continue;
    for (const item of frame.records) {
      if (item.type === "input") connect(item.producer, item.node);
      if (item.type === "output") for (const consumer of item.consumers) connect(item.node, consumer);
    }
  }
  for (const [producer, layouts] of operators.layouts) for (const layout of layouts) connect(producer, layout.consumer);
  return {nodes, edges: [...edges.values()]};
}

function drawSubnet(parent, attempt) {
  const nodes = source.network?.nodes || [];
  if (!nodes.length) { addText(parent, "p", "日志中没有可绘制的算子编号和名称。"); return; }
  const [start, end] = attempt?.subnet.split(",").map(Number) || [];
  const active = node => node.id >= start && node.id <= end;
  addText(parent, "p", attempt ? "绿色节点位于本轮日志给出的子网编号范围内。" : "节点从上到下按编号排列。连线来自日志中的生产者与消费者记录。");
  const graph = addText(parent, "div", "", "net-graph");
  const canvas = addText(graph, "canvas", "");
  canvas.width = 720;
  canvas.height = Math.min(16320, nodes.length * 56 + 12);
  canvas.setAttribute("aria-label", "Mapper 算子网络");
  const ctx = canvas.getContext("2d");
  const positions = new Map(nodes.map((node, i) => [node.id, i * 56 + 6]));
  source.network.edges.forEach(([from, to], i) => {
    const x = positions.get(from), y = positions.get(to);
    if (x == null || y == null) return;
    const lane = 453 + i % 24 * 9;
    ctx.strokeStyle = "#66818a";
    ctx.beginPath();
    if (y === x + 56) {
      ctx.moveTo(216, x + 40);
      ctx.lineTo(216, y);
      ctx.lineTo(212, y - 5);
      ctx.moveTo(216, y);
      ctx.lineTo(220, y - 5);
      ctx.stroke();
      return;
    }
    ctx.moveTo(420, x + 15);
    ctx.lineTo(lane, x + 15);
    ctx.lineTo(lane, y - 6);
    ctx.lineTo(400, y - 6);
    ctx.lineTo(400, y);
    ctx.lineTo(396, y - 4);
    ctx.moveTo(400, y);
    ctx.lineTo(404, y - 4);
    ctx.stroke();
  });
  for (const node of nodes) {
    const y = positions.get(node.id);
    ctx.fillStyle = active(node) ? "#00685e" : "#e6eef1";
    ctx.fillRect(12, y, 408, 40);
    ctx.fillStyle = active(node) ? "#fff" : "#182f3b";
    ctx.font = "13px sans-serif";
    ctx.fillText("#" + node.id + " " + node.key, 24, y + 25, 384);
  }
  const selected = nodes.filter(active);
  if (attempt) addText(parent, "p", selected.length ? selected.map(n => "#" + n.id + " " + n.key).join(" · ") : "当前日志中找不到这个子网的节点。");
}

function showTiling(id, frame) {
  const panel = $("tiling"), section = $("tiling-panel");
  panel.replaceChildren();
  section.hidden = false;
  $("tiling-empty").hidden = true;
  const cube = operators.tiling.get(operators.names.get(id));
  const attempts = operators.attempts;
  if (attempts.length) {
    addText(panel, "h4", "融合尝试 · 按编译日志顺序");
    addText(panel, "p", "每轮比较子网和缓冲区配置。需求列取自 mapper 的 total buffer size，差值相对上一轮。结论取自该轮结果行。");
    const scroll = addText(panel, "div", "", "table-scroll");
    const table = addText(scroll, "table", "");
    const header = table.createTHead().insertRow();
    for (const [i, title] of ["轮次","子网","行积基数","缓冲区增量","需求（B）","较上轮（B）","判断依据","结果"].entries()) {
      const link = addText(addText(header, "th", ""), "a", title);
      link.href = "/mapper-terms.html#field-" + i;
      link.target = "_blank";
      link.rel = "noopener";
    }
    const body = table.createTBody();
    attempts.forEach((attempt, i) => {
      const row = body.insertRow(), prev = attempts[i - 1];
      const pick = addText(row.insertCell(), "button", String(attempt.number));
      pick.onclick = () => { select.value = String(i); display(); detail.scrollIntoView({block:"nearest"}); };
      for (const v of [attempt.subnet, attempt.rows, attempt.increment]) row.insertCell().textContent = v;
      const size = row.insertCell();
      if (attempt.sizeLine) originalButton(size, attempt.sizeLine, attempt.required.toLocaleString());
      else size.textContent = "未记录";
      const delta = attempt.required - prev?.required;
      row.insertCell().textContent = Number.isFinite(delta) ? (delta > 0 ? "+" : "") + delta.toLocaleString() : "—";
      const evidence = row.insertCell();
      if (attempt.limitLine && attempt.required != null) originalButton(evidence, attempt.limitLine,
        attempt.required + " − " + attempt.limit + " = " + (attempt.required - attempt.limit) + " B 超额");
      else evidence.textContent = attempt.failedIn || (attempt.result === "成功" ? "mapper 确认融合成功" : "未记录具体条件");
      originalButton(row.insertCell(), attempt.resultLine || attempt.line, attempt.result);
    });
  }
  const label = addText(panel, "label", "查看哪一份空间切块记录");
  const select = addText(label, "select", "");
  select.add(new Option("末次算子记录", ""));
  attempts.forEach((a, i) => {
    select.add(new Option("第 " + a.number + " 轮 · 子网 [" + a.subnet + "] · 行积基数 " + a.rows +
      " · 缓冲区增量 " + a.increment + " · " + a.result, String(i)));
    if (a.resultLine && a.resultLine === frame.round?.successLine) select.value = String(i);
  });
  const detail = addText(panel, "div", "");
  function display() {
    detail.replaceChildren();
    const index = select.value === "" ? -1 : Number(select.value);
    const attempt = attempts[index];
    let axes = operators.spatial.get(id);
    if (attempt) {
      axes = operators.candidateTiles.get(attempt.resultLine)?.get(id);
      const previous = attempts[index - 1];
      if (previous) {
        const changes = [["subnet","子网"],["rows","行积基数"],["increment","缓冲区增量"]]
          .filter(([key]) => previous[key] !== attempt[key])
          .map(([key, name]) => name + " " + previous[key] + " → " + attempt[key]);
        addText(detail, "p", changes.length ? "与上一轮相比：" + changes.join("，") : "本轮与上一轮的子网、行积基数、缓冲区增量相同。");
      }
      originalButton(detail, attempt.line, "查看本轮开始记录");
      if (attempt.resultLine) originalButton(detail, attempt.resultLine, "查看本轮" + attempt.result + "原文");
      if (attempt.limit) {
        addText(detail, "p", "日志记录缓冲区需求超过容量上限 " + kib(attempt.limit) + "。");
        originalButton(detail, attempt.limitLine);
      }
      if (attempt.sizeLine) {
        addText(detail, "h4", "本轮缓冲区需求");
        originalButton(detail, attempt.sizeLine, "汇总 " + attempt.required.toLocaleString() + " B · 查看 total buffer size");
      }
      if (attempt.reuse) originalButton(detail, attempt.reuse.line, "可复用缓冲区 " + attempt.reuse.size.toLocaleString() + " B");
      if (attempt.buffers.length) {
        const breakdown = addText(detail, "details", "");
        const buffers = Number.isInteger(id) ? attempt.buffers.filter(buffer => buffer.node === id) : attempt.buffers;
        addText(breakdown, "summary", "查看本轮缓冲区计算记录（" + buffers.length + " 条）");
        addText(breakdown, "p", "这些条目是 Add 或 Update 操作。共享、复用与后续分配会影响汇总值，需求列采用 mapper 的汇总行。");
        for (const buffer of buffers) {
          const row = addText(breakdown, "p", "");
          originalButton(row, buffer.line, "#" + buffer.node + " · " + buffer.kind + "[" + buffer.index + "] · " + buffer.size.toLocaleString() + " B");
        }
      }
    }
    const nonempty = (axes || []).filter(item => item.rawParts?.length);
    if (!nonempty.length) addText(detail, "p", Number.isInteger(id) ? "此记录中没有所选算子的空间切块明细。" : "选择单个算子可查看输入与输出的切块明细。");
    for (const item of nonempty) {
      const axis = item.axis === "height" ? "高度（行）" : "宽度（列）";
      tiles(detail, (item.direction === "input" ? "输入 " : "输出 ") + item.port + " · " + axis, item.parts);
      const description = addText(detail, "details", "");
      addText(description, "summary", (item.direction === "input" ? "输入 " : "输出 ") + item.port + " · " + axis + " · 切块参数");
      if (item.cutNum != null) addText(description, "p", "cutNum = " + item.cutNum);
      for (const part of item.rawParts) {
        const row = addText(description, "p", "");
        const fields = ["requiredLength", "startPos", "endPos", "shift", "overlap"]
          .filter(key => part[key] != null).map(key => key + " " + part[key]);
        originalButton(row, part.line, ({first:"首块",middle:"中间块",last:"尾块"})[part.name] +
          " · " + part.count + " 块 × " + part.length + (fields.length ? " · " + fields.join(" · ") : ""));
      }
      originalButton(detail, item.line);
    }
    drawSubnet(detail, attempt);
  }
  select.onchange = display;
  display();
  if (cube) {
    const parts = [];
    if (cube.count && cube.length) parts.push({name: "normal", count: cube.count, length: cube.length});
    if (cube.tail) parts.push({name: "last", count: 1, length: cube.tail});
    tiles(panel, "最终参数记录 · Cube 输出通道", parts);
    originalButton(panel, cube.line);
  }
}

function render() {
  const frame = activeFrame;
  const map = $("banks"), rows = $("records"), metrics = $("metrics");
  map.replaceChildren();
  rows.replaceChildren();
  metrics.replaceChildren();
  $("analysis").hidden = !frame;
  $("allocation").hidden = !frame;
  if (!frame) $("tiling-panel").hidden = true;
  if (!frame) return;
  const op = $("operator").value;
  const opId = op === "all" || op === "" ? NaN : Number(op);
  const scoped = Number.isInteger(opId);
  const records = groupRecords(scoped ? frame.records.filter(record => record.node === opId) : frame.records);
  renderReuse(scoped ? [] : records, scoped);
  const layouts = new Map(records.map(record => [record, recordLayout(record)]).filter(([, item]) => item));
  showEvidence(opId, layouts);
  showCompute(opId, layouts);
  showGaps(layouts);
  showTiling(opId, frame);
  const scope = scoped ? (operators.names.get(opId) || "算子 #" + opId) : "全部算子";
  $("ub-scope").textContent = "当前显示 " + scope + " 的缓冲区地址。";
  const matched = frame.kind === "bank" && frame.round?.success && source.rate != null &&
    Math.abs(frame.rate - source.rate) < 0.000002;
  $("snapshot-note").textContent = frame.kind === "node"
    ? "节点记录覆盖多个执行阶段。同一地址可跨阶段复用，覆盖量按地址去重统计。已排除 " + frame.ddrCount + " 条 DDR 记录。"
    : (matched ? "此记录的 UB 利用率与编译结果一致。也可展开下方菜单查看其他编译记录。" :
      "此处显示一次编译分配记录。融合尝试不同，缓冲区的地址和用量也可能不同。");
  if (frame.used != null) $("snapshot-note").textContent += " ATC 报告整份记录占用 " + kib(frame.used) + "。";
  for (const [label, value] of [
    [scoped ? "算子地址覆盖" : "记录地址覆盖", kib(unionSize(records, 0, CAPACITY))],
    ["缓冲区", records.length + " 组"],
    ["输出每块 C1Pitch 间隙", layouts.size ? [...new Set([...layouts.values()].map(item => item.pitch - item.w * item.c0))].join(" / ") + " B" : "未知"],
  ]) {
    const box = addText(metrics, "div", "", "metric");
    addText(box, "span", label);
    addText(box, "strong", value);
  }
  const choose = record => {
    selected = record.line === selected ? null : record.line;
    document.querySelectorAll("[data-line]").forEach(el => {
      const active = Number(el.dataset.line) === selected;
      el.classList.toggle("selected", active);
      el.setAttribute("aria-pressed", String(active));
    });
  };
  ramRecords = records;
  ramLayouts = layouts;
  renderRamOverview();
  const firstGap = [...layouts].find(([, item]) => item.pitch > item.w * item.c0);
  selectRam(firstGap ? firstGap[0].start + firstGap[1].w * firstGap[1].c0 : records[0]?.start || 0);
  for (const record of records) {
    const row = rows.insertRow();
    row.dataset.line = record.line;
    const track = addText(row.insertCell(), "div", "", "addr-track");
    const bar = addText(track, "i", "", color(record.type));
    bar.style.left = 100 * record.start / CAPACITY + "%";
    bar.style.width = 100 * (record.end - record.start) / CAPACITY + "%";
    const button = addText(row.insertCell(), "button", typeName(record.type), "record " + color(record.type));
    button.type = "button";
    button.dataset.line = record.line;
    button.setAttribute("aria-pressed", "false");
    button.onclick = () => { choose(record); selectRam(record.start, true); };
    const nodes = frame.kind === "bank" ? (operators.names.get(record.node) || "#" + record.node) :
      record.refs.map(ref => (operators.names.get(ref.node) || "#" + ref.node) + (ref.type === "input" ? " 入" : ref.type === "output" ? " 出" : "")).join(" / ");
    const info = record.shared ? "M2M · reuse " + record.reuse : record.reuse == null ? "—" : "reuse " + record.reuse;
    const firstBank = Math.floor(record.start / BANK);
    const lastBank = Math.floor((record.end - 1) / BANK);
    const banks = firstBank === lastBank ? "BG" + firstBank : "BG" + firstBank + "–BG" + lastBank;
    for (const value of [nodes, hex(record.start), hex(record.end), (record.end - record.start).toLocaleString("zh-CN") + " B", banks, info]) {
      row.insertCell().textContent = value;
    }
    originalButton(row.insertCell(), record.line);
  }
}

function renderReuse(records, scoped) {
  const panel = $("reuse-map");
  panel.replaceChildren();
  if (scoped) {
    addText(panel, "p", "选择「全部算子」查看不同缓冲区的地址复用。");
    return;
  }
  const points = [...new Set(records.flatMap(record => [record.start, record.end]))].sort((a, b) => a - b);
  const track = addText(panel, "div", "", "addr-track reuse-track");
  const list = addText(panel, "details", "");
  let count = 0;
  points.slice(0, -1).forEach((start, index) => {
    const end = points[index + 1];
    const hits = records.filter(r => r.start < end && r.end > start);
    if (hits.length < 2 && hits.every(hit => hit.refs.length < 2)) return;
    count++;
    const mark = addText(track, "i", "");
    mark.style.left = 100 * start / CAPACITY + "%";
    mark.style.width = 100 * (end - start) / CAPACITY + "%";
    const label = hex(start) + " 至 " + hex(end - 1) + (hits.length === 1 ? " · M2M 共享" : " · " + hits.length + " 个重叠缓冲区");
    mark.title = label;
    const row = addText(list, "p", "");
    const jump = addText(row, "button", label);
    jump.onclick = () => selectRam(start, true);
    for (const hit of hits.flatMap(group => group.refs)) originalButton(row, hit.line, (operators.names.get(hit.node) || "#" + hit.node) + " · " + typeName(hit.type) + " · L" + hit.line);
  });
  const summary = document.createElement("summary");
  summary.textContent = "紫色表示地址重叠或 M2M 共享 · " + count + " 段，可展开查看分配记录";
  list.prepend(summary);
}

function downloadUb() {
  const local = !$("ram-detail").closest("[hidden]");
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = local ? 1024 * 22 + 80 : 420;
  const ctx = canvas.getContext("2d");
  const fills = {input:"#4078bb", weight:"#2e8974", output:"#8867ac", para:"#b57547", other:"#667b87", gap:"#f2be5d", overlap:"#bdaccd"};
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#182f3b";
  ctx.font = "18px sans-serif";
  ctx.fillText($("ub-scope").textContent + "  " + (local ? $("bg-title").textContent : $("ub-total").textContent), 16, 30);
  ctx.font = "13px monospace";
  if (local) {
    const bg = Number($("ram-bg").value);
    for (let ram = 0; ram < RAM_COUNT; ram++) ctx.fillText("RAM" + ram, 130 + ram * 71, 62);
    for (let depth = 0; depth < RAM_DEPTH; depth++) {
      const y = 72 + depth * 22;
      const base = bg * BANK + depth * RAM_ROW;
      ctx.fillStyle = "#182f3b";
      ctx.fillText(depth + " " + hex(base), 10, y + 15);
      for (let ram = 0; ram < RAM_COUNT; ram++) {
        const addr = base + ram * RAM_WORD, x = 130 + ram * 71;
        const {state, record} = ramCell(addr);
        ctx.fillStyle = fills[state] || (record ? fills[color(record.type)] : "#edf2f5");
        ctx.fillRect(x, y, 69, 20);
        if (state.startsWith("mixed")) {
          ctx.fillStyle = fills.gap;
          ctx.fillRect(x + 52, y, 17, 20);
        }
        ctx.fillStyle = record && state.startsWith("allocated") ? "#fff" : "#182f3b";
        ctx.fillText(hex(addr), x + 4, y + 15);
      }
    }
  } else {
    for (let bg = 0; bg < 8; bg++) {
      const base = bg * BANK, y = 64 + 40 * bg;
      const {slices, lanes} = splitBank(ramRecords, bg);
      ctx.fillStyle = "#182f3b";
      ctx.fillText("BG" + bg + " " + hex(base) + " " + kib(unionSize(ramRecords, base, base + BANK)), 16, y + 18);
      ctx.fillStyle = "#edf2f5";
      ctx.fillRect(250, y, 1000, 28);
      for (const {record, start, end, lane} of slices) {
        ctx.fillStyle = fills[color(record.type)];
        ctx.fillRect(250 + 1000 * (start - base) / BANK, y + lane * 28 / lanes, 1000 * (end - start) / BANK, 28 / lanes);
      }
    }
  }
  ctx.fillStyle = "#182f3b";
  ctx.fillText("输入 蓝  /  权重 绿  /  输出 紫  /  参数 棕  /  间隙 黄  /  多条地址记录 浅紫", 16, canvas.height - 12);
  canvas.toBlob(blob => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = local ? "UB-BG" + $("ram-bg").value + ".png" : "UB-overview.png";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

function drawPitch(track, blocks, bytes, gap, base) {
  const layout = addText(track, "div", "", "pitch-layout");
  const pitch = bytes + gap;
  for (let i = 0; i < blocks; i++) {
    const block = addText(layout, "div", "", "pitch-block");
    block.style.setProperty("--data", bytes);
    block.style.setProperty("--gap-bytes", gap);
    const first = base + i * pitch;
    const data = addText(block, "div", "", "pitch-data");
    data.title = "C1[" + i + "] 数据 · " + hex(first) + "–" + hex(first + bytes);
    if (gap) {
      const padding = addText(block, "div", "", "pitch-gap");
      padding.title = "C1[" + i + "] 间隙 · " + hex(first + bytes) + "–" + hex(first + pitch);
    }
  }
  const offsets = addText(track, "div", "", "pitch-addresses");
  for (let i = 0; i <= blocks; i++) addText(offsets, "span", hex(base + i * pitch));
  const legend = addText(track, "div", "", "pitch-key legend");
  addText(legend, "span", "每块有效数据 " + bytes + " B", "input");
  addText(legend, "span", gap ? "每块末尾插入 " + gap + " B" : "未插入间隙", "output");
}

if (typeof module !== "undefined") {
  module.exports = {parseLog, groupRecords, unionSize, splitBank, ramLocation, laneOffset, ramWord, stageIndex};
} else if (typeof document === "undefined") {
  importScripts("operators.js");
  self.onmessage = event => {
    try {
      self.postMessage({result: analyzeText(event.data)});
    } catch (error) {
      self.postMessage({error: error.message});
    }
  };
} else {
  document.querySelectorAll("[data-level]").forEach(button => button.onclick = () => switchLevel(button.dataset.level));
  document.querySelectorAll("[data-view]").forEach(button => button.onclick = () => switchView(button.dataset.view));
  const keys = [["input", "输入"], ["weight", "权重"], ["output", "输出"], ["para", "参数"], ["other", "其他"], ["none", "未覆盖"]];
  document.querySelectorAll(".legend").forEach(legend => {
    for (const [style, label] of keys) addText(legend, "span", label, style);
    if (!legend.closest("[data-level-panel=ub]")) {
      addText(legend, "span", "C1Pitch 间隙", "gap-key");
      addText(legend, "span", "多条地址记录", "overlap");
    }
  });
  LOG_STAGES.forEach(([value, label]) => $("log-stage").add(new Option(label, value)));
  $("log-stage").onchange = () => { logPage = 0; logTarget = null; showLogPage(); };
  $("log-keyword").oninput = () => { if (stagedLines) showLogPage({preserveScroll: true}); };
  $("log-prev").onclick = () => { logPage--; showLogPage(); };
  $("log-next").onclick = () => { logPage++; showLogPage(); };
  $("download-ub").onclick = downloadUb;
  $("debug-open").onclick = () => openOriginal();
  for (let i = 0; i < 8; i++) $("ram-bg").add(new Option("BG" + i, i));
  $("ram-bg").onchange = () => selectBg(Number($("ram-bg").value));
  $("ram-depth").oninput = () => {
    const depth = $("ram-depth").valueAsNumber;
    if (!Number.isInteger(depth) || depth < 0 || depth >= RAM_DEPTH) return;
    selectedWord = Number($("ram-bg").value) * BANK + depth * RAM_ROW;
    focusDepth();
    renderBytes();
  };
  $("jump-form").onsubmit = event => {
    event.preventDefault();
    openOriginal($("jump-line").valueAsNumber);
  };
  frameSelect.onchange = updateOperators;
  $("operator").onchange = () => { selected = null; render(); };
}
