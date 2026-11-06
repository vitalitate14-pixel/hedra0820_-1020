import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Col, Divider, Empty, Input, InputNumber, Modal, Popconfirm, Row, Segmented,
  Select, Space, Switch, Table, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import { ImageThumb, VideoThumb } from './VideoPreview';
import { IPC } from '@renderer/IPC';
import { stripOrdTags, getOrderFromMeta } from '@renderer/utils/tags';
import type { FlowPoolSettings, FlowPoolState, FlowRow, FlowSlotView, FlowAccountRunState, FlowAccountBatchPreset } from '@mainTypes';
import { clipboardToGrid, parseToolkitGrid } from './toolkitParser';

const { Text } = Typography;

const ZH_NUMS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function toChineseBatchName(idx1Based: number): string {
  if (idx1Based <= 10) return `第${ZH_NUMS[idx1Based]}批账号`;
  if (idx1Based < 20) return `第十${ZH_NUMS[idx1Based - 10]}批账号`;
  if (idx1Based % 10 === 0 && idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十批账号`;
  if (idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十${ZH_NUMS[idx1Based % 10]}批账号`;
  return `第${idx1Based}批账号`;
}

const MODEL_OPTIONS = [
  { value: 'omni_1_2_flash', label: 'Omni 1.2 Flash' },
  { value: 'omni_1_1_flash', label: 'Omni 1.1 Flash（默认）' },
  { value: 'veo_3_1_lite', label: 'Veo 3.1 - Lite' },
  { value: 'veo_3_1_fast', label: 'Veo 3.1 - Fast' },
  { value: 'veo_3_1_quality', label: 'Veo 3.1 - Quality' },
  { value: 'veo_3_1_lite_low_priority', label: 'Veo 3.1 - Lite [Lower Priority]' },
];

const ROW_STATUS: Record<FlowRow['status'], { color: string; text: string }> = {
  pending: { color: 'default', text: '待生成' },
  assigned: { color: 'processing', text: '已分配' },
  running: { color: 'blue', text: '生成中' },
  done: { color: 'success', text: '✅ 已完成' },
  generated: { color: 'green', text: '✅ 已生成' },
  failed: { color: 'error', text: '❌ 失败' },
};

const PHASE_TEXT: Record<FlowSlotView['phase'], string> = {
  launching: '启动中',
  waiting_plugin: '⏳ 等待插件连接',
  need_project: '⚠️ 等待进入项目',
  probing: '读取积分',
  uploading: '上传图片',
  running: '生成中',
  idle: '空闲',
  closing: '关闭中',
};

const ACCOUNT_STATE: Record<FlowAccountRunState, { color: string; text: string }> = {
  queued: { color: 'default', text: '排队中' },
  active: { color: 'processing', text: '运行中' },
  finished: { color: 'success', text: '已完成' },
  exhausted: { color: 'warning', text: '积分用完' },
  error: { color: 'error', text: '出错' },
  skipped: { color: 'default', text: '已跳过' },
  cooldown: { color: 'purple', text: '冷却中' },
};

type AccountItem = { id: number; email: string; tags: string[]; order?: number; lastOpenedAt?: number; note?: string };
const UNTAGGED_KEY = '__UNTAGGED__';
const NO_SUBTAG_KEY = '__NO_SUBTAG__';

/** 报警声：触发时只响三声，不再循环一直响 */
function useAlarmSound(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let ctx: AudioContext | null = null;
    try { ctx = new AudioContext(); } catch { return; }
    [0, 0.3, 0.6].forEach((t) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(ctx!.destination);
      osc.start(ctx!.currentTime + t);
      osc.stop(ctx!.currentTime + t + 0.18);
    });
    const timer = setTimeout(() => {
      try { ctx?.close(); } catch { }
    }, 1500);
    return () => {
      clearTimeout(timer);
      try { ctx?.close(); } catch { }
    };
  }, [active]);
}

/** 提示音（纯音调，不是语音）：kind=done 全部完成 / partial 账号用完还有剩余 / fail 全部失败 */
function playChime(kind: 'done' | 'partial' | 'fail') {
  let ctx: AudioContext | null = null;
  try { ctx = new AudioContext(); } catch { return; }
  const seq: Array<[number, number, OscillatorType]> =
    kind === 'done' ? [[523, 0, 'sine'], [659, 0.18, 'sine'], [784, 0.36, 'sine'], [1047, 0.54, 'sine']]
      : kind === 'partial' ? [[784, 0, 'triangle'], [523, 0.3, 'triangle'], [784, 0.9, 'triangle'], [523, 1.2, 'triangle']]
        : [[440, 0, 'square'], [330, 0.3, 'square'], [440, 0.8, 'square'], [330, 1.1, 'square'], [440, 1.6, 'square'], [330, 1.9, 'square']];
  for (const [freq, at, type] of seq) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    const t = ctx.currentTime + at;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(type === 'square' ? 0.12 : 0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.3);
  }
  setTimeout(() => { try { ctx?.close(); } catch { } }, 3000);
}

export default function FlowPool() {
  const [state, setState] = useState<FlowPoolState | null>(null);
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [accountView, setAccountView] = useState<string>('all');
  const [pinActive, setPinActive] = useState<boolean>(true);
  const [search, setSearch] = useState('');
  const [subTagsInclude, setSubTagsInclude] = useState<string[]>([]);
  const [subTagsExclude, setSubTagsExclude] = useState<string[]>([]);
  const [timeFilter, setTimeFilter] = useState<string>('all');
  const [timeBasis, setTimeBasis] = useState<'pool' | 'any'>(() => (localStorage.getItem('flowPool_timeBasis') === 'any' ? 'any' : 'pool'));
  const [pointsFilter, setPointsFilter] = useState<string>('all');
  const [outputFilter, setOutputFilter] = useState<string>('all');
  const [abnormalFilter, setAbnormalFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<string>('default');
  const [rowFilter, setRowFilter] = useState<string>('all');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [rowPage, setRowPage] = useState<number>(1);
  const [rowPageSize, setRowPageSize] = useState<number>(() => Number(localStorage.getItem('flowPool_rowPageSize')) || 50);
  const [accountPage, setAccountPage] = useState<number>(1);
  const [accountPageSize, setAccountPageSize] = useState<number>(() => Number(localStorage.getItem('flowPool_accountPageSize')) || 100);
  const [busy, setBusy] = useState(false);
  const [pastePreview, setPastePreview] = useState<{ rows: ReturnType<typeof parseToolkitGrid>['rows']; format: string } | null>(null);
  const settingsTimer = useRef<any>(null);
  const pendingPatch = useRef<Partial<FlowPoolSettings>>({});
  const [localSettings, setLocalSettings] = useState<FlowPoolSettings | null>(null);

  const refresh = useCallback(async () => {
    const s = await IPC.send('flowPoolGetState');
    setState(s);
    setLocalSettings((prev) => prev || s.settings);
  }, []);

  const loadAccounts = useCallback(async () => {
    try {
      const list: any[] = await (window as any).db.Account.getAllAccounts();
      const ids = list.map((a) => a.id);
      const meta = ids.length ? await IPC.send('getAccountMeta', ids) : {};
      const items: AccountItem[] = list.map((a) => {
        const m = meta?.[a.id];
        const groupOpenTimes = m?.lastOpenTimeByGroup ? Object.values(m.lastOpenTimeByGroup as Record<string, number>) : [];
        const lastOpenedAt = Math.max(Number(a.lastOpenedTimestamp) || 0, ...groupOpenTimes.map((v) => Number(v) || 0));
        const rawTags = [...stripOrdTags(m?.tags || []), ...((m?.badges || []).filter(Boolean))];
        return {
          id: a.id,
          email: a.email,
          tags: Array.from(new Set(rawTags)),
          order: getOrderFromMeta(m),
          lastOpenedAt: lastOpenedAt > 0 ? lastOpenedAt : undefined,
          note: m?.note ? String(m.note).replace(/<[^>]*>/g, '').trim() : undefined,
        };
      });
      items.sort((a, b) => {
        const oa = a.order ?? Number.MAX_SAFE_INTEGER;
        const ob = b.order ?? Number.MAX_SAFE_INTEGER;
        return oa !== ob ? oa - ob : a.id - b.id;
      });
      setAccounts(items);
    } catch (e) {
      console.error(e);
    }
  }, []);

  useEffect(() => {
    refresh();
    loadAccounts();
    const off1 = IPC.on('flowPoolStateChange', (s) => {
      setState(s);
      if (s?.settings?.materialDir) {
        setLocalSettings((prev) => (prev ? { ...prev, materialDir: s.settings.materialDir } : prev));
      }
    });
    const off2 = IPC.on('accountDataChange', () => loadAccounts());
    const off3 = IPC.on('accountMetaChange', () => loadAccounts());
    const onWinFocus = () => {
      IPC.send('flowPoolRefreshImages').catch(() => { });
    };
    window.addEventListener('focus', onWinFocus);
    return () => {
      off1();
      off2();
      off3();
      window.removeEventListener('focus', onWinFocus);
    };
  }, [refresh, loadAccounts]);

  useAlarmSound(!!state?.alert);
  // 一轮运行结束（全部完成 / 账号用完 / 全部失败）时播放提示音
  const prevRunningRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!state) return;
    const was = prevRunningRef.current;
    prevRunningRef.current = state.running;
    if (was && !state.running) {
      const rows = state.rows || [];
      const done = rows.filter((r) => r.status === 'done').length;
      const failed = rows.filter((r) => r.status === 'failed').length;
      const left = rows.filter((r) => r.status === 'pending' && r.imagePath).length;
      if (!done && failed) playChime('fail');
      else if (left) playChime('partial');
      else playChime('done');
    }
  }, [state?.running]);

  const settings = localSettings || state?.settings;

  const patchSettings = (patch: Partial<FlowPoolSettings>) => {
    setLocalSettings((prev) => ({ ...(prev || state!.settings), ...patch }));
    if (settingsTimer.current) clearTimeout(settingsTimer.current);
    pendingPatch.current = { ...pendingPatch.current, ...patch };
    settingsTimer.current = setTimeout(() => {
      const merged = pendingPatch.current;
      pendingPatch.current = {};
      settingsTimer.current = null;
      IPC.send('flowPoolUpdateSettings', merged).catch(() => { });
    }, 400);
  };

  const flushSettings = async () => {
    if (settingsTimer.current) {
      clearTimeout(settingsTimer.current);
      settingsTimer.current = null;
      const merged = pendingPatch.current;
      pendingPatch.current = {};
      await IPC.send('flowPoolUpdateSettings', merged);
    }
  };

  const run = async (fn: () => Promise<any>, okMsg?: string | ((r: any) => string)) => {
    setBusy(true);
    try {
      await flushSettings();
      const r = await fn();
      const msg = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      if (msg) message.success(msg);
      return r;
    } catch {
      return null;
    } finally {
      setBusy(false);
      refresh();
    }
  };

  // ───────── 粘贴
  const handleClipboard = async (html: string, text: string) => {
    const grid = clipboardToGrid(html, text);
    const parsed = parseToolkitGrid(grid);
    if (!parsed.rows.length) {
      message.warning('剪贴板里没有识别到表格数据，请在 AI 创作工具包的「图＋词交付表格」里复制后再粘贴');
      return;
    }
    setPastePreview(parsed);
  };

  const pasteFromClipboard = async () => {
    const { html, text } = await IPC.send('flowPoolReadClipboard');
    handleClipboard(html, text);
  };

  const onPasteEvent = (e: React.ClipboardEvent) => {
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    if (html || text) {
      e.preventDefault();
      handleClipboard(html, text);
    }
  };

  const confirmPaste = async (mode: 'replace' | 'append') => {
    if (!pastePreview) return;
    const rows = pastePreview.rows;
    setPastePreview(null);
    await run(() => IPC.send('flowPoolSetRows', rows, mode), (r) => `已导入 ${r.added} 行（共 ${r.total} 行）`);
  };

  // ───────── 统计
  const rows = state?.rows || [];
  const stats = useMemo(() => {
    const c = { total: rows.length, pending: 0, running: 0, done: 0, failed: 0, missing: 0 };
    for (const r of rows) {
      if (r.status === 'done' || r.status === 'generated') c.done++;
      else if (r.status === 'failed') c.failed++;
      else if (r.status === 'running' || r.status === 'assigned') c.running++;
      else c.pending++;
      if (!r.imagePath && r.status === 'pending') c.missing++;
    }
    return c;
  }, [rows]);

  const filteredRows = useMemo(() => {
    switch (rowFilter) {
      case 'pending': return rows.filter((r) => r.status === 'pending');
      case 'running': return rows.filter((r) => r.status === 'running' || r.status === 'assigned');
      case 'done': return rows.filter((r) => r.status === 'done' || r.status === 'generated');
      case 'failed': return rows.filter((r) => r.status === 'failed');
      case 'missing': return rows.filter((r) => !r.imagePath && r.status === 'pending');
      default: return rows;
    }
  }, [rows, rowFilter]);

  // ───────── 账号
  const tagCounts = useMemo(() => {
    const map = new Map<string, number>();
    let untagged = 0;
    for (const a of accounts) {
      if (!a.tags.length) untagged++;
      for (const t of a.tags) map.set(t, (map.get(t) || 0) + 1);
    }
    return { map, untagged };
  }, [accounts]);

  const allTags = useMemo(() => Array.from(tagCounts.map.keys()).sort(), [tagCounts]);
  const excludedGroups = settings?.excludedGroups || [];
  const selectedIds = settings?.accountIds || [];
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const slotOf = (id: number) => state?.slots.find((s) => s.accountId === id);

  const accountBatches: FlowAccountBatchPreset[] = useMemo(() => {
    if (Array.isArray(settings?.accountBatches) && settings!.accountBatches.length > 0) {
      return settings!.accountBatches;
    }
    return [
      { id: 'batch_1', name: '第一批账号', groups: settings?.enabledGroups || [], accountIds: selectedIds },
      { id: 'batch_2', name: '第二批账号', groups: [], accountIds: [] },
    ];
  }, [settings?.accountBatches, settings?.enabledGroups, selectedIds]);

  const activeBatchId = useMemo(() => {
    if (settings?.activeBatchId && accountBatches.some((b) => b.id === settings.activeBatchId)) {
      return settings.activeBatchId;
    }
    return accountBatches[0]?.id || 'batch_1';
  }, [settings?.activeBatchId, accountBatches]);

  const activeBatchIndex = useMemo(
    () => Math.max(0, accountBatches.findIndex((b) => b.id === activeBatchId)),
    [accountBatches, activeBatchId],
  );
  const activeBatch = accountBatches[activeBatchIndex] || accountBatches[0];
  const enabledGroups = activeBatch?.groups || settings?.enabledGroups || [];

  const todayStr = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, [state]);

  const getAccountLastTime = useCallback((a: AccountItem) => {
    const rec = state?.accountRecords?.[a.id];
    const poolTs = rec?.lastUsedAt || rec?.lastRunAt || 0;
    return timeBasis === 'any' ? Math.max(poolTs, a.lastOpenedAt || 0) : poolTs;
  }, [state?.accountRecords, timeBasis]);

  const getAccountPoints = useCallback((a: AccountItem): number | null | undefined => {
    const slot = state?.slots.find((s) => s.accountId === a.id);
    const st = state?.accountStates?.[a.id];
    return slot ? slot.points : (st?.points ?? state?.accountRecords?.[a.id]?.lastPoints);
  }, [state?.slots, state?.accountStates, state?.accountRecords]);

  const getAccountTodayCount = useCallback((a: AccountItem): number => {
    const rec = state?.accountRecords?.[a.id];
    return rec?.dayKey === todayStr ? (rec?.dayGenerated || 0) : 0;
  }, [state?.accountRecords, todayStr]);

  const getAccountTotalCount = useCallback((a: AccountItem): number => {
    return state?.accountRecords?.[a.id]?.totalGenerated ?? 0;
  }, [state?.accountRecords]);

  // 判断该账号上次使用后，是否已经跨过了它的「每日更新点数时间」（24h制 HH:mm），并综合两个时间计算实时冷却状态
  const getResetStatus = useCallback((a: AccountItem): {
    resetTime: string;
    refreshedSinceUse: boolean;
    latestResetTs: number;
    inCooldown: boolean;
    cooldownMessage: string;
  } => {
    const rec = state?.accountRecords?.[a.id];
    const rt = rec?.pointsResetTime || '';
    const m = rt.match(/^(\d{2}):(\d{2})$/);
    const now = new Date();
    const nowTs = now.getTime();
    const baseExhaustTs = rec?.exhaustedAt || 0;
    const poolTs = Math.max(baseExhaustTs, rec?.lastUsedAt || 0) || rec?.lastRunAt || 0;
    const cost = Math.max(10, settings?.costPerTask || 12);
    const pts = getAccountPoints(a);

    // 0) 如果今天被标记了异常（且尚未清除或缓解），当天不再继续使用，次日自动恢复复测
    const isAbnormalToday =
      (rec?.abnormalCount || 0) > 0 &&
      !rec?.abnormalRelieved &&
      (rec?.lastAbnormalDay === todayStr || (rec?.lastAbnormalAt != null && new Date(rec.lastAbnormalAt).toDateString() === now.toDateString()));
    if (isAbnormalToday) {
      return {
        resetTime: rt,
        refreshedSinceUse: false,
        latestResetTs: 0,
        inCooldown: true,
        cooldownMessage: '🚨 今日触发异常限制，当天暂停使用（次日自动复测）',
      };
    }

    // 1) 主要根据「每日更新点数时间 (pointsResetTime)」计算
    if (m) {
      const h = parseInt(m[1], 10);
      const min = parseInt(m[2], 10);
      const todayReset = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0, 0).getTime();
      const latestResetTs = nowTs >= todayReset ? todayReset : todayReset - 24 * 3600 * 1000;
      const nextResetTs = nowTs >= todayReset ? todayReset + 24 * 3600 * 1000 : todayReset;
      const refreshedSinceUse = poolTs > 0 && poolTs < latestResetTs;
      if (refreshedSinceUse) {
        return { resetTime: rt, refreshedSinceUse: true, latestResetTs, inCooldown: false, cooldownMessage: `已于 ${rt} 刷新积分` };
      }
      const isKnownExhausted = baseExhaustTs > 0 || (pts != null && pts < cost);
      if (isKnownExhausted && nextResetTs > nowTs) {
        const leftMs = nextResetTs - nowTs;
        const leftH = Math.floor(leftMs / 3600000);
        const leftM = Math.max(1, Math.ceil((leftMs % 3600000) / 60000));
        const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后` : `约 ${leftM} 分钟后`;
        return {
          resetTime: rt,
          refreshedSinceUse: false,
          latestResetTs,
          inCooldown: true,
          cooldownMessage: `积分已用完，${rt} 刷新（${timeDesc}）`,
        };
      }
      return { resetTime: rt, refreshedSinceUse: false, latestResetTs, inCooldown: false, cooldownMessage: '' };
    }

    // 2) 次要根据「最近使用时间 (lastUsedAt) / 耗尽时间 (exhaustedAt) + 冷却时长」兜底计算
    const cooldownMs = Math.max(0, settings?.exhaustedCooldownHours ?? 24) * 3600 * 1000;
    const isKnownExhausted = baseExhaustTs > 0 || (pts != null && pts < cost);
    if (isKnownExhausted && cooldownMs > 0) {
      const startTs = (rec?.lastUsedAt && (!baseExhaustTs || rec.lastUsedAt <= baseExhaustTs))
        ? rec.lastUsedAt
        : (baseExhaustTs || poolTs);
      if (startTs > 0 && nowTs - startTs < cooldownMs) {
        const leftMs = cooldownMs - (nowTs - startTs);
        const leftH = Math.floor(leftMs / 3600000);
        const leftM = Math.max(1, Math.ceil((leftMs % 3600000) / 60000));
        const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后再用` : `约 ${leftM} 分钟后再用`;
        return {
          resetTime: '',
          refreshedSinceUse: false,
          latestResetTs: 0,
          inCooldown: true,
          cooldownMessage: `积分已用完，${timeDesc}`,
        };
      }
    }
    return { resetTime: '', refreshedSinceUse: false, latestResetTs: 0, inCooldown: false, cooldownMessage: '' };
  }, [state?.accountRecords, settings?.costPerTask, settings?.exhaustedCooldownHours, getAccountPoints, todayStr]);

  const isUsedToday = useCallback((id: number) => {
    const rec = state?.accountRecords?.[id];
    const ts = rec?.lastUsedAt || rec?.lastRunAt;
    if (!ts) return false;
    return new Date(ts).toDateString() === new Date().toDateString() || rec?.dayKey === todayStr;
  }, [state?.accountRecords, todayStr]);

  // 1) 按「账号批次预设（后面批次重复分组的账号，以第一批/前序批次为准自动去重）」和「排除分组」计算每个批次的账号池
  const batchBuckets = useMemo(() => {
    const baseAccounts = accounts.filter((a) => {
      if (excludedGroups.length) {
        if (excludedGroups.includes(UNTAGGED_KEY) && a.tags.length === 0) return false;
        if (a.tags.some((t) => excludedGroups.includes(t))) return false;
      }
      return true;
    });

    const claimedByEarlier = new Set<number>();
    const claimedByBatchName = new Map<number, string>();
    const anyBatchHasGroups = accountBatches.some((x) => Array.isArray(x.groups) && x.groups.length > 0);

    const buckets = accountBatches.map((b, idx) => {
      const gList = Array.isArray(b.groups) ? b.groups : [];
      let raw: AccountItem[];
      if (gList.length === 0) {
        raw = idx === 0 && !anyBatchHasGroups ? baseAccounts : [];
      } else {
        raw = baseAccounts.filter((a) => {
          const matchUntagged = gList.includes(UNTAGGED_KEY) && a.tags.length === 0;
          const matchTag = a.tags.some((t) => gList.includes(t));
          return matchUntagged || matchTag;
        });
      }
      const earlierClaimedIds = new Set(claimedByEarlier);
      const deduped = raw.filter((a) => !earlierClaimedIds.has(a.id));
      const duplicateCount = raw.length - deduped.length;
      for (const a of deduped) {
        claimedByEarlier.add(a.id);
        if (!claimedByBatchName.has(a.id)) claimedByBatchName.set(a.id, b.name);
      }
      return {
        batch: b,
        idx,
        rawAccounts: raw,
        dedupedAccounts: deduped,
        duplicateCount,
        earlierClaimedIds,
      };
    });

    return { baseAccounts, buckets, claimedByBatchName };
  }, [accounts, excludedGroups, accountBatches]);

  const activeBucket = batchBuckets.buckets[activeBatchIndex] || batchBuckets.buckets[0];
  const groupFilteredAccounts = useMemo(() => activeBucket?.dedupedAccounts || [], [activeBucket]);

  // 为当前批次的「参与分组」下拉框计算每个分组的总数与去重后可用数（后面批次以第一批为准）
  const groupSelectOptions = useMemo(() => {
    const earlierIds = activeBucket?.earlierClaimedIds || new Set<number>();
    const earlierBatches = accountBatches.slice(0, activeBatchIndex);
    const opts = allTags.map((t) => {
      const matching = batchBuckets.baseAccounts.filter((a) => a.tags.includes(t));
      const totalCnt = matching.length;
      if (activeBatchIndex === 0) {
        return { value: t, label: `${t} (${totalCnt})` };
      }
      const availCnt = matching.filter((a) => !earlierIds.has(a.id)).length;
      const usedIn = earlierBatches.filter((eb) => (eb.groups || []).includes(t)).map((eb) => eb.name.replace(/账号$/, ''));
      if (usedIn.length > 0) {
        return { value: t, label: `${t} (可用${availCnt}/${totalCnt} · 已在${usedIn.join('/')})` };
      }
      if (availCnt < totalCnt) {
        return { value: t, label: `${t} (去重后${availCnt} / 共${totalCnt})` };
      }
      return { value: t, label: `${t} (${totalCnt})` };
    });
    if (tagCounts.untagged > 0) {
      const untaggedList = batchBuckets.baseAccounts.filter((a) => a.tags.length === 0);
      const totalU = untaggedList.length;
      const availU = activeBatchIndex === 0 ? totalU : untaggedList.filter((a) => !earlierIds.has(a.id)).length;
      opts.push({
        value: UNTAGGED_KEY,
        label: activeBatchIndex > 0 && availU < totalU ? `无分组标签 (去重后${availU}/共${totalU})` : `无分组标签 (${totalU})`,
      });
    }
    return opts;
  }, [allTags, tagCounts.untagged, batchBuckets.baseAccounts, activeBucket, accountBatches, activeBatchIndex]);

  // 统计当前参与账号池（groupFilteredAccounts）内部的「子标签」分布
  const poolSubTags = useMemo(() => {
    const hideSet = enabledGroups.length === 1 ? new Set(enabledGroups) : new Set<string>();
    const map = new Map<string, number>();
    let noSubTag = 0;
    for (const a of groupFilteredAccounts) {
      const sub = a.tags.filter((t) => !hideSet.has(t));
      if (!sub.length) noSubTag++;
      for (const t of sub) map.set(t, (map.get(t) || 0) + 1);
    }
    const entries = Array.from(map.entries()).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'zh'));
    return { entries, noSubTag, hideSet };
  }, [groupFilteredAccounts, enabledGroups]);

  // 统计时间 / 积分 / 产出 / 异常各筛选项在当前参与池中的实时数量
  const filterCounts = useMemo(() => {
    const now = Date.now();
    const H = 3600 * 1000;
    const maxV = settings?.maxPerAccount || 4;
    const cost = Math.max(10, settings?.costPerTask || 12);
    const c = {
      out_6h: 0, out_12h: 0, out_24h: 0, out_48h: 0, never: 0,
      in_6h: 0, in_12h: 0, in_24h: 0,
      gt_50: 0, ge_50: 0, ge_20: 0, gt_0: 0, reset_ready: 0, unknown: 0, exhausted: 0,
      usable_now: 0, today_0: 0, today_partial: 0, today_full: 0, total_0: 0, total_gt_0: 0,
      abn_0: 0, abn_today: 0, abn_relieved: 0, abn_1: 0, abn_2: 0, abn_3: 0,
    };
    for (const a of groupFilteredAccounts) {
      const ts = getAccountLastTime(a);
      const age = ts > 0 ? now - ts : Infinity;
      if (!ts) c.never++;
      if (age >= 6 * H) c.out_6h++;
      if (age >= 12 * H) c.out_12h++;
      if (age >= 24 * H) c.out_24h++;
      if (age >= 48 * H) c.out_48h++;
      if (ts > 0 && age < 6 * H) c.in_6h++;
      if (ts > 0 && age < 12 * H) c.in_12h++;
      if (ts > 0 && age < 24 * H) c.in_24h++;

      const pts = getAccountPoints(a);
      const st = state?.accountStates?.[a.id];
      const rec = state?.accountRecords?.[a.id];
      const { refreshedSinceUse, inCooldown } = getResetStatus(a);
      const isExh = !refreshedSinceUse && (inCooldown || st?.state === 'exhausted' || (pts != null && pts < 10));
      if (refreshedSinceUse) c.reset_ready++;
      if (pts == null && !isExh) c.unknown++;
      if (pts != null && pts > 50) c.gt_50++;
      if (pts != null && pts >= 50) c.ge_50++;
      if (pts != null && pts >= 20) c.ge_20++;
      if (pts != null && pts > 0) c.gt_0++;
      if (isExh || (!refreshedSinceUse && pts != null && pts <= 0)) c.exhausted++;

      const td = getAccountTodayCount(a);
      const tot = getAccountTotalCount(a);
      const canUseNow = refreshedSinceUse || (!inCooldown && (pts != null ? pts >= cost : (!isExh && td < maxV)));
      if (canUseNow) c.usable_now++;
      if (td === 0) c.today_0++;
      else if (td < maxV) c.today_partial++;
      if (td >= maxV) c.today_full++;
      if (tot === 0) c.total_0++;
      else c.total_gt_0++;

      const abn = rec?.abnormalCount || 0;
      const relieved = !!rec?.abnormalRelieved;
      const isAbnToday = abn > 0 && !relieved && (rec?.lastAbnormalDay === todayStr || (rec?.lastAbnormalAt != null && new Date(rec.lastAbnormalAt).toDateString() === new Date(now).toDateString()));
      if (abn === 0 || relieved) c.abn_0++;
      if (abn > 0 && relieved) c.abn_relieved++;
      if (isAbnToday) c.abn_today++;
      if (abn >= 1 && !relieved) c.abn_1++;
      if (abn >= 2 && !relieved) c.abn_2++;
      if (abn >= 3 && !relieved) c.abn_3++;
    }
    return c;
  }, [groupFilteredAccounts, getAccountLastTime, getAccountPoints, getAccountTodayCount, getAccountTotalCount, getResetStatus, state?.accountStates, state?.accountRecords, settings?.maxPerAccount, settings?.costPerTask, todayStr]);

  const getAccountViewFlags = useCallback((a: AccountItem) => {
    const isSelected = selectedIdSet.has(a.id);
    const slot = state?.slots.find((s) => s.accountId === a.id);
    const st = state?.accountStates?.[a.id];
    const rec = state?.accountRecords?.[a.id];
    const pts = getAccountPoints(a);
    const cost = Math.max(10, settings?.costPerTask || 12);
    const abn = rec?.abnormalRelieved ? 0 : (rec?.abnormalCount || 0);
    const { refreshedSinceUse, inCooldown } = getResetStatus(a);

    const isRunningNow = !!slot || st?.state === 'active';
    const isExhaustedNow = !refreshedSinceUse && (
      st?.state === 'exhausted' ||
      (pts != null && pts < cost) ||
      (inCooldown && abn === 0)
    );
    const isProblemNow = abn > 0 || st?.state === 'error' || (slot?.failCount || 0) > 0 || (st?.failCount || 0) > 0;
    const isWaitingNow = !isRunningNow && !isExhaustedNow && !isProblemNow && (!st || st.state === 'queued');

    return {
      isSelected,
      isRunningNow: (isSelected || !!slot) && isRunningNow,
      isWaitingNow: isSelected && isWaitingNow,
      isExhaustedNow: isSelected && isExhaustedNow,
      isProblemNow: isSelected && isProblemNow,
    };
  }, [selectedIdSet, state?.slots, state?.accountStates, state?.accountRecords, getAccountPoints, settings?.costPerTask, getResetStatus]);

  const accountStats = useMemo(() => {
    let selected = 0, waiting = 0, active = 0, exhausted = 0, problem = 0;
    for (const a of groupFilteredAccounts) {
      const f = getAccountViewFlags(a);
      if (f.isSelected) selected++;
      if (f.isWaitingNow) waiting++;
      if (f.isRunningNow) active++;
      if (f.isExhaustedNow) exhausted++;
      if (f.isProblemNow) problem++;
    }
    return { total: groupFilteredAccounts.length, selected, waiting, active, exhausted, problem };
  }, [groupFilteredAccounts, getAccountViewFlags]);

  // 2) 再按子标签、时间、积分、产出、异常次数、顶部快捷视图 + 搜索词过滤，并支持快捷排序 & 运行中账号置顶
  const shownAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const now = Date.now();
    const H = 3600 * 1000;
    const maxV = settings?.maxPerAccount || 4;

    const list = groupFilteredAccounts.filter((a) => {
      if (q && !a.email.toLowerCase().includes(q) && !a.tags.some((t) => t.toLowerCase().includes(q)) && !(a.note && a.note.toLowerCase().includes(q))) return false;

      // 子标签过滤
      const sub = a.tags.filter((t) => !poolSubTags.hideSet.has(t));
      if (subTagsExclude.length) {
        if (subTagsExclude.includes(NO_SUBTAG_KEY) && sub.length === 0) return false;
        if (a.tags.some((t) => subTagsExclude.includes(t))) return false;
      }
      if (subTagsInclude.length) {
        const hitNoSub = subTagsInclude.includes(NO_SUBTAG_KEY) && sub.length === 0;
        const hitTag = a.tags.some((t) => subTagsInclude.includes(t));
        if (!hitNoSub && !hitTag) return false;
      }

      // 最近使用时间过滤
      if (timeFilter !== 'all') {
        const ts = getAccountLastTime(a);
        const age = ts > 0 ? now - ts : Infinity;
        switch (timeFilter) {
          case 'never': if (ts > 0) return false; break;
          case 'out_6h': if (age < 6 * H) return false; break;
          case 'out_12h': if (age < 12 * H) return false; break;
          case 'out_24h': if (age < 24 * H) return false; break;
          case 'out_48h': if (age < 48 * H) return false; break;
          case 'in_6h': if (!ts || age >= 6 * H) return false; break;
          case 'in_12h': if (!ts || age >= 12 * H) return false; break;
          case 'in_24h': if (!ts || age >= 24 * H) return false; break;
        }
      }

      // 剩余积分过滤
      if (pointsFilter !== 'all') {
        const pts = getAccountPoints(a);
        const st = state?.accountStates?.[a.id];
        const { refreshedSinceUse, inCooldown } = getResetStatus(a);
        const isExh = !refreshedSinceUse && (inCooldown || st?.state === 'exhausted' || (pts != null && pts < 10));
        switch (pointsFilter) {
          case 'reset_ready': if (!refreshedSinceUse) return false; break;
          case 'gt_50': if (pts == null || pts <= 50) return false; break;
          case 'ge_50': if (pts == null || pts < 50) return false; break;
          case 'ge_20': if (pts == null || pts < 20) return false; break;
          case 'gt_0': if (pts == null || pts <= 0) return false; break;
          case 'unknown': if (pts != null || isExh) return false; break;
          case 'exhausted': if (!isExh && (pts == null || pts > 0)) return false; break;
        }
      }

      // 今日/历史产出过滤
      if (outputFilter !== 'all') {
        const td = getAccountTodayCount(a);
        const tot = getAccountTotalCount(a);
        const pts = getAccountPoints(a);
        const st = state?.accountStates?.[a.id];
        const { refreshedSinceUse, inCooldown } = getResetStatus(a);
        const cost = Math.max(10, settings?.costPerTask || 12);
        const isExh = !refreshedSinceUse && (inCooldown || st?.state === 'exhausted' || (pts != null && pts < 10));
        const canUseNow = refreshedSinceUse || (!inCooldown && (pts != null ? pts >= cost : (!isExh && td < maxV)));
        switch (outputFilter) {
          case 'usable_now': if (!canUseNow) return false; break;
          case 'today_0': if (td !== 0) return false; break;
          case 'today_partial': if (td <= 0 || td >= maxV) return false; break;
          case 'today_full': if (td < maxV) return false; break;
          case 'total_0': if (tot !== 0) return false; break;
          case 'total_gt_0': if (tot <= 0) return false; break;
        }
      }

      // 异常拦截次数过滤
      if (abnormalFilter !== 'all') {
        const rec = state?.accountRecords?.[a.id];
        const abn = rec?.abnormalCount || 0;
        const relieved = !!rec?.abnormalRelieved;
        const isAbnToday = abn > 0 && !relieved && (rec?.lastAbnormalDay === todayStr || (rec?.lastAbnormalAt != null && new Date(rec.lastAbnormalAt).toDateString() === new Date(now).toDateString()));
        switch (abnormalFilter) {
          case 'abn_0': if (abn > 0 && !relieved) return false; break;
          case 'abn_today': if (!isAbnToday) return false; break;
          case 'abn_relieved': if (!(abn > 0 && relieved)) return false; break;
          case 'abn_1': if (abn < 1 || relieved) return false; break;
          case 'abn_2': if (abn < 2 || relieved) return false; break;
          case 'abn_3': if (abn < 3 || relieved) return false; break;
        }
      }

      const vf = getAccountViewFlags(a);
      switch (accountView) {
        case 'selected': return vf.isSelected;
        case 'waiting': return vf.isWaitingNow;
        case 'active': return vf.isRunningNow;
        case 'exhausted': return vf.isExhaustedNow;
        case 'problem': return vf.isProblemNow;
        default: return true;
      }
    });

    const activeSet = new Set((state?.slots || []).map((s) => s.accountId));
    if (sortBy !== 'default' || (pinActive && activeSet.size > 0)) {
      return [...list].sort((a, b) => {
        if (pinActive && activeSet.size > 0) {
          const pa = activeSet.has(a.id) ? 1 : 0;
          const pb = activeSet.has(b.id) ? 1 : 0;
          if (pa !== pb) return pb - pa;
        }
        switch (sortBy) {
          case 'oldest_used': return getAccountLastTime(a) - getAccountLastTime(b);
          case 'newest_used': return getAccountLastTime(b) - getAccountLastTime(a);
          case 'points_desc': return (getAccountPoints(b) ?? -1) - (getAccountPoints(a) ?? -1);
          case 'points_asc': return (getAccountPoints(a) ?? 999999) - (getAccountPoints(b) ?? 999999);
          case 'today_asc': return getAccountTodayCount(a) - getAccountTodayCount(b) || getAccountLastTime(a) - getAccountLastTime(b);
          case 'total_desc': return getAccountTotalCount(b) - getAccountTotalCount(a);
          case 'abnormal_desc': return (state?.accountRecords?.[b.id]?.abnormalCount || 0) - (state?.accountRecords?.[a.id]?.abnormalCount || 0);
          case 'reset_time_asc': {
            const ra = state?.accountRecords?.[a.id]?.pointsResetTime || '99:99';
            const rb = state?.accountRecords?.[b.id]?.pointsResetTime || '99:99';
            return ra.localeCompare(rb);
          }
          default: return 0;
        }
      });
    }
    return list;
  }, [groupFilteredAccounts, search, poolSubTags.hideSet, subTagsInclude, subTagsExclude, timeFilter, pointsFilter, outputFilter, abnormalFilter, accountView, selectedIdSet, state?.slots, state?.accountStates, state?.accountRecords, settings?.maxPerAccount, isUsedToday, pinActive, sortBy, getAccountLastTime, getAccountPoints, getAccountTodayCount, getAccountTotalCount, getResetStatus, getAccountViewFlags]);

  const hasExtraFilter = subTagsInclude.length > 0 || subTagsExclude.length > 0 || timeFilter !== 'all' || pointsFilter !== 'all' || outputFilter !== 'all' || abnormalFilter !== 'all' || sortBy !== 'default' || accountView !== 'all' || !!search.trim();
  const resetExtraFilters = () => {
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    setTimeFilter('all');
    setPointsFilter('all');
    setOutputFilter('all');
    setAbnormalFilter('all');
    setSortBy('default');
    setAccountView('all');
    setSearch('');
    setAccountPage(1);
  };
  const toggleSubTagInclude = (tag: string) => {
    setAccountPage(1);
    setSubTagsInclude((prev) => (prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag]));
  };

  const setAccountSelection = (ids: number[]) => {
    // 保持账号管理里的顺序，并自动剔除已被「排除分组」排除的账号，同时记住在当前批次中
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    const excludedAccountIds = new Set(
      accounts
        .filter((a) => excludedGroups.length && ((excludedGroups.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => excludedGroups.includes(t))))
        .map((a) => a.id),
    );
    const activeSlotIds = new Set((state?.slots || []).map((s) => s.accountId));
    const cleaned = Array.from(new Set([...ids, ...activeSlotIds]))
      .filter((id) => !excludedAccountIds.has(id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nextBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: cleaned } : b));
    patchSettings({ accountIds: cleaned, accountBatches: nextBatches, activeBatchId });
  };

  // 计算某个批次列表下的各批次去重后账号集合
  const computeBatchesDeduped = (batches: FlowAccountBatchPreset[], nextExcluded: string[]) => {
    const base = accounts.filter((a) => {
      if (nextExcluded.length) {
        if (nextExcluded.includes(UNTAGGED_KEY) && a.tags.length === 0) return false;
        if (a.tags.some((t) => nextExcluded.includes(t))) return false;
      }
      return true;
    });
    const anyHasGroups = batches.some((x) => Array.isArray(x.groups) && x.groups.length > 0);
    const seen = new Set<number>();
    return batches.map((b, idx) => {
      const gList = Array.isArray(b.groups) ? b.groups : [];
      const raw = gList.length === 0
        ? (idx === 0 && !anyHasGroups ? base : [])
        : base.filter((a) => (gList.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => gList.includes(t)));
      const deduped = raw.filter((a) => !seen.has(a.id));
      for (const a of deduped) seen.add(a.id);
      return { batch: b, deduped };
    });
  };

  const updateGroupFilter = (nextEnabled: string[], nextExcluded: string[]) => {
    // 更改当前批次的分组时自动记住，并把以前批次已占用的重复账号自动剔除（以第一批为准）
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    const prevGroups = new Set(enabledGroups);
    const addedGroups = nextEnabled.filter((g) => !prevGroups.has(g));
    const nextBatchesRaw = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, groups: nextEnabled } : b));
    const computed = computeBatchesDeduped(nextBatchesRaw, nextExcluded);
    const curComputed = computed.find((x) => x.batch.id === activeBatchId) || computed[0];
    const allowedSet = new Set((curComputed?.deduped || []).map((a) => a.id));
    const activeSlotIds = new Set((state?.slots || []).map((s) => s.accountId));

    // 如果刚往当前批次新加了分组，自动把新加分组里（去重后）的账号也勾上，省去再手动点全选
    const newlyAddedAccountIds = addedGroups.length
      ? (curComputed?.deduped || [])
          .filter((a) => (addedGroups.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => addedGroups.includes(t)))
          .map((a) => a.id)
      : [];
    const mergedSelected = Array.from(new Set([...selectedIds, ...newlyAddedAccountIds]));
    const nextAccountIds = mergedSelected
      .filter((id) => allowedSet.has(id) || activeSlotIds.has(id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

    const nextBatches = nextBatchesRaw.map((b) => (b.id === activeBatchId ? { ...b, accountIds: nextAccountIds } : b));
    setAccountPage(1);
    patchSettings({
      enabledGroups: nextEnabled,
      excludedGroups: nextExcluded,
      accountIds: nextAccountIds,
      accountBatches: nextBatches,
      activeBatchId,
    });
  };

  const switchAccountBatch = (targetBatchId: string) => {
    if (targetBatchId === activeBatchId) return;
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    // 先把当前批次的勾选保存好
    const savedBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: selectedIds } : b));
    const computed = computeBatchesDeduped(savedBatches, excludedGroups);
    const targetEntry = computed.find((x) => x.batch.id === targetBatchId);
    if (!targetEntry) return;
    const allowedSet = new Set(targetEntry.deduped.map((a) => a.id));
    const activeSlotIds = new Set((state?.slots || []).map((s) => s.accountId));
    const savedTargetIds = (targetEntry.batch.accountIds || []).filter((id) => allowedSet.has(id));
    // 如果目标批次已经有保存过的勾选，恢复它的勾选；如果还没有勾选过但已选了分组，默认全选该批次去重后的账号
    const restoredIds = savedTargetIds.length > 0
      ? savedTargetIds
      : targetEntry.deduped.map((a) => a.id);
    const nextAccountIds = Array.from(new Set([...restoredIds, ...activeSlotIds]))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const finalBatches = savedBatches.map((b) => (b.id === targetBatchId ? { ...b, accountIds: nextAccountIds } : b));
    setAccountPage(1);
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    patchSettings({
      activeBatchId: targetBatchId,
      enabledGroups: targetEntry.batch.groups || [],
      accountIds: nextAccountIds,
      accountBatches: finalBatches,
    });
  };

  const addAccountBatch = () => {
    const nextIdx = accountBatches.length + 1;
    const newBatch: FlowAccountBatchPreset = {
      id: `batch_${Date.now()}`,
      name: toChineseBatchName(nextIdx),
      groups: [],
      accountIds: [],
    };
    const savedBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: selectedIds } : b));
    const nextBatches = [...savedBatches, newBatch];
    const activeSlotIds = Array.from(new Set((state?.slots || []).map((s) => s.accountId)));
    setAccountPage(1);
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    patchSettings({
      accountBatches: nextBatches,
      activeBatchId: newBatch.id,
      enabledGroups: [],
      accountIds: activeSlotIds,
    });
    message.success(`已新增「${newBatch.name}」，请在下方选择该批次要包含的分组`);
  };

  const removeAccountBatch = (batchId: string) => {
    if (accountBatches.length <= 1) {
      message.warning('至少保留一个账号批次');
      return;
    }
    const remaining = accountBatches
      .filter((b) => b.id !== batchId)
      .map((b, idx) => ({
        ...b,
        name: /^第.+批账号$/.test(b.name) ? toChineseBatchName(idx + 1) : b.name,
      }));
    const nextActiveId = batchId === activeBatchId ? remaining[0].id : activeBatchId;
    const computed = computeBatchesDeduped(remaining, excludedGroups);
    const targetEntry = computed.find((x) => x.batch.id === nextActiveId) || computed[0];
    const allowedSet = new Set(targetEntry.deduped.map((a) => a.id));
    const activeSlotIds = new Set((state?.slots || []).map((s) => s.accountId));
    const restoredIds = (targetEntry.batch.accountIds || []).filter((id) => allowedSet.has(id));
    const nextAccountIds = Array.from(new Set([
      ...(restoredIds.length ? restoredIds : targetEntry.deduped.map((a) => a.id)),
      ...activeSlotIds,
    ]));
    setAccountPage(1);
    patchSettings({
      accountBatches: remaining,
      activeBatchId: nextActiveId,
      enabledGroups: targetEntry.batch.groups || [],
      accountIds: nextAccountIds,
    });
  };

  const [promptView, setPromptView] = useState<{ title: string; text: string } | null>(null);
  if (!state || !settings) return <Card loading />;

  const running = state.running;

  const rowColumns = [
    { title: '#', width: 56, render: (_: any, __: any, i: number) => i + 1 },
    {
      title: <Tooltip title="勾选「删旧」：重新生成成功后，旧视频挪进保存目录里的「_旧视频回收站」文件夹（不会彻底删除）；取消勾选：旧视频保留，新视频命名为「名字 (1).mp4」「(2)」…">操作 ⓘ</Tooltip>,
      width: 245,
      render: (_: any, r: FlowRow) => {
        const busyRow = r.status === 'assigned' || r.status === 'running';
        return (
          <div>
          <Space size={4} wrap={false}>
            <Button size="small" disabled={busyRow}
              onClick={() => run(() => IPC.send('flowPoolResetRows', [r.id], false), () => '已标记重新生成')}>🔁 重新生成</Button>
            <Tooltip title={r.flippedPath ? '当前已水平翻转，点击恢复原图（失败行会同时重新排队）' : '手动将此图水平翻转（上传被拒时可点此翻转重跑）'}>
              <Button size="small" disabled={busyRow || !r.imagePath} type={r.flippedPath ? 'default' : (r.status === 'failed' ? 'primary' : 'default')} ghost={r.status === 'failed' && !r.flippedPath}
                onClick={() => run(() => IPC.send('flowPoolFlipRows', [r.id], !r.flippedPath, r.status === 'failed'), () => r.flippedPath ? '已恢复原图' : (r.status === 'failed' ? '已水平翻转并加入待生成' : '已水平翻转图片'))}>
                {r.flippedPath ? '恢复原图' : (r.status === 'failed' ? '↔ 翻转重跑' : '↔ 翻转')}
              </Button>
            </Tooltip>
            <Tooltip title={r.replaceOld !== false ? '重新生成后，旧视频挪进「_旧视频回收站」' : '重新生成后保留旧视频，新视频加 (1)(2)… 编号'}>
              <Checkbox checked={r.replaceOld !== false}
                onChange={(e) => IPC.send('flowPoolSetReplaceOld', [r.id], e.target.checked)}>删旧</Checkbox>
            </Tooltip>
          </Space>
          </div>
        );
      },
    },
    {
      title: '状态', dataIndex: 'status', width: 100,
      render: (s: FlowRow['status'], r: FlowRow) => {
        if (s === 'pending' && r.forceRegenerate) return <Tag color="purple">🔁 待重新生成</Tag>;
        if (s === 'done' && r.regenCount) return <Tag color="purple">🔁 已重新生成{r.regenCount > 1 ? ` ×${r.regenCount}` : ''}</Tag>;
        return <Tag color={ROW_STATUS[s].color}>{ROW_STATUS[s].text}</Tag>;
      },
    },
    {
      title: '成片', width: 64, align: 'center' as const,
      render: (_: any, r: FlowRow) => r.outputPath && (r.status === 'done' || r.status === 'generated')
        ? <VideoThumb key={`${r.outputPath}|${r.updatedAt || 0}`} path={r.outputPath} mtime={r.updatedAt} rate={settings.previewRate || 3} size={settings.previewSize || 'large'} sound={settings.previewSound !== false} />
        : null,
    },
    {
      title: '图片名字', dataIndex: 'imageName', width: 290,
      render: (v: string, r: FlowRow) => (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {r.imagePath ? <ImageThumb key={`${r.flippedPath || r.imagePath}|${r.uploadName || ''}|${r.updatedAt || 0}`} path={r.flippedPath || r.imagePath} version={`${r.uploadName || ''}_${r.updatedAt || 0}`} /> : <div style={{ width: 40, height: 64, borderRadius: 4, background: '#fafafa', border: '1px dashed #ddd', flex: 'none' }} />}
        <div style={{ minWidth: 0 }}>
        <Space size={4}>
          {r.imagePath
            ? <Tooltip title={r.imagePath}><Badge status="success" /></Tooltip>
            : <Tooltip title="未找到素材"><Badge status="error" /></Tooltip>}
          <span>{v || <Text type="secondary">（空）</Text>}</span>
          {r.flippedPath ? <Tooltip title="上传被拒后已自动水平翻转"><Tag color="orange">翻转</Tag></Tooltip> : null}
        </Space>
        {r.uploadName ? (
          <div>
            <Tooltip title="上传到 Flow 时用的短名字（在 Flow 网页里看到的就是这个名字）">
              <Text type="secondary" copyable={{ text: r.uploadName }} style={{ fontSize: 12 }}>上传名：{r.uploadName}</Text>
            </Tooltip>
          </div>
        ) : null}
        </div>
        </div>
      ),
    },
    {
      title: '图片组名字（导出文件名）', dataIndex: 'groupName', width: 320,
      render: (v: string, r: FlowRow) => {
        const style: React.CSSProperties = { whiteSpace: 'normal', wordBreak: 'break-all' };
        return r.outputPath
          ? <a style={style} onClick={() => IPC.send('flowPoolOpenPath', r.outputPath!)}>{v}.mp4</a>
          : <span style={style}>{v}.mp4</span>;
      },
    },
    {
      title: '最终描述词（双击看完整）', dataIndex: 'prompt', ellipsis: { showTitle: false },
      render: (v: string, r: FlowRow) => (
        <span style={{ cursor: 'zoom-in', userSelect: 'none' }} onDoubleClick={() => setPromptView({ title: r.groupName, text: v })}>{v}</span>
      ),
    },
    { title: '账号', dataIndex: 'accountEmail', width: 180, ellipsis: true },
    { title: '尝试', dataIndex: 'attempts', width: 56 },
    { title: '信息', dataIndex: 'message', width: 220, ellipsis: { showTitle: false }, render: (v: string) => <Tooltip title={v}><Text type="secondary">{v}</Text></Tooltip> },
  ];

  const accountColumns = [
    {
      title: '邮箱 / 分组（点标签可筛选）', dataIndex: 'email', width: 310, ellipsis: true,
      render: (v: string, a: AccountItem) => {
        const rec = state.accountRecords[a.id];
        const abn = rec?.abnormalCount || 0;
        const relieved = !!rec?.abnormalRelieved;
        const isAbnToday = abn > 0 && !relieved && (rec?.lastAbnormalDay === todayStr || (rec?.lastAbnormalAt != null && new Date(rec.lastAbnormalAt).toDateString() === new Date().toDateString()));
        const lastAbnStr = rec?.lastAbnormalAt ? new Date(rec.lastAbnormalAt).toLocaleString() : '';
        const relievedStr = rec?.abnormalRelievedAt ? new Date(rec.abnormalRelievedAt).toLocaleString() : '';
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', overflow: 'hidden' }}>
            <Tooltip title={a.note ? `${v}\n备注：${a.note}` : v}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{v}</span></Tooltip>
            {abn > 0 ? (
              relieved ? (
                <Tooltip title={`曾触发异常 ${abn} 次，跨日再次运行正常且未再发现异常，已自动标记为「异常暂时缓解」${relievedStr ? `\n缓解时间：${relievedStr}` : ''}\n点击筛选「异常暂时缓解」账号`}>
                  <Tag
                    color="cyan"
                    style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: 600 }}
                    onClick={() => {
                      setAbnormalFilter((prev) => (prev === 'abn_relieved' ? 'all' : 'abn_relieved'));
                      setAccountPage(1);
                    }}
                  >
                    🟢 异常暂时缓解 (曾×{abn})
                  </Tag>
                </Tooltip>
              ) : (
                <Tooltip title={`累计触发安全限制（异常活动）${abn} 次（当天只记 1 次，当天暂停再用，次日自动恢复复测）${lastAbnStr ? `\n最近一次：${lastAbnStr}` : ''}\n点击筛选异常账号`}>
                  <Tag
                    color="error"
                    style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: 600 }}
                    onClick={() => {
                      setAbnormalFilter((prev) => (prev === 'abn_1' ? 'all' : 'abn_1'));
                      setAccountPage(1);
                    }}
                  >
                    {isAbnToday ? `🚨 今日异常 ×${abn}` : `🚨 异常 ×${abn}`}
                  </Tag>
                </Tooltip>
              )
            ) : null}
            {a.tags.filter((t) => !(abn > 0 && (t === '🚨异常账号' || t === '🟢异常暂时缓解'))).map((t) => {
              const active = subTagsInclude.includes(t);
              return (
                <Tooltip key={t} title={active ? `点击取消「${t}」筛选` : `点击只看包含「${t}」的账号`}>
                  <Tag
                    color={active ? 'blue' : (t === '🚨异常账号' ? 'error' : undefined)}
                    style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                    onClick={() => toggleSubTagInclude(t)}
                  >
                    {t}
                  </Tag>
                </Tooltip>
              );
            })}
          </div>
        );
      },
    },
    {
      title: '轮换状态（单行紧凑 · 悬停看完整）', width: 340, ellipsis: true,
      render: (_: any, a: AccountItem) => {
        const slot = slotOf(a.id);
        const st = state.accountStates[a.id];
        const reasons = slot?.failReasons?.length ? slot.failReasons : (st?.failReasons || []);
        const reasonShort = reasons.length ? `⚠️ ${reasons.join('；')}` : '';
        if (slot) {
          const total = slot.assignedTotal || slot.rowIds.length;
          const rem = Math.max(0, total - slot.doneCount - slot.failCount - slot.returnedCount);
          const brief = slot.phase === 'running' && total > 0
            ? `${slot.doneCount}/${total} 完成${rem ? ` · 生成中 ${rem}` : ''}${slot.failCount ? ` · 败 ${slot.failCount}` : ''}`
            : (slot.message || '');
          const fullTip = [PHASE_TEXT[slot.phase], slot.message, reasons.length ? `未完成原因：${reasons.join('；')}` : ''].filter(Boolean).join('\n');
          return (
            <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{fullTip}</div>}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                <Tag style={{ margin: 0, flex: 'none' }} color={slot.pluginConnected ? 'processing' : 'warning'}>{PHASE_TEXT[slot.phase]}</Tag>
                {brief ? <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{brief}</Text> : null}
                {reasonShort ? <Text type="danger" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{reasonShort}</Text> : null}
              </div>
            </Tooltip>
          );
        }
        const { resetTime, refreshedSinceUse, inCooldown, cooldownMessage } = getResetStatus(a);
        if (!st) {
          if (refreshedSinceUse) {
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 已刷新</Tag>
                <Text type="secondary" style={{ fontSize: 12 }}>已过 {resetTime} 更新时间，可继续使用</Text>
              </div>
            );
          }
          if (inCooldown) {
            return (
              <Tooltip title={cooldownMessage}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                  <Tag color="purple" style={{ margin: 0, flex: 'none' }}>冷却中</Tag>
                  <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{cooldownMessage}</Text>
                </div>
              </Tooltip>
            );
          }
          return selectedIdSet.has(a.id) ? <Tag style={{ margin: 0 }}>待运行</Tag> : <Text type="secondary">-</Text>;
        }
        // 若之前记录为 cooldown / exhausted，但当前已经跨过了每日更新时间（或已过冷却期），实时显示为已刷新/待运行
        if ((st.state === 'cooldown' || st.state === 'exhausted') && refreshedSinceUse) {
          return (
            <Tooltip title={`每天 ${resetTime} 更新点数，当前已跨过更新时间，积分已刷新可直接使用`}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                <Tag color="#722ed1" style={{ margin: 0, flex: 'none', fontWeight: 600 }}>🔄 已刷新</Tag>
                <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>已过 {resetTime} 更新时间，可继续使用</Text>
              </div>
            </Tooltip>
          );
        }
        if (st.state === 'cooldown' && !inCooldown) {
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Tag style={{ margin: 0 }}>待运行</Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>冷却已满，可继续使用</Text>
            </div>
          );
        }
        const effectiveMsg = (st.state === 'cooldown' || st.state === 'exhausted') && cooldownMessage ? cooldownMessage : st.message;
        const hasCounts = st.state !== 'cooldown' && ((st.assignedCount || 0) > 0 || (st.doneCount || 0) > 0 || (st.failCount || 0) > 0);
        const ptsText = st.points != null ? `剩 ${st.points} 分` : '';
        const countBrief = hasCounts
          ? [
              st.assignedCount ? `${st.doneCount ?? 0}/${st.assignedCount} 完成` : `完成 ${st.doneCount ?? 0}`,
              st.failCount ? `败 ${st.failCount}` : '',
              st.returnedCount ? `退 ${st.returnedCount}` : '',
              ptsText,
            ].filter(Boolean).join(' · ')
          : [effectiveMsg?.replace(/\s*·\s*已关闭浏览器$/, ''), ptsText].filter(Boolean).join(' · ');
        const fullTip = [ACCOUNT_STATE[st.state].text, effectiveMsg, reasons.length ? `未完成原因：${reasons.join('；')}` : ''].filter(Boolean).join('\n');
        return (
          <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{fullTip}</div>}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
              <Tag style={{ margin: 0, flex: 'none' }} color={ACCOUNT_STATE[st.state].color}>{ACCOUNT_STATE[st.state].text}</Tag>
              {countBrief ? <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{countBrief}</Text> : null}
              {reasonShort ? <Text type={st.state === 'exhausted' ? 'warning' : 'danger'} style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{reasonShort}</Text> : null}
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: '积分', width: 115,
      render: (_: any, a: AccountItem) => {
        const slot = slotOf(a.id);
        const st = state.accountStates[a.id];
        const v = slot ? slot.points : (st?.points ?? state.accountRecords[a.id]?.lastPoints);
        const { resetTime, refreshedSinceUse } = getResetStatus(a);
        if (v == null) return <Text type="secondary">-</Text>;
        if (refreshedSinceUse && v < 50) {
          return (
            <Tooltip title={`上次用完剩余 ${v} 分，但已跨过 ${resetTime} 更新时间，积分已重置刷新！`}>
              <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 已刷新 (原{v})</Tag>
            </Tooltip>
          );
        }
        if (v > 50) {
          return <Tag color="gold" style={{ margin: 0, fontWeight: 700 }}>💎 {v}</Tag>;
        }
        return v;
      },
    },
    {
      title: '每日更新点数时间', width: 155,
      render: (_: any, a: AccountItem) => {
        const { resetTime, refreshedSinceUse } = getResetStatus(a);
        if (!resetTime) {
          return (
            <Tooltip title="下次运行该账号读积分时会自动记录每日重置时间（24h制）">
              <Text type="secondary">-</Text>
            </Tooltip>
          );
        }
        return (
          <Tooltip title={refreshedSinceUse ? `每天 ${resetTime} 更新点数；自上次使用后已跨过更新时间，点数已刷新！` : `每天 ${resetTime}（24小时制）自动更新点数`}>
            {refreshedSinceUse
              ? <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 {resetTime} · 已刷新</Tag>
              : <Tag style={{ margin: 0 }}>{resetTime}</Tag>}
          </Tooltip>
        );
      },
    },
    {
      title: timeBasis === 'any' ? '最近使用(综合)' : '最近使用(轮换池)', width: 175,
      render: (_: any, a: AccountItem) => {
        const rec = state.accountRecords[a.id];
        const poolTs = rec?.lastUsedAt || rec?.lastRunAt || 0;
        const ts = getAccountLastTime(a);
        if (!ts) return <Text type="secondary">从未用过</Text>;
        const d = new Date(ts);
        const isToday = d.toDateString() === new Date().toDateString();
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const todayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const n = rec?.dayKey === todayKey ? (rec?.dayGenerated || 0) : 0;
        const hoursAgo = Math.max(0, (Date.now() - ts) / 3600000);
        const rel = hoursAgo < 1 ? `${Math.max(1, Math.round(hoursAgo * 60))}m前` : hoursAgo < 48 ? `${hoursAgo.toFixed(1)}h前` : `${Math.floor(hoursAgo / 24)}天前`;
        const tipLines = [
          poolTs ? `轮换池上次：${new Date(poolTs).toLocaleString()}` : '轮换池上次：从未跑过',
          a.lastOpenedAt ? `浏览器打开：${new Date(a.lastOpenedAt).toLocaleString()}` : '',
        ].filter(Boolean).join('\n');
        return (
          <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{tipLines}</div>}>
            {isToday
              ? <Tag color="orange" style={{ margin: 0 }}>{rel} · 今天{hm}{n ? ` (${n}条)` : ''}</Tag>
              : <Text type="secondary">{rel} · {d.getMonth() + 1}/{d.getDate()} {hm}</Text>}
          </Tooltip>
        );
      },
    },
    {
      title: '本次/累计生成', width: 140,
      render: (_: any, a: AccountItem) => {
        const slot = slotOf(a.id);
        const st = state.accountStates[a.id];
        const doneThis = slot ? slot.doneCount : (st?.doneCount ?? 0);
        const assignedThis = slot ? slot.assignedTotal : (st?.assignedCount ?? 0);
        const total = state.accountRecords[a.id]?.totalGenerated ?? 0;
        return `本次 ${doneThis}${assignedThis ? `/${assignedThis}` : ''} · 累计 ${total}`;
      },
    },
    {
      title: '上次项目链接（轮换池专用）', width: 240, ellipsis: true,
      render: (_: any, a: AccountItem) => {
        const rec = state.accountRecords[a.id];
        if (!rec?.lastProjectUrl) return <Text type="secondary">首次运行会自动新建</Text>;
        return (
          <Space size={4}>
            <Tooltip title={rec.lastProjectUrl}><Text style={{ maxWidth: 160 }} ellipsis>{rec.lastProjectUrl.replace('https://flow.google.com/project/', '')}</Text></Tooltip>
            <Button size="small" type="link" onClick={() => IPC.send('flowPoolClearAccountProject', a.id)}>清除</Button>
          </Space>
        );
      },
    },
    {
      title: '操作', width: 255,
      render: (_: any, a: AccountItem) => {
        const abn = state.accountRecords[a.id]?.abnormalCount || 0;
        const isActiveOrQueued = !!slotOf(a.id) || state.accountStates[a.id]?.state === 'queued';
        return (
          <Space size={4}>
            {isActiveOrQueued ? (
              <>
                <Tooltip title="标记为【🚨异常账号】+ 从勾选队列剔除（重跑不再用）+ 关闭它的浏览器并换下一个号">
                  <Button
                    size="small"
                    danger
                    type="primary"
                    onClick={() => IPC.send('flowPoolSkipAndMark', { accountId: a.id }, { markAbnormal: true, uncheckFromPool: true })}
                  >
                    🚫异常跳过
                  </Button>
                </Tooltip>
                <Popconfirm title="仅跳过这个账号？（关闭它的浏览器，未完成的任务退回队列，保留勾选）" onConfirm={() => IPC.send('flowPoolSkipAccount', a.id)}>
                  <Button size="small" danger>⏭跳过</Button>
                </Popconfirm>
              </>
            ) : null}
            <Tooltip title="记一次今日异常（当天无论触发或标记多少次只记 1 次，跨天累计），并同步贴上「🚨异常账号」标签">
              <Button size="small" danger={abn > 0} onClick={() => IPC.send('flowPoolMarkAbnormal', a.id, 'inc')}>+异常</Button>
            </Tooltip>
            {abn > 0 ? (
              <Tooltip title={`清零异常次数 (×${abn} → 0) 并移除「🚨异常账号」标签`}>
                <Button size="small" onClick={() => IPC.send('flowPoolMarkAbnormal', a.id, 'clear')}>清异常</Button>
              </Tooltip>
            ) : null}
            {state.accountRecords[a.id]?.exhaustedAt
              ? <Tooltip title="清除「积分用完」记录，下次可立即使用"><Button size="small" onClick={() => IPC.send('flowPoolClearCooldown', a.id)}>清冷却</Button></Tooltip>
              : null}
          </Space>
        );
      },
    },
  ];

  const logColor = { info: undefined, warn: '#d48806', error: '#cf1322', success: '#389e0d' } as const;

  return (
    <div className="p-2" onPaste={onPasteEvent}>
      <Card size="small" style={{ marginBottom: 8 }}>
        <Row gutter={8} align="middle" wrap>
          <Col flex="auto">
            <Space wrap>
              <Text strong style={{ fontSize: 16 }}>🎬 Flow 批量（浏览器轮换池）</Text>
              <Tag>共 {stats.total}</Tag>
              <Tag color="default">待生成 {stats.pending}</Tag>
              <Tag color="blue">生成中 {stats.running}</Tag>
              <Tag color="success">已完成 {stats.done}</Tag>
              <Tag color="error">失败 {stats.failed}</Tag>
              {stats.missing ? <Tag color="warning">缺素材 {stats.missing}</Tag> : null}
              {running ? <Tag color="processing">运行中浏览器 {state.slots.length}/{Math.min(10, settings.maxConcurrent)}</Tag> : null}
              {running && state.consecutiveFailures ? <Tag color="red">连续失败 {state.consecutiveFailures}/{settings.alertThreshold}</Tag> : null}
            </Space>
          </Col>
          <Col>
            <Space>
              {!running && (() => {
                const lastId = settings.lastLaunchedAccountId || 0;
                const lastIdx = lastId ? selectedIds.indexOf(lastId) : -1;
                if (lastIdx >= 0 && selectedIds.length > 1) {
                  const nextIdx = (lastIdx + 1) % selectedIds.length;
                  const lastEmail = accounts.find((a) => a.id === lastId)?.email || `#${lastId}`;
                  const nextId = selectedIds[nextIdx];
                  const nextEmail = accounts.find((a) => a.id === nextId)?.email || `#${nextId}`;
                  const firstEmail = accounts.find((a) => a.id === selectedIds[0])?.email || `#${selectedIds[0]}`;
                  return (
                    <>
                      <Tooltip title={`上次已用到第 ${lastIdx + 1}/${selectedIds.length} 个（${lastEmail}），点击将接着从第 ${nextIdx + 1} 个（${nextEmail}）往后选号`}>
                        <Button type="primary" loading={busy} onClick={() => run(() => IPC.send('flowPoolStart', false))}>
                          ▶ 接着上次开始 (第{nextIdx + 1}个)
                        </Button>
                      </Tooltip>
                      <Tooltip title={`重置选号进度，从已勾选的第 1 个邮箱（${firstEmail}）从头开始选号`}>
                        <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolStart', true))}>
                          ⏮ 从头开始
                        </Button>
                      </Tooltip>
                    </>
                  );
                }
                return <Button type="primary" loading={busy} onClick={() => run(() => IPC.send('flowPoolStart', true))}>▶ 开始</Button>;
              })()}
              {running && !state.paused && <Button onClick={() => run(() => IPC.send('flowPoolPause'))}>⏸ 暂停</Button>}
              {running && state.paused && <Button type="primary" onClick={() => run(() => IPC.send('flowPoolResume'))}>▶ 继续</Button>}
              {running && <Popconfirm title="停止并关闭轮换池打开的所有浏览器？" onConfirm={() => run(() => IPC.send('flowPoolStop'))}><Button danger>⏹ 停止</Button></Popconfirm>}
            </Space>
          </Col>
        </Row>
        {state.serverError ? <Alert style={{ marginTop: 8 }} type="error" showIcon message={state.serverError} /> : null}
        {running && state.paused && !state.alert ? <Alert style={{ marginTop: 8 }} type="warning" showIcon message="已暂停：不再启动新浏览器、不再分配新任务，正在生成的会继续完成" /> : null}
        {running && state.strayClients > 0 ? (
          <Alert style={{ marginTop: 8 }} type="info" showIcon
            message={`有 ${state.strayClients} 个插件连接不属于轮换池（例如你手动打开的浏览器），它们不会被分配任务`} />
        ) : null}
      </Card>

      <Card size="small" title="设置" style={{ marginBottom: 8 }}>
        <Row gutter={[12, 8]}>
          <Col span={12}>
            <Space.Compact style={{ width: '100%' }}>
              <Input addonBefore="素材文件夹" value={settings.materialDir} allowClear onChange={(e) => patchSettings({ materialDir: e.target.value })} placeholder="请选择素材所在的文件夹（仅在该文件夹及其子文件夹内查找，不再默认全盘扫描）" />
              <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'material'); if (p) setLocalSettings((prev) => ({ ...(prev || state!.settings), materialDir: p })); }}>选择</Button>
              <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'material'))}>📂 打开</Button>
            </Space.Compact>
          </Col>
          <Col span={12}>
            <Space.Compact style={{ width: '100%' }}>
              <Input addonBefore="视频保存到" value={settings.outputDir} readOnly placeholder="无论浏览器原下载设置如何，统一保存到此目录「图片组名字.mp4」" />
              <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'output'); if (p) patchSettings({ outputDir: p }); }}>选择</Button>
              <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'output'))}>📂 打开</Button>
            </Space.Compact>
          </Col>
          <Col>
            <Space wrap>
              <span>模型</span>
              <Select style={{ width: 230 }} value={settings.model} options={MODEL_OPTIONS} onChange={(v) => patchSettings({ model: v })} />
              <span>比例</span>
              <Segmented value={settings.aspectRatio} options={[{ label: '9:16 竖屏', value: '9:16' }, { label: '16:9 横屏', value: '16:9' }]} onChange={(v) => patchSettings({ aspectRatio: v as any })} />
              <span>模式</span>
              <Select style={{ width: 150 }} value={settings.mode} onChange={(v) => patchSettings({ mode: v })}
                options={[{ value: 'VIDEO_REFERENCES', label: '素材模式（默认）' }, { value: 'VIDEO_FRAMES', label: '帧模式（首帧）' }]} />
              <span>时长(秒)</span>
              <InputNumber min={4} max={10} value={settings.duration} onChange={(v) => patchSettings({ duration: Number(v) || 8 })} />
              <span>每条积分</span>
              <InputNumber min={1} max={500} value={settings.costPerTask} onChange={(v) => patchSettings({ costPerTask: Number(v) || 12 })} />
              <Tooltip title="每批开始前先删掉当前 Flow 项目里的所有图片和视频（已下载保存的不受影响），选素材面板里只剩本批的图，不容易选错/选不上">
                <span>每批前清空项目 <Switch size="small" checked={settings.clearBeforeBatch !== false} onChange={(v) => patchSettings({ clearBeforeBatch: v })} /></span>
              </Tooltip>
              <Tooltip title="默认关闭：图片上传被拒时不自动水平翻转；需要翻转时可在表格行上手动点「翻转重跑」">
                <span>上传被拒自动翻转 <Switch size="small" checked={settings.autoFlipOnReject === true} onChange={(v) => patchSettings({ autoFlipOnReject: v })} /></span>
              </Tooltip>
              <Tooltip title="默认关闭：首次打开（无历史项目链接）的账号停在首页等您手动点击进入项目页后再继续；开启后将自动点击「+ 新建项目」直接开跑">
                <span>首次自动建项目 <Switch size="small" checked={settings.autoCreateFirstProject === true} onChange={(v) => patchSettings({ autoCreateFirstProject: v })} /></span>
              </Tooltip>
              <Tooltip title="默认关闭：开启后自动放行 Chrome「访问此设备上的其他应用和服务」权限询问，并自动点击「Introducing Omni 1.2! / 开始使用」等更新宣传弹窗">
                <span>自动过权限/公告弹窗 <Switch size="small" checked={settings.autoDismissPopups === true} onChange={(v) => patchSettings({ autoDismissPopups: v })} /></span>
              </Tooltip>
              <Tooltip title="默认关闭：开启后轮换池新打开的 Chrome 浏览器在后台静默启动，不置顶、不抢占您当前正在操作的窗口焦点">
                <span>后台启动不置顶 <Switch size="small" checked={settings.backgroundLaunch === true} onChange={(v) => patchSettings({ backgroundLaunch: v })} /></span>
              </Tooltip>
              <span>预览倍速</span>
              <Select style={{ width: 90 }} value={settings.previewRate || 3} onChange={(v) => patchSettings({ previewRate: v })}
                options={[1, 1.5, 2, 3, 4, 6, 8].map((v) => ({ value: v, label: `${v}×` }))} />
              <span>预览尺寸</span>
              <Segmented value={settings.previewSize || 'large'} onChange={(v) => patchSettings({ previewSize: v as any })}
                options={[{ label: '大窗口', value: 'large' }, { label: '原始尺寸', value: 'original' }]} />
              <span>弹出悬浮工具 <Switch size="small" checked={settings.showSwitcher !== false} onChange={(v) => patchSettings({ showSwitcher: v })} /></span>
              <span>预览声音 <Switch size="small" checked={settings.previewSound !== false} onChange={(v) => patchSettings({ previewSound: v })} /></span>
              <span>任务间隔(秒)</span>
              <InputNumber min={0} max={300} value={settings.interval} onChange={(v) => patchSettings({ interval: Number(v) || 0 })} />
            </Space>
          </Col>
          <Col>
            <Space wrap>
              <span>单批启动</span>
              <InputNumber min={1} max={10} value={settings.batchSize} onChange={(v) => patchSettings({ batchSize: Number(v) || 1 })} />
              <span>同时最多</span>
              <InputNumber min={1} max={10} value={settings.maxConcurrent} onChange={(v) => patchSettings({ maxConcurrent: Math.min(10, Number(v) || 1) })} />
              <span>批间隔(秒)</span>
              <InputNumber min={5} max={600} value={settings.batchIntervalSec} onChange={(v) => patchSettings({ batchIntervalSec: Number(v) || 30 })} />
              <Tooltip title="每个账号每次点「开始」后只领一轮，最多这么多条，领完就关浏览器换下一个号（积分再多也不多领）">
                <span>每个账号最多</span>
              </Tooltip>
              <InputNumber min={1} max={50} value={settings.maxPerAccount || 4} onChange={(v) => patchSettings({ maxPerAccount: Number(v) || 4 })} addonAfter="条" />
              <span>每批最多</span>
              <InputNumber min={1} max={50} value={settings.maxPerChunk} onChange={(v) => patchSettings({ maxPerChunk: Number(v) || 4 })} />
              <span>读不到积分时按</span>
              <InputNumber min={1} max={50} value={settings.fallbackChunk} onChange={(v) => patchSettings({ fallbackChunk: Number(v) || 4 })} addonAfter="条" />
            </Space>
          </Col>
          <Col>
            <Space wrap>
              <span>失败重试</span>
              <InputNumber min={0} max={10} value={settings.maxRetries} onChange={(v) => patchSettings({ maxRetries: Number(v) ?? 2 })} addonAfter="次" />
              <span>卡住判定</span>
              <InputNumber min={3} max={120} value={settings.stuckMinutes} onChange={(v) => patchSettings({ stuckMinutes: Number(v) || 15 })} addonAfter="分钟" />
              <span>连续失败报警</span>
              <InputNumber min={1} max={20} value={settings.alertThreshold} onChange={(v) => patchSettings({ alertThreshold: Number(v) || 5 })} addonAfter="个账号" />
              <span>每</span>
              <InputNumber min={0} max={500} value={settings.newProjectEvery} onChange={(v) => patchSettings({ newProjectEvery: Number(v) ?? 30 })} />
              <span>条新建项目（0=不新建）</span>
              <span>积分用完冷却</span>
              <InputNumber min={0} max={168} value={settings.exhaustedCooldownHours} onChange={(v) => patchSettings({ exhaustedCooldownHours: Number(v) ?? 24 })} addonAfter="小时" />
            </Space>
          </Col>
        </Row>
      </Card>

      <Card size="small">
        <Tabs
          items={[
            {
              key: 'rows',
              label: `任务表格（${rows.length}）`,
              children: (
                <>
                  <Space wrap style={{ marginBottom: 8 }}>
                    <Button type="primary" onClick={pasteFromClipboard}>📋 粘贴表格</Button>
                    <Text type="secondary">（也可以直接在本页按 ⌘V；格式和 AI 创作工具包「图＋词交付表格」一样）</Text>
                    <Divider type="vertical" />
                    <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolFindAssets', true), (r) => r.canceled ? '' : `查找完成（${r.dir || '选定目录'}）：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`)}>🔍 选择文件夹查找素材</Button>
                    <Tooltip title={settings.materialDir ? `重新扫描「${settings.materialDir}」并刷新全部图片缩略图（同名替换图片后点此立即更新）` : '尚未选择素材文件夹，点击将弹出文件夹选择'}>
                      <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolFindAssets', false), (r) => r.canceled ? '' : `刷新完成：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`)}>🔄 刷新素材/缩略图</Button>
                    </Tooltip>
                    <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolCheckGenerated'), (r) => `检测完成：已存在 ${r.generated} 个成片`)}>📁 检测已生成</Button>
                    <Button onClick={() => run(() => IPC.send('flowPoolResetRows', null, true), (r) => `已把 ${r.reset} 行失败任务重新加入队列`)}>🔁 只重跑失败</Button>
                    <Button disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolResetRows', selectedRowKeys as string[], false), (r) => `已标记 ${r.reset} 行重新生成`)}>重跑选中</Button>
                    <Button disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolFlipRows', selectedRowKeys as string[], true, true), (r) => `已将 ${r.count} 行水平翻转并加入待生成`)}>↔ 翻转选中并重跑</Button>
                    <Popconfirm title={`删除选中的 ${selectedRowKeys.length} 行？`} disabled={!selectedRowKeys.length}
                      onConfirm={() => run(async () => { await IPC.send('flowPoolDeleteRows', selectedRowKeys as string[]); setSelectedRowKeys([]); })}>
                      <Button danger disabled={!selectedRowKeys.length}>删除选中</Button>
                    </Popconfirm>
                    <Popconfirm title="清空整个表格？" disabled={running} onConfirm={() => run(() => IPC.send('flowPoolSetRows', [], 'replace'))}>
                      <Button danger disabled={running}>清空</Button>
                    </Popconfirm>
                  </Space>
                  <div style={{ marginBottom: 8 }}>
                    <Segmented value={rowFilter} onChange={(v) => { setRowFilter(String(v)); setRowPage(1); }} options={[
                      { label: `全部 ${stats.total}`, value: 'all' },
                      { label: `待生成 ${stats.pending}`, value: 'pending' },
                      { label: `生成中 ${stats.running}`, value: 'running' },
                      { label: `已完成 ${stats.done}`, value: 'done' },
                      { label: `失败 ${stats.failed}`, value: 'failed' },
                      { label: `缺素材 ${stats.missing}`, value: 'missing' },
                    ]} />
                  </div>
                  {rows.length ? (
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={filteredRows}
                      columns={rowColumns as any}
                      pagination={{
                        current: rowPage,
                        pageSize: rowPageSize,
                        showSizeChanger: true,
                        pageSizeOptions: [20, 50, 100, 200, 500],
                        showTotal: (t) => `共 ${t} 条`,
                        onChange: (page, size) => {
                          setRowPage(page);
                          if (size && size !== rowPageSize) {
                            setRowPageSize(size);
                            localStorage.setItem('flowPool_rowPageSize', String(size));
                          }
                        },
                      }}
                      rowSelection={{ selectedRowKeys, onChange: setSelectedRowKeys }}
                      scroll={{ x: 1200 }}
                    />
                  ) : <Empty description="还没有任务：在 AI 创作工具包复制「图＋词交付表格」，回到这里点「粘贴表格」或按 ⌘V" />}
                </>
              ),
            },
            {
              key: 'accounts',
              label: `账号池（已选 ${selectedIds.length} / 参与组共 ${groupFilteredAccounts.length}）`,
              children: (
                <>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8, padding: '8px 10px', background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', paddingBottom: 6, borderBottom: '1px dashed #cbd5e1' }}>
                      <Tooltip title="可添加多批账号预设（第一批、第二批、第三批…），每批单独记住参与分组与勾选。后面批次若有与第一批（前序批次）重复的账号，自动以第一批为准去重！">
                        <Text strong>账号批次预设：</Text>
                      </Tooltip>
                      {batchBuckets.buckets.map((bk) => {
                        const isAct = bk.batch.id === activeBatchId;
                        const cnt = bk.dedupedAccounts.length;
                        const dup = bk.duplicateCount;
                        const gLen = (bk.batch.groups || []).length;
                        const tipLines = [
                          `【${bk.batch.name}】`,
                          gLen ? `包含分组（${gLen}个）：${bk.batch.groups.join('、')}` : '尚未选择分组（点此切换后在下方选择分组）',
                          `当前批次可用账号：${cnt} 个`,
                          dup > 0 ? `已自动去重：${dup} 个（与第一批/前序批次重叠的账号以第一批为准自动剔除）` : '',
                        ].filter(Boolean).join('\n');
                        return (
                          <Tooltip key={bk.batch.id} title={<div style={{ whiteSpace: 'pre-wrap' }}>{tipLines}</div>}>
                            <Tag
                              color={isAct ? '#1677ff' : 'default'}
                              closable={accountBatches.length > 1}
                              onClose={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                removeAccountBatch(bk.batch.id);
                              }}
                              onClick={() => switchAccountBatch(bk.batch.id)}
                              style={{
                                margin: 0,
                                padding: '2px 10px',
                                cursor: 'pointer',
                                userSelect: 'none',
                                fontWeight: isAct ? 600 : 400,
                                fontSize: 13,
                                border: isAct ? '1px solid #1677ff' : '1px solid #cbd5e1',
                              }}
                            >
                              📦 {bk.batch.name}{' '}
                              {gLen === 0 && bk.idx > 0
                                ? '(待选分组)'
                                : `(${cnt}${dup > 0 ? ` · 已去重${dup}` : ''})`}
                            </Tag>
                          </Tooltip>
                        );
                      })}
                      <Button size="small" type="dashed" onClick={addAccountBatch}>
                        + 新增第{ZH_NUMS[accountBatches.length + 1] || accountBatches.length + 1}批账号
                      </Button>
                      {activeBucket && activeBucket.duplicateCount > 0 ? (
                        <Text type="secondary" style={{ fontSize: 12, marginLeft: 4 }}>
                          （已自动剔除与前序批次重复的 {activeBucket.duplicateCount} 个账号，以第一批为准）
                        </Text>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                      <Text strong>{activeBatch?.name || '当前批次'}参与分组（自动记住）：</Text>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        placeholder={activeBatchIndex === 0 ? '默认包含全部分组（点此只选第一批要参与轮换的分组）' : `点此选择「${activeBatch?.name}」包含的分组（与第一批重叠的账号会自动去重）`}
                        style={{ minWidth: 300, flex: 1 }}
                        value={enabledGroups}
                        onChange={(vals) => updateGroupFilter(vals, excludedGroups)}
                        options={groupSelectOptions}
                      />
                      <Text strong style={{ marginLeft: 8 }}>排除不参与的组：</Text>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        placeholder="选择不参与轮换的分组（直接隐藏）"
                        style={{ minWidth: 240, flex: 1 }}
                        value={excludedGroups}
                        onChange={(vals) => updateGroupFilter(enabledGroups, vals)}
                        options={[
                          ...allTags.map((t) => ({ value: t, label: `${t} (${tagCounts.map.get(t) || 0})` })),
                          ...(tagCounts.untagged > 0 ? [{ value: UNTAGGED_KEY, label: `无分组标签 (${tagCounts.untagged})` }] : []),
                        ]}
                      />
                    </div>
                    {poolSubTags.entries.length > 0 ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', paddingTop: 4, borderTop: '1px dashed #cbd5e1' }}>
                        <Text strong style={{ fontSize: 12 }}>当前池内标签筛选：</Text>
                        <Tag
                          color={subTagsInclude.length === 0 ? 'blue' : undefined}
                          style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                          onClick={() => { setSubTagsInclude([]); setAccountPage(1); }}
                        >
                          全部 ({groupFilteredAccounts.length})
                        </Tag>
                        {poolSubTags.entries.map(([t, cnt]) => {
                          const active = subTagsInclude.includes(t);
                          return (
                            <Tag
                              key={t}
                              color={active ? 'blue' : 'green'}
                              style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: active ? 600 : 400 }}
                              onClick={() => toggleSubTagInclude(t)}
                            >
                              {t} ({cnt})
                            </Tag>
                          );
                        })}
                        {poolSubTags.noSubTag > 0 ? (
                          <Tag
                            color={subTagsInclude.includes(NO_SUBTAG_KEY) ? 'blue' : undefined}
                            style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                            onClick={() => toggleSubTagInclude(NO_SUBTAG_KEY)}
                          >
                            无其他子标签 ({poolSubTags.noSubTag})
                          </Tag>
                        ) : null}
                        <Select
                          size="small"
                          mode="multiple"
                          allowClear
                          maxTagCount="responsive"
                          placeholder="排除池内某标签"
                          style={{ minWidth: 180, marginLeft: 'auto' }}
                          value={subTagsExclude}
                          onChange={(vals) => { setSubTagsExclude(vals); setAccountPage(1); }}
                          options={[
                            ...poolSubTags.entries.map(([t, cnt]) => ({ value: t, label: `排除: ${t} (${cnt})` })),
                            ...(poolSubTags.noSubTag > 0 ? [{ value: NO_SUBTAG_KEY, label: `排除: 无其他子标签 (${poolSubTags.noSubTag})` }] : []),
                          ]}
                        />
                      </div>
                    ) : null}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 4, borderTop: '1px dashed #cbd5e1' }}>
                      <Text strong style={{ fontSize: 12 }}>多维筛选：</Text>
                      <Tooltip title="选择「6h/12h/24h 内外」判断所依据的时间基准">
                        <Segmented
                          size="small"
                          value={timeBasis}
                          onChange={(v) => {
                            const next = v as 'pool' | 'any';
                            setTimeBasis(next);
                            localStorage.setItem('flowPool_timeBasis', next);
                            setAccountPage(1);
                          }}
                          options={[
                            { label: '按轮换池时间', value: 'pool' },
                            { label: '含手动打开时间', value: 'any' },
                          ]}
                        />
                      </Tooltip>
                      <Select
                        size="small"
                        style={{ width: 205 }}
                        value={timeFilter}
                        onChange={(v) => { setTimeFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `🕒 全部使用时间 (${groupFilteredAccounts.length})` },
                          { value: 'out_6h', label: `🟢 6h 外未用 (${filterCounts.out_6h})` },
                          { value: 'out_12h', label: `🟢 12h 外未用 (${filterCounts.out_12h})` },
                          { value: 'out_24h', label: `🟢 24h 外未用 (${filterCounts.out_24h})` },
                          { value: 'out_48h', label: `🟢 48h 外未用 (${filterCounts.out_48h})` },
                          { value: 'never', label: `🆕 从未用过 (${filterCounts.never})` },
                          { value: 'in_6h', label: `⚡ 6h 内用过 (${filterCounts.in_6h})` },
                          { value: 'in_12h', label: `⚡ 12h 内用过 (${filterCounts.in_12h})` },
                          { value: 'in_24h', label: `⚡ 24h 内用过 (${filterCounts.in_24h})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 210 }}
                        value={pointsFilter}
                        onChange={(v) => { setPointsFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `💎 全部剩余积分 (${groupFilteredAccounts.length})` },
                          { value: 'reset_ready', label: `🔄 已过更新时间·已刷新 (${filterCounts.reset_ready})` },
                          { value: 'gt_50', label: `🌟 > 50 分高额号 (${filterCounts.gt_50})` },
                          { value: 'ge_50', label: `💎 ≥ 50 分 (${filterCounts.ge_50})` },
                          { value: 'ge_20', label: `💎 ≥ 20 分充足 (${filterCounts.ge_20})` },
                          { value: 'gt_0', label: `✅ > 0 分可用 (${filterCounts.gt_0})` },
                          { value: 'unknown', label: `❓ 未知积分 (${filterCounts.unknown})` },
                          { value: 'exhausted', label: `🪫 积分不足/耗尽 (${filterCounts.exhausted})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 215 }}
                        value={outputFilter}
                        onChange={(v) => { setOutputFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `🎬 全部产出状态 (${groupFilteredAccounts.length})` },
                          { value: 'usable_now', label: `✅ 当前可继续使用 (${filterCounts.usable_now})` },
                          { value: 'today_0', label: `🌱 今日 0 产 (${filterCounts.today_0})` },
                          { value: 'today_partial', label: `⏳ 今日已产未满 (${filterCounts.today_partial})` },
                          { value: 'today_full', label: `🏁 今日已满上限 (${filterCounts.today_full})` },
                          { value: 'total_0', label: `🆕 累计 0 产 (${filterCounts.total_0})` },
                          { value: 'total_gt_0', label: `🎬 累计有产出 (${filterCounts.total_gt_0})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 215 }}
                        value={abnormalFilter}
                        onChange={(v) => { setAbnormalFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `🛡️ 全部异常状态 (${groupFilteredAccounts.length})` },
                          { value: 'abn_today', label: `🚨 今日异常·当天暂停 (${filterCounts.abn_today})` },
                          { value: 'abn_relieved', label: `🟢 异常暂时缓解 (${filterCounts.abn_relieved})` },
                          { value: 'abn_1', label: `🚨 异常 ≥ 1 次 (${filterCounts.abn_1})` },
                          { value: 'abn_2', label: `🚨 异常 ≥ 2 次 (${filterCounts.abn_2})` },
                          { value: 'abn_3', label: `💀 异常 ≥ 3 次·建议取缔 (${filterCounts.abn_3})` },
                          { value: 'abn_0', label: `✅ 无异常/已缓解 (${filterCounts.abn_0})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 185 }}
                        value={sortBy}
                        onChange={(v) => { setSortBy(v); setAccountPage(1); }}
                        options={[
                          { value: 'default', label: '↕ 默认列表顺序' },
                          { value: 'oldest_used', label: '⏳ 最久未用优先（推荐）' },
                          { value: 'newest_used', label: '⚡ 最近使用优先' },
                          { value: 'points_desc', label: '💎 剩余积分：高 → 低' },
                          { value: 'points_asc', label: '💎 剩余积分：低 → 高' },
                          { value: 'today_asc', label: '🌱 今日产出：少 → 多' },
                          { value: 'total_desc', label: '🎬 累计产出：高 → 低' },
                          { value: 'abnormal_desc', label: '🚨 异常次数：多 → 少' },
                          { value: 'reset_time_asc', label: '🕒 每日更新时间：早 → 晚' },
                        ]}
                      />
                      {hasExtraFilter ? (
                        <Button size="small" type="link" onClick={resetExtraFilters} style={{ padding: '0 4px' }}>
                          重置筛选 (当前命中 {shownAccounts.length}/{groupFilteredAccounts.length})
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Space wrap style={{ marginBottom: 8, justifyContent: 'space-between', width: '100%' }}>
                    <Space wrap>
                      <Segmented
                        value={accountView}
                        onChange={(v) => { setAccountView(String(v)); setAccountPage(1); }}
                        options={[
                          { label: `所选组全部 ${accountStats.total}`, value: 'all' },
                          { label: `本批勾选所有 ${accountStats.selected}`, value: 'selected' },
                          { label: `本批勾选等待中 ${accountStats.waiting}`, value: 'waiting' },
                          { label: `本批勾选进行中 ${accountStats.active}`, value: 'active' },
                          { label: `本批勾选已耗尽 ${accountStats.exhausted}`, value: 'exhausted' },
                          { label: `本批勾选有问题 ${accountStats.problem}`, value: 'problem' },
                        ]}
                      />
                      <Input.Search allowClear placeholder="搜索邮箱/标签/备注" style={{ width: 190 }} value={search} onSearch={(v) => { setSearch(v); setAccountPage(1); }} onChange={(e) => { setSearch(e.target.value); setAccountPage(1); }} />
                    </Space>
                    <Space wrap>
                      <span>置顶运行中 <Switch size="small" checked={pinActive} onChange={setPinActive} /></span>
                      <Tooltip title="清空之前的勾选，只勾选当前筛选出来的这些账号（运行中窗口不受影响）">
                        <Button size="small" type="primary" onClick={() => setAccountSelection(shownAccounts.map((a) => a.id))}>仅勾选当前列表 ({shownAccounts.length})</Button>
                      </Tooltip>
                      <Tooltip title="在原有已勾选基础上，把当前筛选出的账号也勾上">
                        <Button size="small" type="primary" ghost onClick={() => setAccountSelection([...selectedIds, ...shownAccounts.map((a) => a.id)])}>追加全选 ({shownAccounts.length})</Button>
                      </Tooltip>
                      <Button size="small" onClick={() => setAccountSelection([...selectedIds, ...shownAccounts.filter((a) => !isUsedToday(a.id)).map((a) => a.id)])}>勾选今日未用</Button>
                      <Button size="small" onClick={() => setAccountSelection(selectedIds.filter((id) => !shownAccounts.some((a) => a.id === id)))}>取消当前列表</Button>
                      {filterCounts.abn_1 > 0 ? (
                        <Tooltip title="一键把所有带「🚨异常」记录的账号从已勾选队列中剔除（不参与轮换）">
                          <Button
                            size="small"
                            danger
                            onClick={() => {
                              const next = selectedIds.filter((id) => !(state.accountRecords[id]?.abnormalCount));
                              const removed = selectedIds.length - next.length;
                              setAccountSelection(next);
                              message.success(removed > 0 ? `已从勾选队列中剔除 ${removed} 个异常账号` : '当前已勾选里没有异常账号');
                            }}
                          >
                            🚫 剔除异常号 ({filterCounts.abn_1})
                          </Button>
                        </Tooltip>
                      ) : null}
                      {shownAccounts.some((a) => (state.accountRecords[a.id]?.abnormalCount || 0) > 0) ? (
                        <Popconfirm
                          title="清零当前列表中所有异常账号的累计异常次数，并移除「🚨异常账号」标签？"
                          onConfirm={() => IPC.send('flowPoolMarkAbnormal', shownAccounts.map((a) => a.id), 'clear')}
                        >
                          <Button size="small">批量清异常</Button>
                        </Popconfirm>
                      ) : null}
                      <Popconfirm title={`清除当前列表 ${shownAccounts.length} 个账号上次记住的项目链接（下次运行时自动新建项目）？`} onConfirm={() => IPC.send('flowPoolClearAccountProject', shownAccounts.map((a) => a.id))}>
                        <Button size="small">批量清项目链接</Button>
                      </Popconfirm>
                      <Button size="small" onClick={() => IPC.send('flowPoolClearCooldown', shownAccounts.map((a) => a.id))}>批量清冷却</Button>
                    </Space>
                  </Space>
                  <Table
                    size="small"
                    rowKey="id"
                    dataSource={shownAccounts}
                    columns={accountColumns as any}
                    pagination={{
                      current: accountPage,
                      pageSize: accountPageSize,
                      showSizeChanger: true,
                      pageSizeOptions: [20, 50, 100, 200, 500],
                      showTotal: (t) => `共 ${t} 个账号`,
                      onChange: (page, size) => {
                        setAccountPage(page);
                        if (size && size !== accountPageSize) {
                          setAccountPageSize(size);
                          localStorage.setItem('flowPool_accountPageSize', String(size));
                        }
                      },
                    }}
                    rowSelection={{
                      selectedRowKeys: selectedIds,
                      getCheckboxProps: (a: AccountItem) => ({ disabled: running && !!slotOf(a.id) }),
                      onChange: (keys) => {
                        const shownSet = new Set(shownAccounts.map((a) => a.id));
                        setAccountSelection([...selectedIds.filter((id) => !shownSet.has(id)), ...(keys as number[])]);
                      },
                    }}
                  />
                </>
              ),
            },
            {
              key: 'logs',
              label: '运行日志',
              children: (
                <div style={{ maxHeight: 520, overflow: 'auto', fontFamily: 'Menlo, monospace', fontSize: 12 }}>
                  {[...state.logs].reverse().map((l, i) => (
                    <div key={i} style={{ color: logColor[l.level] }}>
                      [{new Date(l.ts).toLocaleTimeString()}] {l.text}
                    </div>
                  ))}
                  {!state.logs.length ? <Empty description="暂无日志" /> : null}
                </div>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        open={!!pastePreview}
        title={`识别到 ${pastePreview?.rows.length || 0} 行 · ${pastePreview?.format || ''}`}
        width={900}
        onCancel={() => setPastePreview(null)}
        footer={[
          <Button key="c" onClick={() => setPastePreview(null)}>取消</Button>,
          <Button key="a" disabled={!rows.length} onClick={() => confirmPaste('append')}>追加到表格末尾</Button>,
          <Button key="r" type="primary" disabled={running && rows.length > 0} onClick={() => confirmPaste('replace')}>覆盖当前表格</Button>,
        ]}
      >
        <Table
          size="small"
          rowKey={(_, i) => String(i)}
          dataSource={pastePreview?.rows.slice(0, 200) || []}
          pagination={false}
          scroll={{ y: 400 }}
          columns={[
            { title: '图片名字', dataIndex: 'imageName', width: 200, ellipsis: true },
            { title: '图片组名字', dataIndex: 'groupName', width: 220, ellipsis: true },
            { title: '最终描述词', dataIndex: 'prompt', ellipsis: true },
          ]}
        />
        {(pastePreview?.rows.length || 0) > 200 ? <Text type="secondary">只预览前 200 行</Text> : null}
      </Modal>

      <Modal
        open={!!state.alert}
        title={<span style={{ color: '#cf1322' }}>🚨 {state.alert?.title}</span>}
        closable={false}
        maskClosable={false}
        footer={[
          <Button key="ack" onClick={() => IPC.send('flowPoolAckAlert')}>知道了（保持暂停）</Button>,
          <Button key="resume" type="primary" onClick={() => run(() => IPC.send('flowPoolResume'))}>已处理，继续运行</Button>,
        ]}
      >
        <div style={{ whiteSpace: 'pre-wrap' }}>{state.alert?.message}</div>
      </Modal>
      <Modal
        open={!!promptView}
        title={promptView?.title || '最终描述词'}
        onCancel={() => setPromptView(null)}
        width={720}
        footer={[
          <Button key="copy" onClick={async () => { await navigator.clipboard.writeText(promptView?.text || ''); message.success('已复制描述词'); }}>复制</Button>,
          <Button key="close" type="primary" onClick={() => setPromptView(null)}>关闭</Button>,
        ]}
      >
        <div style={{ whiteSpace: 'pre-wrap', maxHeight: '60vh', overflow: 'auto', lineHeight: 1.7, userSelect: 'text' }}>{promptView?.text}</div>
      </Modal>
    </div>
  );
}
