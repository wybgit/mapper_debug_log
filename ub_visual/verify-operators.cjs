const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {parseOperators} = require("./operators");
const {parseLog, groupRecords, unionSize} = require("./ub");
const samples = vm.runInNewContext(fs.readFileSync(__dirname + "/samples.js", "utf8") + "\nUB_SAMPLES");

for (const [channels, cube, pitch, outputBytes] of [[8, 4, 0x120, 0x4800], [64, 8, 0x100, 0x4000]]) {
  const sample = samples["1×1 · Cin " + channels];
  const raw = fs.readFileSync(__dirname + "/../" + sample.path, "utf8").split(/\r?\n/).map((text, i) => [i + 1, text]);
  for (const lines of [raw, sample.lines]) {
    const {names, estimates, layouts, instructions} = parseOperators(lines);
    assert.equal(names.get(1), "conv0");
    assert.equal(estimates.get(1).cube, cube);
    assert.equal(estimates.get(1).vector, 8);
    const layout = layouts.get(1).find(item => item.pitch === pitch);
    assert.equal(layout.c1, 2);
    assert.equal(layout.w * layout.c0, 256);
    assert.equal(layout.interval, channels === 8);
    assert.ok(instructions.get("conv0").some(block => block.kinds.has("MMAD") && block.kinds.has("DLD")));
    const frame = parseLog(lines).filter(frame => frame.kind === "node" && frame.m2m).at(-1);
    const op = groupRecords(frame.records.filter(record => record.node === 1));
    const output = op.find(buffer => buffer.type === "output");
    assert.equal(output.end - output.start, outputBytes);
    assert.ok(unionSize(op, 0, 0x100000) <= unionSize(groupRecords(frame.records), 0, 0x100000));
    console.log("Cin", channels, "conv0 output", output.start.toString(16), output.end.toString(16), "address union bytes", unionSize(op, 0, 0x100000));
  }
}
