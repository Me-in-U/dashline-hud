const { createReadStream } = require("node:fs");

const gears = new Set(["P", "R", "N", "D"]);
const comparisonWindows = new Set([500, 1000, 2000, 5000]);
const gearCandidateWindowMs = 1000;
const hexBytes = /^(?:[\da-f]{2}(?: [\da-f]{2}){0,63})?$/i;

function parseRow(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (!Number.isFinite(row?.timestampMs) || row.timestampMs <= 0 || row.timestampMs > 8.64e15) {
    return null;
  }
  if (row.type === "gear_marker" && gears.has(row.gear)) return row;
  if (row.type === "can_frame" && typeof row.extended === "boolean" &&
      Number.isInteger(row.arbitration_id) && row.arbitration_id >= 0 &&
      row.arbitration_id <= (row.extended ? 0x1fffffff : 0x7ff) &&
      typeof row.data === "string" && hexBytes.test(row.data)) {
    return row;
  }
  return null;
}

async function* readRows(filePath, signal) {
  const input = createReadStream(filePath, { encoding: "utf8", signal });
  let tail = "";
  for await (const chunk of input) {
    const lines = (tail + chunk).split("\n");
    tail = lines.pop();
    for (const line of lines) {
      if (line.trim()) yield parseRow(line.trim());
    }
  }
  if (tail.trim()) yield parseRow(tail.trim());
}

async function readCanLog(filePath) {
  const markers = [];
  let frameCount = 0;
  let invalidCount = 0;
  for await (const row of readRows(filePath)) {
    if (row?.type === "gear_marker") {
      const { gear, timestampMs } = row;
      markers.push({ gear, timestampMs });
    } else if (row?.type === "can_frame") {
      frameCount += 1;
    } else {
      invalidCount += 1;
    }
  }
  markers.sort((a, b) => a.timestampMs - b.timestampMs);
  return { markers, frameCount, invalidCount };
}

function observeBytes(side, bytes) {
  side.count += 1;
  if (!side.reference) side.reference = bytes;
  for (let offset = 0; offset < Math.max(bytes.length, side.reference.length); offset += 1) {
    const value = bytes[offset];
    const reference = side.reference[offset];
    if (value === reference) continue;
    const changed = value === undefined || reference === undefined
      ? 0xff : Number.parseInt(value, 16) ^ Number.parseInt(reference, 16);
    side.varying[offset] = (side.varying[offset] ?? 0) | changed;
  }
}

function addSample(side, bytes, distanceMs) {
  observeBytes(side, bytes);
  if (distanceMs < side.distanceMs) {
    side.nearest = bytes;
    side.distanceMs = distanceMs;
  }
}

async function compareCanLog(filePath, timestampMs, windowMs, signal) {
  if (!comparisonWindows.has(windowMs)) throw new Error("올바른 비교 범위를 선택하세요.");
  const groups = new Map();
  let beforeCount = 0;
  let afterCount = 0;

  for await (const row of readRows(filePath, signal)) {
    if (row?.type !== "can_frame") continue;
    const delta = row.timestampMs - timestampMs;
    if (Math.abs(delta) > windowMs) continue;
    const { arbitration_id: id, extended } = row;
    const key = `${id}:${extended}`;
    if (!groups.has(key)) {
      groups.set(key, {
        id, extended,
        before: { count: 0, distanceMs: Infinity, varying: [] },
        after: { count: 0, distanceMs: Infinity, varying: [] },
      });
    }
    const group = groups.get(key);
    const bytes = row.data ? row.data.toUpperCase().split(" ") : [];
    if (delta < 0) {
      addSample(group.before, bytes, -delta);
      beforeCount += 1;
    } else {
      addSample(group.after, bytes, delta);
      afterCount += 1;
    }
  }

  let beforeOnly = 0;
  let afterOnly = 0;
  const changes = [];
  for (const { id, extended, before, after } of groups.values()) {
    if (!after.count) {
      beforeOnly += 1;
      continue;
    }
    if (!before.count) {
      afterOnly += 1;
      continue;
    }
    for (let offset = 0; offset < Math.max(before.nearest.length, after.nearest.length); offset += 1) {
      const from = before.nearest[offset] ?? null;
      const to = after.nearest[offset] ?? null;
      if (from === to) continue;
      let kind = "stable";
      if (before.varying[offset] || after.varying[offset]) kind = "varying";
      else if (before.count < 2 || after.count < 2) kind = "sparse";
      changes.push({ id, extended, offset, from, to, kind, beforeSamples: before.count, afterSamples: after.count });
    }
  }
  const rank = { stable: 0, sparse: 1, varying: 2 };
  changes.sort((a, b) => rank[a.kind] - rank[b.kind] || a.id - b.id ||
    Number(a.extended) - Number(b.extended) || a.offset - b.offset);
  return { beforeCount, afterCount, beforeOnly, afterOnly, changes };
}

function markerAtOrBefore(markers, timestampMs) {
  let low = 0;
  let high = markers.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (markers[mid].timestampMs <= timestampMs) low = mid + 1;
    else high = mid;
  }
  return markers[low - 1];
}

async function findGearCandidates(filePath, markers) {
  const byTime = new Map();
  for (const { gear, timestampMs } of markers) {
    if (!byTime.has(timestampMs)) byTime.set(timestampMs, new Set());
    byTime.get(timestampMs).add(gear);
  }
  const windows = [...byTime].map(([timestampMs, labels]) => ({
    timestampMs, gear: labels.size === 1 ? labels.values().next().value : null,
  }));
  const counts = {};
  for (const { gear } of windows) {
    if (gear) counts[gear] = (counts[gear] ?? 0) + 1;
  }
  const repeatedGears = [...gears].filter((gear) => counts[gear] >= 2);
  if (repeatedGears.length < 2) return { counts, repeatedGears, candidates: [] };

  const repeatedWindows = windows.filter(({ gear }) => repeatedGears.includes(gear));
  for (const window of repeatedWindows) window.samples = new Map();
  for await (const row of readRows(filePath)) {
    if (row?.type !== "can_frame") continue;
    const window = markerAtOrBefore(windows, row.timestampMs);
    if (!window?.samples || row.timestampMs - window.timestampMs > gearCandidateWindowMs) continue;
    const { arbitration_id: id, extended } = row;
    const key = `${id}:${extended}`;
    if (!window.samples.has(key)) window.samples.set(key, { id, extended, count: 0, varying: [] });
    const sample = window.samples.get(key);
    const bytes = row.data ? row.data.toUpperCase().split(" ") : [];
    observeBytes(sample, bytes);
  }

  const candidates = [];
  const [firstWindow] = repeatedWindows;
  for (const [key, first] of firstWindow.samples) {
    const samples = repeatedWindows.map(({ samples }) => samples.get(key));
    if (samples.some((sample) => !sample || sample.count < 2)) continue;
    for (let offset = 0; offset < first.reference.length; offset += 1) {
      const gearBytes = {};
      let unstableBits = 0;
      for (const [index, sample] of samples.entries()) {
        const byte = sample.reference[offset];
        if (byte === undefined) {
          unstableBits = 0xff;
          break;
        }
        const value = Number.parseInt(byte, 16);
        const { gear } = repeatedWindows[index];
        const previous = gearBytes[gear] ?? value;
        gearBytes[gear] = previous;
        unstableBits |= (sample.varying[offset] ?? 0) | (previous ^ value);
      }
      if (unstableBits === 0xff) continue;

      const reference = gearBytes[repeatedGears[0]];
      let differentBits = 0;
      for (const gear of repeatedGears) differentBits |= reference ^ gearBytes[gear];
      const mask = differentBits & ~unstableBits;
      if (!mask) continue;

      const bits = [];
      for (let bit = 7; bit >= 0; bit -= 1) {
        if (mask & (1 << bit)) bits.push(bit);
      }
      const values = {};
      for (const gear of repeatedGears) {
        values[gear] = bits.map((bit) => (gearBytes[gear] >> bit) & 1).join("");
      }
      const distinctValues = new Set(Object.values(values)).size;
      const byteValues = unstableBits === 0 && distinctValues === repeatedGears.length ? gearBytes : null;
      candidates.push({ id: first.id, extended: first.extended, offset, bits, values, distinctValues, byteValues });
    }
  }
  candidates.sort((a, b) => b.distinctValues - a.distinctValues ||
    a.id - b.id || Number(a.extended) - Number(b.extended) || a.offset - b.offset);
  return { counts, repeatedGears, candidates };
}

async function replayGearCandidate(filePath, markers, candidate, signal) {
  const bitMask = candidate.bits.reduce((mask, bit) => mask | (1 << bit), 0);
  const rawByPattern = (pattern) => candidate.bits.reduce(
    (raw, bit, index) => raw | (Number(pattern[index]) << bit), 0);
  const gearsByRaw = new Map();
  for (const [gear, pattern] of Object.entries(candidate.values)) {
    const raw = rawByPattern(pattern);
    if (!gearsByRaw.has(raw)) gearsByRaw.set(raw, []);
    gearsByRaw.get(raw).push(gear);
  }

  const frames = [];
  for await (const row of readRows(filePath, signal)) {
    if (row?.type !== "can_frame" || row.arbitration_id !== candidate.id || row.extended !== candidate.extended) continue;
    const byte = row.data.split(" ")[candidate.offset];
    const raw = byte ? Number.parseInt(byte, 16) & bitMask : null;
    frames.push({ timestampMs: row.timestampMs, raw });
  }
  frames.sort((a, b) => a.timestampMs - b.timestampMs);
  const decode = (raw) => raw === null ? [] : gearsByRaw.get(raw) ?? [];
  const transitions = [];
  let previous;
  for (const frame of frames) {
    if (!previous || frame.raw !== previous.raw || frame.timestampMs - previous.timestampMs > gearCandidateWindowMs) {
      transitions.push({ ...frame, gears: decode(frame.raw) });
    }
    previous = frame;
  }

  let index = 0;
  const checks = markers.map(({ timestampMs, gear }) => {
    while (index < frames.length && frames[index].timestampMs <= timestampMs) index += 1;
    const frame = frames[index - 1];
    if (!frame || timestampMs - frame.timestampMs > gearCandidateWindowMs) {
      return { timestampMs, gear, status: "no_frame" };
    }
    const gears = decode(frame.raw);
    const status = gears.length !== 1 ? "unknown" : gears[0] === gear ? "match" : "mismatch";
    return { timestampMs, gear, status, gears, raw: frame.raw, frameAtMs: frame.timestampMs };
  });

  const profileSignal = gearsByRaw.size === gears.size
    ? {
      name: "vehicle.gear_range",
      frame_id: `0x${candidate.id.toString(16).toUpperCase()}`,
      extended: candidate.extended,
      start_byte: candidate.offset,
      start_bit: 0,
      bit_length: 8,
      bit_mask: bitMask,
      value_map: Object.fromEntries([...gearsByRaw].map(([raw, [gear]]) => [raw, gear])),
    } : null;
  return { frameCount: frames.length, transitions, checks, profileSignal };
}

module.exports = { readCanLog, compareCanLog, findGearCandidates, replayGearCandidate };
