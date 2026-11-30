const fs = require("node:fs");
const assert = require("node:assert/strict");
const {parseOperators} = require("./operators");
const {parseLog} = require("./ub");

for (const [id, expected] of [["gap-c8", 32], ["gap-w33", 24], ["no-gap-c64", 0], ["tiles-small"], ["tiles-large"]]) {
  const lines = fs.readFileSync(__dirname + "/../work/ub_presets/" + id + "/mapper_debug.log", "utf8")
    .split(/\r?\n/).map((text, index) => [index + 1, text]);
  const operators = parseOperators(lines);
  const frames = parseLog(lines);
  const frame = frames.filter(frame => frame.m2m).at(-1);
  if (expected !== undefined) {
    const out = frame.records.find(record => record.node === 1 && record.type === "output");
    const layout = operators.layouts.get(1).findLast(item =>
      item.buffer?.start === out.start && item.buffer.end === out.end);
    assert.equal(layout.rowPitch * layout.h, out.end - out.start);
    assert.equal(layout.pitch - layout.w * layout.c0, expected);
    const instructions = operators.instructions.get("conv0").at(-1).kinds;
    assert.ok(instructions.has("MMAD"));
    if (id === "gap-c8") assert.ok(instructions.has("VSLTCAFTERCUBE"));
  }
  if (id === "tiles-small") assert.equal(operators.tiling.get("conv1").count, 2);
  if (id === "tiles-large") {
    assert.ok(frames.filter(frame => frame.round?.success).length > 1);
    assert.ok(operators.spatial.get(2).some(item => item.axis === "height" && item.parts.length));
  }
  console.log(id, "verified");
}
