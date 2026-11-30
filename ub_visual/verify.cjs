const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const {parseLog, groupRecords, unionSize, splitBank} = require("./ub");
const samples = vm.runInNewContext(fs.readFileSync(__dirname + "/samples.js", "utf8") + "\nUB_SAMPLES");

const [small, large, interval] = Object.values(samples);
const m2m = parseLog(small.lines).filter(frame => frame.m2m).at(-1);
const fusion = parseLog(large.lines).find(frame =>
  frame.kind === "bank" && frame.round?.success && Math.abs(frame.rate - large.rate) < 0.000002);
assert.equal(fusion.used, 0xd44d0);
const buffers = groupRecords(fusion.records);
const crossing = buffers.find(record => record.start === 0x1fc00 && record.end === 0x34600);
assert.ok(crossing);
assert.equal(splitBank(buffers, 0).slices.find(slice => slice.record === crossing).end, 0x20000);
assert.equal(splitBank(buffers, 1).slices.find(slice => slice.record === crossing).start, 0x20000);
assert.equal(unionSize(buffers, 0, 0x100000), fusion.used);
assert.ok(fusion.banks[1].load);
assert.ok(m2m.ddrCount > 0);
const groups = groupRecords(m2m.records);
assert.ok(groups.some(record => record.start === 0x6200 && record.refs.length === 2));
assert.ok(splitBank(groups, 0).lanes > 1);
assert.ok(groups.some(record => record.type === "para" && record.start === 0xf9200));
assert.ok(parseLog(interval.lines).length);
assert.equal(parseLog([]).length, 0);
console.log("Verified source snapshots, bank clipping, deduplication, DDR exclusion, aliases and overlap.");
