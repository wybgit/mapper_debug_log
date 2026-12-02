const assert = require("node:assert/strict");
const fs = require("node:fs");
const {ramLocation, parseUbAddress, laneOffset, ramWord, stageIndex} = require("./ub");

assert.equal(parseUbAddress(" 0x2107 "), 0x2107);
assert.equal(parseUbAddress("8455"), 0x2107);
assert.equal(parseUbAddress("0xFFFFF"), 0xFFFFF);
for (const value of ["0x100000", "0xGG", "-1", "3.5", "1e2", ""]) assert.equal(parseUbAddress(value), null);

assert.deepEqual(ramLocation(0x78), {bg: 0, ram: 15, depth: 0, byte: 0});
assert.deepEqual(ramLocation(0x80), {bg: 0, ram: 0, depth: 1, byte: 0});
assert.deepEqual(ramLocation(0x1ffff), {bg: 0, ram: 15, depth: 1023, byte: 7});
assert.deepEqual(ramLocation(0x20000), {bg: 1, ram: 0, depth: 0, byte: 0});
assert.deepEqual(ramLocation(0x2100), {bg: 0, ram: 0, depth: 66, byte: 0});
assert.deepEqual(ramLocation(0x211f), {bg: 0, ram: 3, depth: 66, byte: 7});
for (const offset of [0, 3, 8, 73, 127, 128, 129, 0x1ffff, 0x20000]) {
  const bytes = Array.from({length: 16}, (_, ram) => laneOffset(offset, ram));
  assert.equal(bytes.reduce((total, value) => total + value, 0), offset);
}
const record = {start: 0x2000, end: 0x6800};
const layouts = new Map([[record, {w: 32, c0: 8, pitch: 288, line: 1}]]);
assert.equal(ramWord(0x20f8, [record], layouts).gaps.length, 0);
assert.equal(ramWord(0x2100, [record], layouts).gaps[0].end, 0x2108);
assert.equal(ramWord(0x2120, [record], layouts).gaps.length, 0);
const lines = fs.readFileSync(__dirname + "/../work/ub_presets/gap-c8/mapper_debug.log", "utf8")
  .split(/\r?\n/).map((line, i) => [i + 1, line]);
const groups = stageIndex(lines);
assert.equal([...groups].filter(([group]) => group !== "all").reduce((n, [, values]) => n + values.length, 0), lines.length);
assert.ok(groups.get("memory").some(line => lines[line - 1][1].includes("[PrintUbMemInfo]")));
assert.ok(groups.get("instructions").some(line => lines[line - 1][1].includes("[GenInstForBlock]")));
assert.ok(groups.get("parameters").length);
console.log("RAM address boundaries, gap cells and log stages verified.");
