import type { FlowAccountRecord, FlowPoolAccountSnapshot, FlowPoolState } from '@main/flowPool/types';

export interface FlowAccountDisplayInfo {
  points: number | null | undefined;
  resetTime: string;
  refreshedSinceUse: boolean;
  poolTs: number;
  isToday: boolean;
  dayGenerated: number;
  hm: string;
  monthDay: string;
  dateYmd: string;
  relText: string;
  lastUsedTip: string;
  pointsTip: string;
  resetTimeTip: string;
  pointsSortValue: number;
  resetTimeSortValue: string;
  lastUsedSortValue: number;
}

const HOUR_MS = 3600 * 1000;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatDateTimeFast(ts?: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function extractFlowAccountSnapshot(state: FlowPoolState | FlowPoolAccountSnapshot | null | undefined): FlowPoolAccountSnapshot | null {
  if (!state) return null;
  if ('settings' in state && state.settings) {
    return {
      accountRecords: state.accountRecords || {},
      accountStates: state.accountStates || {},
      slots: (state.slots || []).map((s) => ({
        accountId: s.accountId,
        points: s.points,
        phase: s.phase,
      })),
      costPerTask: state.settings.costPerTask ?? 12,
      exhaustedCooldownHours: state.settings.exhaustedCooldownHours ?? 24,
    };
  }
  return {
    accountRecords: state.accountRecords || {},
    accountStates: state.accountStates || {},
    slots: state.slots || [],
    costPerTask: (state as FlowPoolAccountSnapshot).costPerTask ?? 12,
    exhaustedCooldownHours: (state as FlowPoolAccountSnapshot).exhaustedCooldownHours ?? 24,
  };
}

export function buildFlowAccountDisplayMap(
  snapshot: FlowPoolAccountSnapshot | null,
  accountOpenedAtById: Map<number, number>,
  nowTs = Date.now(),
): Map<number, FlowAccountDisplayInfo> {
  const result = new Map<number, FlowAccountDisplayInfo>();
  if (!snapshot) return result;

  const now = new Date(nowTs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const date = now.getDate();
  const todayStartTs = new Date(year, month, date, 0, 0, 0, 0).getTime();
  const tomorrowStartTs = todayStartTs + 24 * HOUR_MS;
  const todayStr = `${year}-${pad2(month + 1)}-${pad2(date)}`;

  const slotPointsById = new Map<number, number | null>();
  for (const s of snapshot.slots || []) {
    slotPointsById.set(Number(s.accountId), s.points);
  }

  const allIds = new Set<number>();
  for (const k of Object.keys(snapshot.accountRecords || {})) {
    const id = Number(k);
    if (Number.isFinite(id)) allIds.add(id);
  }
  for (const k of Object.keys(snapshot.accountStates || {})) {
    const id = Number(k);
    if (Number.isFinite(id)) allIds.add(id);
  }
  for (const id of slotPointsById.keys()) {
    if (Number.isFinite(id)) allIds.add(id);
  }

  const resetTsCache = new Map<string, number | null>();
  const getTodayResetTs = (rt: string): number | null => {
    if (!rt) return null;
    const cached = resetTsCache.get(rt);
    if (cached !== undefined) return cached;
    const m = rt.match(/^(\d{2}):(\d{2})$/);
    if (!m) {
      resetTsCache.set(rt, null);
      return null;
    }
    const ts = new Date(year, month, date, parseInt(m[1], 10), parseInt(m[2], 10), 0, 0).getTime();
    resetTsCache.set(rt, ts);
    return ts;
  };

  for (const id of allIds) {
    const rec: FlowAccountRecord | undefined = snapshot.accountRecords?.[id];
    const st = snapshot.accountStates?.[id];
    const hasSlot = slotPointsById.has(id);
    const slotPts = hasSlot ? slotPointsById.get(id) : undefined;
    const points = hasSlot ? slotPts : (st?.points ?? rec?.lastPoints);

    const abn = rec?.abnormalCount || 0;
    const relieved = !!rec?.abnormalRelieved;
    const isAbnToday =
      abn > 0 &&
      !relieved &&
      (rec?.lastAbnormalDay === todayStr ||
        (rec?.lastAbnormalAt != null && rec.lastAbnormalAt >= todayStartTs && rec.lastAbnormalAt < tomorrowStartTs));

    const resetTime = rec?.pointsResetTime || '';
    const baseExhaustTs = rec?.exhaustedAt || 0;
    const poolTs = rec?.lastUsedAt || rec?.lastRunAt || 0;
    const useBaseTs = Math.max(baseExhaustTs, rec?.lastUsedAt || 0) || rec?.lastRunAt || 0;

    let refreshedSinceUse = false;
    if (!isAbnToday && resetTime) {
      const todayReset = getTodayResetTs(resetTime);
      if (todayReset !== null) {
        const latestResetTs = nowTs >= todayReset ? todayReset : todayReset - 24 * HOUR_MS;
        refreshedSinceUse = useBaseTs > 0 && useBaseTs < latestResetTs;
      }
    }

    let isToday = false;
    let dayGenerated = 0;
    let hm = '';
    let monthDay = '';
    let dateYmd = '';
    let relText = '';

    if (poolTs > 0) {
      const d = new Date(poolTs);
      isToday = poolTs >= todayStartTs && poolTs < tomorrowStartTs;
      hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      monthDay = `${d.getMonth() + 1}/${d.getDate()}`;
      dateYmd = isToday ? todayStr : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      dayGenerated = rec?.dayKey === dateYmd ? (rec?.dayGenerated || 0) : 0;
      const hoursAgo = Math.max(0, (nowTs - poolTs) / HOUR_MS);
      relText =
        hoursAgo < 1
          ? `${Math.max(1, Math.round(hoursAgo * 60))}m前`
          : hoursAgo < 48
            ? `${hoursAgo.toFixed(1)}h前`
            : `${Math.floor(hoursAgo / 24)}天前`;
    }

    const lastOpenedAt = accountOpenedAtById.get(id) || 0;
    const lastUsedTip = [
      poolTs ? `轮换池上次：${formatDateTimeFast(poolTs)}` : '轮换池上次：从未跑过',
      lastOpenedAt ? `浏览器打开：${formatDateTimeFast(lastOpenedAt)}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const pointsTip =
      points == null
        ? '暂无积分记录'
        : refreshedSinceUse && points < 50
          ? `上次用完剩余 ${points} 分，但已跨过 ${resetTime} 更新时间，积分已重置刷新！`
          : `当前记录积分：${points}`;

    const resetTimeTip = !resetTime
      ? '下次运行该账号读积分时会自动记录每日重置时间（24h制）'
      : refreshedSinceUse
        ? `每天 ${resetTime} 更新点数；自上次使用后已跨过更新时间，点数已刷新！`
        : `每天 ${resetTime}（24小时制）自动更新点数`;

    // 排序值：已刷新的账号按满50分档排序（略高于普通50分前的原余值，低于 >50 钻石号），未记录为 -1
    const pointsSortValue =
      points == null
        ? -1
        : refreshedSinceUse && points < 50
          ? 50 + points * 0.0001
          : points;

    result.set(id, {
      points,
      resetTime,
      refreshedSinceUse,
      poolTs,
      isToday,
      dayGenerated,
      hm,
      monthDay,
      dateYmd,
      relText,
      lastUsedTip,
      pointsTip,
      resetTimeTip,
      pointsSortValue,
      resetTimeSortValue: resetTime || '99:99',
      lastUsedSortValue: poolTs,
    });
  }

  return result;
}
