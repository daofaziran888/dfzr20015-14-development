/**
 * 灌溉批签 / 设备退班交接引擎
 *
 * 领班按「同一班次 + 同一渠段」批量确认已经实际结束（有停机时间）的灌溉；
 * 设备管理依据生成的《设备退班交接单》逐台办理退场。
 *
 * 关键约束：
 * 1. 只有同班次、同渠段且已记录停机时间的灌溉才能确认退场。
 * 2. 缺少停机时间的设备只留下「待签申请」，设备继续占用，不随同批其他设备退场。
 * 3. 退场安排以工作段结束记录为幂等键，重复提交不会生成第二个有效安排。
 * 4. 恢复退场同样幂等，重复办理只会返回同一条结果。
 */

export const DEMO_SHIFT = '早班'
export const DEMO_CANAL = '北渠'
export const BATCH_DELAY_MS = 1500
export const STATE_VERSION = 1

const NEXT_SHIFT_DEFAULT = '中班'

function noop() {}

export function formatTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return String(date)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function createDemoState() {
  return {
    version: STATE_VERSION,
    devices: [
      { code: 'P07', name: '北渠 1 号泵' },
      { code: 'P08', name: '北渠 2 号泵' },
    ],
    segments: [
      {
        id: 'SEG-P07-01',
        device: 'P07',
        shift: DEMO_SHIFT,
        canal: DEMO_CANAL,
        start: '2026-12-03 06:00',
        stop: '2026-12-03 10:00',
        endRecord: 'END-P07-01',
        endSubmittedAt: '2026-12-03 10:05',
        note: 'P07 早班北渠灌溉段，已实际停机',
      },
      {
        id: 'SEG-P08-01',
        device: 'P08',
        shift: DEMO_SHIFT,
        canal: DEMO_CANAL,
        start: '2026-12-03 06:10',
        stop: '',
        endRecord: 'END-P08-01',
        endSubmittedAt: '2026-12-03 10:08',
        note: 'P08 早班北渠灌溉段，停机时间待补记',
      },
    ],
    arrangements: [],
    batches: [],
    claims: [],
    events: [],
    sequence: 0,
  }
}

export function loadState(raw) {
  if (!raw || typeof raw !== 'object') return createDemoState()
  const next = {
    ...createDemoState(),
    ...raw,
    version: STATE_VERSION,
    devices: Array.isArray(raw.devices) ? raw.devices : [],
    segments: Array.isArray(raw.segments) ? raw.segments : [],
    arrangements: Array.isArray(raw.arrangements) ? raw.arrangements : [],
    batches: Array.isArray(raw.batches) ? raw.batches : [],
    claims: Array.isArray(raw.claims) ? raw.claims : [],
    events: Array.isArray(raw.events) ? raw.events : [],
  }
  return next
}

function findSegment(state, segmentId) {
  return state.segments.find((segment) => segment.id === segmentId)
}

function findArrangement(state, segmentId) {
  const items = state.arrangements.filter((item) => item.segmentId === segmentId)
  return items.find((item) => item.status === '已生效') || items[items.length - 1]
}

function endRecordKey(segment) {
  return segment.endRecord || `END-${segment.id}`
}

function hasStop(value) {
  return Boolean(value && String(value).trim())
}

function recordEvent(state, type, message, at) {
  state.sequence = (state.sequence || 0) + 1
  state.events.push({ id: `EV-${state.sequence}`, type, message, at })
}

function makeArrangement(state, segment, status, at) {
  const arrangement = {
    id: `RA-${segment.id}`,
    segmentId: segment.id,
    device: segment.device,
    endRecord: endRecordKey(segment),
    status,
    createdAt: at,
    effectiveAt: status === '已生效' ? at : null,
    recoveredAt: null,
  }
  state.arrangements.push(arrangement)
  return arrangement
}

/** 工作段是否已经实际退场（存在已生效的退场安排）。 */
export function isReturned(state, segmentId) {
  const arrangement = findArrangement(state, segmentId)
  return Boolean(arrangement && arrangement.status === '已生效')
}

/** 设备是否仍被任一未退场的工作段占用。 */
export function isDeviceOccupied(state, deviceCode) {
  return state.segments.some(
    (segment) => segment.device === deviceCode && !isReturned(state, segment.id),
  )
}

export function latestSegmentFor(state, deviceCode) {
  const items = state.segments.filter((segment) => segment.device === deviceCode)
  return items.length ? items[items.length - 1] : null
}

function successorFor(state, segment) {
  return state.segments.find(
    (candidate) =>
      candidate.device === segment.device &&
      candidate.previousSegment === segment.id,
  ) || null
}

function latestClaimFor(state, deviceCode) {
  const items = state.claims.filter((claim) => claim.device === deviceCode)
  return items.length ? items[items.length - 1] : null
}

export function segmentStatusText(state, segment) {
  if (!segment) return '无工作段'
  if (isReturned(state, segment.id)) return '已退场'
  if (!hasStop(segment.stop)) return '待补停机时间（设备占用）'
  return '已停机，待退场（设备占用）'
}

function sameGroup(state, segment, shift, canal) {
  return segment && segment.shift === shift && segment.canal === canal
}

/**
 * 提交一批批签。只记录请求并快照提交时的停机时间，实际回执由 finalizeBatch 产生。
 * 同一班的同一组结束记录使用同一个幂等键，重复提交只会取回原批次。
 */
export function submitBatch(state, segmentIds, at) {
  const ids = Array.from(new Set(segmentIds))
  const picked = ids.map((id) => findSegment(state, id)).filter(Boolean)
  if (!picked.length) {
    return { ok: false, message: '请选择要批签的灌溉记录' }
  }
  const shift = picked[0].shift
  const canal = picked[0].canal
  const members = picked.filter((segment) => sameGroup(state, segment, shift, canal))
  if (!members.length) {
    return { ok: false, message: '所选记录不属于同一班次、同一渠段' }
  }

  const key = [
    'batch',
    shift,
    canal,
    members.map(endRecordKey).sort().join(','),
  ].join('|')

  const existing = state.batches.find((batch) => batch.key === key)
  if (existing) {
    recordEvent(state, 'batch-duplicate', `重复提交${canal}${shift}批签，沿用 ${existing.handoverId}`, at)
    return { ok: true, batch: existing, duplicate: true }
  }

  state.sequence = (state.sequence || 0) + 1
  const batchNumber = state.batches.length + 1
  const batch = {
    id: `BATCH-${batchNumber}`,
    handoverId: `HO-${batchNumber}`,
    key,
    shift,
    canal,
    status: '处理中',
    createdAt: at,
    completedAt: null,
    // 回执按提交时间延迟到达；这段时间内页面可以关闭，设备管理仍能操作。
    receiptDueAt: Date.now() + BATCH_DELAY_MS,
    snapshot: members.map((segment) => ({
      segmentId: segment.id,
      device: segment.device,
      endRecord: endRecordKey(segment),
      shift: segment.shift,
      canal: segment.canal,
      start: segment.start,
      // 快照提交时的停机时间：批签在途期间才补记的停机时间不会混进这一批。
      stop: segment.stop || '',
      note: segment.note || '',
    })),
    entries: [],
  }
  state.batches.push(batch)
  // 提交即落「待签申请」，让批签在途期间也能被设备管理看见；真正是否生效由回执决定。
  for (const segment of members) {
    const arrangement = findArrangement(state, segment.id)
    if (!arrangement) {
      makeArrangement(state, segment, '待签', at)
    } else if (arrangement.status === '待签') {
      arrangement.createdAt = arrangement.createdAt || at
    }
  }
  recordEvent(state, 'batch-submit', `${canal}${shift}批签已提交，共 ${members.length} 条灌溉记录`, at)
  return { ok: true, batch, duplicate: false }
}

/**
 * 生成批签回执与设备退班交接单明细。
 * 依据提交时的快照判断：有停机时间才确认退场；缺停机时间只落待签申请。
 */
export function finalizeBatch(state, batch, at) {
  if (!batch || batch.status !== '处理中') return batch
  batch.entries = []

  for (const snapshot of batch.snapshot) {
    const segment = findSegment(state, snapshot.segmentId)
    if (!segment) {
      batch.entries.push({
        segmentId: snapshot.segmentId,
        device: snapshot.device,
        endRecord: snapshot.endRecord,
        result: '记录不存在',
        detail: '工作段已被移除，未生成退场安排',
      })
      continue
    }
    if (!sameGroup(state, segment, batch.shift, batch.canal)) {
      batch.entries.push({
        segmentId: snapshot.segmentId,
        device: snapshot.device,
        endRecord: snapshot.endRecord,
        result: '已跳过',
        detail: '不属于本班次、本渠段，未确认',
      })
      continue
    }

    const arrangement = findArrangement(state, segment.id)
    const stopAtSubmit = hasStop(snapshot.stop)

    if (stopAtSubmit) {
      if (arrangement && arrangement.status === '已生效') {
        batch.entries.push({
          segmentId: segment.id,
          device: segment.device,
          endRecord: snapshot.endRecord,
          result: '已退场',
          arrangementId: arrangement.id,
          detail: '退场安排已生效，沿用原结果，不重复生成',
        })
      } else {
        const effective =
          arrangement || makeArrangement(state, segment, '待签', at)
        effective.status = '已生效'
        effective.effectiveAt = at
        batch.entries.push({
          segmentId: segment.id,
          device: segment.device,
          endRecord: snapshot.endRecord,
          result: '已退场',
          arrangementId: effective.id,
          detail: '已实际结束，退场安排已生效',
        })
      }
    } else {
      let pending = arrangement
      if (!pending) {
        pending = makeArrangement(state, segment, '待签', at)
      }
      if (pending.status === '已生效') {
        batch.entries.push({
          segmentId: segment.id,
          device: segment.device,
          endRecord: snapshot.endRecord,
          result: '已退场',
          arrangementId: pending.id,
          detail: '该结束记录此前已退场生效，沿用原结果',
        })
      } else if (pending.status === '待签') {
        batch.entries.push({
          segmentId: segment.id,
          device: segment.device,
          endRecord: snapshot.endRecord,
          result: '待签申请',
          arrangementId: pending.id,
          detail: '缺少停机时间，只生成待签申请；设备继续占用，未随同批退场',
        })
      }
    }
  }

  batch.status = '已回执'
  batch.completedAt = at
  recordEvent(
    state,
    'batch-receipt',
    `${batch.canal}${batch.shift}批签回执已生成：${batch.handoverId}`,
    at,
  )
  return batch
}

/** 页面重新打开时把仍未回执的批次继续处理完（关闭页面不影响结果）。 */
export function resumePendingBatches(state, at) {
  const resumed = []
  for (const batch of state.batches) {
    if (batch.status === '处理中') {
      finalizeBatch(state, batch, at)
      resumed.push(batch)
    }
  }
  return resumed
}

/** 设备管理补记旧段停机时间。补记本身不会让设备退场。 */
export function backfillStop(state, segmentId, value, at) {
  const segment = findSegment(state, segmentId)
  if (!segment) return { ok: false, message: '没有找到该工作段' }
  const stop = String(value || '').trim()
  if (!stop) return { ok: false, message: '请填写停机时间' }
  if (isReturned(state, segmentId)) {
    return { ok: false, message: `${segment.device} 旧段已退场，不能再补记停机时间` }
  }
  if (hasStop(segment.stop)) {
    if (segment.stop.trim() === stop) {
      return { ok: true, reused: true, segment, message: `${segment.device} 停机时间已记录为 ${segment.stop}，无需重复补记` }
    }
    return { ok: false, message: `${segment.device} 停机时间已记录为 ${segment.stop}，不能重复补记` }
  }

  segment.stop = stop
  segment.stopBackfilledAt = at
  const arrangement = findArrangement(state, segmentId)
  if (arrangement && arrangement.status === '待签') {
    arrangement.stopBackfilledAt = at
  }
  recordEvent(state, 'stop-backfill', `${segment.device} 旧段 ${segment.id} 补记停机时间 ${stop}`, at)
  return {
    ok: true,
    reused: false,
    segment,
    message: `${segment.device} 已补记停机时间 ${stop}；旧段退场仍为待签申请，设备继续占用`,
  }
}

/**
 * 恢复/办理退场：把待签申请落成唯一一条已生效的退场安排。
 * 重复调用只会取回同一条结果，不生成新的安排。
 */
export function recoverReturn(state, segmentId, at) {
  const segment = findSegment(state, segmentId)
  if (!segment) return { ok: false, message: '没有找到该工作段' }
  const arrangement = findArrangement(state, segmentId)
  if (!arrangement) {
    return { ok: false, message: `${segment.device} 旧段没有退场安排，无法办理退场` }
  }
  if (arrangement.status === '已生效') {
    recordEvent(state, 'return-reused', `${segment.device} 重复恢复退场，沿用 ${arrangement.id}`, at)
    return {
      ok: true,
      reused: true,
      arrangementId: arrangement.id,
      segment,
      message: `${segment.device} 已恢复过退场，沿用退场安排 ${arrangement.id}，未生成第二条结果`,
    }
  }
  if (!hasStop(segment.stop)) {
    return {
      ok: false,
      code: 'MISSING_STOP',
      message: `${segment.device} 旧段待补停机时间，设备继续占用，不能办理退场`,
    }
  }
  const successor = successorFor(state, segment)
  if (successor && !isReturned(state, successor.id)) {
    return {
      ok: false,
      code: 'SUCCESSOR_OCCUPIED',
      message: `${segment.device} 接手段 ${successor.id} 已占用，不能恢复旧段退场`,
    }
  }

  arrangement.status = '已生效'
  arrangement.effectiveAt = at
  arrangement.recoveredAt = at
  recordEvent(state, 'return-recovered', `${segment.device} 旧段 ${segment.id} 退场已恢复，安排 ${arrangement.id} 生效`, at)
  return {
    ok: true,
    reused: false,
    arrangementId: arrangement.id,
    segment,
    message: `${segment.device} 已恢复退场，退场安排 ${arrangement.id} 已生效（本次仅 1 条结果）`,
  }
}

function rejectClaim(state, deviceCode, segment, at, nextShift, code, reason) {
  const attempt = {
    id: `CLAIM-${state.claims.length + 1}`,
    device: deviceCode,
    segmentId: segment ? segment.id : null,
    nextShift,
    result: '已驳回',
    code,
    reason,
    at,
  }
  state.claims.push(attempt)
  recordEvent(state, 'claim-rejected', `${deviceCode} 给${nextShift}办领用被驳回：${reason}`, at)
  return { ok: false, code, claim: attempt, message: `${deviceCode} 不能开始下一段：${reason}` }
}

/**
 * 给下一班办领用 / 开始下一段。
 * 只有旧段已实际退场、设备空闲且接手段未被占用时才允许。
 */
export function claimNextSegment(state, deviceCode, nextShift, at) {
  const shift = String(nextShift || NEXT_SHIFT_DEFAULT).trim() || NEXT_SHIFT_DEFAULT
  const device = state.devices.find((item) => item.code === deviceCode)
  if (!device) return { ok: false, message: '没有找到该设备' }

  const latest = latestSegmentFor(state, deviceCode)
  if (latest && !isReturned(state, latest.id)) {
    if (latest.createdBy === 'claim') {
      return rejectClaim(
        state,
        deviceCode,
        latest,
        at,
        shift,
        'SUCCESSOR_OCCUPIED',
        `接手段 ${latest.id}（${latest.shift}）已占用，不能重复领用`,
      )
    }
    const arrangement = findArrangement(state, latest.id)
    if (arrangement && arrangement.status === '待签') {
      return rejectClaim(
        state,
        deviceCode,
        latest,
        at,
        shift,
        'PENDING_SIGN',
        '旧段退场只有待签申请（未生效），设备仍占用，不能给下一班办领用；接手段未占用',
      )
    }
    if (!hasStop(latest.stop)) {
      return rejectClaim(
        state,
        deviceCode,
        latest,
        at,
        shift,
        'MISSING_STOP',
        '旧段待补停机时间，设备仍占用，不能给下一班办领用',
      )
    }
    return rejectClaim(
      state,
      deviceCode,
      latest,
      at,
      shift,
      'NOT_RETURNED',
      '旧段尚未实际退场，设备仍占用，不能给下一班办领用',
    )
  }

  const successorNumber =
    state.segments.filter((segment) => segment.device === deviceCode).length + 1
  const successor = {
    id: `SEG-${deviceCode}-${String(successorNumber).padStart(2, '0')}`,
    device: deviceCode,
    shift,
    canal: latest ? latest.canal : DEMO_CANAL,
    start: at,
    stop: '',
    endRecord: `END-${deviceCode}-${String(successorNumber).padStart(2, '0')}`,
    createdBy: 'claim',
    previousSegment: latest ? latest.id : null,
    claimedAt: at,
    note: `设备管理给${shift}办理领用，接手段已占用`,
  }
  state.segments.push(successor)
  state.claims.push({
    id: `CLAIM-${state.claims.length + 1}`,
    device: deviceCode,
    segmentId: latest ? latest.id : null,
    nextShift: shift,
    result: '已领用',
    successorId: successor.id,
    at,
  })
  recordEvent(state, 'claim-accepted', `${deviceCode} 已给${shift}办领用，接手段 ${successor.id} 已占用`, at)
  return {
    ok: true,
    segment: successor,
    message: `${deviceCode} 已给${shift}办领用，接手段 ${successor.id} 已占用`,
  }
}

/**
 * 交接单视图：每台设备一眼看清旧段是已退场还是只有待签申请，
 * 以及接手段是否已被占用、最近一次领用尝试的结果。
 */
export function buildHandover(state, batch) {
  if (!batch) return null
  const entries = batch.snapshot.map((snapshot) => {
    const segment = findSegment(state, snapshot.segmentId)
    const arrangement = findArrangement(state, snapshot.segmentId)
    const successor = segment ? successorFor(state, segment) : null
    const claim = latestClaimFor(state, snapshot.device)
    const batchEntry = (batch.entries || []).find(
      (item) => item.segmentId === snapshot.segmentId,
    )
    const returned = arrangement && arrangement.status === '已生效'
    return {
      device: snapshot.device,
      batchResult: batchEntry ? batchEntry.result : '回执生成中',
      batchDetail: batchEntry ? batchEntry.detail : '',
      segmentId: snapshot.segmentId,
      endRecord: snapshot.endRecord,
      shift: snapshot.shift,
      canal: snapshot.canal,
      stop: segment ? segment.stop : snapshot.stop,
      oldReturnText: returned
        ? '已退场'
        : arrangement && arrangement.status === '待签'
          ? '待签申请（未生效）'
          : '未提交退场',
      oldReturnEffective: Boolean(returned),
      pendingApplication: Boolean(arrangement && arrangement.status === '待签'),
      arrangementId: arrangement ? arrangement.id : '',
      deviceOccupied: isDeviceOccupied(state, snapshot.device),
      deviceOccupiedText: isDeviceOccupied(state, snapshot.device)
        ? '占用中'
        : '空闲',
      successorOccupied: Boolean(successor && !isReturned(state, successor.id)),
      successorText: successor
        ? isReturned(state, successor.id)
          ? `已结束（${successor.id}）`
          : `已占用（${successor.id} · ${successor.shift}）`
        : '未占用',
      latestClaimText: claim
        ? claim.result === '已领用'
          ? `已领用（${claim.nextShift} · ${claim.successorId}）`
          : `已驳回：${claim.reason}`
        : '无领用尝试',
    }
  })
  return {
    id: batch.id,
    handoverId: batch.handoverId,
    status: batch.status,
    shift: batch.shift,
    canal: batch.canal,
    createdAt: batch.createdAt,
    completedAt: batch.completedAt,
    entries,
  }
}

export function latestBatchFor(state, canal = DEMO_CANAL) {
  const items = state.batches.filter((batch) => batch.canal === canal)
  return items.length ? items[items.length - 1] : null
}

export { findSegment, findArrangement, endRecordKey, noop }
