import { describe, it, expect } from "vitest";
import {
  backfillStop,
  buildHandover,
  claimNextSegment,
  createDemoState,
  findArrangement,
  isDeviceOccupied,
  isReturned,
  recoverReturn,
  resumePendingBatches,
  submitBatch,
} from "./shift-engine.js";

const T = {
  submit: "2026-12-03 10:10",
  receipt: "2026-12-03 10:12",
  backfill: "2026-12-03 10:20",
  claim: "2026-12-03 10:25",
  recover: "2026-12-03 10:30",
};

function signBatch(state, atReceipt = T.receipt) {
  const submitted = submitBatch(state, ["SEG-P07-01", "SEG-P08-01"], T.submit);
  expect(submitted.ok).toBe(true);
  const resumed = resumePendingBatches(state, atReceipt);
  expect(resumed.length).toBe(1);
  return submitted.batch;
}

describe("灌溉批签：只确认已实际结束的灌溉", () => {
  it("有停机时间的 P07 生效退场，缺停机时间的 P08 只落待签申请", () => {
    const state = createDemoState();
    const batch = signBatch(state);

    expect(isReturned(state, "SEG-P07-01")).toBe(true);
    expect(isReturned(state, "SEG-P08-01")).toBe(false);

    const p08 = findArrangement(state, "SEG-P08-01");
    expect(p08.status).toBe("待签");

    expect(batch.entries.map((entry) => [entry.device, entry.result])).toEqual([
      ["P07", "已退场"],
      ["P08", "待签申请"],
    ]);
    expect(state.arrangements.filter((item) => item.segmentId === "SEG-P08-01")).toHaveLength(1);
    expect(state.arrangements.filter((item) => item.segmentId === "SEG-P07-01")).toHaveLength(1);
  });

  it("缺少停机时间的设备继续占用，不随同批其他设备退场", () => {
    const state = createDemoState();
    signBatch(state);
    expect(isDeviceOccupied(state, "P07")).toBe(false);
    expect(isDeviceOccupied(state, "P08")).toBe(true);
  });

  it("重复提交同一批结束记录不会生成第二个有效退场安排", () => {
    const state = createDemoState();
    const first = signBatch(state);
    const second = submitBatch(state, ["SEG-P07-01", "SEG-P08-01"], "2026-12-03 10:40");

    expect(second.ok).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.batch.id).toBe(first.id);
    expect(state.batches).toHaveLength(1);
    expect(state.arrangements).toHaveLength(2);

    // 已生效的旧段再被单独批签，也只沿用原安排
    submitBatch(state, ["SEG-P07-01"], "2026-12-03 10:45");
    resumePendingBatches(state, "2026-12-03 10:46");
    expect(state.arrangements.filter((item) => item.segmentId === "SEG-P07-01")).toHaveLength(1);
    expect(state.arrangements.filter((item) => item.status === "已生效" && item.segmentId === "SEG-P07-01")).toHaveLength(1);
  });

  it("批签期间补记的停机时间不会混进这一批", () => {
    const state = createDemoState();
    signBatch(state);
    const result = backfillStop(state, "SEG-P08-01", "2026-12-03 10:15", T.backfill);

    expect(result.ok).toBe(true);
    expect(isReturned(state, "SEG-P08-01")).toBe(false);
    expect(findArrangement(state, "SEG-P08-01").status).toBe("待签");
    expect(isDeviceOccupied(state, "P08")).toBe(true);
  });
});

describe("设备管理：旧段实际结果与接手段占用", () => {
  it("旧段只有待签申请时不能给下一班办领用，接手段保持未占用", () => {
    const state = createDemoState();
    signBatch(state);
    backfillStop(state, "SEG-P08-01", "2026-12-03 10:15", T.backfill);

    const claim = claimNextSegment(state, "P08", "中班", T.claim);
    expect(claim.ok).toBe(false);
    expect(claim.code).toBe("PENDING_SIGN");
    expect(claim.message).toContain("待签");
    expect(state.segments.filter((item) => item.device === "P08")).toHaveLength(1);
    const handover = buildHandover(state, state.batches[0]);
    expect(handover.entries.find((entry) => entry.device === "P08").successorOccupied).toBe(false);
  });

  it("待补停机时间时不能恢复退场", () => {
    const state = createDemoState();
    // 只提交、未回执，P08 的停机时间快照里仍然缺失
    submitBatch(state, ["SEG-P08-01"], T.submit);

    const recover = recoverReturn(state, "SEG-P08-01", T.recover);
    expect(recover.ok).toBe(false);
    expect(recover.code).toBe("MISSING_STOP");
    expect(isDeviceOccupied(state, "P08")).toBe(true);
  });

  it("恢复退场后接手段占用、再次恢复只返回同一结果", () => {
    const state = createDemoState();
    signBatch(state);
    backfillStop(state, "SEG-P08-01", "2026-12-03 10:15", T.backfill);

    const first = recoverReturn(state, "SEG-P08-01", T.recover);
    expect(first.ok).toBe(true);
    expect(first.reused).toBe(false);
    expect(isReturned(state, "SEG-P08-01")).toBe(true);

    const second = recoverReturn(state, "SEG-P08-01", "2026-12-03 10:31");
    expect(second.ok).toBe(true);
    expect(second.reused).toBe(true);
    expect(second.arrangementId).toBe(first.arrangementId);
    expect(state.arrangements.filter((item) => item.segmentId === "SEG-P08-01")).toHaveLength(1);
    expect(state.events.filter((event) => event.type === "return-recovered")).toHaveLength(1);

    const claim = claimNextSegment(state, "P08", "中班", T.claim);
    expect(claim.ok).toBe(true);
    expect(claim.segment.id).toBe("SEG-P08-02");
    expect(claim.segment.shift).toBe("中班");

    const again = claimNextSegment(state, "P08", "中班", "2026-12-03 10:35");
    expect(again.ok).toBe(false);
    expect(again.code).toBe("SUCCESSOR_OCCUPIED");
    expect(state.segments.filter((item) => item.device === "P08" && item.createdBy === "claim")).toHaveLength(1);
  });

  it("接手段已占用时不能恢复旧段退场", () => {
    const state = createDemoState();
    signBatch(state);
    backfillStop(state, "SEG-P08-01", "2026-12-03 10:15", T.backfill);
    // 绕过界面直接占用接手段，模拟另一台手机的领用先到达
    state.segments.push({
      id: "SEG-P08-02",
      device: "P08",
      shift: "中班",
      canal: "北渠",
      start: T.claim,
      stop: "",
      endRecord: "END-P08-02",
      createdBy: "claim",
      previousSegment: "SEG-P08-01",
    });

    const recover = recoverReturn(state, "SEG-P08-01", T.recover);
    expect(recover.ok).toBe(false);
    expect(recover.code).toBe("SUCCESSOR_OCCUPIED");
    expect(findArrangement(state, "SEG-P08-01").status).toBe("待签");
  });
});

describe("交接单核对", () => {
  it("能同时判断 P07 已退场、P08 旧段待签与接手段是否占用", () => {
    const state = createDemoState();
    const batch = signBatch(state);
    backfillStop(state, "SEG-P08-01", "2026-12-03 10:15", T.backfill);
    claimNextSegment(state, "P08", "中班", T.claim);

    const handover = buildHandover(state, batch);
    expect(handover.handoverId).toBe(batch.handoverId);
    const p07 = handover.entries.find((entry) => entry.device === "P07");
    const p08 = handover.entries.find((entry) => entry.device === "P08");

    expect(p07.oldReturnEffective).toBe(true);
    expect(p07.oldReturnText).toBe("已退场");
    expect(p07.deviceOccupied).toBe(false);
    expect(p07.successorOccupied).toBe(false);

    expect(p08.oldReturnEffective).toBe(false);
    expect(p08.pendingApplication).toBe(true);
    expect(p08.oldReturnText).toBe("待签申请（未生效）");
    expect(p08.deviceOccupied).toBe(true);
    expect(p08.successorText).toBe("未占用");
    expect(p08.latestClaimText).toContain("驳回");
  });

  it("重开页面时补完未回执的批签，关闭页面不丢结果", () => {
    const state = createDemoState();
    submitBatch(state, ["SEG-P07-01", "SEG-P08-01"], T.submit);
    expect(state.batches[0].status).toBe("处理中");
    expect(isReturned(state, "SEG-P07-01")).toBe(false);

    const resumed = resumePendingBatches(state, T.receipt);
    expect(resumed).toHaveLength(1);
    expect(state.batches[0].status).toBe("已回执");
    expect(isReturned(state, "SEG-P07-01")).toBe(true);
  });
});
