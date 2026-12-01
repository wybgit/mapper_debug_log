"use strict";

function parseOperators(lines) {
  const names = new Map(), estimates = new Map(), layouts = new Map(), instructions = new Map();
  const tiling = new Map(), spatial = new Map(), referenceShapes = new Map();
  const candidateTiles = new Map();
  const attempts = [];
  let attempt, direction, port, bufferNode, bufferKind;
  let block = null, layout = null, spatialNode = null, axis = null, output = false;
  let successLine = null, candidate = null;
  for (const [line, text] of lines) {
    let match;
    if ((match = text.match(/trying fusion time\[(\d+)\]: subnet\[([^\]]+)\] rowProdNumBase: (\d+) bufIncreCnt: (\d+)/))) {
      attempt = {line, number: +match[1], subnet: match[2], rows: +match[3], increment: +match[4], result: "结果未记录", buffers: []};
      bufferNode = bufferKind = null;
      attempts.push(attempt);
    } else if (attempt && !attempt.resultLine) {
      const outcome = text.match(/fusion time\[(\d+)\]( success|: subnet\[[^\]]+\] failed)/);
      if (outcome && +outcome[1] === attempt.number) {
        attempt.result = outcome[2].includes("success") ? "成功" : "失败";
        attempt.resultLine = line;
        attempt.failedIn = text.match(/failed in (\w+)/)?.[1];
      } else if ((match = text.match(/\[GetUbBufSize\]\[\d+\] node (\d+) GetUbBufSize begin/))) {
        bufferNode = +match[1];
        bufferKind = null;
      } else if ((match = text.match(/\[GetUbBufSize\]\[\d+\] (?:Update|Add) (\w+) begin/))) {
        bufferKind = match[1];
      } else if (bufferKind && bufferNode !== null && (match = text.match(/\[(UpdateUbBufSize|AddUbBuf)\]\[\d+\] (?:Update|Add) buf\[(\d+)\] with size (0x[\da-f]+)/i))) {
        attempt.buffers.push({node: bufferNode, kind: bufferKind, index: +match[2], size: +match[3], line});
      } else if ((match = text.match(/The reused buffer size is (0x[\da-f]+)/i))) {
        attempt.reuse = {size: +match[1], line};
      } else if ((match = text.match(/total buffer size: (0x[\da-f]+)/i))) {
        attempt.required = +match[1];
        attempt.sizeLine = line;
      } else if ((match = text.match(/exceeds CORE_RAM_TOTAL_SIZE (0x[\da-f]+)/i))) {
        attempt.limit = +match[1];
        attempt.limitLine = line;
      }
    }
    if ((match = text.match(/\[PrintUbMemInfo\]\[\d+\] node: (\d+), name: (.+?)\.?\s*$/))) {
      names.set(+match[1], match[2]);
    } else if ((match = text.match(/\[GetC1IntervalAlignBytesInner\].* node (\d+) c0 (\d+) cubeCyclePerCell (\d+), vectorCyclePerCell (\d+)/))) {
      estimates.set(+match[1], {line, c0: +match[2], cube: +match[3], vector: +match[4]});
    }
    if ((match = text.match(/\[PrintInfo\].*Layer\[(.+)\]:nNormal=\[(\d+)\] nNormalNum=\[(\d+)\] nLast=\[(\d+)\]/))) {
      tiling.set(match[1], {line, length: +match[2], count: +match[3], tail: +match[4]});
    }
    if (/fusion time\[\d+\] success/.test(text)) successLine = line;
    if (text.includes("DepthFusionNetParserDebugInfo:start") && successLine !== null) {
      candidate = new Map();
      candidateTiles.set(successLine, candidate);
    } else if (text.includes("DepthFusionNetParserDebugInfo:end")) {
      candidate = null;
      successLine = null;
      output = false;
    }
    if (candidate && (match = text.match(/^opName:.*; opId: (\d+);/))) {
      spatialNode = +match[1];
      candidate.set(spatialNode, []);
      output = false;
    } else if ((match = text.match(/\[PrintUbMemInfo\]\[4262\] node: (\d+), name: /))) {
      spatialNode = +match[1];
      output = false;
      spatial.set(spatialNode, []);
    } else if ((match = text.match(/^m_(input|output)TilingInfoVec\[(0x[\da-f]+|\d+)\]/i))) {
      direction = match[1];
      port = Number(match[2]);
      output = true;
      axis = null;
    } else if (/^m_.*TilingInfoVec|^nodeUbBuffer/.test(text)) {
      output = false;
    } else if (output && spatialNode !== null && (match = text.match(/^(height|width):/))) {
      axis = {axis: match[1], line, direction, port, parts: []};
      (candidate || spatial).get(spatialNode)?.push(axis);
    } else if (/^(batch|channel):/.test(text)) {
      axis = null;
    } else if (output && axis && (match = text.match(/^cutNum:\s*(0x[\da-f]+)/i))) {
      axis.cutNum = +match[1];
    } else if (output && axis && (match = text.match(/^(first|middle|last)\s*:\s*pieceNum\s*:\s*(0x[\da-f]+), length\s*:\s*(0x[\da-f]+)/i))) {
      const fields = Object.fromEntries([...text.matchAll(/(requiredLength|startPos|endPos|shift|overlap)\s*:\s*(0x[\da-f]+)/gi)].map(([, key, value]) => [key, +value]));
      const part = {name: match[1], count: +match[2], length: +match[3], line, ...fields};
      (axis.rawParts ??= []).push(part);
      if (part.count > 0 && part.length > 0) axis.parts.push(part);
    }
    if ((match = text.match(/\[AllocInputBuf\].*node (\d+) input buffer (\d+) use node (\d+) output buffer, curShape5D/))) {
      layout = {line, consumer: +match[1], port: +match[2], producer: +match[3]};
    } else if ((match = text.match(/\[PrintNode5DShapes\]\[\d+\] node (\d+) (\w+Shape5D\w*) (\d+):/))) {
      layout = {line, producer: +match[1], path: match[2], port: +match[3]};
    } else if (layout && !layout.path && (match = text.match(/\[PrintUbMemInfo\]\[\d+\] inputBuf:\s+m2m: \d+, ddr: 0, addr: (0x[\da-f]+), size: (0x[\da-f]+), producerId: (\d+)/i))) {
      if (layout.ub && layout.producer === +match[3] && +match[2] > 0) {
        layout.buffer = {start: +match[1], end: +match[1] + +match[2], line};
        const records = layouts.get(layout.producer) || [];
        records.push(layout);
        layouts.set(layout.producer, records);
      }
      layout = null;
    } else if (layout && text.startsWith("[")) {
      layout = null;
    } else if (layout) {
      if ((match = text.match(/^\s*\(m_(n|c1|h|w|c0),\s*\w+\)\s*:\s*(0x[\da-f]+),\s*(0x[\da-f]+)/i))) {
        layout[match[1]] = +match[2];
        const field = {n:"batchPitch", c1:"pitch", h:"rowPitch", w:"pixelPitch", c0:"elementPitch"}[match[1]];
        layout[field] = +match[3];
      } else if ((match = text.match(/^m_isUb\s*:\s*(\d+)/))) {
        layout.ub = match[1] === "1";
      } else if ((match = text.match(/^m_dataType\s*:\s*(\w+)/))) {
        layout.dtype = match[1];
      } else if ((match = text.match(/^m_axisOrder\s*:\s*(\w+)/))) {
        layout.axisOrder = match[1];
      } else if ((match = text.match(/^m_(cTail|c0Start)\s*:\s*(0x[\da-f]+)/i))) {
        layout[match[1]] = +match[2];
      } else if ((match = text.match(/^m_isC1PitchInterval\s*:\s*(\d+)/))) {
        layout.interval = match[1] === "1";
      } else if ((match = text.match(/^m_c1PitchIntervalAlignBytes\s*:\s*([\da-f]+)/i))) {
        layout.alignment = parseInt(match[1], 16);
        if (layout.path) {
          const records = referenceShapes.get(layout.producer) || [];
          records.push(layout);
          referenceShapes.set(layout.producer, records);
          layout = null;
        }
      }
    }
    if ((match = text.match(/\[GenInstForBlock\]\[\d+\].*begin \[(.+)\] instruction generating/))) {
      block = {name: match[1], line, kinds: new Map(), pipes: new Set(), events: []};
    } else if (block && /\[GenInstForBlock\]\[\d+\].*end \[.+\] instruction generating/.test(text)) {
      const blocks = instructions.get(block.name) || [];
      blocks.push(block);
      instructions.set(block.name, blocks);
      block = null;
    } else if (block && (match = text.match(/\[VarchInstBase(Mmad|Dld|Dstr|Dtrans|Vadd|Vmul|Vmad|Vcomb|VsltcAfterCube|Vsltc|Vmax|Vmin)\]/i))) {
      const kind = match[1].toUpperCase();
      if (!block.kinds.has(kind)) block.kinds.set(kind, line);
      block.events.push({kind, line});
    } else if (block && (match = text.match(/\[GetGplpSize\].*pipeType\[(\d+)\] is \[(\d+)\]/))) {
      if (+match[2] > 0) block.pipes.add(+match[1]);
    }
  }
  return {names, estimates, layouts, referenceShapes, instructions, tiling, spatial, candidateTiles, attempts};
}

if (typeof module !== "undefined") module.exports = {parseOperators};
