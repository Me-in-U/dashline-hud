const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { readCanLog, compareCanLog, findGearCandidates, replayGearCandidate } = require("../src/canLogAnalysis");

test("compares saved markers by timestamp and distinguishes stable, sparse and varying bytes", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "can-log-analysis-"));
  const filePath = path.join(directory, "recording.jsonl");
  t.after(async () => {
    await fs.unlink(filePath);
    await fs.rmdir(directory);
  });
  const frame = (timestampMs, arbitrationId, data, extended = false) => ({
    type: "can_frame", timestampMs, arbitration_id: arbitrationId, extended, data,
  });
  const marker = { type: "gear_marker", timestampMs: 5000, gear: "R" };
  const rows = [
    frame(5500, 0x316, "11 03"), frame(4800, 0x316, "10 02"),
    frame(4500, 0x316, "10 01"), marker, frame(5000, 0x316, "11 04"),
    frame(4900, 0x316, "20", true), frame(5100, 0x316, "21", true),
    frame(4990, 0x420, "00"), frame(5010, 0x421, "01"),
    frame(4499, 0x316, "99 99"), frame(5501, 0x316, "99 99"),
    { ...marker, gear: "P", timestampMs: 1000 },
  ];
  await fs.writeFile(filePath, "\uFEFF" + rows.map((row) => JSON.stringify(row)).join("\r\n") + "\r\n{incomplete");
  assert.deepEqual(await readCanLog(filePath), {
    markers: [{ gear: "P", timestampMs: 1000 }, { gear: "R", timestampMs: 5000 }],
    frameCount: 10,
    invalidCount: 1,
  });
  const result = await compareCanLog(filePath, 5000, 500);
  assert.deepEqual(result, {
    beforeCount: 4, afterCount: 4, beforeOnly: 1, afterOnly: 1,
    changes: [
      { id: 0x316, extended: false, offset: 0, from: "10", to: "11", kind: "stable", beforeSamples: 2, afterSamples: 2 },
      { id: 0x316, extended: true, offset: 0, from: "20", to: "21", kind: "sparse", beforeSamples: 1, afterSamples: 1 },
      { id: 0x316, extended: false, offset: 1, from: "02", to: "04", kind: "varying", beforeSamples: 2, afterSamples: 2 },
    ],
  });
  assert.deepEqual(await compareCanLog(filePath, 1000, 500), {
    beforeCount: 0, afterCount: 0, beforeOnly: 0, afterOnly: 0, changes: [],
  });
});

test("finds repeatable gear bits even when the same byte contains counter bits", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "can-log-gears-"));
  const filePath = path.join(directory, "recording.jsonl");
  t.after(async () => {
    await fs.unlink(filePath);
    await fs.rmdir(directory);
  });
  const rows = [];
  for (const [round, start] of [10000, 20000].entries()) {
    for (const [index, gear] of ["P", "R", "N", "D"].entries()) {
      const timestampMs = start + [0, 250, 2000, 4000][index];
      rows.push({ type: "gear_marker", timestampMs, gear });
      for (const [sample, delay] of [40, 80].entries()) {
        const mixed = ((index & 2) << 6) | ((index & 1) << 2) | 0x10 | (round << 3) | (sample << 1);
        const data = `0${index + 1} 0${sample} 0${round} FF 0${index % 2} ${mixed.toString(16).padStart(2, "0")}`;
        rows.push({ type: "can_frame", timestampMs: timestampMs + delay, arbitration_id: 0x316, extended: false, data });
        if (gear !== "D" || sample === 0) {
          rows.push({
            type: "can_frame", timestampMs: timestampMs + delay, arbitration_id: 0x316,
            extended: true, data: `0${index + 1}`,
          });
        }
      }
    }
  }
  rows.push({ type: "gear_marker", timestampMs: 10000, gear: "P" });
  await fs.writeFile(filePath, rows.reverse().map((row) => JSON.stringify(row)).join("\n"));
  const { markers } = await readCanLog(filePath);
  assert.deepEqual(await findGearCandidates(filePath, markers), {
    counts: { P: 2, R: 2, N: 2, D: 2 },
    repeatedGears: ["P", "R", "N", "D"],
    candidates: [
      { id: 0x316, extended: false, offset: 0, bits: [2, 1, 0], distinctValues: 4,
        values: { P: "001", R: "010", N: "011", D: "100" }, byteValues: { P: 1, R: 2, N: 3, D: 4 } },
      { id: 0x316, extended: false, offset: 5, bits: [7, 2], distinctValues: 4,
        values: { P: "00", R: "01", N: "10", D: "11" }, byteValues: null },
      { id: 0x316, extended: false, offset: 4, bits: [0], distinctValues: 2,
        values: { P: "0", R: "1", N: "0", D: "1" }, byteValues: null },
    ],
  });
  assert.deepEqual(await findGearCandidates(filePath, markers.slice(0, 4)), {
    counts: { P: 1, R: 1, N: 1 }, repeatedGears: [], candidates: [],
  });
  const { candidates } = await findGearCandidates(filePath, markers);
  const mixed = candidates.find(({ offset }) => offset === 5);
  const replay = await replayGearCandidate(filePath, markers, mixed);
  assert.equal(replay.frameCount, 16);
  assert.deepEqual(replay.transitions.map(({ gears }) => gears[0]), ["P", "R", "N", "D", "P", "R", "N", "D"]);
  assert.equal(replay.checks.find(({ timestampMs }) => timestampMs === 10250).status, "mismatch");
  assert.equal(replay.checks[0].status, "no_frame");
  assert.deepEqual(replay.profileSignal, {
    name: "vehicle.gear_range", frame_id: "0x316", extended: false,
    start_byte: 5, start_bit: 0, bit_length: 8, bit_mask: 0x84,
    value_map: { 0: "P", 4: "R", 128: "N", 132: "D" },
  });
  const partial = await replayGearCandidate(filePath, markers, candidates.find(({ distinctValues }) => distinctValues === 2));
  assert.equal(partial.profileSignal, null);
  assert.equal(partial.checks.find(({ timestampMs }) => timestampMs === 10250).status, "unknown");
  const laterMarker = await replayGearCandidate(filePath, [{ gear: "R", timestampMs: 10350 }], mixed);
  assert.equal(laterMarker.checks[0].status, "match");
});
