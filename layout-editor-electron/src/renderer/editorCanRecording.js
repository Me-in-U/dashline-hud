(() => {
  const api = window.hudEditor;
  const start = document.getElementById("startCanLog");
  const stop = document.getElementById("stopCanLog");
  const status = document.getElementById("canLogStatus");
  const markers = document.querySelectorAll("[data-can-log-gear]");
  let filePath;
  let busy = false;

  function updateControls() {
    start.disabled = busy || Boolean(filePath);
    stop.disabled = busy || !filePath;
    for (const button of markers) button.disabled = stop.disabled;
  }

  start.addEventListener("click", async () => {
    busy = true;
    updateControls();
    try {
      const result = await api.startCanLog();
      if (!result) return;
      filePath = result.filePath;
      status.textContent = `기록 중 | ${filePath}`;
    } catch (error) {
      status.textContent = `기록 시작 실패 | ${error.message}`;
    } finally {
      busy = false;
      updateControls();
    }
  });

  stop.addEventListener("click", async () => {
    busy = true;
    updateControls();
    try {
      const result = await api.stopCanLog();
      if (result) {
        status.textContent = `저장 완료 | 프레임 ${result.frameCount}개, 기어 표시 ${result.markerCount}개 | ${result.filePath}`;
      }
    } catch (error) {
      status.textContent = `기록 종료 실패 | ${error.message} | ${filePath}`;
    } finally {
      filePath = undefined;
      busy = false;
      updateControls();
    }
  });

  for (const button of markers) {
    button.addEventListener("click", async () => {
      const timestampMs = Date.now();
      const gear = button.dataset.canLogGear;
      try {
        await api.markCanLog(gear, timestampMs);
        if (filePath && !busy) {
          const time = new Date(timestampMs).toLocaleTimeString("ko-KR", { fractionalSecondDigits: 3 });
          status.textContent = `기록 중 | ${gear} 표시 ${time} | ${filePath}`;
        }
      } catch (error) {
        if (filePath && !busy) status.textContent = `기어 표시 실패 | ${error.message}`;
      }
    });
  }

  api.onVehicleLiveEvent((event) => {
    if (event.type !== "can_log_error") return;
    filePath = undefined;
    status.textContent = `기록 중단 | ${event.detail} | ${event.filePath}`;
    updateControls();
  });

  busy = true;
  updateControls();
  api.canLogPath().then((path) => {
    if (!path) return;
    filePath = path;
    status.textContent = `기록 중 | ${filePath}`;
  }).catch((error) => {
    status.textContent = `기록 상태 확인 실패 | ${error.message}`;
  }).finally(() => {
    busy = false;
    updateControls();
  });
})();
