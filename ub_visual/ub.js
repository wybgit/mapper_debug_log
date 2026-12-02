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
      if (bankFrame.banks.filter(Boolean).length === 8) {
        bankFrame.endLine = line;
        frames.push(bankFrame);
      }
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
    } else if (nodeFrame && (match = text.match(/\[PrintUbMemInfo\]\[\d+\] free space size:\s*(\d+)/))) {
      nodeFrame.free = +match[1];
      nodeFrame.endLine = line;
      frames.push(nodeFrame);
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
    if (entry.type === "output") Object.assign(group, {type: entry.type, node: entry.node, line: entry.line, consumers: entry.consumers});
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
let frames = [], source, selected, operatorId, tilingSelection;
let operators, activeFrame, rawLines;

function describe(frame) {
  if (frame.kind === "node") return (frame.m2m ? "M2M 选择后的节点记录" : "节点分配记录") +
    (frame.records.length ? "" : "（未列出 UB 地址）") + " · L" + frame.line;
  const round = frame.round;
  return (round ? "融合尝试 " + round.id + " · 行积 " + round.rows + " · 增量 " + round.increment +
    (round.success ? " · 成功" : "") : "Bank 分配快照") + " · " + kib(frame.used) + " · L" + frame.line;
}

function analyzeText(text) {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  const numbered = lines.map((value, i) => [i + 1, i ? value : value.replace(/^\uFEFF/, "")]);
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
  const match = frames.findLastIndex(frame => frame.kind === "bank" && frame.round?.success &&
    sample.rate != null && Math.abs(frame.rate - sample.rate) < 0.000002);
  const finalNode = frames.findLastIndex(frame => frame.kind === "node");
  frameSelect.value = String(match >= 0 ? match : finalNode >= 0 ? finalNode : frames.length - 1);
  if (!frames.length) frameSelect.add(new Option("未找到完整分配快照", ""));
  $("source-path").textContent = sample.path;
  $("import-status").textContent = rawLines.length.toLocaleString("zh-CN") + " 行 · " + (frames.length ? frames.length + " 份 UB 分配记录" : "未找到完整的 UB 分配记录。可查看日志原文，或导入 log_level=3 的 mapper_debug.log。");
  selected = null;
  operatorId = null;
  tilingSelection = null;
  $("op-search").value = "";
  $("address-input").value = "";
  $("address-error").textContent = "";
  $("log-keyword").value = "";
  logMatches = [];
  closeLog();
  $("workspace").hidden = false;
  switchView("map");
  updateOperators();
}

function addText(parent, tag, value, className) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = value;
  parent.append(el);
  return el;
}

function listOperators() {
  const select = $("operator");
  const nodes = new Map(operators.names);
  for (const frame of frames) for (const record of frame.records) {
    if (!nodes.has(record.node)) nodes.set(record.node, "节点 #" + record.node);
  }
  for (const name of operators.instructions.keys()) {
    if (![...nodes.values()].includes(name)) nodes.set("inst:" + name, name);
  }
  const query = $("op-search").value.trim().toLowerCase();
  const available = new Set(activeFrame?.records.map(record => record.node) || []);
  const ordered = [...nodes].sort(([a],[b]) => typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));
  if (operatorId === null) {
    const earlier = frames.findLast(frame => frame.records.length)?.records[0]?.node;
    operatorId = String(available.values().next().value ?? earlier ?? ordered[0]?.[0] ?? "all");
  }
  select.replaceChildren();
  select.add(new Option("全部算子", "all"));
  for (const [id, name] of ordered) {
    const text = name + (typeof id === "number" ? " · #" + id : "");
    if (query && !text.toLowerCase().includes(query) && String(id) !== operatorId) continue;
    select.add(new Option(text + (activeFrame && !available.has(id) ? " · 未列地址" : ""), String(id)));
  }
  select.value = operatorId;
}

function updateOperators() {
  activeFrame = frameSelect.disabled ? null : frames[Number(frameSelect.value)];
  listOperators();
  selected = null;
  tilingSelection = null;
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
let stagedLines, logStart = 0, logTarget = null, logMatches = [];
let ramRecords = [], ramLayouts = new Map(), selectedWord = 0, selectedByte = 0;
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
  const from = logStart;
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
  $("log-prev").disabled = from === 0;
  $("log-next").disabled = from + LOG_PAGE >= lines.length;
  original.scrollTop = preserveScroll ? scrollTop : 0;
  original.scrollLeft = preserveScroll ? scrollLeft : 0;
  if (!preserveScroll && current) original.scrollTop = current.offsetTop - original.clientHeight / 3;
  updateLogMatches();
}

function openOriginal(line) {
  const total = rawLines?.length || 0;
  if (!total) return;
  const number = $("jump-line");
  number.max = total;
  $("log-stage").value = "all";
  logTarget = Number.isInteger(line) && line >= 1 && line <= total ? line : null;
  logStart = logTarget ? Math.max(0, logTarget - 41) : 0;
  number.value = logTarget || 1;
  const dialog = $("log-dialog");
  const opening = !dialog.open;
  if (opening) dialog.showModal();
  showLogPage();
  if (opening) (logTarget ? $("log-close") : $("log-keyword")).focus({preventScroll:true});
}

function closeLog() {
  $("log-dialog").close();
}

function updateLogMatches() {
  const index = logMatches.indexOf(logTarget);
  $("log-matches").textContent = $("log-keyword").value.trim()
    ? (index < 0 ? "" : (index + 1) + " / ") + logMatches.length.toLocaleString("zh-CN") + " 个匹配行" : "";
  $("match-prev").disabled = $("match-next").disabled = !logMatches.length;
}

function searchLog() {
  const keyword = $("log-keyword").value.trim().toLowerCase();
  logMatches = [];
  if (keyword) rawLines.forEach((value, i) => { if (value.toLowerCase().includes(keyword)) logMatches.push(i + 1); });
  showLogPage({preserveScroll:true});
}

function moveLogMatch(step) {
  if (!logMatches.length) return;
  const first = stagedLines.get($("log-stage").value)[logStart] ?? 1;
  const anchor = logTarget ?? (step > 0 ? first - 1 : first);
  const line = step > 0 ? logMatches.find(n => n > anchor) ?? logMatches[0]
    : logMatches.findLast(n => n < anchor) ?? logMatches.at(-1);
  openOriginal(line);
}

function ramLocation(address) {
  const offset = address % BANK;
  return {bg: Math.floor(address / BANK), ram: Math.floor(offset / RAM_WORD) % RAM_COUNT,
          depth: Math.floor(offset / RAM_ROW), byte: offset % RAM_WORD};
}

function parseUbAddress(value) {
  const text = value.trim();
  if (!/^(?:0x[\da-f]+|\d+)$/i.test(text)) return null;
  const address = Number(text);
  return Number.isInteger(address) && address >= 0 && address < CAPACITY ? address : null;
}

function laneOffset(offset, ram) {
  return Math.floor(offset / RAM_ROW) * RAM_WORD +
    Math.min(RAM_WORD, Math.max(0, offset % RAM_ROW - ram * RAM_WORD));
}

function ramHead(parent, label) {
  const row = addText(parent, "div", "", "ram-matrix-row ram-detail-header");
  addText(row, "small", label, "ram-axis");
  for (let i = 0; i < RAM_COUNT; i++) addText(row, "small", "RAM" + i, "ram-axis");
}

function selectRam(address, move = false) {
  const location = ramLocation(address);
  selectedWord = address - location.byte;
  selectedByte = address;
  $("address-input").value = hex(address);
  $("address-error").textContent = "";
  $("ram-bg").value = location.bg;
  $("ram-depth").value = Math.max(0, location.depth - 1);
  renderBgOverview();
  if (move) $("ram-panel").hidden = false;
  if (!$("ram-panel").hidden) {
    focusDepth();
    const matrix = $("ram-detail");
    const word = matrix.querySelector("button[aria-pressed=true]");
    if (word && (word.offsetLeft < matrix.scrollLeft + 102 || word.offsetLeft + word.offsetWidth > matrix.scrollLeft + matrix.clientWidth)) {
      matrix.scrollLeft = Math.max(0, word.offsetLeft - 108);
    }
  }
  renderBytes();
  if (move) $("bg-title").scrollIntoView({block: "nearest", inline: "nearest"});
}

function switchView(view) {
  document.querySelectorAll("[data-view-panel]").forEach(panel => panel.hidden = panel.dataset.viewPanel !== view);
  document.querySelectorAll("[data-view]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.view === view)));
  $("buffer-list").hidden = view !== "map" || !ramRecords.length;
}

function renderRamOverview() {
  const strip = $("ub-strip");
  strip.replaceChildren();
  const map = $("banks");
  map.replaceChildren();
  const used = unionSize(ramRecords, 0, CAPACITY);
  $("ub-total").textContent = kib(used) + " / 1,024 KiB · 地址去重覆盖 " + (100 * used / CAPACITY).toFixed(2) + "%";
  for (let bg = 0; bg < 8; bg++) {
    const base = bg * BANK;
    const bytes = unionSize(ramRecords, base, base + BANK);
    const region = addText(strip, "div", "", "strip-bank");
    const {slices, lanes} = splitBank(ramRecords, bg);
    for (const {record, start, end, lane} of slices) {
      const segment = addText(region, "button", "", color(record.type));
      segment.type = "button";
      segment.dataset.buffer = record.line;
      segment.title = "BG" + bg + " · " + typeName(record.type) + " [" + hex(start) + ", " + hex(end) + ")";
      segment.setAttribute("aria-label", segment.title);
      segment.onclick = () => selectBuffer(record);
      segment.style.setProperty("--x", 100 * (start - base) / BANK + "%");
      segment.style.setProperty("--w", 100 * (end - start) / BANK + "%");
      segment.style.setProperty("--h", 100 / lanes + "%");
      segment.style.setProperty("--y", 100 * lane / lanes + "%");
    }
    const button = addText(map, "button", "BG" + bg);
    button.type = "button";
    button.dataset.bg = bg;
    button.title = "BG" + bg + " · 起址 " + hex(base) + " · 覆盖 " + kib(bytes);
    button.setAttribute("aria-label", button.title);
    button.onclick = () => selectBg(bg);
  }
}

function selectBg(bg) {
  const base = bg * BANK;
  const slice = splitBank(ramRecords, bg).slices[0];
  selectRam(slice?.start ?? base, true);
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
  const slots = Array.from({length:RAM_WORD}, (_, offset) => {
    const addr = address + offset;
    const owners = matching.filter(item => addr >= item.start && addr < item.end);
    if (owners.length > 1) return {state:"overlap", fill:"overlap", label:"多条记录"};
    if (gaps.some(item => addr >= item.start && addr < item.end)) return {state:"gap", fill:"gap", label:"间隙"};
    if (owners.length) {
      const owner = owners[0], shape = ramLayouts.get(owner);
      if (shape && shape.cTail > 0 && shape.cTail < shape.c0 && shapeAddress(owner, shape, addr)?.kind === "tail") {
        return {state:"tail", fill:"tail", label:"尾通道空位"};
      }
      return {state:"allocated " + color(owner.type), fill:color(owner.type), label:typeName(owner.type)};
    }
    return {state:"", fill:"none", label:"未记录"};
  });
  const state = slots.every(slot => slot.state === slots[0].state) ? slots[0].state : "mixed";
  return {matching, record, bytes, state, slots, gaps};
}

const RAM_PAINT = {input:"#4078bb", weight:"#2e8974", output:"#8867ac", para:"#b57547", other:"#667b87", gap:"#f2be5d", overlap:"#bdaccd", tail:"#acbdca", none:"#edf2f5"};
function ramWord(address, records, layouts) {
  const end = address + RAM_WORD;
  const matching = records.filter(record => record.start < end && record.end > address);
  const addressParts = [];
  for (const [record, item] of layouts) {
    const data = layoutSpan(item);
    if (item.pitch <= data || record.start >= end || record.end <= address) continue;
    const start = Math.max(address, record.start);
    const c1 = Math.floor((start - record.start) / item.pitch);
    for (let block = c1; record.start + block * item.pitch < Math.min(end, record.end); block++) {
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
        const {matching, record, bytes, state, slots} = ramCell(address);
        const word = addText(row, "button", hex(address), "ram-word " + state);
        word.type = "button";
        word.title = hex(address) + "–" + hex(address + RAM_WORD - 1) +
          (record ? " · " + matching.map(item => typeName(item.type)).join(" / ") : "") +
          (bytes ? " · " + bytes + " B 间隙" : "");
        if (record) word.dataset.line = record.line;
        if (state === "mixed") {
          word.style.background = "linear-gradient(to right, " + slots.map((slot, i) =>
            RAM_PAINT[slot.fill] + " " + i * 12.5 + "% " + (i + 1) * 12.5 + "%").join(", ") + ")";
          word.style.textShadow = "0 0 3px #fff, 0 0 3px #fff";
        }
        word.setAttribute("aria-pressed", String(address === selectedWord));
        word.onclick = () => {
          selectedByte = selectedWord = address;
          $("address-input").value = hex(address);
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
  const {slots} = ramCell(selectedWord);
  slots.forEach(({state, label}, offset) => {
    const address = selectedWord + offset;
    const cell = addText(grid, "button", "", "byte " + state);
    cell.setAttribute("aria-pressed", String(address === selectedByte));
    addText(cell, "strong", hex(address));
    addText(cell, "small", label);
    cell.onclick = () => {
      selectedByte = address;
      $("address-input").value = hex(address);
      for (const byte of grid.children) byte.setAttribute("aria-pressed", String(byte === cell));
      renderByteEvidence();
    };
  });
  renderByteEvidence();
}

function renderByteEvidence() {
  const sourcePanel = $("word-source");
  sourcePanel.replaceChildren();
  const {byte} = ramLocation(selectedByte);
  const owners = ramRecords.filter(record => record.start <= selectedByte && selectedByte < record.end);
  addText(sourcePanel, "h4", hex(selectedByte) + " · 单元内第 " + byte + " 字节（从 0 开始）");
  if (!owners.length) {
    addText(sourcePanel, "p", "当前快照与算子范围未列出覆盖此字节的缓冲区。");
    if (operatorId !== "all" && activeFrame?.records.some(record => record.start <= selectedByte && selectedByte < record.end)) {
      const button = addText(sourcePanel, "button", "在全部算子中查看此地址");
      button.onclick = () => {
        const address = selectedByte;
        operatorId = "all";
        listOperators();
        render();
        selectRam(address, true);
      };
    }
    return;
  }
  if (owners.length > 1) addText(sourcePanel, "p", owners.length + " 个缓冲区的地址在此重叠。");
  for (const record of owners) {
    const item = ramLayouts.get(record);
    const coords = item && shapeAddress(record, item, selectedByte);
    const row = addText(sourcePanel, "div", "", "address-record");
    addText(row, "strong", (operators.names.get(record.node) || "#" + record.node) + " · " + typeName(record.type));
    addText(row, "p", "[" + hex(record.start) + ", " + hex(record.end) + ") · 缓冲区内偏移 " + bytesText(selectedByte - record.start));
    const actions = addText(row, "div", "", "actions");
    for (const ref of record.refs) {
      originalButton(actions, ref.line, (operators.names.get(ref.node) || "#" + ref.node) + " " + typeName(ref.type) + " · L" + ref.line);
    }
    if (!coords) {
      addText(row, "p", "此记录缺少可核对的 Shape5D 坐标。");
      continue;
    }
    const prefix = "H[" + coords.h + "] · N[" + coords.n + "] · C1[" + coords.c1 + "]";
    addText(row, "p", coords.kind === "gap" ? prefix + " · 槽末间隙第 " + (coords.gapOffset + 1) + " / " + coords.gapSize + " 字节" :
      prefix + " · W[" + coords.w + "] · C0[" + coords.c0 + "] · 元素内偏移 " + bytesText(coords.elementByte) +
      (coords.kind === "tail" ? " · 尾通道空位" : ""));
    originalButton(actions, item.line, coords.kind === "gap" ? "查看间隙日志原文" : "核对 Shape5D 原文");
    const view = addText(actions, "button", "在 Shape5D 行图查看");
    view.onclick = () => {
      switchView("map");
      selectBuffer(record, {address:selectedByte, keepRam:true});
      $("gap-addresses").scrollIntoView({block:"nearest"});
    };
  }
}

const SHAPE_BYTES = {S8:1, F16:2, S16:2};
function layoutSpan(item) {
  return item.w * item.c0 * (SHAPE_BYTES[item.dtype] || 1);
}

function shapeAddress(record, item, address) {
  if (address < record.start || address >= record.end) return null;
  const offset = address - record.start;
  const rowOffset = offset % item.rowPitch;
  const batchOffset = rowOffset % item.batchPitch;
  const groupOffset = batchOffset % item.pitch;
  const h = Math.floor(offset / item.rowPitch);
  const n = Math.floor(rowOffset / item.batchPitch);
  const c1 = Math.floor(batchOffset / item.pitch);
  const span = layoutSpan(item);
  if (groupOffset >= span) {
    return {h, n, c1, kind:"gap", gapOffset:groupOffset - span, gapSize:item.pitch - span};
  }
  const element = SHAPE_BYTES[item.dtype];
  const pixel = item.pixelPitch / 8;
  const w = Math.floor(groupOffset / pixel);
  const c0 = Math.floor((groupOffset % pixel) / element);
  const tail = c1 === item.c1 - 1 && item.cTail > 0 && c0 >= item.cTail;
  return {h, n, c1, w, c0, elementByte:groupOffset % element, kind:tail ? "tail" : "data"};
}

function layoutMemory(item) {
  const element = SHAPE_BYTES[item.dtype];
  const slots = item.h * item.n * item.c1;
  const span = layoutSpan(item);
  const gap = item.pitch - span;
  const channels = Number.isInteger(item.cTail) && item.cTail >= 1 && item.cTail <= item.c0
    ? (item.c1 - 1) * item.c0 + item.cTail : null;
  const data = channels === null ? null : item.h * item.n * item.w * channels * element;
  return {element, slots, span, gap, channels, data, tail: data === null ? null : slots * span - data,
          padding: slots * gap, total: slots * item.pitch};
}

function bytesText(value) {
  return value.toLocaleString("zh-CN") + " B";
}

function showMemoryFormula(parent, record, item, size) {
  const calc = addText(parent, "details", "", "memory-formula");
  addText(calc, "summary", "内存计算公式与代入值");
  const allocation = record.end - record.start;
  addText(calc, "p", "ATC 分配大小 = 结束地址 − 起始地址 = " + hex(record.end) + " − " +
    hex(record.start) + " = " + bytesText(allocation) + "。结束地址不计入。");
  if (!item) return;
  const {h, n, c1, w, c0, pitch} = item;
  const terms = addText(calc, "dl", "");
  const lines = [
    ["每槽数据跨度", "宽度 × 每组通道槽 × 每元素字节数 = " + w + " × " + c0 + " × " + size.element + " = " + bytesText(size.span)],
    ["每槽间隙", "C1Pitch − 数据跨度 = " + pitch + " − " + size.span + " = " + bytesText(size.gap)],
    ["槽数", "行数 × 批次 × 每行通道组数 = " + h + " × " + n + " × " + c1 + " = " + size.slots],
    ["Shape5D 合计", "槽数 × C1Pitch = " + size.slots + " × " + pitch + " = " + bytesText(size.total)],
  ];
  if (size.channels !== null) {
    lines.push(
      ["有效数据", "(C1 − 1) × C0 + 尾组有效通道 = (" + c1 + " − 1) × " + c0 + " + " + item.cTail + " = " + size.channels +
       " 个通道。行数 × 批次 × 宽度 × 有效通道 × 元素字节数 = " + h + " × " + n + " × " + w + " × " +
       size.channels + " × " + size.element + " = " + bytesText(size.data)],
      ["尾通道空位", "槽数 × 每槽数据跨度 − 有效数据 = " + size.slots + " × " + size.span +
       " − " + size.data + " = " + bytesText(size.tail)],
    );
  } else addText(calc, "p", "尾组有效通道数未知，数据跨度保留为整体。");
  lines.push(["C1Pitch 间隙合计", "槽数 × 每槽间隙 = " + size.slots + " × " + size.gap + " = " + bytesText(size.padding)]);
  for (const [label, equation] of lines) {
    addText(terms, "dt", label);
    addText(terms, "dd", equation);
  }
  const pieces = size.data === null ? [size.slots * size.span, size.padding] : [size.data, size.tail, size.padding];
  addText(calc, "p", pieces.map(bytesText).join(" + ") + " = " + bytesText(size.total) +
    " · 与 ATC 的地址范围" + (size.total === allocation ? "一致" : "相差 " + bytesText(Math.abs(size.total - allocation))) + "。");
}

function showMemoryBreakdown(parent, size) {
  const parts = size.data === null
    ? [["组内跨度", size.slots * size.span, "data"], ["组末间隙", size.padding, "gap"]]
    : [["有效数据", size.data, "data"], ["尾通道空位", size.tail, "tail"], ["组末间隙", size.padding, "gap"]];
  const section = addText(parent, "section", "", "buffer-breakdown");
  addText(section, "h4", "整段包含什么");
  const bar = addText(section, "div", "", "memory-stack");
  bar.setAttribute("aria-label", parts.map(([label, amount]) => label + " " + bytesText(amount)).join("，"));
  const key = addText(section, "ul", "", "memory-parts");
  for (const [label, amount, kind] of parts) {
    if (amount > 0) {
      const segment = addText(bar, "span", "", "memory-" + kind);
      segment.style.flexGrow = amount;
      segment.title = label + " " + bytesText(amount);
    }
    const item = addText(key, "li", "", "memory-" + kind);
    addText(item, "span", label);
    addText(item, "strong", bytesText(amount));
  }
}

function recordLayout(record, frame, layoutIndex) {
  if (!["3", "output", "input"].includes(record.type)) return null;
  const producer = record.producer ?? record.node;
  return (layoutIndex.get(producer) || []).findLast(item => {
    if (item.buffer?.start !== record.start || item.buffer.end !== record.end ||
        item.buffer.line > frame.endLine || (record.type === "input" && record.node !== item.consumer) ||
        (record.type === "output" && record.consumers?.length && !record.consumers.includes(item.consumer))) return false;
    const element = SHAPE_BYTES[item.dtype];
    return item.ub && item.axisOrder === "MEM_AXIS_HNC1WC0" && element && item.c0Start === 0 &&
      [item.w, item.c0, item.c1, item.h, item.n].every(value => Number.isInteger(value) && value > 0) &&
      item.elementPitch === element * 8 && item.pixelPitch === item.c0 * item.elementPitch &&
      item.pitch >= layoutSpan(item) && item.batchPitch === item.c1 * item.pitch &&
      item.rowPitch === item.n * item.batchPitch && item.h * item.rowPitch === record.end - record.start;
  });
}

function showCompute(name, layouts) {
  const panel = $("compute");
  panel.replaceChildren();

  const blocks = operators.instructions.get(name) || [];
  if (!name || !blocks.length) {
    addText(panel, "p", name ? "当前日志没有该算子的指令生成段。" : "选择单个算子查看指令。");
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
    const gap = layout.pitch - layoutSpan(layout);
    const row = addText(panel, "p", "当前分配记录的缓冲区 [" + hex(record.start) + ", " + hex(record.end) +
      ") · C1Pitch " + layout.pitch + " B · 每块间隙 " + gap + " B。");
    const jump = addText(row, "button", gap ? "定位首个 UB 间隙" : "定位输出缓冲区");
    jump.onclick = () => selectRam(record.start + (gap ? layoutSpan(layout) : 0), true);
  }
}

function renderBufferInspector(record, id, address) {
  const panel = $("gap-addresses");
  panel.replaceChildren();
  const header = addText(panel, "div", "", "section-head buffer-heading");
  const identity = addText(header, "div", "");
  addText(identity, "h3", record ? typeName(record.type) + "缓冲区" : "缓冲区详情");
  const item = ramLayouts.get(record);
  if (record) {
    addText(identity, "p", "[" + hex(record.start) + ", " + hex(record.end) + ")", "buffer-range");
    const total = addText(header, "div", "", "buffer-total");
    addText(total, "small", "ATC 分配");
    addText(total, "strong", bytesText(record.end - record.start));
    const actions = addText(panel, "div", "", "actions buffer-actions");
    originalButton(actions, record.line, "分配原文");
    const locate = addText(actions, "button", "查看缓冲区起点");
    locate.onclick = () => selectRam(record.start, true);
    if (item) originalButton(actions, item.line, "Shape5D 原文");
  }
  if (!item) {
    addText(panel, "p", record ? "这段地址未匹配到可验证的 Shape5D，槽末间隙未知。" : "当前范围缺少可核对的 UB 地址。");
    if (record) showMemoryFormula(panel, record);
    const node = record?.producer ?? record?.node ?? id;
    const entries = Number.isInteger(node) ? operators.referenceShapes.get(node) || [] :
      [...operators.referenceShapes.values()].flat();
    if (entries.length) {
      const details = addText(panel, "details", "");
      addText(details, "summary", "查看参考 Shape5D（" + entries.length + " 条）");
      addText(details, "p", "这些布局来自编译打印，尚未与所选分配地址匹配。");
      for (const shape of entries.slice(0, 100)) {
        const row = addText(details, "p", "");
        originalButton(row, shape.line, (operators.names.get(shape.producer) || "#" + shape.producer) + " · " +
          (shape.ub ? "UB" : "DDR") + " · " + shape.path + " · " + (shape.dtype || "类型未知"));
      }
      if (entries.length > 100) addText(details, "p", "选择单个算子可缩小参考范围。");
    }
    return;
  }
  const size = layoutMemory(item);
  showMemoryBreakdown(panel, size);
  renderShapeRow(panel, record, item, size, address);
  showMemoryFormula(panel, record, item, size);
}

function renderShapeRow(panel, record, item, size, address) {
  const {span:bytes, gap, element} = size;
  const section = addText(panel, "section", "", "buffer-layout");
  const head = addText(section, "div", "", "section-head");
  const wording = addText(head, "div", "");
  addText(wording, "h4", "一行数据怎么排");
  addText(wording, "p", item.c1 + " 个通道组 · 组起点间距（C1Pitch）" + item.pitch + " B");
  const controls = addText(head, "div", "", "shape-controls");
  function coordinate(container, name, limit) {
    const field = addText(addText(container, "label", name + "（0–" + (limit - 1) + "）"), "input", "");
    Object.assign(field, {type:"number", min:0, max:limit-1, value:0, required:true});
    field.oninput = update;
    return field;
  }
  const h = coordinate(controls, "行 H", item.h), n = coordinate(controls, "批次 N", item.n);
  if (item.n === 1) n.parentElement.hidden = true;
  const row = addText(section, "div", "");
  const advanced = addText(section, "details", "");
  addText(advanced, "summary", "查看 Shape5D 参数与单字节地址");
  addText(advanced, "p", item.dtype + " · " + item.axisOrder.replace("MEM_AXIS_", "") + " · interval " +
    (item.interval == null ? "未知" : item.interval ? "开启" : "关闭") + " · 行距 " + item.rowPitch + " B");
  const coords = addText(advanced, "div", "", "shape-controls");
  const c1 = coordinate(coords, "通道组 C1", item.c1), w = coordinate(coords, "位置 W", item.w),
    c0 = coordinate(coords, "组内通道 C0", item.c0);
  const elementByte = coordinate(coords, "元素内字节", element);
  elementByte.parentElement.hidden = element === 1;
  const origin = Number.isInteger(address) ? shapeAddress(record, item, address) : null;
  if (origin) {
    h.value = origin.h;
    n.value = origin.n;
    c1.value = origin.c1;
    w.value = origin.w ?? 0;
    c0.value = origin.c0 ?? 0;
    elementByte.value = origin.elementByte ?? 0;
    advanced.open = origin.kind !== "gap";
  }
  const channelInfo = addText(advanced, "div", "");
  const addressInfo = addText(advanced, "div", "");
  function update() {
    row.replaceChildren();
    channelInfo.replaceChildren();
    addressInfo.replaceChildren();
    if ([h,n,c1,w,c0,elementByte].some(field => !field.validity.valid)) {
      addText(row, "p", "请输入范围内的整数下标。");
      return;
    }
    const rowStart = record.start + h.valueAsNumber * item.rowPitch + n.valueAsNumber * item.batchPitch;
    addText(row, "p", "第 " + h.value + " 行 · [" + hex(rowStart) + ", " + hex(rowStart + item.batchPitch) + ")", "buffer-range");
    const scroll = addText(row, "div", "", "shape-scroll");
    const strip = addText(scroll, "div", "", "shape-groups");
    const first = Math.floor(c1.valueAsNumber / 24) * 24;
    const count = Math.min(24, item.c1 - first);
    strip.style.setProperty("--groups", count);
    strip.style.setProperty("--row-min", (count * 118) + "px");
    if (item.c1 > count) addText(row, "p", "当前显示 C1 " + first + "–" + (first + count - 1) + "。可通过「定位单个通道与字节」选择其他组。");
    for (let group = first; group < first + count; group++) {
      const start = rowStart + group * item.pitch;
      const column = addText(strip, "div", "", "shape-group");
      column.setAttribute("aria-current", String(group === c1.valueAsNumber));
      addText(column, "strong", "C1 第 " + group + " 组");
      addText(column, "small", hex(start));
      const segments = addText(column, "div", "", "shape-segments");
      const data = addText(segments, "button", "");
      data.style.flexGrow = bytes;
      data.setAttribute("aria-label", "C1 第 " + group + " 组数据 · " + bytes + " B · " + hex(start));
      data.onclick = () => { c1.value = group; update(); selectRam(start, true); };
      if (gap) {
        const gapButton = addText(segments, "button", "", "shape-gap");
        gapButton.style.flexGrow = gap;
        gapButton.setAttribute("aria-label", "C1 第 " + group + " 组 · " + gap + " B 间隙");
        gapButton.title = "[" + hex(start + bytes) + ", " + hex(start + item.pitch) + ")";
        gapButton.onclick = () => { c1.value = group; update(); selectRam(start + bytes, true); };
      }
    }
    const slot = rowStart + c1.valueAsNumber * item.pitch;
    const legend = addText(row, "p", "每组数据跨度 " + bytes + " B", "shape-legend");
    if (gap) {
      const jump = addText(legend, "button", gap + " B 槽末间隙 · " + hex(slot + bytes), "gap-jump gap-key swatch");
      jump.onclick = () => selectRam(slot + bytes, true);
    } else addText(legend, "span", " · 槽末间隙为 0 B" + (item.interval ? "（interval 已开启）" : ""));
    const addr = slot + w.valueAsNumber * item.pixelPitch / 8 + c0.valueAsNumber * element + elementByte.valueAsNumber;
    const tail = c1.valueAsNumber === item.c1 - 1 && item.cTail > 0 && item.cTail < item.c0 ? item.cTail : item.c0;
    addText(channelInfo, "h4", "C1 第 " + c1.value + " 组 · W[" + w.value + "] 的 C0 通道槽");
    const lanes = addText(channelInfo, "div", "", "shape-controls");
    for (let i = 0; i < Math.min(item.c0, 32); i++) {
      const chip = addText(lanes, "button", "C0 " + i + (i >= tail ? " · 尾部空位" : ""), i >= tail ? "shape-tail" : "");
      chip.setAttribute("aria-pressed", String(i === c0.valueAsNumber));
      chip.onclick = () => {
        c0.value = i;
        update();
        selectRam(slot + w.valueAsNumber * item.pixelPitch / 8 + i * element + elementByte.valueAsNumber, true);
      };
    }
    if (tail < item.c0) addText(channelInfo, "p", "每个位置有 " + tail + " 个有效通道、" + (item.c0 - tail) + " 个组内尾部空位。");
    const location = ramLocation(addr);
    addText(addressInfo, "p", hex(addr) + " · BG" + location.bg + " / 深度 " + location.depth + " / RAM" + location.ram + " / 字节偏移 " + location.byte);
    const locate = addText(addressInfo, "button", "定位所选地址");
    locate.onclick = () => selectRam(addr, true);
  }
  update();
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
  const panel = $("tiling");
  panel.replaceChildren();
  const cube = operators.tiling.get(operators.names.get(id));
  const attempts = operators.attempts;
  const label = addText(panel, "label", "选择切块记录");
  const select = addText(label, "select", "");
  const detail = addText(panel, "div", "");
  if (attempts.length) {
    const history = addText(panel, "details", "", "tiling-history");
    addText(history, "summary", "比较全部 " + attempts.length + " 轮融合尝试");
    const scroll = addText(history, "div", "", "table-scroll");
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
      pick.onclick = () => { select.value = String(i); select.onchange(); detail.scrollIntoView({block:"nearest"}); };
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
  select.add(new Option("末次算子记录", ""));
  const preferred = attempts.findIndex(attempt => attempt.resultLine && attempt.resultLine === frame?.round?.successLine);
  const latest = attempts.findLastIndex(attempt => attempt.result === "成功" &&
    (!Number.isInteger(id) || operators.candidateTiles.get(attempt.resultLine)?.has(id)));
  attempts.forEach((a, i) => {
    select.add(new Option("第 " + a.number + " 轮 · 子网 [" + a.subnet + "] · 行积基数 " + a.rows +
      " · 缓冲区增量 " + a.increment + " · " + a.result, String(i)));
  });
  if (tilingSelection !== null) select.value = tilingSelection;
  else if (preferred >= 0 || latest >= 0) select.value = String(preferred >= 0 ? preferred : latest);
  label.hidden = !attempts.length;
  function display() {
    detail.replaceChildren();
    const index = select.value === "" ? -1 : Number(select.value);
    const attempt = attempts[index];
    let axes = operators.spatial.get(id);
    if (attempt) {
      axes = operators.candidateTiles.get(attempt.resultLine)?.get(id);
      const verdict = addText(detail, "div", "", "round-result" + (attempt.result === "失败" ? " failed" : ""));
      addText(verdict, "strong", "第 " + attempt.number + " 轮 · 子网 [" + attempt.subnet + "] · " +
        (attempt.result === "成功" ? "本轮通过" : attempt.result === "失败" ? "本轮失败" : attempt.result));
      if (attempt.required != null) {
        const capacity = attempt.limit ?? CAPACITY;
        const excess = attempt.required - capacity;
        addText(verdict, "p", "需求 " + attempt.required.toLocaleString("zh-CN") + " B / " +
          (attempt.limit ? "日志上限 " : "UB 参考容量 ") + kib(capacity) +
          (attempt.limit && excess > 0 ? " · 超出 " + excess.toLocaleString("zh-CN") + " B" : ""));
        const meter = addText(verdict, "div", "", "round-meter");
        addText(meter, "span", "").style.width = Math.min(100, 100 * attempt.required / capacity) + "%";
      } else if (attempt.failedIn) addText(verdict, "p", "失败阶段 " + attempt.failedIn);
      originalButton(verdict, attempt.limitLine || attempt.resultLine || attempt.line, "核对本轮依据");
      const subnet = addText(detail, "details", "");
      addText(subnet, "summary", "查看本轮子网位置");
      drawSubnet(subnet, attempt);
      const previous = attempts[index - 1];
      if (previous) {
        const changes = [["subnet","子网"],["rows","行积基数"],["increment","缓冲区增量"]]
          .filter(([key]) => previous[key] !== attempt[key])
          .map(([key, name]) => name + " " + previous[key] + " → " + attempt[key]);
        addText(detail, "p", changes.length ? "与上一轮相比：" + changes.join("，") : "本轮与上一轮的子网、行积基数、缓冲区增量相同。");
      }
      originalButton(detail, attempt.line, "查看本轮开始记录");
      if (attempt.resultLine) originalButton(detail, attempt.resultLine, "查看本轮" + attempt.result + "原文");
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
  }
  select.onchange = () => { tilingSelection = select.value; display(); };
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
  const opId = operatorId === "all" ? NaN : Number(operatorId);
  const scope = Number.isInteger(opId) ? opId : null;
  const scoped = operatorId !== "all";
  const name = operatorId.startsWith("inst:") ? operatorId.slice(5) : operators.names.get(opId);
  const records = groupRecords((frame?.records || []).filter(record => !scoped || record.node === scope));
  ramRecords = records;
  ramLayouts = new Map(records.map(record => [record, recordLayout(record, frame, operators.layouts)]).filter(([, item]) => item));

  $("map-content").hidden = !records.length;
  $("buffer-list").hidden = !records.length || $("map-view").hidden;
  $("ub-empty").hidden = !!records.length;
  $("ub-scope").textContent = !frame ? "此日志缺少完整的 UB 分配快照。" : scoped && frame.records.length
    ? "此快照未列出所选算子的 UB 地址。" : "此快照未列出 UB 缓冲区地址。";
  const prior = frames.findLastIndex(candidate => frame && candidate.line < frame.line &&
    candidate.records.some(record => !scoped || record.node === scope));
  $("previous-addresses").hidden = prior < 0;
  $("previous-addresses").onclick = () => { frameSelect.value = String(prior); updateOperators(); };

  const matchingRate = frame?.kind === "bank" && frame.round?.success && source.rate != null &&
    Math.abs(frame.rate - source.rate) < 0.000002;
  $("snapshot-note").textContent = frame?.kind === "node" ? "当前为节点分配记录。地址可能复用，覆盖量按地址去重。" :
    matchingRate ? "当前为融合候选快照。该轮报告的 UB 利用率与样例元数据吻合。" :
    frame ? "当前为融合候选快照。切换轮次可比较地址和缓冲区大小。" : "";
  showCompute(name, ramLayouts);
  showTiling(opId, frame);
  $("ram-panel").hidden = true;
  const rows = $("records");
  rows.replaceChildren();
  const formula = $("coverage-formula");
  formula.replaceChildren();
  if (records.length) {
    const sizes = records.reduce((sum, record) => sum + record.end - record.start, 0);
    const references = records.reduce((sum, record) => sum + record.refs.length * (record.end - record.start), 0);
    const covered = unionSize(records, 0, CAPACITY);
    const details = addText(formula, "details", "", "memory-formula");
    addText(details, "summary", "地址覆盖怎么算 · " + bytesText(covered));
    addText(details, "p", "引用大小合计 − 同一缓冲区重复引用 − 不同缓冲区的地址重叠 = " +
      bytesText(references) + " − " + bytesText(references - sizes) + " − " + bytesText(sizes - covered) +
      " = " + bytesText(covered) + "。此值按当前快照和算子范围去重。");
  }
  for (const record of records) {
    const row = rows.insertRow();
    row.dataset.buffer = record.line;
    const button = addText(row.insertCell(), "button", typeName(record.type), "record swatch " + color(record.type));
    button.dataset.buffer = record.line;
    button.onclick = () => selectBuffer(record);
    row.insertCell().textContent = hex(record.start) + " – " + hex(record.end);
    row.insertCell().textContent = kib(record.end - record.start);
    const relation = row.insertCell();
    const opName = id => operators.names.get(id) || "#" + id;
    const output = record.refs.find(ref => ref.type === "output");
    const consumers = [...new Set(record.refs.filter(ref => ref.type === "input").map(ref => ref.node))];
    if (output && consumers.length) {
      addText(relation, "span", opName(output.node) + " 输出 → " + consumers.map(opName).join("、") + " 输入");
      addText(relation, "small", "M2M 共享", "reuse-link");
    } else relation.textContent = opName(record.node);
    const evidence = row.insertCell();
    for (const ref of record.refs) {
      originalButton(evidence, ref.line, "L" + ref.line);
      evidence.append(" ");
    }
  }
  renderReuse(records, scoped);
  renderBufferPicker(records);
  if (records.length) {
    renderRamOverview();
    const initial = records.find(record => ["3", "output"].includes(record.type) && ramLayouts.has(record)) ||
      records.find(record => ["3", "output"].includes(record.type)) || records[0];
    selectBuffer(initial);
  } else renderBufferInspector(null, opId);
}

function renderBufferPicker(records) {
  const picker = $("buffer-picker");
  picker.replaceChildren();
  picker.hidden = !records.length;
  if (!records.length) return;
  if (records.length > 6) {
    const label = addText(picker, "label", "选择缓冲区（共 " + records.length + " 个）");
    const select = addText(label, "select", "");
    select.id = "buffer-select";
    for (const record of records) {
      const owner = operators.names.get(record.node) || "#" + record.node;
      select.add(new Option(owner + " · " + typeName(record.type) + " · " + hex(record.start) +
        " · " + kib(record.end - record.start), record.line));
    }
    select.onchange = () => selectBuffer(records[select.selectedIndex]);
    return;
  }
  const choices = addText(picker, "div", "", "buffer-choices");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "选择缓冲区");
  for (const record of records) {
    const button = addText(choices, "button", "", "buffer-choice " + color(record.type));
    button.dataset.buffer = record.line;
    button.setAttribute("aria-controls", "gap-addresses");
    addText(button, "span", typeName(record.type), "swatch");
    addText(button, "small", hex(record.start) + " · " + kib(record.end - record.start));
    button.onclick = () => selectBuffer(record);
  }
}

function selectBuffer(record, {address, keepRam = false} = {}) {
  selected = record.line;
  if ($("buffer-select")) $("buffer-select").value = String(selected);
  const controls = $("analysis").querySelectorAll("[data-buffer]");
  for (const control of controls) {
    const active = Number(control.dataset.buffer) === selected;
    if (control.tagName === "BUTTON") control.setAttribute("aria-pressed", String(active));
    else control.classList.toggle("selected", active);
  }
  if (!keepRam) $("ram-panel").hidden = true;
  renderBgOverview();
  renderBufferInspector(record, Number(operatorId), address);
}

function renderReuse(records, scoped) {
  const panel = $("reuse-map");
  panel.replaceChildren();
  if (scoped) return;
  const points = [...new Set(records.flatMap(record => [record.start, record.end]))].sort((a, b) => a - b);
  const intersections = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const start = points[i], end = points[i + 1];
    const hits = records.filter(record => record.start < end && record.end > start);
    if (hits.length > 1) intersections.push({start, end, hits});
  }
  if (!intersections.length) return;
  const list = addText(panel, "details", "", "reuse-list");
  addText(list, "summary", intersections.length + " 段地址重叠");
  for (const {start, end, hits} of intersections) {
    const row = addText(list, "p", "");
    const jump = addText(row, "button", "[" + hex(start) + ", " + hex(end) + ") · " + hits.length + " 个缓冲区");
    jump.onclick = () => selectRam(start, true);
    for (const hit of hits.flatMap(group => group.refs)) {
      row.append(" ");
      originalButton(row, hit.line, (operators.names.get(hit.node) || "#" + hit.node) + " · L" + hit.line);
    }
  }
}

function downloadUb() {
  const local = !$("ram-panel").hidden;
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = local ? 1024 * 22 + 80 : 420;
  const ctx = canvas.getContext("2d");
  const fills = RAM_PAINT;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#182f3b";
  ctx.font = "18px sans-serif";
  ctx.fillText($("operator").selectedOptions[0].textContent + "  " + describe(activeFrame) + "  " +
    (local ? $("bg-title").textContent : $("ub-total").textContent), 16, 30);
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
        const {state, slots} = ramCell(addr);
        slots.forEach((slot, i) => {
          ctx.fillStyle = fills[slot.fill];
          ctx.fillRect(x + i * 69 / RAM_WORD, y, 69 / RAM_WORD, 20);
        });
        ctx.fillStyle = state.startsWith("allocated") ? "#fff" : "#182f3b";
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
  ctx.fillText("输入 蓝  /  权重 绿  /  输出 紫  /  参数 棕  /  间隙 黄  /  尾通道空位 灰蓝  /  多条地址记录 浅紫", 16, canvas.height - 12);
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

if (typeof module !== "undefined") {
  module.exports = {parseLog, recordLayout, layoutMemory, shapeAddress, parseUbAddress, groupRecords, unionSize, splitBank, ramLocation, laneOffset, ramWord, stageIndex};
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
  document.querySelectorAll("[data-view]").forEach(button => button.onclick = () => switchView(button.dataset.view));
  const keys = [["input", "输入"], ["weight", "权重"], ["output", "输出"], ["para", "参数"], ["other", "其他"], ["none", "未覆盖"]];
  document.querySelectorAll(".legend").forEach(legend => {
    for (const [style, label] of keys) addText(legend, "span", label, style);
  });
  LOG_STAGES.forEach(([value, label]) => $("log-stage").add(new Option(label, value)));
  $("log-stage").onchange = () => { logStart = 0; logTarget = null; showLogPage(); };
  $("log-keyword").oninput = searchLog;
  $("log-keyword").onkeydown = event => {
    if (event.key === "Enter") moveLogMatch(event.shiftKey ? -1 : 1);
  };
  $("match-prev").onclick = () => moveLogMatch(-1);
  $("match-next").onclick = () => moveLogMatch(1);
  $("log-prev").onclick = () => { logStart = Math.max(0, logStart - LOG_PAGE); showLogPage(); };
  $("log-next").onclick = () => { logStart += LOG_PAGE; showLogPage(); };
  $("log-close").onclick = closeLog;
  $("download-ub").onclick = downloadUb;
  $("debug-open").onclick = () => openOriginal();
  $("ram-close").onclick = () => { $("ram-panel").hidden = true; };
  $("address-lookup").onsubmit = event => {
    event.preventDefault();
    const address = parseUbAddress($("address-input").value);
    if (address === null) {
      $("address-error").textContent = "请输入 0x0–0xFFFFF 的十六进制地址，或对应的十进制整数。";
      return;
    }
    selectRam(address, true);
  };
  $("address-input").oninput = () => { $("address-error").textContent = ""; };
  for (let i = 0; i < 8; i++) $("ram-bg").add(new Option("BG" + i, i));
  $("ram-bg").onchange = () => selectBg(Number($("ram-bg").value));
  $("ram-depth").oninput = () => {
    const depth = $("ram-depth").valueAsNumber;
    if (!Number.isInteger(depth) || depth < 0 || depth >= RAM_DEPTH) return;
    selectedByte = selectedWord = Number($("ram-bg").value) * BANK + depth * RAM_ROW;
    $("address-input").value = hex(selectedByte);
    focusDepth();
    renderBytes();
  };
  $("jump-form").onsubmit = event => {
    event.preventDefault();
    openOriginal($("jump-line").valueAsNumber);
  };
  frameSelect.onchange = updateOperators;
  $("operator").onchange = () => { operatorId = $("operator").value; render(); };
  $("op-search").oninput = listOperators;
  const narrow = matchMedia("(max-width: 700px)");
  const sizeOperatorList = () => { $("operator").size = narrow.matches ? 1 : 9; };
  narrow.addEventListener("change", sizeOperatorList);
  sizeOperatorList();
}
