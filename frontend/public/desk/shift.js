import { $, action, notify } from "./client.js";
import {
  BATCH_DELAY_MS,
  DEMO_CANAL,
  DEMO_SHIFT,
  buildHandover,
  backfillStop,
  claimNextSegment,
  createDemoState,
  findArrangement,
  formatTimestamp,
  isDeviceOccupied,
  isReturned,
  latestBatchFor,
  latestSegmentFor,
  loadState,
  recoverReturn,
  resumePendingBatches,
  segmentStatusText,
  submitBatch,
} from "./shift-engine.js";

const STORAGE_KEY = "field-shift-workflow";
const NEXT_SHIFT = "中班";

function readState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? loadState(JSON.parse(raw)) : loadState(createDemoState());
  } catch {
    return loadState(createDemoState());
  }
}

let state = readState();
let receiptTimer = null;
const picks = new Set(
  state.segments
    .filter(
      (segment) =>
        segment.shift === DEMO_SHIFT && segment.canal === DEMO_CANAL,
    )
    .map((segment) => segment.id),
);

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    notify(`本机存储写入失败：${error.message}`, true);
  }
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderBatchList() {
  const listNode = $("shift-batch-list");
  const group = state.segments.filter(
    (segment) => segment.shift === DEMO_SHIFT && segment.canal === DEMO_CANAL,
  );
  const rows = group.map((segment) => {
    const article = el("article", undefined, "pick-row");
    const label = el("label", undefined, "pick-label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = `pick-${segment.id}`;
    box.checked = picks.has(segment.id);
    box.addEventListener("change", () => {
      if (box.checked) picks.add(segment.id);
      else picks.delete(segment.id);
    });
    const text = el("span");
    text.append(
      el("strong", segment.device),
      el(
        "span",
        ` · ${segment.id} · ${segment.shift}${segment.canal} · ${segment.start || "—"} 起`,
      ),
      el(
        "small",
        ` 停机时间：${segment.stop || "待补记"}｜${segmentStatusText(state, segment)}`,
      ),
    );
    label.append(box, text);
    article.append(label);
    return article;
  });
  listNode.replaceChildren(
    ...(rows.length ? rows : [el("p", "本班次北渠没有可批签的灌溉记录。")]),
  );
}

function renderReceipt() {
  const batch = latestBatchFor(state, DEMO_CANAL);
  const resultNode = $("shift-batch-result");
  const handoverNode = $("shift-handover");
  if (!batch) {
    resultNode.replaceChildren(
      el("p", `尚未提交${DEMO_CANAL}${DEMO_SHIFT}批签。`),
    );
    handoverNode.replaceChildren();
    return;
  }
  const head = el("p");
  head.append(
    el("strong", `${batch.canal}${batch.shift}批签`),
    el(
      "span",
      ` · 交接单 ${batch.handoverId} · ${batch.status}` +
        `${batch.completedAt ? ` · 回执时间 ${batch.completedAt}` : " · 回执生成中…"}`,
    ),
  );
  resultNode.replaceChildren(head);

  if (batch.status === "处理中") {
    resultNode.append(
      el(
        "p",
        "批签已提交，回执还没返回。可以关闭本页，重新打开后会自动补回执。",
        "pending-note",
      ),
    );
  }

  const handover = buildHandover(state, batch);
  const cards = handover.entries.map((entry) => {
    const card = el("article", undefined, "handover-row");
    card.dataset.device = entry.device;
    card.dataset.segment = entry.segmentId;
    card.append(
      el("h3", `${entry.device} · ${entry.segmentId}`),
      el("p", `批签结果：${entry.batchResult}`),
      el("p", `结束记录：${entry.endRecord}`),
      el("p", `停机时间：${entry.stop || "待补记"}`),
      el(
        "p",
        `旧段退场：${entry.oldReturnText}`,
        entry.oldReturnEffective ? "ok-text" : "warn-text",
      ),
      el(
        "p",
        `设备占用：${entry.deviceOccupiedText} · 接手段：${entry.successorText}`,
      ),
      el("p", `最近领用：${entry.latestClaimText}`),
      el("small", `退场安排：${entry.arrangementId || "无"}`),
    );
    return card;
  });
  handoverNode.replaceChildren(
    ...(cards.length ? cards : [el("p", "交接单暂无设备明细。")]),
  );
}

function renderDevices() {
  const container = $("shift-devices");
  const cards = state.devices.map((device) => {
    const segment = latestSegmentFor(state, device.code);
    const card = el("article", undefined, "device-card");
    card.dataset.device = device.code;
    card.append(el("h3", `${device.code} · ${device.name}`));

    if (!segment) {
      card.append(el("p", "没有工作段。"));
      return card;
    }

    const arrangement = findArrangement(state, segment.id);
    const returned = isReturned(state, segment.id);
    card.append(
      el("p", `当前工作段：${segment.id}（${segment.shift}${segment.canal}）`),
      el("p", `停机时间：${segment.stop || "待补记"}`),
      el(
        "p",
        returned
          ? `退场：已实际退场（${arrangement.id} 已生效）`
          : arrangement && arrangement.status === "待签"
            ? `退场：仅有待签申请 ${arrangement.id}（未生效）`
            : "退场：未提交",
        returned ? "ok-text" : "warn-text",
      ),
      el(
        "p",
        `设备占用：${isDeviceOccupied(state, device.code) ? "占用中" : "空闲"}`,
      ),
    );

    if (!segment.stop) {
      const label = el("label");
      label.append(el("span", "补记停机时间"));
      const input = document.createElement("input");
      input.id = `stop-${segment.id}`;
      input.placeholder = "例如 2026-12-03 11:20";
      input.autocomplete = "off";
      label.append(input);
      const saveStop = el("button", "保存停机时间", "secondary");
      saveStop.id = `save-stop-${segment.id}`;
      saveStop.type = "button";
      action(saveStop, "click", async () => {
        const at = formatTimestamp();
        const result = backfillStop(
          state,
          segment.id,
          $("stop-" + segment.id).value,
          at,
        );
        if (!result.ok) throw new Error(result.message);
        save();
        renderAll();
        notify(result.message);
      });
      card.append(label, el("p"), saveStop);
    }

    if (arrangement && arrangement.status === "待签") {
      const recover = el("button", "办理退场（恢复退场安排）", "secondary");
      recover.id = `recover-${segment.id}`;
      recover.type = "button";
      action(recover, "click", async () => {
        const result = recoverReturn(state, segment.id, formatTimestamp());
        if (!result.ok) throw new Error(result.message);
        save();
        renderAll();
        notify(result.message);
      });
      card.append(recover);
    }

    const claimLabel = el("label");
    claimLabel.append(el("span", "给下一班办领用"));
    const select = document.createElement("select");
    select.id = `claim-shift-${device.code}`;
    for (const option of [NEXT_SHIFT, "晚班"]) {
      const item = document.createElement("option");
      item.value = option;
      item.textContent = option;
      select.append(item);
    }
    claimLabel.append(select);
    const claim = el("button", "开始下一段", "secondary");
    claim.id = `claim-${device.code}`;
    claim.type = "button";
    action(claim, "click", async () => {
      const result = claimNextSegment(
        state,
        device.code,
        $("claim-shift-" + device.code).value,
        formatTimestamp(),
      );
      save();
      renderAll();
      if (!result.ok) {
        // 驳回也是一条要留痕的结果，重新打开仍能看到。
        notify(result.message, true);
        return;
      }
      notify(result.message);
    });
    card.append(claimLabel, claim);
    return card;
  });
  container.replaceChildren(
    ...(cards.length ? cards : [el("p", "没有登记设备。")]),
  );
}

function renderSummary() {
  const container = $("shift-summary");
  const batch = latestBatchFor(state, DEMO_CANAL);
  const handover = batch ? buildHandover(state, batch) : null;
  const rows = (handover ? handover.entries : []).map((entry) => {
    const segment = latestSegmentFor(state, entry.device);
    const article = el("article", undefined, "summary-row");
    article.append(
      el("h3", entry.device),
      el("p", `本批灌溉段 ${entry.segmentId}（${entry.shift}${entry.canal}）`),
      el(
        "p",
        `批签结果：${entry.batchResult}${entry.batchDetail ? `（${entry.batchDetail}）` : ""}`,
        entry.oldReturnEffective ? "ok-text" : "warn-text",
      ),
      el(
        "p",
        entry.oldReturnEffective
          ? `旧段退场：已实际退场（${entry.arrangementId}）`
          : entry.pendingApplication
            ? `旧段退场：只有待签申请（${entry.arrangementId} 未生效）`
            : "旧段退场：没有退场安排",
        entry.oldReturnEffective ? "ok-text" : "warn-text",
      ),
      el("p", `停机时间：${entry.stop || "待补记"}`),
      el(
        "p",
        `设备：${entry.deviceOccupied ? "占用中" : "空闲"} · 接手段：${entry.successorText} · 最近领用：${entry.latestClaimText}`,
      ),
      el(
        "small",
        segment
          ? `当前工作段 ${segment.id}：${segmentStatusText(state, segment)}`
          : "当前没有工作段",
      ),
    );
    return article;
  });
  container.replaceChildren(
    el(
      "p",
      batch
        ? `${batch.canal}${batch.shift}批签 ${batch.handoverId}：${batch.status}${batch.completedAt ? ` · ${batch.completedAt}` : ""}`
        : "尚无批签。",
    ),
    ...(rows.length ? rows : [el("p", "交接单暂无设备明细。")]),
  );
}

function renderAll() {
  renderBatchList();
  renderReceipt();
  renderDevices();
  renderSummary();
}

function completeBatch(batchId, at) {
  const batch = state.batches.find((item) => item.id === batchId);
  if (!batch || batch.status !== "处理中") return;
  // 回执只认提交时的快照：批签期间补记的停机时间不会挤进这一批。
  resumePendingBatches(state, at);
  save();
  renderAll();
  const completed = state.events.filter((event) => event.type === "batch-receipt").pop();
  if (completed) notify(completed.message);
}

action($("shift-batch-submit"), "click", async () => {
  if (!picks.size) throw new Error("请先勾选要批签的灌溉记录");
  const at = formatTimestamp();
  const result = submitBatch(state, Array.from(picks), at);
  if (!result.ok) throw new Error(result.message);
  save();
  renderAll();
  if (result.duplicate) {
    notify(
      `同一结束记录已提交过，沿用交接单 ${result.batch.handoverId}，未生成第二个有效退场安排`,
    );
    return;
  }
  notify(
    `${DEMO_CANAL}${DEMO_SHIFT}批签已提交，回执生成中…（可关闭页面，重新打开自动补）`,
  );
  const batchId = result.batch.id;
  if (receiptTimer) clearTimeout(receiptTimer);
  receiptTimer = setTimeout(() => {
    receiptTimer = null;
    completeBatch(batchId, formatTimestamp());
  }, BATCH_DELAY_MS);
});

resumePendingBatches(state, formatTimestamp());
save();
renderAll();
