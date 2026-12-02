const fs = require("node:fs");
const assert = require("node:assert/strict");
const {parseOperators} = require("./operators");
const {parseLog, recordLayout, layoutMemory, shapeAddress, groupRecords, unionSize} = require("./ub");

const cases = [
  ["gap-c8", 32], ["gap-w33", 24], ["no-gap-c64", 0], ["tiles-small"], ["tiles-large"],
  ["tail-c9", 32], ["interval-w36", 0], ["wide-gap-w29", 56], ["m2m-conv-pair", 32], ["branch-add", 32],
];
for (const [id, expected] of cases) {
  const lines = fs.readFileSync(__dirname + "/../work/ub_presets/" + id + "/mapper_debug.log", "utf8")
    .split(/\r?\n/).map((text, index) => [index + 1, text]);
  const operators = parseOperators(lines);
  const frames = parseLog(lines);
  const frame = frames.findLast(frame => frame.kind === "node");
  if (expected !== undefined) {
    const out = frame.records.find(record => record.node === 1 && record.type === "output");
    const layout = operators.layouts.get(1).findLast(item =>
      item.buffer?.start === out.start && item.buffer.end === out.end);
    assert.equal(layout.rowPitch * layout.h, out.end - out.start);
    assert.equal(layout.pitch - layout.w * layout.c0, expected);
    assert.equal(recordLayout(out, frame, operators.layouts), layout);
    const memory = layoutMemory(layout);
    assert.equal(memory.total, out.end - out.start);
    assert.equal(memory.data + memory.tail + memory.padding, memory.total);
    assert.equal(recordLayout(out, {...frame, endLine: layout.buffer.line - 1}, new Map([[out.node, [layout]]])), undefined);
    assert.equal(recordLayout(out, frame, new Map([[out.node, [{...layout, axisOrder: "MEM_AXIS_NC1HWC0"}]]])), undefined);
    const instructions = operators.instructions.get("conv0").at(-1).kinds;
    assert.ok(instructions.has("MMAD"));
    if (id === "gap-c8") assert.ok(instructions.has("VSLTCAFTERCUBE"));
  }
  if (id === "tail-c9") {
    const records = groupRecords(frame.records);
    const conv = records.find(record => record.node === 1 && record.type === "output");
    const copy = records.find(record => record.node === 2 && record.type === "output");
    const s8 = layoutMemory(recordLayout(conv, frame, operators.layouts));
    const f16 = layoutMemory(recordLayout(copy, frame, operators.layouts));
    assert.deepEqual([s8.data, s8.tail, s8.padding, s8.total], [9216, 7168, 2048, 18432]);
    assert.deepEqual([f16.element, f16.data, f16.tail, f16.padding, f16.total], [2, 18432, 6144, 0, 24576]);
    const shape = recordLayout(conv, frame, operators.layouts);
    assert.deepEqual(shapeAddress(conv, shape, 0x2107), {h:0,n:0,c1:0,kind:"gap",gapOffset:7,gapSize:32});
    assert.deepEqual(shapeAddress(conv, shape, 0x2121), {h:0,n:0,c1:1,w:0,c0:1,elementByte:0,kind:"tail"});
    assert.equal(shapeAddress(conv, shape, conv.end), null);
    assert.deepEqual(shapeAddress(copy, recordLayout(copy, frame, operators.layouts), copy.start + 9),
      {h:0,n:0,c1:0,w:1,c0:0,elementByte:1,kind:"data"});
  }
  if (id === "interval-w36" || id === "wide-gap-w29") {
    const record = frame.records.find(item => item.node === 1 && item.type === "output");
    const shape = recordLayout(record, frame, operators.layouts);
    assert.equal(shape.interval, true);
    assert.equal(shape.alignment, 32);
    assert.equal(layoutMemory(shape).padding, id === "interval-w36" ? 0 : 3584);
  }
  if (id === "m2m-conv-pair") {
    const records = groupRecords(frame.records);
    const shared = records.find(record => record.node === 1 && record.type === "output");
    assert.ok(shared.refs.some(ref => ref.node === 2 && ref.type === "input"));
    assert.equal(unionSize(records, 0, 0x100000), 78848);
  }
  if (id === "branch-add") {
    const records = groupRecords(frame.records);
    assert.equal(operators.names.get(3), "merge_add");
    const outputs = records.filter(record => record.type === "output" && record.start === 0);
    assert.deepEqual(outputs.map(record => [record.node, record.end]), [[1, 0x4800], [2, 0x4800]]);
    assert.equal(unionSize(outputs, 0, 0x100000), 18432);
    assert.equal(unionSize(records, 0, 0x100000), 60160);
  }
  if (id === "tiles-small") assert.equal(operators.tiling.get("conv1").count, 2);
  if (id === "tiles-large") {
    assert.ok(frames.filter(frame => frame.round?.success).length > 1);
    assert.ok(operators.spatial.get(2).some(item => item.axis === "height" && item.parts.length));
  }
  console.log(id, "verified");
}

const empty = parseLog([
  [1, "[INFO][PrintUbMemInfo][4227] print ubmemInfo ...."],
  [2, "[INFO][PrintUbMemInfo][4257] free space size: 1048576."],
]);
assert.equal(empty.length, 1);
assert.deepEqual(empty[0].records, []);
