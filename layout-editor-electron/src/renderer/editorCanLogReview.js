window.initializeCanLogReview = (applyGearCandidate) => {
  const api = window.hudEditor;
  const open = document.getElementById("openCanLog");
  const openStatus = document.getElementById("canLogOpenStatus");
  const panel = document.getElementById("canLogReview");
  const gearStatus = document.getElementById("canLogGearStatus");
  const gearResults = document.getElementById("canLogGearResults");
  const gearRows = document.getElementById("canLogGearCandidates");
  const replayPanel = document.getElementById("canLogReplay");
  const replayStatus = document.getElementById("canLogReplayStatus");
  const replayDetails = document.getElementById("canLogReplayDetails");
  const replayChecks = document.getElementById("canLogReplayChecks");
  const replayChanges = document.getElementById("canLogReplayChanges");
  const replayMore = document.getElementById("canLogReplayMore");
  const replaySave = document.getElementById("canLogReplaySave");
  const replaySaveStatus = document.getElementById("canLogReplaySaveStatus");
  const marker = document.getElementById("canLogMarker");
  const range = document.getElementById("canLogWindow");
  const comparisonStatus = document.getElementById("canLogComparisonStatus");
  const results = document.getElementById("canLogResults");
  const rows = document.getElementById("canLogChanges");
  const dateTime = new Intl.DateTimeFormat("ko-KR", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    fractionalSecondDigits: 3, hourCycle: "h23",
  });
  const labels = { stable: "각 구간에서 일정", sparse: "표본 부족", varying: "구간 내 변동" };
  const gearOrder = ["P", "R", "N", "D"];
  let comparisonVersion = 0;
  let replayVersion = 0;
  let profileSignal;
  let appendChanges;

  function formatId({ id, extended }) {
    return `0x${id.toString(16).toUpperCase()}${extended ? " (확장)" : ""}`;
  }

  function tableRow(values) {
    const row = document.createElement("tr");
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.appendChild(cell);
    }
    return row;
  }

  function renderGearCandidates({ counts, repeatedGears, candidates }) {
    const countSummary = gearOrder.map((gear) => `${gear} ${counts[gear] ?? 0}회`).join(" / ");
    let summary = `후보 ${candidates.length}개`;
    if (repeatedGears.length < 2) {
      summary = "두 가지 이상의 기어를 각각 두 번 이상 표시하면 후보를 찾을 수 있습니다.";
    } else if (!candidates.length) {
      summary = "반복한 기어에서 같은 값이 유지되면서 기어에 따라 달라진 비트가 없습니다.";
    }
    gearStatus.textContent = `${summary} | ${countSummary}`;
    const fragment = document.createDocumentFragment();
    replayVersion += 1;
    replayPanel.hidden = true;
    for (const [index, candidate] of candidates.entries()) {
      const values = gearOrder.map((gear) => {
        if (candidate.values[gear] === undefined) return "—";
        const bits = `0b${candidate.values[gear]}`;
        const byte = candidate.byteValues?.[gear];
        return byte === undefined ? bits : `${bits} (0x${byte.toString(16).toUpperCase().padStart(2, "0")})`;
      });
      const coverage = `${candidate.distinctValues}/${repeatedGears.length}`;
      const row = tableRow(["", candidate.offset, candidate.bits.join(", "), ...values, coverage]);
      const button = document.createElement("button");
      button.className = "inline-button";
      button.type = "button";
      button.textContent = formatId(candidate);
      button.setAttribute("aria-label", `${button.textContent}, 바이트 ${candidate.offset} 후보 해석`);
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => replayCandidate(index, candidate, button));
      row.cells[0].appendChild(button);
      fragment.appendChild(row);
    }
    gearRows.replaceChildren(fragment);
    gearResults.hidden = candidates.length === 0;
  }

  async function replayCandidate(index, candidate, button) {
    const version = ++replayVersion;
    gearRows.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    replayPanel.hidden = false;
    replayDetails.hidden = true;
    profileSignal = undefined;
    replaySave.disabled = true;
    replayStatus.textContent = `${formatId(candidate)} 바이트 ${candidate.offset}의 기어를 해석하는 중입니다.`;
    try {
      const result = await api.replayGearCandidate(index);
      if (version !== replayVersion || !result) return;
      const { frameCount, checks, transitions } = result;
      const labels = { match: "일치", mismatch: "불일치", unknown: "해석 불가", no_frame: "프레임 없음" };
      const counts = { match: 0, mismatch: 0, unknown: 0, no_frame: 0 };
      const gearText = (gears) => gears?.length ? gears.join("/") : "알 수 없음";
      const checksFragment = document.createDocumentFragment();
      for (const check of checks) {
        counts[check.status] += 1;
        const delta = check.frameAtMs === undefined ? "—" : `${Math.round(check.timestampMs - check.frameAtMs)} ms 전`;
        const row = tableRow([dateTime.format(check.timestampMs), check.gear, gearText(check.gears), delta, labels[check.status]]);
        row.dataset.checkStatus = check.status;
        checksFragment.appendChild(row);
      }
      replayChecks.replaceChildren(checksFragment);
      const summary = Object.entries(counts).map(([key, count]) => `${labels[key]} ${count}개`).join(" / ");
      replayStatus.textContent = `${formatId(candidate)} 바이트 ${candidate.offset} | 프레임 ${frameCount}개 | ${summary}`;
      replayChanges.replaceChildren();
      let shown = 0;
      appendChanges = () => {
        const fragment = document.createDocumentFragment();
        for (const change of transitions.slice(shown, shown + 100)) {
          const bits = change.raw === null ? "—" : `0b${candidate.bits.map((bit) => (change.raw >> bit) & 1).join("")}`;
          fragment.appendChild(tableRow([dateTime.format(change.timestampMs), gearText(change.gears), bits]));
        }
        shown = Math.min(shown + 100, transitions.length);
        replayChanges.appendChild(fragment);
        replayMore.hidden = shown === transitions.length;
        replayMore.textContent = `변화 더 보기 (${shown}/${transitions.length})`;
      };
      appendChanges();
      profileSignal = result.profileSignal;
      replaySave.disabled = !profileSignal;
      replaySaveStatus.textContent = profileSignal
        ? "적용한 뒤 상단의 저장 버튼을 누르면 차량 프로필이 레이아웃 파일에 저장됩니다."
        : "P/R/N/D 네 기어가 모두 구분되는 후보를 적용할 수 있습니다.";
      replayDetails.hidden = false;
    } catch (error) {
      if (version === replayVersion) replayStatus.textContent = `기어 해석 실패 | ${error.message}`;
    }
  }

  replayMore.addEventListener("click", () => appendChanges?.());
  replaySave.addEventListener("click", () => {
    if (!profileSignal) return;
    const vehicleLabel = applyGearCandidate(profileSignal);
    if (vehicleLabel) {
      replaySaveStatus.textContent = `${vehicleLabel} 프로필에 적용했습니다. 상단의 저장 버튼을 눌러 파일에 반영하세요.`;
    }
  });

  async function compare() {
    const version = ++comparisonVersion;
    results.hidden = true;
    rows.replaceChildren();
    comparisonStatus.textContent = "전후 프레임을 비교하는 중입니다.";
    try {
      const result = await api.compareCanLog(Number(marker.value), Number(range.value));
      if (version !== comparisonVersion || !result) return;
      const { beforeCount, afterCount, beforeOnly, afterOnly, changes } = result;
      const sampleSummary = `프레임 이전 ${beforeCount}개 / 이후 ${afterCount}개`;
      const unmatched = beforeOnly || afterOnly
        ? ` | 한쪽에만 나온 ID 이전 ${beforeOnly}개 / 이후 ${afterOnly}개` : "";
      const summary = !beforeCount || !afterCount
        ? "표시 전후 양쪽에 프레임이 있어야 비교할 수 있습니다."
        : changes.length ? `변경 바이트 ${changes.length}개` : "양쪽에 나온 ID의 가장 가까운 프레임에서 변경된 바이트가 없습니다.";
      comparisonStatus.textContent = `${summary} | ${sampleSummary}${unmatched}`;
      const fragment = document.createDocumentFragment();
      for (const change of changes) {
        const values = [formatId(change), change.offset, change.from ?? "없음", change.to ?? "없음",
          labels[change.kind], `${change.beforeSamples} / ${change.afterSamples}`];
        const row = tableRow(values);
        row.dataset.changeKind = change.kind;
        fragment.appendChild(row);
      }
      rows.appendChild(fragment);
      results.hidden = changes.length === 0;
    } catch (error) {
      if (version === comparisonVersion) comparisonStatus.textContent = `비교 실패 | ${error.message}`;
    }
  }

  open.addEventListener("click", async () => {
    open.disabled = marker.disabled = range.disabled = true;
    const openLabel = open.textContent;
    open.textContent = "JSONL 여는 중";
    try {
      const log = await api.openCanLog();
      if (!log) return;
      comparisonVersion += 1;
      replayVersion += 1;
      replayPanel.hidden = true;
      const { fileName, frameCount, markers, invalidCount, gearAnalysis } = log;
      const skipped = invalidCount ? ` | 읽지 못한 줄 ${invalidCount}개` : "";
      const noMarkers = markers.length ? "" : " | 비교할 P/R/N/D 표시가 없습니다.";
      openStatus.textContent = `${fileName} | 프레임 ${frameCount}개, 기어 표시 ${markers.length}개${skipped}${noMarkers}`;
      openStatus.hidden = false;
      marker.replaceChildren(...markers.map(({ gear, timestampMs }, index) =>
        new Option(`${gear}   ${dateTime.format(timestampMs)}`, index)));
      panel.hidden = markers.length === 0;
      if (markers.length) {
        renderGearCandidates(gearAnalysis);
        void compare();
      }
    } catch (error) {
      openStatus.textContent = `JSONL 열기 실패 | ${error.message}`;
      openStatus.hidden = false;
    } finally {
      open.textContent = openLabel;
      open.disabled = marker.disabled = range.disabled = false;
    }
  });

  marker.addEventListener("change", compare);
  range.addEventListener("change", compare);
};
