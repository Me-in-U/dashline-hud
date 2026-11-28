const { createWriteStream } = require("node:fs");
const { once } = require("node:events");
const { finished } = require("node:stream/promises");

const maxPendingBytes = 4 * 1024 * 1024;
const gears = new Set(["P", "R", "N", "D"]);

function createCanLogRecorder(onError) {
  let session;

  function write(current, row) {
    if (current.stream.destroyed) return false;
    if (current.stream.writableLength >= maxPendingBytes) {
      current.stream.destroy(new Error("디스크 쓰기가 수신 속도를 따라가지 못해 기록을 중단했습니다."));
      return false;
    }
    current.stream.write(JSON.stringify(row) + "\n");
    return true;
  }

  return {
    get active() {
      return Boolean(session);
    },
    get filePath() {
      return session?.ready && !session.stopping ? session.filePath : null;
    },
    async start(filePath) {
      if (session) throw new Error("CAN 로그가 이미 열려 있습니다.");
      const stream = createWriteStream(filePath);
      const current = { filePath, stream, frameCount: 0, markerCount: 0, ready: false, stopping: false };
      session = current;
      current.done = finished(stream, { cleanup: true }).then(
        () => null,
        (error) => {
          if (session === current) session = undefined;
          if (current.ready && !current.stopping) onError(error, filePath);
          return error;
        },
      );
      try {
        await once(stream, "open");
      } catch (error) {
        await current.done;
        throw error;
      }
      current.ready = true;
    },
    frame(event) {
      const current = session;
      if (!current?.ready || current.stopping) return;
      const receivedAtMs = Date.now();
      const { record } = event;
      const timestampMs = Number.isFinite(record.timestamp) && record.timestamp > 0
        ? record.timestamp * 1000
        : Date.parse(event.updatedAt) || receivedAtMs;
      if (write(current, { ...record, type: "can_frame", timestampMs, receivedAtMs })) {
        current.frameCount += 1;
      }
    },
    mark(gear, timestampMs) {
      if (!gears.has(gear) || !Number.isSafeInteger(timestampMs) || timestampMs <= 0) {
        throw new Error("기어 표시 값이나 시각이 올바르지 않습니다.");
      }
      const current = session;
      if (!current?.ready || current.stopping ||
          !write(current, { type: "gear_marker", timestampMs, gear })) {
        throw new Error("열려 있는 CAN 로그에 표시를 남길 수 없습니다.");
      }
      current.markerCount += 1;
    },
    async stop() {
      const current = session;
      if (!current) return null;
      if (!current.stopping) {
        current.stopping = true;
        current.stream.end();
      }
      const error = await current.done;
      if (session === current) session = undefined;
      if (error) throw error;
      const { filePath, frameCount, markerCount } = current;
      return { filePath, frameCount, markerCount };
    },
  };
}

module.exports = { createCanLogRecorder };
