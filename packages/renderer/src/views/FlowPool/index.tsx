import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Col, ConfigProvider, Divider, Empty, Input, InputNumber, Modal, Popconfirm, Popover, Row, Segmented,
  Select, Space, Switch, Table, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import { ImageThumb, VideoThumb, mediaUrl } from './VideoPreview';
import { VisualReviewModal } from './VisualReviewModal';
import { IPC } from '@renderer/IPC';
import { stripOrdTags, getOrderFromMeta } from '@renderer/utils/tags';
import type { FlowPoolSettings, FlowPoolState, FlowRow, FlowSlotView, FlowAccountRunState, FlowAccountBatchPreset } from '@mainTypes';
import { clipboardToGrid, matchPastedRowToExisting, parseToolkitGrid } from './toolkitParser';

const { Text } = Typography;

const ZH_NUMS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function toChineseBatchName(idx1Based: number): string {
  if (idx1Based <= 10) return `第${ZH_NUMS[idx1Based]}批账号`;
  if (idx1Based < 20) return `第十${ZH_NUMS[idx1Based - 10]}批账号`;
  if (idx1Based % 10 === 0 && idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十批账号`;
  if (idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十${ZH_NUMS[idx1Based % 10]}批账号`;
  return `第${idx1Based}批账号`;
}

/** 提取图片组名称：只去掉末尾片段编号，保留用于区分图片组的编号。 */
function getRowGroupKey(r: FlowRow): string {
  const g = String(r.groupName || r.imageName || '').replace(/\.(mp4|png|jpe?g|webp|gif|bmp)$/i, '').trim();
  if (!g) return '未命名组';
  const match = g.match(/^(.*?)[-_—\s]+(?:片段|段|part|seg|p|s)[-_—\s]*\d+$/i);
  return match?.[1]?.trim() || g;
}

const MODEL_OPTIONS = [
  { value: 'omni_1_2_flash', label: 'Omni 1.2 Flash' },
  { value: 'omni_1_1_flash', label: 'Omni 1.1 Flash（默认）' },
  { value: 'veo_3_1_lite', label: 'Veo 3.1 - Lite' },
  { value: 'veo_3_1_fast', label: 'Veo 3.1 - Fast' },
  { value: 'veo_3_1_quality', label: 'Veo 3.1 - Quality' },
  { value: 'veo_3_1_lite_low_priority', label: 'Veo 3.1 - Lite [Lower Priority]' },
];

type StatusTone = 'pending' | 'assigned' | 'running' | 'done' | 'regen_done' | 'failed' | 'regen' | 'missing' | 'neutral';

const STATUS_TONE_STYLE: Record<StatusTone, React.CSSProperties> = {
  // 等待的（待生成）：深石板灰白字，与浅绿行底色区分明显
  pending: {
    background: '#64748b',
    color: '#ffffff',
    border: '1px solid #475569',
    boxShadow: '0 1px 2px rgba(71, 85, 105, 0.22)',
  },
  // 进行中（已分配）：亮青蓝渐变白字
  assigned: {
    background: 'linear-gradient(135deg, #0ea5e9 0%, #0284c7 100%)',
    color: '#ffffff',
    border: '1px solid #0369a1',
    boxShadow: '0 2px 5px rgba(2, 132, 199, 0.35)',
  },
  // 进行中（生成中）：亮宝蓝渐变白字
  running: {
    background: 'linear-gradient(135deg, #1677ff 0%, #0958d9 100%)',
    color: '#ffffff',
    border: '1px solid #0958d9',
    boxShadow: '0 2px 6px rgba(22, 119, 255, 0.42)',
  },
  // 完成的（已完成 / 已生成）：翠绿渐变白字
  done: {
    background: 'linear-gradient(135deg, #16a34a 0%, #15803d 100%)',
    color: '#ffffff',
    border: '1px solid #15803d',
    boxShadow: '0 1px 3px rgba(22, 163, 74, 0.28)',
  },
  // 完成的（已重新生成）：青碧色渐变白字
  regen_done: {
    background: 'linear-gradient(135deg, #0d9488 0%, #0f766e 100%)',
    color: '#ffffff',
    border: '1px solid #0f766e',
    boxShadow: '0 1px 3px rgba(13, 148, 136, 0.28)',
  },
  // 出错的（失败）：鲜红渐变白字
  failed: {
    background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
    color: '#ffffff',
    border: '1px solid #b91c1c',
    boxShadow: '0 2px 5px rgba(220, 38, 38, 0.35)',
  },
  // 需要重新生成的（待重新生成）：亮紫渐变白字
  regen: {
    background: 'linear-gradient(135deg, #8b5cf6 0%, #6d28d9 100%)',
    color: '#ffffff',
    border: '1px solid #5b21b6',
    boxShadow: '0 2px 5px rgba(109, 40, 217, 0.35)',
  },
  // 缺素材：琥珀橙渐变白字
  missing: {
    background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
    color: '#ffffff',
    border: '1px solid #b45309',
    boxShadow: '0 1px 3px rgba(217, 119, 6, 0.28)',
  },
  neutral: {
    background: '#f1f5f9',
    color: '#1e293b',
    border: '1px solid #cbd5e1',
  },
};

function StatusPill({
  tone,
  children,
  onClick,
  style,
}: {
  tone: StatusTone;
  children: React.ReactNode;
  onClick?: () => void;
  style?: React.CSSProperties;
}) {
  return (
    <span
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        padding: '2px 9px',
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: onClick ? 'pointer' : 'default',
        ...STATUS_TONE_STYLE[tone],
        ...style,
      }}
    >
      {children}
    </span>
  );
}

const ROW_STATUS: Record<FlowRow['status'], { tone: StatusTone; text: string }> = {
  pending: { tone: 'pending', text: '⏳ 待生成' },
  assigned: { tone: 'assigned', text: '⚡ 已分配' },
  running: { tone: 'running', text: '🔄 生成中' },
  done: { tone: 'done', text: '✅ 已完成' },
  generated: { tone: 'done', text: '✅ 已生成' },
  failed: { tone: 'failed', text: '❌ 失败' },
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
  const [pinActive, setPinActive] = useState<boolean>(false);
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
  const [rowGroupMode, setRowGroupMode] = useState<'group' | 'flat'>(() => (localStorage.getItem('flowPool_rowGroupMode') === 'flat' ? 'flat' : 'group'));
  const [activeRowGroup, setActiveRowGroup] = useState<string>('');
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [rowPage, setRowPage] = useState<number>(1);
  const [rowPageSize, setRowPageSize] = useState<number>(() => Number(localStorage.getItem('flowPool_rowPageSize_v2')) || 20);
  const [accountPage, setAccountPage] = useState<number>(1);
  const [accountPageSize, setAccountPageSize] = useState<number>(() => Number(localStorage.getItem('flowPool_accountPageSize')) || 100);
  const [busy, setBusy] = useState(false);
  const [pastePreview, setPastePreview] = useState<{ rows: ReturnType<typeof parseToolkitGrid>['rows']; format: string } | null>(null);
  const [appendUnmatchedOnProblem, setAppendUnmatchedOnProblem] = useState<boolean>(false);
  const [visualReviewOpen, setVisualReviewOpen] = useState<boolean>(false);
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

  const confirmPaste = async (mode: 'replace' | 'append') => {
    if (!pastePreview) return;
    const rows = pastePreview.rows;
    setPastePreview(null);
    await run(() => IPC.send('flowPoolSetRows', rows, mode), (r) => `已导入 ${r.added} 行（共 ${r.total} 行）`);
  };

  const confirmMarkProblemRows = async (autoStart: boolean) => {
    if (!pastePreview) return;
    const pRows = pastePreview.rows;
    const appendUnmatched = appendUnmatchedOnProblem;
    setPastePreview(null);
    await run(
      async () => {
        const res = await IPC.send('flowPoolMarkProblemRows', pRows, { appendUnmatched, autoStart });
        const targetIds = [...(res?.matchedIds || []), ...(res?.addedIds || [])];
        if (targetIds.length > 0) {
          setSelectedRowKeys(targetIds);
        }
        return res;
      },
      (r) =>
        autoStart
          ? `🚀 已匹配并开始重新生成 ${r.matchedCount + r.addedCount} 个问题片段（未勾选任务不生成）`
          : `⚠️ 已匹配标记 ${r.matchedCount} 个任务为「片段有问题 · 待重新生成」${r.addedCount ? `（另新增 ${r.addedCount} 条）` : ''}${r.updatedPromptCount ? `，同步更新描述词 ${r.updatedPromptCount} 条` : ''}，并已自动仅勾选这些任务`,
    );
  };

  // ───────── 统计与图片组分标签页
  const rows = state?.rows || [];

  const pasteMatchAnalysis = useMemo(() => {
    const pRows = pastePreview?.rows || [];
    if (!pRows.length || !rows.length) {
      return {
        items: pRows.map((p) => ({
          p,
          matched: null as FlowRow | null,
          promptChanged: false,
          imageChanged: false,
        })),
        matchedCount: 0,
        unmatchedCount: pRows.length,
        promptChangedCount: 0,
        imageChangedCount: 0,
      };
    }
    const usedIds = new Set<string>();
    let matchedCount = 0;
    let unmatchedCount = 0;
    let promptChangedCount = 0;
    let imageChangedCount = 0;
    const items = pRows.map((p) => {
      const matched = matchPastedRowToExisting(p, rows, usedIds);
      if (matched) {
        usedIds.add(matched.id);
        matchedCount++;
        const nextPrompt = String(p.prompt || '').trim();
        const promptChanged = Boolean(nextPrompt && nextPrompt !== String(matched.prompt || '').trim());
        const nextImg = String(p.imageName || '').trim();
        const imageChanged = Boolean(
          nextImg &&
            /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(nextImg) &&
            nextImg.toLowerCase() !== String(matched.imageName || '').trim().toLowerCase(),
        );
        if (promptChanged) promptChangedCount++;
        if (imageChanged) imageChangedCount++;
        return { p, matched, promptChanged, imageChanged };
      }
      unmatchedCount++;
      return { p, matched: null, promptChanged: false, imageChanged: false };
    });
    return { items, matchedCount, unmatchedCount, promptChangedCount, imageChangedCount };
  }, [pastePreview, rows]);
  const knownRowIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!state) return;
    const allIds = rows.map((r) => r.id);
    if (!allIds.length) {
      knownRowIdsRef.current.clear();
      setSelectedRowKeys([]);
      return;
    }
    const known = knownRowIdsRef.current;
    // 默认全选：首次加载或新粘贴进来的任务自动默认全选；用户手动取消勾选后保持用户的选择
    const newlyAdded = allIds.filter((id) => !known.has(id));
    const validSet = new Set(allIds);
    knownRowIdsRef.current = validSet;
    if (newlyAdded.length > 0) {
      setSelectedRowKeys((prev) => {
        const kept = prev.map(String).filter((id) => validSet.has(id));
        return Array.from(new Set([...kept, ...newlyAdded]));
      });
    } else {
      setSelectedRowKeys((prev) => {
        const kept = prev.map(String).filter((id) => validSet.has(id));
        return kept.length === prev.length ? prev : kept;
      });
    }
  }, [rows, !!state]);

  const selectedStats = useMemo(() => {
    const selSet = new Set(selectedRowKeys.map(String));
    let total = 0, pending = 0, ready = 0, failed = 0, done = 0, running = 0, forceRegen = 0;
    for (const r of rows) {
      if (!selSet.has(r.id)) continue;
      total++;
      if (r.status === 'pending' && r.imagePath && r.prompt && r.groupName) ready++;
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) forceRegen++;
      if (r.status === 'done' || r.status === 'generated') done++;
      else if (r.status === 'failed') failed++;
      else if (r.status === 'running' || r.status === 'assigned') running++;
      else if (!isMarkedRegen) pending++;
    }
    return { total, pending, ready, failed, done, running, forceRegen, needSupplement: pending + failed };
  }, [rows, selectedRowKeys]);

  const stats = useMemo(() => {
    const c = {
      total: rows.length,
      pending: 0,
      running: 0,
      done: 0,
      failed: 0,
      missing: 0,
      forceRegen: 0,
      reviewPass: 0,
      reviewUsable: 0,
      reviewReject: 0,
      reviewReviewed: 0,
      reviewPending: 0,
      reviewTotal: 0,
    };
    for (const r of rows) {
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) c.forceRegen++;
      if (r.status === 'done' || r.status === 'generated') c.done++;
      else if (r.status === 'failed') c.failed++;
      else if (r.status === 'running' || r.status === 'assigned') c.running++;
      else c.pending++;
      if (!r.imagePath && r.status === 'pending') c.missing++;

      const hasVideo = Boolean(r.outputPath && (r.status === 'done' || r.status === 'generated'));
      if (r.reviewStatus === 'pass') {
        c.reviewPass++;
        c.reviewReviewed++;
      } else if (r.reviewStatus === 'usable') {
        c.reviewUsable++;
        c.reviewReviewed++;
      } else if (r.reviewStatus === 'reject') {
        c.reviewReject++;
        c.reviewReviewed++;
      } else if (hasVideo) {
        c.reviewPending++;
      }
    }
    c.reviewTotal = c.reviewReviewed + c.reviewPending;
    return c;
  }, [rows]);

  const rowGroupBuckets = useMemo(() => {
    const map = new Map<string, {
      key: string;
      rows: FlowRow[];
      total: number;
      pending: number;
      running: number;
      done: number;
      failed: number;
      missing: number;
      forceRegen: number;
      reviewPass: number;
      reviewUsable: number;
      reviewReject: number;
      reviewReviewed: number;
      reviewPending: number;
      reviewTotal: number;
    }>();
    for (const r of rows) {
      const k = getRowGroupKey(r);
      let b = map.get(k);
      if (!b) {
        b = {
          key: k,
          rows: [],
          total: 0,
          pending: 0,
          running: 0,
          done: 0,
          failed: 0,
          missing: 0,
          forceRegen: 0,
          reviewPass: 0,
          reviewUsable: 0,
          reviewReject: 0,
          reviewReviewed: 0,
          reviewPending: 0,
          reviewTotal: 0,
        };
        map.set(k, b);
      }
      b.rows.push(r);
      b.total++;
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) b.forceRegen++;
      if (r.status === 'done' || r.status === 'generated') b.done++;
      else if (r.status === 'failed') b.failed++;
      else if (r.status === 'running' || r.status === 'assigned') b.running++;
      else b.pending++;
      if (!r.imagePath && r.status === 'pending') b.missing++;

      const hasVideo = Boolean(r.outputPath && (r.status === 'done' || r.status === 'generated'));
      if (r.reviewStatus === 'pass') {
        b.reviewPass++;
        b.reviewReviewed++;
      } else if (r.reviewStatus === 'usable') {
        b.reviewUsable++;
        b.reviewReviewed++;
      } else if (r.reviewStatus === 'reject') {
        b.reviewReject++;
        b.reviewReviewed++;
      } else if (hasVideo) {
        b.reviewPending++;
      }
      b.reviewTotal = b.reviewReviewed + b.reviewPending;
    }
    return Array.from(map.values());
  }, [rows]);

  const currentGroupBucket = useMemo(() => {
    if (!rowGroupBuckets.length) return null;
    return rowGroupBuckets.find((b) => b.key === activeRowGroup) || rowGroupBuckets[0];
  }, [rowGroupBuckets, activeRowGroup]);

  const scopedRows = useMemo(() => {
    if (rowGroupMode === 'group' && currentGroupBucket) {
      return currentGroupBucket.rows;
    }
    return rows;
  }, [rowGroupMode, currentGroupBucket, rows]);

  const scopedStats = useMemo(() => {
    if (rowGroupMode === 'group' && currentGroupBucket) {
      return currentGroupBucket;
    }
    return stats;
  }, [rowGroupMode, currentGroupBucket, stats]);

  const filteredRows = useMemo(() => {
    const selected = new Set(selectedRowKeys.map(String));
    const visibleRows = showSelectedOnly ? scopedRows.filter((r) => selected.has(String(r.id))) : scopedRows;
    switch (rowFilter) {
      case 'pending': return visibleRows.filter((r) => r.status === 'pending');
      case 'regen': return visibleRows.filter((r) => r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || '')));
      case 'running': return visibleRows.filter((r) => r.status === 'running' || r.status === 'assigned');
      case 'done': return visibleRows.filter((r) => r.status === 'done' || r.status === 'generated');
      case 'failed': return visibleRows.filter((r) => r.status === 'failed');
      case 'missing': return visibleRows.filter((r) => !r.imagePath && r.status === 'pending');
      case 'review_pending': return visibleRows.filter((r) => Boolean(r.outputPath && (r.status === 'done' || r.status === 'generated')) && !r.reviewStatus);
      case 'review_pass': return visibleRows.filter((r) => r.reviewStatus === 'pass' || r.reviewStatus === 'usable');
      case 'review_reject': return visibleRows.filter((r) => r.reviewStatus === 'reject');
      default: return visibleRows;
    }
  }, [scopedRows, rowFilter, selectedRowKeys, showSelectedOnly]);

  useEffect(() => {
    setRowPage((page) => Math.min(page, Math.max(1, Math.ceil(filteredRows.length / rowPageSize))));
  }, [filteredRows.length, rowPageSize]);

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

  const [promptEdit, setPromptEdit] = useState<{
    rowId: string;
    imageName: string;
    imagePath?: string;
    groupName: string;
    prompt: string;
    isSplitNew?: boolean;
    sourceRowId?: string;
    sourceGroupName?: string;
    sourcePrompt?: string;
    editSourcePrompt?: boolean;
  } | null>(null);
  const [siblingImages, setSiblingImages] = useState<Array<{ path: string; name: string }>>([]);

  const loadSiblingImagesFor = useCallback(async (imagePath?: string, groupName?: string) => {
    try {
      const list = await IPC.send('flowPoolListSiblingImages', { imagePath, groupName });
      setSiblingImages(Array.isArray(list) ? list : []);
    } catch {
      setSiblingImages([]);
    }
  }, []);

  const openRowEditModal = useCallback(
    (r: FlowRow) => {
      setPromptEdit({
        rowId: r.id,
        imageName: r.imageName || '',
        imagePath: r.imagePath,
        groupName: r.groupName || '',
        prompt: r.prompt || '',
      });
      loadSiblingImagesFor(r.imagePath, r.groupName);
    },
    [loadSiblingImagesFor],
  );

  const handleSplitRow = useCallback(
    (r: FlowRow) => {
      run(
        async () => {
          const res = await IPC.send('flowPoolSplitRow', { sourceRowId: r.id });
          const nr: FlowRow = res.newRow;
          setSelectedRowKeys((prev) => Array.from(new Set([...prev, nr.id])));
          setPromptEdit({
            rowId: nr.id,
            imageName: nr.imageName || '',
            imagePath: nr.imagePath,
            groupName: nr.groupName || '',
            prompt: nr.prompt || '',
            isSplitNew: true,
            sourceRowId: r.id,
            sourceGroupName: r.groupName,
            sourcePrompt: r.prompt || '',
            editSourcePrompt: false,
          });
          loadSiblingImagesFor(nr.imagePath || r.imagePath, nr.groupName);
          return res;
        },
        (res) => `✂️ 已拆分创建新任务「${res.newRow?.groupName}」，可更换图片与修改描述词`,
      );
    },
    [loadSiblingImagesFor],
  );

  const handlePickImageForRow = useCallback((r: FlowRow) => {
    run(
      async () => {
        const res = await IPC.send('flowPoolPickRowImage', {
          rowId: r.id,
          currentImagePath: r.imagePath,
        });
        return res;
      },
      (res) =>
        res?.canceled
          ? ''
          : `🖼 已更换图片并同步更新图片名字为：${res?.imageName}`,
    );
  }, []);

  /** 按粘贴时的固定交付 4 列表格格式（图片名字 | 空白列 | 图片组名字 | 最终描述词）一键复制任务数据 */
  const copyRowsAsDeliveryTable = async (targetRows: FlowRow[], scopeLabel = '当前表格') => {
    if (!targetRows.length) {
      message.warning(`没有可复制的${scopeLabel}任务数据`);
      return;
    }
    const escapeTsvCell = (val: string) => {
      const s = String(val ?? '');
      if (/[\r\n\t"]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const escapeHtml = (val: string) =>
      String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\r?\n/g, '<br>');

    const tsv = targetRows
      .map((r) =>
        [r.imageName || '', '', r.groupName || '', r.prompt || ''].map(escapeTsvCell).join('\t'),
      )
      .join('\n');

    const html = `<table><tbody>${targetRows
      .map(
        (r) =>
          `<tr><td>${escapeHtml(r.imageName || '')}</td><td></td><td>${escapeHtml(
            r.groupName || '',
          )}</td><td>${escapeHtml(r.prompt || '')}</td></tr>`,
      )
      .join('')}</tbody></table>`;

    try {
      await IPC.send('flowPoolWriteClipboard', { text: tsv, html });
    } catch {
      await navigator.clipboard.writeText(tsv);
    }
    message.success(
      `✓ 已复制 ${targetRows.length} 条${scopeLabel}生成数据（保持 4 列表格格式：图片名字 | 空白列 | 图片组名字 | 最终描述词）`,
    );
  };

  if (!state || !settings) return <Card loading />;

  const running = state.running;

  const rowColumns = [
    { title: '#', width: 56, render: (_: any, __: any, i: number) => (rowPage - 1) * rowPageSize + i + 1 },
    {
      title: <Tooltip title="勾选「删旧」：重新生成成功后，旧视频挪进保存目录里的「_旧视频回收站」文件夹（不会彻底删除）；取消勾选：旧视频保留，新视频命名为「名字 (1).mp4」「(2)」…">操作 ⓘ</Tooltip>,
      width: 400,
      render: (_: any, r: FlowRow) => {
        const busyRow = r.status === 'assigned' || r.status === 'running';
        const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
        return (
          <div>
          <Space size={4} wrap={false}>
            <Tooltip title="立即启动浏览器重新生成当前这一条任务（只生成本条，其他任务不会运行）">
              <button
                type="button"
                disabled={busyRow || running}
                onClick={() =>
                  run(
                    async () => {
                      setSelectedRowKeys([r.id]);
                      return IPC.send('flowPoolStartSelected', [r.id], 'regenerate');
                    },
                    () => `🚀 已立即开始重新生成「${r.groupName}」`,
                  )
                }
                style={{
                  padding: '0 8px',
                  height: 28,
                  fontSize: 12,
                  fontWeight: 600,
                  borderRadius: 6,
                  border: '1px solid #ea580c',
                  background: busyRow || running ? '#fdba74' : '#ea580c',
                  color: '#ffffff',
                  cursor: busyRow || running ? 'not-allowed' : 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                🚀 立即重跑
              </button>
            </Tooltip>
            {isMarkedRegen ? (
              <Tooltip title="取消「待重新生成」标记，恢复为「已完成」状态（保留已有成片）">
                <Button size="small" type="primary" ghost disabled={busyRow}
                  onClick={() => run(() => IPC.send('flowPoolCancelRegenerate', [r.id]), () => '已取消重跑，恢复为已完成')}>↩ 取消重跑</Button>
              </Tooltip>
            ) : (
              <Tooltip title="将本条标记为「🔁 待重新生成」（不会立即启动，可攒多条后一起生成）">
                <Button size="small" disabled={busyRow}
                  onClick={() => run(() => IPC.send('flowPoolResetRows', [r.id], false), () => '已标记重新生成')}>🔁 标重跑</Button>
              </Tooltip>
            )}
            <Tooltip title="将当前任务拆分为两个片段：紧挨在下方复制生成一条「原图片组名字(2)」的新任务，支持直接更换图片（图片名字自动根据新图同步）和修改描述词">
              <Button
                size="small"
                style={{ borderColor: '#7c3aed', color: '#6d28d9', background: '#f5f3ff', fontWeight: 600 }}
                onClick={() => handleSplitRow(r)}
              >
                ➕ 拆分
              </Button>
            </Tooltip>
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
      title: '状态', dataIndex: 'status', width: 135,
      render: (s: FlowRow['status'], r: FlowRow) => {
        if (s === 'pending' && (r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''))) {
          return (
            <Tooltip title="点击直接取消「待重新生成」，恢复为已完成">
              <span>
                <StatusPill
                  tone="regen"
                  onClick={() => run(() => IPC.send('flowPoolCancelRegenerate', [r.id]), () => '已取消重跑，恢复为已完成')}
                >
                  🔁 待重新生成 ✕
                </StatusPill>
              </span>
            </Tooltip>
          );
        }
        if (s === 'done' && r.regenCount) {
          return (
            <StatusPill tone="regen_done">
              🔁 已重新生成{r.regenCount > 1 ? ` ×${r.regenCount}` : ''}
            </StatusPill>
          );
        }
        return <StatusPill tone={ROW_STATUS[s].tone}>{ROW_STATUS[s].text}</StatusPill>;
      },
    },
    {
      title: '审核进度',
      width: 158,
      render: (_: any, r: FlowRow) => {
        const hasVideo = Boolean(r.outputPath && (r.status === 'done' || r.status === 'generated'));
        const cur = r.reviewStatus;
        let badgeBg = '#f1f5f9';
        let badgeBorder = '#cbd5e1';
        let badgeColor = '#64748b';
        let badgeText = '— 未出片';

        if (cur === 'pass') {
          badgeBg = '#16a34a';
          badgeBorder = '#15803d';
          badgeColor = '#ffffff';
          badgeText = '✓ 审核合格';
        } else if (cur === 'usable') {
          badgeBg = '#d97706';
          badgeBorder = '#b45309';
          badgeColor = '#ffffff';
          badgeText = '△ 勉强可用';
        } else if (cur === 'reject') {
          badgeBg = '#dc2626';
          badgeBorder = '#b91c1c';
          badgeColor = '#ffffff';
          badgeText = '✕ 审核不合格';
        } else if (hasVideo) {
          badgeBg = '#e0f2fe';
          badgeBorder = '#38bdf8';
          badgeColor = '#0369a1';
          badgeText = '⏳ 待审核';
        }

        const setReview = (target: 'pass' | 'usable' | 'reject') => {
          const next = cur === target ? null : target;
          IPC.send('flowPoolSetRowReviewStatus', [r.id], next)
            .then(() => {
              message.success(
                next === 'pass'
                  ? '已标记为「✓ 审核合格」'
                  : next === 'usable'
                  ? '已标记为「△ 勉强可用」'
                  : next === 'reject'
                  ? '已标记为「✕ 审核不合格」'
                  : '已恢复为「⏳ 待审核」',
              );
              refresh();
            })
            .catch(() => {});
        };

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: 22,
                padding: '0 9px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 700,
                background: badgeBg,
                border: `1.5px solid ${badgeBorder}`,
                color: badgeColor,
                whiteSpace: 'nowrap',
              }}
            >
              {badgeText}
            </span>
            {hasVideo || cur ? (
              <div style={{ display: 'inline-flex', gap: 3 }}>
                <Tooltip title={cur === 'pass' ? '再次点击取消标记（恢复待审核）' : '标记为审核合格（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('pass')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'pass' ? 700 : 500,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'pass' ? '#15803d' : '#bbf7d0'}`,
                      background: cur === 'pass' ? '#16a34a' : '#f0fdf4',
                      color: cur === 'pass' ? '#ffffff' : '#15803d',
                    }}
                  >
                    合格
                  </button>
                </Tooltip>
                <Tooltip title={cur === 'usable' ? '再次点击取消标记（恢复待审核）' : '标记为勉强可用（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('usable')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'usable' ? 700 : 500,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'usable' ? '#b45309' : '#fde68a'}`,
                      background: cur === 'usable' ? '#d97706' : '#fffbeb',
                      color: cur === 'usable' ? '#ffffff' : '#b45309',
                    }}
                  >
                    勉强
                  </button>
                </Tooltip>
                <Tooltip title={cur === 'reject' ? '再次点击取消标记（恢复待审核）' : '标记为审核不合格/淘汰（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('reject')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'reject' ? 700 : 500,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'reject' ? '#b91c1c' : '#fecaca'}`,
                      background: cur === 'reject' ? '#dc2626' : '#fef2f2',
                      color: cur === 'reject' ? '#ffffff' : '#b91c1c',
                    }}
                  >
                    不合格
                  </button>
                </Tooltip>
              </div>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '成片', width: 64, align: 'center' as const,
      render: (_: any, r: FlowRow) => r.outputPath && (r.status === 'done' || r.status === 'generated')
        ? <VideoThumb key={`${r.outputPath}|${r.updatedAt || 0}`} path={r.outputPath} mtime={r.updatedAt} rate={settings.previewRate || 3} size={settings.previewSize || 'large'} sound={settings.previewSound !== false} />
        : null,
    },
    {
      title: '图片名字', dataIndex: 'imageName', width: 270,
      render: (v: string, r: FlowRow) => (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {r.imagePath ? <ImageThumb key={`${r.flippedPath || r.imagePath}|${r.uploadName || ''}|${r.updatedAt || 0}`} path={r.flippedPath || r.imagePath} version={`${r.uploadName || ''}_${r.updatedAt || 0}`} /> : <div style={{ width: 40, height: 64, borderRadius: 4, background: '#fafafa', border: '1px dashed #ddd', flex: 'none' }} />}
        <div style={{ minWidth: 0, flex: 1 }}>
        <Space size={4} wrap>
          {r.imagePath
            ? <Tooltip title={r.imagePath}><Badge status="success" /></Tooltip>
            : <Tooltip title="未找到素材"><Badge status="error" /></Tooltip>}
          <span style={{ wordBreak: 'break-all' }}>{v || <Text type="secondary">（空）</Text>}</span>
          {r.flippedPath ? <Tooltip title="上传被拒后已自动水平翻转"><Tag color="orange">翻转</Tag></Tooltip> : null}
          <Tooltip title="更换当前任务的图片文件（图片名字将自动根据所选新图同步更新）">
            <Button
              size="small"
              style={{ padding: '0 6px', height: 20, fontSize: 11 }}
              onClick={() => handlePickImageForRow(r)}
            >
              🖼 换图
            </Button>
          </Tooltip>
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
      title: '图片组名字（导出文件名）', dataIndex: 'groupName', width: 270,
      render: (v: string, r: FlowRow) => {
        const style: React.CSSProperties = { whiteSpace: 'normal', wordBreak: 'break-all' };
        const isSplitSub = /[(（]\d+[)）]$/.test(String(v || ''));
        return (
          <div>
            {r.outputPath
              ? <a style={style} onClick={() => IPC.send('flowPoolOpenPath', r.outputPath!)}>{v}.mp4</a>
              : <span style={style}>{v}.mp4</span>}
            {isSplitSub ? (
              <Tag color="purple" style={{ marginLeft: 6, fontSize: 11, lineHeight: '16px', padding: '0 5px' }}>
                ✂️ 拆分片段
              </Tag>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '最终描述词（悬浮看完整 · 双击或点按钮改词）',
      dataIndex: 'prompt',
      width: 360,
      render: (v: string, r: FlowRow) => (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
          <Tooltip
            placement="topLeft"
            overlayStyle={{ maxWidth: 680 }}
            title={
              <div style={{ maxHeight: 380, overflowY: 'auto', whiteSpace: 'pre-wrap', lineHeight: 1.65, fontSize: 12 }}>
                <div>{v || '（空）'}</div>
                <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.2)', color: '#93c5fd', fontSize: 11 }}>
                  💡 双击描述词或点右侧「✏️」可直接修改此条指令 / 更换图片 / 修改导出文件名
                </div>
              </div>
            }
          >
            <div
              style={{
                flex: 1,
                minWidth: 0,
                cursor: 'pointer',
                userSelect: 'none',
                display: '-webkit-box',
                WebkitLineClamp: 3,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                wordBreak: 'break-word',
                lineHeight: 1.45,
                fontSize: 12.5,
              }}
              onDoubleClick={() => openRowEditModal(r)}
            >
              {v || <Text type="secondary">（点击输入描述词）</Text>}
            </div>
          </Tooltip>
          <Tooltip title="修改此条描述词 / 更换图片 / 修改导出文件名">
            <Button
              size="small"
              style={{ padding: '0 6px', height: 22, fontSize: 11, flex: 'none' }}
              onClick={() => openRowEditModal(r)}
            >
              ✏️ 改词
            </Button>
          </Tooltip>
        </div>
      ),
    },
    {
      title: '账号（点按钮仅打开查看 · 不清空项目）',
      dataIndex: 'accountEmail',
      width: 245,
      render: (v: string, r: FlowRow) => {
        if (!v && r.accountId == null) return <Text type="secondary">-</Text>;
        const matchedAcc =
          r.accountId != null
            ? accounts.find((a) => a.id === r.accountId)
            : accounts.find((a) => a.email.toLowerCase() === String(v || '').trim().toLowerCase());
        const displayEmail = v || matchedAcc?.email || `#${r.accountId}`;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Tooltip title={displayEmail}>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: 12.5,
                }}
              >
                {displayEmail}
              </span>
            </Tooltip>
            <Tooltip title="单纯打开该账号的浏览器（直接进入上次的 Flow 项目页，不执行任何自动操作，绝不会清空或删除项目内的已有视频与素材）">
              <Button
                size="small"
                style={{
                  padding: '0 7px',
                  height: 22,
                  fontSize: 11,
                  flex: 'none',
                  borderColor: '#0284c7',
                  color: '#0369a1',
                  background: '#f0f9ff',
                  fontWeight: 600,
                }}
                onClick={async () => {
                  try {
                    const res = await IPC.send('flowPoolOpenAccountManual', {
                      accountId: r.accountId ?? matchedAcc?.id,
                      email: displayEmail,
                    });
                    if (res?.message) message.success(res.message);
                  } catch (e: any) {
                    message.error(e?.message || String(e));
                  }
                }}
              >
                🌐 打开
              </Button>
            </Tooltip>
          </div>
        );
      },
    },
    {
      title: '尝试', dataIndex: 'attempts', width: 82,
      render: (v: number, r: FlowRow) => {
        const up = r.uploadAttempts || r.uploadFailedAccountIds?.length || 0;
        const gen = v || 0;
        if (!up && !gen) return 0;
        return (
          <div style={{ fontSize: 12, lineHeight: 1.3 }}>
            {gen > 0 ? <div>生成 {gen}</div> : null}
            {up > 0 ? <div style={{ color: '#d46b08' }}>上传 {up}/5</div> : null}
          </div>
        );
      },
    },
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
      title: '操作', width: 310,
      render: (_: any, a: AccountItem) => {
        const abn = state.accountRecords[a.id]?.abnormalCount || 0;
        const isActiveOrQueued = !!slotOf(a.id) || state.accountStates[a.id]?.state === 'queued';
        return (
          <Space size={4}>
            <Tooltip title="单纯打开该账号的浏览器（直接进入上次的 Flow 项目页，不执行任何自动操作，绝不会清空或删除项目内的已有视频与素材）">
              <Button
                size="small"
                style={{
                  borderColor: '#0284c7',
                  color: '#0369a1',
                  background: '#f0f9ff',
                  fontWeight: 600,
                }}
                onClick={async () => {
                  try {
                    const res = await IPC.send('flowPoolOpenAccountManual', {
                      accountId: a.id,
                      email: a.email,
                    });
                    if (res?.message) message.success(res.message);
                  } catch (e: any) {
                    message.error(e?.message || String(e));
                  }
                }}
              >
                🌐 仅打开
              </Button>
            </Tooltip>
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
    <ConfigProvider componentSize="small" theme={{ token: { fontSize: 12, controlHeight: 26, controlHeightSM: 24, borderRadius: 5, padding: 10, paddingSM: 8, margin: 10, marginSM: 6 } }}>
    <div className="p-2">
      <Card size="small" style={{ marginBottom: 8 }}>
        <Row gutter={8} align="middle" wrap>
          <Col flex="auto">
            <Space wrap>
              <Text strong style={{ fontSize: 16 }}>🎬 Flow 批量（浏览器轮换池）</Text>
              <StatusPill tone="neutral" onClick={() => { setRowFilter('all'); setRowPage(1); }}>共 {stats.total}</StatusPill>
              <StatusPill tone="pending" onClick={() => { setRowFilter('pending'); setRowPage(1); }}>⏳ 待生成 {stats.pending}</StatusPill>
              <StatusPill tone="regen" onClick={() => { setRowFilter('regen'); setRowPage(1); }}>🔁 待重新生成 {stats.forceRegen || 0}</StatusPill>
              <StatusPill tone="running" onClick={() => { setRowFilter('running'); setRowPage(1); }}>🔄 进行中 {stats.running}</StatusPill>
              <StatusPill tone="done" onClick={() => { setRowFilter('done'); setRowPage(1); }}>✅ 已完成 {stats.done}</StatusPill>
              <StatusPill tone="failed" onClick={() => { setRowFilter('failed'); setRowPage(1); }}>❌ 失败 {stats.failed}</StatusPill>
              {stats.missing ? <StatusPill tone="missing" onClick={() => { setRowFilter('missing'); setRowPage(1); }}>⚠️ 缺素材 {stats.missing}</StatusPill> : null}
              {running ? <Tag color="processing">运行中浏览器 {state.slots.length}/{Math.min(10, settings.maxConcurrent)}</Tag> : null}
              {running && state.consecutiveFailures ? <Tag color="red">连续失败 {state.consecutiveFailures}/{settings.alertThreshold}</Tag> : null}
            </Space>
          </Col>
          <Col>
            <Space>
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

      <Card size="small" title="生成设置" style={{ marginBottom: 8 }}>
        <div style={{ display: 'grid', gap: 8 }}>
          <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10, background: '#fafbfc' }}>
            <Text strong>文件位置</Text>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 8, marginTop: 6 }}>
              <div><Text type="secondary" style={{ display: 'block', marginBottom: 5 }}>素材文件夹</Text><Space.Compact style={{ width: '100%' }}>
                <Input value={settings.materialDir} allowClear onChange={(e) => patchSettings({ materialDir: e.target.value })} placeholder="选择素材文件夹" />
                <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'material'); if (p) setLocalSettings((prev) => ({ ...(prev || state!.settings), materialDir: p })); }}>选择</Button>
                <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'material'))}>打开</Button>
              </Space.Compact></div>
              <div><Text type="secondary" style={{ display: 'block', marginBottom: 5 }}>视频保存位置（总目录）</Text><Space.Compact style={{ width: '100%' }}>
                <Input value={settings.outputDir} readOnly placeholder="选择视频保存文件夹" />
                <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'output'); if (p) patchSettings({ outputDir: p }); }}>选择</Button>
                <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'output'))}>打开总目录</Button>
              </Space.Compact></div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 10, paddingTop: 8, borderTop: '1px dashed #dce4ee' }}>
              <Space size={6} wrap>
                <Text type="secondary" style={{ fontSize: 12 }}>分批目录结构：</Text>
                <Select
                  size="small"
                  style={{ width: 295 }}
                  value={settings.outputBatchMode || 'date_batch'}
                  onChange={(v) => patchSettings({ outputBatchMode: v as any })}
                  options={[
                    { value: 'date_batch', label: '📅 按日期 / 批次分文件夹（2026-11-07/第1批_09-22）' },
                    { value: 'flat_date_batch', label: '📁 单层日期-批次文件夹（2026-11-07_第1批_09-22）' },
                    { value: 'none', label: '📄 不额外分批次（直接存放在总目录下）' },
                  ]}
                />
              </Space>
              {(settings.outputBatchMode || 'date_batch') !== 'none' ? (
                <Space size={6} wrap>
                  <Tag color={settings.currentBatchSubdir ? 'blue' : 'default'} style={{ margin: 0, fontSize: 12, padding: '2px 8px' }}>
                    📂 当前批次：{settings.currentBatchSubdir || '启动任务时按开始时间自动创建'}
                  </Tag>
                  <Tooltip title="直接打开当前这一批任务的保存子目录（含本批所有套文件夹与审核记录）">
                    <Button
                      size="small"
                      disabled={!settings.outputDir}
                      onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'output_batch'))}
                    >
                      📂 打开当前批次
                    </Button>
                  </Tooltip>
                  <Tooltip title="把保存总目录根下散落的当前任务套文件夹、审核批次与回收站一键归入「日期/批次」目录，并自动同步表格视频路径与已打标的审核记录">
                    <Button
                      size="small"
                      disabled={!settings.outputDir}
                      onClick={() =>
                        run(
                          () => IPC.send('flowPoolOrganizeOutputDir'),
                          (r) =>
                            r.movedFolders > 0
                              ? `🧹 已将根目录 ${r.movedFolders} 个散落文件夹整理归入「${r.batchSubdir}」`
                              : `当前根目录很整洁，已归属批次「${r.batchSubdir}」`,
                        )
                      }
                    >
                      🧹 整理根目录散落文件夹到批次
                    </Button>
                  </Tooltip>
                  <Popconfirm
                    title="新建下一批保存目录？"
                    description="将以当前时间创建新的「第N批_HH-mm」文件夹，后续新生成的视频将存入新批次（粘贴覆盖新表格时也会自动新建批次）。"
                    onConfirm={() =>
                      run(
                        () => IPC.send('flowPoolNewBatchFolder'),
                        (r) => `🆕 已切换至新批次目录：${r.batchSubdir}`,
                      )
                    }
                  >
                    <Button size="small" disabled={!settings.outputDir}>
                      🆕 新建下一批
                    </Button>
                  </Popconfirm>
                </Space>
              ) : null}
            </div>
          </section>
          <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10 }}>
            <Text strong>生成参数</Text>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, marginTop: 6 }}>
              <div><Text type="secondary">模型</Text><Select style={{ width: '100%', marginTop: 5 }} value={settings.model} options={MODEL_OPTIONS} onChange={(v) => patchSettings({ model: v })} /></div>
              <div><Text type="secondary">画面比例</Text><div style={{ marginTop: 5 }}><Segmented block value={settings.aspectRatio} options={[{ label: '9:16 竖屏', value: '9:16' }, { label: '16:9 横屏', value: '16:9' }]} onChange={(v) => patchSettings({ aspectRatio: v as any })} /></div></div>
              <div><Text type="secondary">生成模式</Text><Select style={{ width: '100%', marginTop: 5 }} value={settings.mode} onChange={(v) => patchSettings({ mode: v })} options={[{ value: 'VIDEO_REFERENCES', label: '素材模式（默认）' }, { value: 'VIDEO_FRAMES', label: '帧模式（首帧）' }]} /></div>
              <div><Text type="secondary">视频时长（秒）</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={4} max={10} value={settings.duration} onChange={(v) => patchSettings({ duration: Number(v) || 8 })} /></div>
              <div><Text type="secondary">每条预计积分</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={500} value={settings.costPerTask} onChange={(v) => patchSettings({ costPerTask: Number(v) || 12 })} /></div>
            </div>
          </section>
          <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10 }}>
            <Text strong>执行与重试</Text><Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>控制账号轮换、任务节奏和失败处理</Text>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))', gap: 8, marginTop: 6 }}>
              <div><Text type="secondary">每批启动账号</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.batchSize} onChange={(v) => patchSettings({ batchSize: Number(v) || 1 })} addonAfter="个" /></div>
              <div><Text type="secondary">同时运行上限</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.maxConcurrent} onChange={(v) => patchSettings({ maxConcurrent: Math.min(10, Number(v) || 1) })} addonAfter="个" /></div>
              <div><Text type="secondary">批次间隔</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={5} max={600} value={settings.batchIntervalSec} onChange={(v) => patchSettings({ batchIntervalSec: Number(v) || 30 })} addonAfter="秒" /></div>
              <div><Text type="secondary">任务间隔</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={300} value={settings.interval} onChange={(v) => patchSettings({ interval: Number(v) || 0 })} addonAfter="秒" /></div>
              <div><Text type="secondary">每账号最多任务</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.maxPerAccount || 4} onChange={(v) => patchSettings({ maxPerAccount: Number(v) || 4 })} addonAfter="条" /></div>
              <div><Text type="secondary">每批最多任务</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.maxPerChunk} onChange={(v) => patchSettings({ maxPerChunk: Number(v) || 4 })} addonAfter="条" /></div>
              <div><Text type="secondary">积分未知时任务数</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.fallbackChunk} onChange={(v) => patchSettings({ fallbackChunk: Number(v) || 4 })} addonAfter="条" /></div>
              <div><Text type="secondary">失败重试</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={3} max={10} value={Math.max(3, settings.maxRetries || 3)} onChange={(v) => patchSettings({ maxRetries: Math.max(3, Number(v) || 3) })} addonAfter="次" /></div>
              <div><Text type="secondary">卡住判定</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={3} max={120} value={settings.stuckMinutes} onChange={(v) => patchSettings({ stuckMinutes: Number(v) || 15 })} addonAfter="分钟" /></div>
              <div><Text type="secondary">连续失败报警</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={20} value={settings.alertThreshold} onChange={(v) => patchSettings({ alertThreshold: Number(v) || 5 })} addonAfter="个账号" /></div>
              <div><Tooltip title="每个账号的当前项目生成达到指定条数后自动新建项目；设为 0 则关闭"><Text type="secondary">新建项目间隔</Text></Tooltip><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={500} value={settings.newProjectEvery} onChange={(v) => patchSettings({ newProjectEvery: Number(v) ?? 30 })} addonAfter="条" /></div>
              <div><Text type="secondary">积分耗尽冷却</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={168} value={settings.exhaustedCooldownHours} onChange={(v) => patchSettings({ exhaustedCooldownHours: Number(v) ?? 24 })} addonAfter="小时" /></div>
            </div>
          </section>
          <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10, background: '#fafbfc' }}>
            <Text strong>自动化与预览</Text>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: 8 }}>
              <Tooltip title="每批前清空 Flow 项目中的素材与视频，已下载文件不受影响"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>每批前清空 Flow 项目</span><Switch size="small" checked={settings.clearBeforeBatch !== false} onChange={(v) => patchSettings({ clearBeforeBatch: v })} /></div></Tooltip>
              <Tooltip title="上传被拒时自动水平翻转素材"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>上传被拒时自动翻转</span><Switch size="small" checked={settings.autoFlipOnReject === true} onChange={(v) => patchSettings({ autoFlipOnReject: v })} /></div></Tooltip>
              <Tooltip title="没有历史项目的账号自动创建项目"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>首次自动创建项目</span><Switch size="small" checked={settings.autoCreateFirstProject === true} onChange={(v) => patchSettings({ autoCreateFirstProject: v })} /></div></Tooltip>
              <Tooltip title="自动处理浏览器权限和公告弹窗"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>自动处理权限与公告弹窗</span><Switch size="small" checked={settings.autoDismissPopups === true} onChange={(v) => patchSettings({ autoDismissPopups: v })} /></div></Tooltip>
              <Tooltip title="后台启动浏览器，不置顶抢占焦点"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>浏览器后台启动</span><Switch size="small" checked={settings.backgroundLaunch === true} onChange={(v) => patchSettings({ backgroundLaunch: v })} /></div></Tooltip>
              <Tooltip title="显示浏览器悬浮工具"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>显示悬浮工具</span><Switch size="small" checked={settings.showSwitcher !== false} onChange={(v) => patchSettings({ showSwitcher: v })} /></div></Tooltip>
              <Tooltip title="开启预览视频声音"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>播放预览声音</span><Switch size="small" checked={settings.previewSound !== false} onChange={(v) => patchSettings({ previewSound: v })} /></div></Tooltip>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'center', marginTop: 10, paddingTop: 8, borderTop: '1px solid #e5eaf1' }}>
              <Space><Text type="secondary">预览倍速</Text><Select style={{ width: 90 }} value={settings.previewRate || 3} onChange={(v) => patchSettings({ previewRate: v })} options={[1, 1.5, 2, 3, 4, 6, 8].map((v) => ({ value: v, label: `${v}×` }))} /></Space>
              <Space><Text type="secondary">预览尺寸</Text><Segmented value={settings.previewSize || 'large'} onChange={(v) => patchSettings({ previewSize: v as any })} options={[{ label: '大窗口', value: 'large' }, { label: '原始尺寸', value: 'original' }]} /></Space>
            </div>
          </section>
        </div>
      </Card>

      <Card size="small">
        <Tabs
          items={[
            {
              key: 'rows',
              label: `任务表格（${selectedRowKeys.length ? `已选 ${selectedRowKeys.length} / ` : ''}共 ${rows.length}）`,
              children: (
                <>
                  <div style={{ display: 'grid', gap: 6, marginBottom: 5 }}>
                  <div style={{ padding: '7px 10px', border: '1px solid #e2e8f0', borderRadius: 8, background: '#fafcff' }}>
                    <Text strong style={{ display: 'block', marginBottom: 5 }}>任务区</Text>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Text type="secondary" style={{ display: 'inline-block', width: 76 }}>导入/导出</Text>
                    <Button type="primary" onClick={pasteFromClipboard}>📋 粘贴表格</Button>
                    <Tooltip title="将当前任务表中的全部生成数据按粘贴时的固定交付 4 列表格格式（图片名字 | 空白列 | 图片组名字 | 最终描述词）一键复制到剪贴板，可直接粘贴到表格或工具包">
                      <Button
                        disabled={!rows.length}
                        onClick={() => copyRowsAsDeliveryTable(rows, '全部')}
                      >
                        📄 一键复制全部生成数据（{rows.length}）
                      </Button>
                    </Tooltip>
                    {selectedRowKeys.length > 0 && selectedRowKeys.length < rows.length ? (
                      <Tooltip title="仅将已勾选的任务按固定交付 4 列表格格式（图片名字 | 空白列 | 图片组名字 | 最终描述词）复制到剪贴板">
                        <Button
                          onClick={() => {
                            const selSet = new Set(selectedRowKeys.map(String));
                            copyRowsAsDeliveryTable(
                              rows.filter((r) => selSet.has(String(r.id))),
                              '已勾选',
                            );
                          }}
                        >
                          📄 复制已勾选生成数据（{selectedRowKeys.length}）
                        </Button>
                      </Tooltip>
                    ) : null}
                    <Text type="secondary">点击按钮读取或复制 4 列图＋词交付表格（不会拦截其他地方的 ⌘V 粘贴）</Text>
                  </Space>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Text type="secondary" style={{ display: 'inline-block', width: 76 }}>删除</Text>
                    <Popconfirm title={`确定删除已勾选的 ${selectedRowKeys.length} 条任务？`} description="将从任务表格中移除这些任务。" okText="确认删除" cancelText="取消" okButtonProps={{ danger: true }} disabled={!selectedRowKeys.length}
                      onConfirm={() => run(async () => { await IPC.send('flowPoolDeleteRows', selectedRowKeys as string[]); setSelectedRowKeys([]); })}>
                      <Button danger disabled={!selectedRowKeys.length}>
                        删除选中{selectedRowKeys.length ? ` (${selectedRowKeys.length})` : ''}
                      </Button>
                    </Popconfirm>
                    {rowGroupMode === 'group' && currentGroupBucket ? (
                            <Popconfirm okText="确认删除" cancelText="取消" okButtonProps={{ danger: true }}
                              title={`确定删除「${currentGroupBucket.key}」整组共 ${currentGroupBucket.total} 条任务？`}
                              onConfirm={() => {
                                const groupIds = currentGroupBucket.rows.map((r) => r.id);
                                run(async () => {
                                  await IPC.send('flowPoolDeleteRows', groupIds);
                                  const removeSet = new Set(groupIds);
                                  setSelectedRowKeys((prev) => prev.filter((k) => !removeSet.has(String(k))));
                                });
                              }}
                            >
                              <Button size="small" danger>删除当前组</Button>
                            </Popconfirm>
                    ) : null}
                    <Popconfirm title={`确定清空全部 ${rows.length} 条任务？`} description="将从任务表格中移除所有任务，包括未勾选的任务。" okText="确认清空" cancelText="取消" okButtonProps={{ danger: true }} disabled={running || !rows.length} onConfirm={() => run(() => IPC.send('flowPoolSetRows', [], 'replace'))}>
                      <Button danger disabled={running || !rows.length}>清空全部任务</Button>
                    </Popconfirm>
                  </Space>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Text type="secondary" style={{ display: 'inline-block', width: 76 }}>素材</Text>
                    <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolFindAssets', true), (r) => r.canceled ? '' : `查找完成（${r.dir || '选定目录'}）：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`)}>选择文件夹并查找素材</Button>
                    <Tooltip title={settings.materialDir ? `重新扫描「${settings.materialDir}」并刷新全部图片缩略图（同名替换图片后点此立即更新）` : '尚未选择素材文件夹，点击将弹出文件夹选择'}>
                      <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolFindAssets', false), (r) => r.canceled ? '' : `刷新完成：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`)}>刷新素材和缩略图</Button>
                    </Tooltip>
                  </Space>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Text type="secondary" style={{ display: 'inline-block', width: 76 }}>审核与结果</Text>
                    <Button loading={busy} onClick={() => run(() => IPC.send('flowPoolCheckGenerated'), (r) => `检测完成：已存在 ${r.generated} 个成片`)}>检测已有成片</Button>
                    <Tooltip title="打开内置「🎬 素材快速审核」面板（支持多候选对比、悬停倍速预览、合格/勉强/淘汰打标、在线改词、一键将未合格＋缺失片段重新生成）">
                      <Button
                        disabled={!settings.outputDir}
                        style={{ background: '#0f766e', borderColor: '#0f766e', color: '#fff', fontWeight: 600 }}
                        onClick={() => setVisualReviewOpen(true)}
                      >
                        🎬 素材快速审核{stats.reviewTotal > 0 ? `（已审 ${stats.reviewReviewed}/${stats.reviewTotal}）` : ''}
                      </Button>
                    </Tooltip>
                    {stats.reviewTotal > 0 ? (
                      <Tag color={stats.reviewPending === 0 ? 'success' : 'processing'} style={{ margin: 0, fontSize: 12, padding: '2px 8px' }}>
                        审核进度：已审 <b>{stats.reviewReviewed}</b> / <b>{stats.reviewTotal}</b>
                        （✓合格 {stats.reviewPass}
                        {stats.reviewUsable ? ` · △勉强 ${stats.reviewUsable}` : ''}
                        {stats.reviewReject ? ` · ✕不合格 ${stats.reviewReject}` : ''}
                        {stats.reviewPending ? ` · ⏳待审 ${stats.reviewPending}` : ' · 🎉全部审完'}）
                      </Tag>
                    ) : null}
                  </Space>
                  </div>
                  {rowGroupBuckets.length > 0 ? (
                    <div style={{ marginBottom: 10, padding: '8px 10px', background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0' }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        <Text strong style={{ fontSize: 12, marginRight: 2 }}>任务分组：</Text>
                        <Button
                          className="flow-group-tab"
                          size="small"
                          type={rowGroupMode === 'flat' ? 'primary' : 'default'}
                          aria-pressed={rowGroupMode === 'flat'}
                          style={rowGroupMode === 'flat' ? { background: '#1677ff', borderColor: '#1677ff', color: '#fff', fontWeight: 700 } : undefined}
                          onClick={() => { setRowGroupMode('flat'); localStorage.setItem('flowPool_rowGroupMode', 'flat'); setRowPage(1); }}
                        >
                          {rowGroupMode === 'flat' ? '✓ ' : ''}全部任务（{rows.length}）
                        </Button>
                        {rowGroupBuckets.map((g, idx) => {
                          const isAct = rowGroupMode === 'group' && currentGroupBucket?.key === g.key;
                          const allDone = g.total > 0 && g.done === g.total;
                          const icon = allDone ? '✅' : g.running > 0 ? '⚡' : g.failed > 0 ? '❌' : '📁';
                          return (
                            <Button
                              key={g.key}
                              className="flow-group-tab"
                              size="small"
                              type={isAct ? 'primary' : 'default'}
                              aria-pressed={isAct}
                              onClick={() => {
                                setActiveRowGroup(g.key);
                                setRowGroupMode('group');
                                localStorage.setItem('flowPool_rowGroupMode', 'group');
                                setRowPage(1);
                              }}
                              style={{
                                fontWeight: isAct ? 600 : 400,
                                borderColor: isAct ? '#1677ff' : (g.failed > 0 ? '#ffccc7' : (allDone ? '#b7eb8f' : undefined)),
                                background: isAct ? '#1677ff' : (allDone ? '#f6ffed' : undefined),
                                color: isAct ? '#fff' : undefined,
                              }}
                            >
                              <span>{isAct ? '✓ ' : ''}{idx + 1}. {icon} {g.key}</span>
                              <span style={{ marginLeft: 6, opacity: 0.85, fontSize: 12 }}>
                                ({g.done}/{g.total}{g.reviewTotal > 0 ? ` · 审${g.reviewReviewed}/${g.reviewTotal}` : ''}{g.failed ? ` · 败${g.failed}` : ''}{g.running ? ` · 跑${g.running}` : ''})
                              </span>
                            </Button>
                          );
                        })}
                      </div>
                      {rowGroupMode === 'group' && currentGroupBucket ? (
                        <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed #cbd5e1', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                          <Space size={6} wrap>
                            <Tag color="blue">当前组：{currentGroupBucket.key}</Tag>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              共 {currentGroupBucket.total} 条 · 已完成 {currentGroupBucket.done} · 待生成 {currentGroupBucket.pending} · 生成中 {currentGroupBucket.running} · 失败 {currentGroupBucket.failed}
                              {currentGroupBucket.reviewTotal > 0
                                ? ` ｜ 🎬 审核进度 ${currentGroupBucket.reviewReviewed}/${currentGroupBucket.reviewTotal}（✓合格 ${currentGroupBucket.reviewPass}${currentGroupBucket.reviewUsable ? ` · △勉强 ${currentGroupBucket.reviewUsable}` : ''}${currentGroupBucket.reviewReject ? ` · ✕不合格 ${currentGroupBucket.reviewReject}` : ''} · ⏳待审 ${currentGroupBucket.reviewPending}）`
                                : ''}
                            </Text>
                          </Space>
                          <Space size={6} wrap>
                            {currentGroupBucket.failed > 0 ? (
                              <Button
                                size="small"
                                type="primary"
                                ghost
                                onClick={() => {
                                  const failedIds = currentGroupBucket.rows.filter((r) => r.status === 'failed').map((r) => r.id);
                                  if (failedIds.length) {
                                    run(() => IPC.send('flowPoolResetRows', failedIds, true), (r) => `已把本组 ${r.reset} 条失败任务重新加入队列`);
                                  }
                                }}
                              >
                                🔁 重跑本组失败（{currentGroupBucket.failed}）
                              </Button>
                            ) : null}
                          </Space>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  <div style={{ padding: '7px 10px', border: '1px solid #e2e8f0', borderRadius: 8, background: '#fafcff' }}>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Text strong style={{ marginRight: 4 }}>选择区</Text>
                    <Tag color="blue" style={{ margin: 0, fontSize: 12, padding: '2px 8px' }}>
                      全部任务 <b>{rows.length}</b> 条 · 已勾选 <b>{selectedRowKeys.length}</b> 条
                    </Tag>
                    <div
                      style={{
                        display: 'inline-flex',
                        borderRadius: 8,
                        overflow: 'hidden',
                        border: '1.5px solid #94a3b8',
                        boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setShowSelectedOnly(false);
                          setRowPage(1);
                        }}
                        style={{
                          padding: '3px 9px',
                          fontSize: 12,
                          fontWeight: !showSelectedOnly ? 700 : 500,
                          border: 0,
                          borderRight: '1px solid #cbd5e1',
                          cursor: 'pointer',
                          transition: 'all .15s',
                          background: !showSelectedOnly ? '#1677ff' : '#ffffff',
                          color: !showSelectedOnly ? '#ffffff' : '#334155',
                        }}
                      >
                        {!showSelectedOnly ? '✓ ' : ''}{rowGroupMode === 'group' ? '本组所有任务' : '所有任务'}（{scopedRows.length}）
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowSelectedOnly((prev) => !prev);
                          setRowPage(1);
                        }}
                        title={showSelectedOnly ? '当前仅显示已勾选，再次点击可恢复显示全部' : '点击只显示当前已勾选的任务'}
                        style={{
                          padding: '3px 9px',
                          fontSize: 12,
                          fontWeight: showSelectedOnly ? 700 : 500,
                          border: 0,
                          cursor: 'pointer',
                          transition: 'all .15s',
                          background: showSelectedOnly ? '#ea580c' : '#ffffff',
                          color: showSelectedOnly ? '#ffffff' : '#334155',
                        }}
                      >
                        {showSelectedOnly ? '✓ ' : ''}{rowGroupMode === 'group' ? '本组已勾选' : '所有已勾选'}（{scopedRows.filter((r) => selectedRowKeys.includes(r.id)).length}）
                      </button>
                    </div>
                    {showSelectedOnly ? (
                      <Tag color="orange" style={{ margin: 0, fontWeight: 600 }}>
                        🎯 当前仅展示已勾选任务
                      </Tag>
                    ) : null}
                    <Button
                      size="small"
                      disabled={!rows.length || selectedRowKeys.length === rows.length}
                      onClick={() => setSelectedRowKeys(rows.map((r) => r.id))}
                    >
                      勾选全部任务（{rows.length}）
                    </Button>
                    <Button
                      size="small"
                      disabled={!filteredRows.length}
                      onClick={() => {
                        const curIds = filteredRows.map((r) => r.id);
                        setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...curIds])));
                      }}
                    >
                      勾选当前列表（{filteredRows.length}）
                    </Button>
                    {rowGroupMode === 'group' && currentGroupBucket ? (
                            <Button
                              size="small"
                              onClick={() => {
                                const groupIds = currentGroupBucket.rows.map((r) => r.id);
                                const allSelected = groupIds.length > 0 && groupIds.every((id) => selectedRowKeys.includes(id));
                                if (allSelected) {
                                  const removeSet = new Set(groupIds);
                                  setSelectedRowKeys(selectedRowKeys.filter((k) => !removeSet.has(String(k))));
                                } else {
                                  setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...groupIds])));
                                }
                              }}
                            >
                              勾选/取消本组全部（{currentGroupBucket.total}）
                            </Button>
                    ) : null}
                    <Button size="small" disabled={!selectedRowKeys.length} onClick={() => setSelectedRowKeys([])}>取消所有勾选</Button>
                  </Space>
                  </div>
                  <div style={{ padding: '7px 10px', border: '1px solid #e2e8f0', borderRadius: 8, background: '#fafcff' }}>
                    <Text strong style={{ display: 'block', marginBottom: 5 }}>执行区</Text>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Tooltip title="待生成：只运行待生成项；未完成：包含失败项，跳过已有成片；重新生成：包含已完成项，可能覆盖已有成片。"><Text type="secondary" style={{ display: 'inline-block', width: 76, cursor: 'help' }}>立即执行 ⓘ</Text></Tooltip>
              {!running && (() => {
                const lastId = settings.lastLaunchedAccountId || 0;
                const lastIdx = lastId ? selectedIds.indexOf(lastId) : -1;
                if (lastIdx >= 0 && selectedIds.length > 1) {
                  return (
                    <>
                      <Tooltip title="从上次轮换位置继续，只运行已选的待生成任务；素材文件不可用的任务会跳过">
                        <Button type="primary" loading={busy} disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolStart', false, selectedRowKeys as string[]))}>
                          开始待生成 · 继续轮换（{selectedStats.ready}）
                        </Button>
                      </Tooltip>
                      <Tooltip title="从头开始轮换，只运行已选的待生成任务；素材文件不可用的任务会跳过">
                        <Button loading={busy} disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolStart', true, selectedRowKeys as string[]))}>
                          开始待生成 · 从头轮换（{selectedStats.ready}）
                        </Button>
                      </Tooltip>
                    </>
                  );
                }
                return <Button type="primary" loading={busy} disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolStart', true, selectedRowKeys as string[]))}>开始已选待生成（{selectedStats.ready}）</Button>;
              })()}
                    <Tooltip title="立即重新生成所有失败任务，不受当前分组、筛选和勾选影响；其他任务不会加入本次生成">
                      <Button
                        loading={busy}
                        disabled={!stats.failed}
                        onClick={() => {
                          const failedIds = rows.filter((r) => r.status === 'failed').map((r) => r.id);
                          if (failedIds.length) {
                            run(() => IPC.send('flowPoolStartSelected', failedIds, 'supplement'), (r) => `已开始重新生成 ${r.count} 条失败任务`);
                          }
                        }}
                      >
                        立即重试全部失败任务（{stats.failed}）
                      </Button>
                    </Tooltip>
                    <Tooltip title="直接开始生成：只生成已勾选任务中「未完成（待生成 + 失败）」的任务，已完成的自动跳过，没勾选的任务不生成">
                      <Button
                        type="primary"
                        loading={busy}
                        disabled={!selectedRowKeys.length}
                        onClick={() =>
                          run(
                            () => IPC.send('flowPoolStartSelected', selectedRowKeys as string[], 'supplement'),
                            (r) => `🚀 已直接开始补生成选中的任务（待生成 ${r.count} 条，未勾选的不生成）`,
                          )
                        }
                      >
                        生成已选未完成{selectedRowKeys.length ? ` (${selectedStats.needSupplement})` : ''}
                      </Button>
                    </Tooltip>
                    <Popconfirm
                      title={`确定重新生成选中的 ${selectedRowKeys.length} 条任务并直接开始生成？（含已完成 ${selectedStats.done} 条，没勾选的不生成）`}
                      disabled={!selectedRowKeys.length}
                      onConfirm={() =>
                        run(
                          () => IPC.send('flowPoolStartSelected', selectedRowKeys as string[], 'regenerate'),
                          (r) => `🚀 已直接开始重新生成选中的 ${r.count} 条任务（未勾选的不生成）`,
                        )
                      }
                    >
                      <Tooltip title="直接开始生成：将已勾选的任务全部重新生成（包括覆盖已完成的视频），没勾选的任务不生成">
                        <Button
                          type="primary"
                          style={{ background: selectedRowKeys.length ? '#722ed1' : undefined, borderColor: selectedRowKeys.length ? '#722ed1' : undefined }}
                          loading={busy}
                          disabled={!selectedRowKeys.length}
                        >
                          重新生成全部已选{selectedRowKeys.length ? ` (${selectedRowKeys.length})` : ''}
                        </Button>
                      </Tooltip>
                    </Popconfirm>
                  </Space>
                  <Space wrap align="center" style={{ display: 'flex', marginBottom: 5 }}>
                    <Tooltip title="仅调整任务状态，不会立即启动；之后可点击“开始已选待生成”。"><Text type="secondary" style={{ display: 'inline-block', width: 76, cursor: 'help' }}>稍后执行 ⓘ</Text></Tooltip>
                    <Tooltip title="将全部失败任务改为待生成，不会立即启动；范围不受当前分组或勾选影响">
                    <Button onClick={() => run(() => IPC.send('flowPoolResetRows', null, true), (r) => `已把 ${r.reset} 行失败任务重新加入队列`)}>全部失败任务改为待生成（{stats.failed}）</Button>
                    </Tooltip>
                    {stats.forceRegen > 0 ? (
                      <Tooltip title="把所有误标为「🔁 待重新生成」的任务一键取消重跑，恢复为「✅ 已完成」状态">
                        <Button
                          type="primary"
                          ghost
                          onClick={() =>
                            run(
                              () => IPC.send('flowPoolCancelRegenerate', null),
                              (r) => `已取消 ${r.restored} 条任务的「待重新生成」标记，恢复为已完成`,
                            )
                          }
                        >
                          ↩ 取消全部待重跑 ({stats.forceRegen})
                        </Button>
                      </Tooltip>
                    ) : null}
                    <Tooltip title="将已选任务改为待生成，不会立即启动；已有成片会在之后生成时被覆盖，生成中的任务会跳过">
                      <Button disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolResetRows', selectedRowKeys as string[], false), (r) => `已标记 ${r.reset} 行重新生成`)}>
                        已选改为待生成{selectedRowKeys.length ? ` (${selectedRowKeys.length})` : ''}
                      </Button>
                    </Tooltip>
                    {selectedStats.forceRegen > 0 ? (
                      <Tooltip title="取消已勾选任务的「🔁 待重新生成」标记，恢复为「✅ 已完成」状态">
                        <Button
                          onClick={() =>
                            run(
                              () => IPC.send('flowPoolCancelRegenerate', selectedRowKeys as string[]),
                              (r) => `已取消 ${r.restored} 条选中任务的「待重新生成」标记`,
                            )
                          }
                        >
                          ↩ 取消选中待重跑 ({selectedStats.forceRegen})
                        </Button>
                      </Tooltip>
                    ) : null}
                    <Tooltip title="水平翻转已选任务的素材并改为待生成，不会立即启动；没有可用素材或正在生成的任务会跳过">
                      <Button disabled={!selectedRowKeys.length} onClick={() => run(() => IPC.send('flowPoolFlipRows', selectedRowKeys as string[], true, true), (r) => `已将 ${r.count} 行水平翻转并加入待生成`)}>
                        翻转素材并设为待生成{selectedRowKeys.length ? ` (${selectedRowKeys.length})` : ''}
                      </Button>
                    </Tooltip>
                  </Space>
                  </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between' }}>
                      <Space wrap size={6}>
                        <Text strong>状态筛选</Text>
                        {([
                          { value: 'all', label: `${rowGroupMode === 'group' ? '本组全部' : '全部'} ${scopedStats.total}`, activeBg: '#1e293b', activeBorder: '#0f172a', textColor: '#334155', dotColor: '#64748b' },
                          { value: 'pending', label: `⏳ 待生成 ${scopedStats.pending}`, activeBg: '#475569', activeBorder: '#334155', textColor: '#475569', dotColor: '#64748b' },
                          { value: 'regen', label: `🔁 待重新生成 ${scopedStats.forceRegen || 0}`, activeBg: '#7c3aed', activeBorder: '#6d28d9', textColor: '#6d28d9', dotColor: '#8b5cf6' },
                          { value: 'running', label: `🔄 进行中 ${scopedStats.running}`, activeBg: '#1677ff', activeBorder: '#0958d9', textColor: '#0958d9', dotColor: '#1677ff' },
                          { value: 'done', label: `✅ 已完成 ${scopedStats.done}`, activeBg: '#16a34a', activeBorder: '#15803d', textColor: '#15803d', dotColor: '#16a34a' },
                          { value: 'failed', label: `❌ 失败 ${scopedStats.failed}`, activeBg: '#dc2626', activeBorder: '#b91c1c', textColor: '#b91c1c', dotColor: '#ef4444' },
                          { value: 'missing', label: `⚠️ 缺素材 ${scopedStats.missing}`, activeBg: '#d97706', activeBorder: '#b45309', textColor: '#b45309', dotColor: '#f59e0b' },
                        ] as const).map((item) => {
                          const active = rowFilter === item.value;
                          return (
                            <button
                              key={item.value}
                              type="button"
                              onClick={() => {
                                setRowFilter(item.value);
                                setRowPage(1);
                              }}
                              style={{
                                height: 26,
                                padding: '0 11px',
                                borderRadius: 999,
                                fontSize: 12,
                                fontWeight: active ? 700 : 600,
                                cursor: 'pointer',
                                border: `1.5px solid ${active ? item.activeBorder : '#cbd5e1'}`,
                                background: active ? item.activeBg : '#ffffff',
                                color: active ? '#ffffff' : item.textColor,
                                boxShadow: active ? '0 2px 5px rgba(15, 23, 42, 0.22)' : 'none',
                                transition: 'all 0.15s ease',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                              }}
                            >
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: active ? '#ffffff' : item.dotColor,
                                  display: 'inline-block',
                                }}
                              />
                              {item.label}
                            </button>
                          );
                        })}
                      </Space>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 10,
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '6px 10px',
                        borderRadius: 8,
                        background: '#f0fdfa',
                        border: '1px solid #99f6e4',
                      }}
                    >
                      <Space wrap size={6} align="center">
                        <Text strong style={{ color: '#0f766e' }}>🎬 审核进度</Text>
                        {(() => {
                          const total = scopedStats.reviewTotal;
                          const reviewed = scopedStats.reviewReviewed;
                          const pct = total > 0 ? Math.round((reviewed / total) * 100) : 0;
                          const passPct = total > 0 ? (scopedStats.reviewPass / total) * 100 : 0;
                          const usablePct = total > 0 ? (scopedStats.reviewUsable / total) * 100 : 0;
                          const rejectPct = total > 0 ? (scopedStats.reviewReject / total) * 100 : 0;
                          return (
                            <div
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 8,
                                padding: '2px 10px',
                                borderRadius: 999,
                                background: '#ffffff',
                                border: '1px solid #5eead4',
                                fontSize: 12,
                              }}
                            >
                              <span style={{ fontWeight: 700, color: '#0f766e' }}>
                                已审 {reviewed} / {total} ({pct}%)
                              </span>
                              <div
                                style={{
                                  width: 90,
                                  height: 8,
                                  borderRadius: 999,
                                  background: '#e2e8f0',
                                  overflow: 'hidden',
                                  display: 'flex',
                                }}
                                title={`合格 ${scopedStats.reviewPass} · 勉强 ${scopedStats.reviewUsable} · 不合格 ${scopedStats.reviewReject} · 待审核 ${scopedStats.reviewPending}`}
                              >
                                {passPct > 0 ? <div style={{ width: `${passPct}%`, background: '#16a34a' }} /> : null}
                                {usablePct > 0 ? <div style={{ width: `${usablePct}%`, background: '#d97706' }} /> : null}
                                {rejectPct > 0 ? <div style={{ width: `${rejectPct}%`, background: '#dc2626' }} /> : null}
                              </div>
                            </div>
                          );
                        })()}
                        {([
                          {
                            value: 'review_pending',
                            label: `⏳ 待审核 ${scopedStats.reviewPending}`,
                            activeBg: '#0284c7',
                            activeBorder: '#0369a1',
                            textColor: '#0369a1',
                            dotColor: '#38bdf8',
                          },
                          {
                            value: 'review_pass',
                            label: `✓ 审核合格 ${scopedStats.reviewPass + scopedStats.reviewUsable}${scopedStats.reviewUsable ? ` (含勉强${scopedStats.reviewUsable})` : ''}`,
                            activeBg: '#16a34a',
                            activeBorder: '#15803d',
                            textColor: '#15803d',
                            dotColor: '#16a34a',
                          },
                          {
                            value: 'review_reject',
                            label: `✕ 审核不合格 ${scopedStats.reviewReject}`,
                            activeBg: '#dc2626',
                            activeBorder: '#b91c1c',
                            textColor: '#b91c1c',
                            dotColor: '#ef4444',
                          },
                        ] as const).map((item) => {
                          const active = rowFilter === item.value;
                          return (
                            <button
                              key={item.value}
                              type="button"
                              onClick={() => {
                                setRowFilter(active ? 'all' : item.value);
                                setRowPage(1);
                              }}
                              style={{
                                height: 26,
                                padding: '0 11px',
                                borderRadius: 999,
                                fontSize: 12,
                                fontWeight: active ? 700 : 600,
                                cursor: 'pointer',
                                border: `1.5px solid ${active ? item.activeBorder : '#cbd5e1'}`,
                                background: active ? item.activeBg : '#ffffff',
                                color: active ? '#ffffff' : item.textColor,
                                boxShadow: active ? '0 2px 5px rgba(15, 23, 42, 0.22)' : 'none',
                                transition: 'all 0.15s ease',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                              }}
                            >
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: active ? '#ffffff' : item.dotColor,
                                  display: 'inline-block',
                                }}
                              />
                              {item.label}
                            </button>
                          );
                        })}
                      </Space>
                      <Space wrap size={6}>
                        {scopedStats.reviewReject > 0 ? (
                          <Tooltip title="直接重新生成当前范围所有标记为「✕ 审核不合格」的任务">
                            <Button
                              size="small"
                              type="primary"
                              danger
                              loading={busy}
                              onClick={() => {
                                const rejectIds = scopedRows.filter((r) => r.reviewStatus === 'reject').map((r) => r.id);
                                if (rejectIds.length) {
                                  run(
                                    () => IPC.send('flowPoolStartSelected', rejectIds, 'regenerate'),
                                    (res) => `🚀 已直接开始重新生成 ${res.count} 条审核不合格任务`,
                                  );
                                }
                              }}
                            >
                              🚀 立即重跑不合格（{scopedStats.reviewReject}）
                            </Button>
                          </Tooltip>
                        ) : null}
                        <Button
                          size="small"
                          disabled={!settings.outputDir}
                          style={{ background: '#0f766e', borderColor: '#0f766e', color: '#fff', fontWeight: 600 }}
                          onClick={() => setVisualReviewOpen(true)}
                        >
                          🎬 打开快速审核面板
                        </Button>
                      </Space>
                    </div>
                  </div>
                  {rows.length ? (
                    <Table
                      size="small"
                      rowKey="id"
                      dataSource={filteredRows}
                      columns={rowColumns as any}
                      pagination={{
                        position: ['topRight', 'bottomRight'],
                        current: rowPage,
                        pageSize: rowPageSize,
                        showSizeChanger: true,
                        pageSizeOptions: [5, 10, 15, 20, 30, 50, 100, 200],
                        showTotal: (t, range) => `${selectedRowKeys.length ? `已选 ${selectedRowKeys.length} 条 · ` : ''}第 ${range[0]}-${range[1]} 条 / 共 ${t} 条`,
                        onChange: (page, size) => {
                          setRowPage(page);
                          if (size && size !== rowPageSize) {
                            setRowPageSize(size);
                            localStorage.setItem('flowPool_rowPageSize_v2', String(size));
                          }
                        },
                      }}
                      rowSelection={{ selectedRowKeys, onChange: setSelectedRowKeys, preserveSelectedRowKeys: true }}
                      scroll={{ x: 2150 }}
                    />
                  ) : <Empty description="还没有任务：在 AI 创作工具包复制「图＋词交付表格」，回到这里点「📋 粘贴表格」按钮" />}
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
        width={980}
        onCancel={() => setPastePreview(null)}
        footer={[
          <Button key="c" onClick={() => setPastePreview(null)}>取消</Button>,
          <Button key="a" disabled={!rows.length} onClick={() => confirmPaste('append')}>追加到表格末尾</Button>,
          <Button key="r" type={pasteMatchAnalysis.matchedCount > 0 ? 'default' : 'primary'} disabled={running && rows.length > 0} onClick={() => confirmPaste('replace')}>覆盖当前表格</Button>,
          rows.length > 0 ? (
            <Tooltip
              key="prob-mark-tip"
              title="根据「图片组名字 / 片段名」匹配当前表格里的任务，将其标记为「⚠️ 片段有问题 · 待重新生成」（如果粘贴内容修改了描述词或图片，会自动同步更新，并自动只勾选这些任务）"
            >
              <Button
                key="prob-mark"
                type="primary"
                style={{ background: '#fa8c16', borderColor: '#fa8c16' }}
                disabled={pasteMatchAnalysis.matchedCount === 0 && !appendUnmatchedOnProblem}
                onClick={() => confirmMarkProblemRows(false)}
              >
                ⚠️ 匹配标记「片段有问题」待重新生成 ({pasteMatchAnalysis.matchedCount + (appendUnmatchedOnProblem ? pasteMatchAnalysis.unmatchedCount : 0)})
              </Button>
            </Tooltip>
          ) : null,
          rows.length > 0 ? (
            <Tooltip
              key="prob-start-tip"
              title="匹配并标记这些有问题需修改的片段（同步更新修改后的描述词/图片），同时只勾选它们并立即开始重新生成！"
            >
              <Button
                key="prob-start"
                type="primary"
                style={{ background: '#722ed1', borderColor: '#722ed1' }}
                disabled={pasteMatchAnalysis.matchedCount === 0 && !appendUnmatchedOnProblem}
                onClick={() => confirmMarkProblemRows(true)}
              >
                🚀 匹配并直接重新生成 ({pasteMatchAnalysis.matchedCount + (appendUnmatchedOnProblem ? pasteMatchAnalysis.unmatchedCount : 0)})
              </Button>
            </Tooltip>
          ) : null,
        ]}
      >
        {rows.length > 0 ? (
          <div
            style={{
              marginBottom: 10,
              padding: '8px 12px',
              background: pasteMatchAnalysis.matchedCount > 0 ? '#fff7e6' : '#f8fafc',
              border: `1px solid ${pasteMatchAnalysis.matchedCount > 0 ? '#ffd591' : '#e2e8f0'}`,
              borderRadius: 6,
              display: 'flex',
              flexWrap: 'wrap',
              gap: 8,
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <Space wrap size={6}>
              <Text strong style={{ color: pasteMatchAnalysis.matchedCount > 0 ? '#d46b08' : undefined }}>
                🎯 问题片段匹配识别：已在当前任务表（共 {rows.length} 条）中匹配到 {pasteMatchAnalysis.matchedCount} / {pastePreview?.rows.length || 0} 个任务
              </Text>
              {pasteMatchAnalysis.promptChangedCount > 0 ? (
                <Tag color="blue">✏️ {pasteMatchAnalysis.promptChangedCount} 条修改了描述词（将同步更新）</Tag>
              ) : null}
              {pasteMatchAnalysis.imageChangedCount > 0 ? (
                <Tag color="purple">🖼️ {pasteMatchAnalysis.imageChangedCount} 条更换了图片（将自动重找素材）</Tag>
              ) : null}
              {pasteMatchAnalysis.unmatchedCount > 0 ? (
                <Tag color="default">🆕 {pasteMatchAnalysis.unmatchedCount} 条未在当前表中找到</Tag>
              ) : null}
            </Space>
            {pasteMatchAnalysis.unmatchedCount > 0 ? (
              <Checkbox
                checked={appendUnmatchedOnProblem}
                onChange={(e) => setAppendUnmatchedOnProblem(e.target.checked)}
              >
                未匹配到的 {pasteMatchAnalysis.unmatchedCount} 行同时作为新问题片段追加
              </Checkbox>
            ) : null}
          </div>
        ) : null}
        <Table
          size="small"
          rowKey={(_, i) => String(i)}
          dataSource={pasteMatchAnalysis.items.slice(0, 200)}
          pagination={false}
          scroll={{ y: 400 }}
          columns={[
            ...(rows.length > 0
              ? [
                  {
                    title: '匹配当前表状态',
                    width: 185,
                    render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => {
                      if (!item.matched) {
                        return <Tag>🆕 未匹配（新片段）</Tag>;
                      }
                      const st = item.matched.status;
                      const stLabel =
                        st === 'done' || st === 'generated' ? '已有成片' : st === 'failed' ? '原失败' : '待生成';
                      return (
                        <Space size={4} wrap>
                          <Tag color="orange" style={{ margin: 0 }}>
                            🎯 已匹配 ({stLabel})
                          </Tag>
                          {item.promptChanged ? (
                            <Tag color="blue" style={{ margin: 0 }}>
                              ✏️ 词已改
                            </Tag>
                          ) : null}
                          {item.imageChanged ? (
                            <Tag color="purple" style={{ margin: 0 }}>
                              🖼️ 图已改
                            </Tag>
                          ) : null}
                        </Space>
                      );
                    },
                  },
                ]
              : []),
            { title: '图片名字', width: 200, ellipsis: true, render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => item.p.imageName },
            { title: '图片组名字', width: 220, ellipsis: true, render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => item.p.groupName },
            { title: '最终描述词', ellipsis: true, render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => item.p.prompt || <Text type="secondary">（沿用原任务描述词）</Text> },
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
        open={!!promptEdit}
        title={
          promptEdit?.isSplitNew
            ? `✂️ 拆分新任务：${promptEdit.groupName}（可更换图片 · 自动更新图片名字 · 修改描述词）`
            : `✏️ 查看 / 修改任务指令：${promptEdit?.groupName || '最终描述词'}`
        }
        onCancel={() => setPromptEdit(null)}
        width={820}
        footer={
          promptEdit ? (
            <Space wrap>
              {promptEdit.isSplitNew ? (
                <Button
                  key="undo-split"
                  danger
                  onClick={async () => {
                    const cur = promptEdit;
                    setPromptEdit(null);
                    await run(
                      async () => {
                        await IPC.send('flowPoolDeleteRows', [cur.rowId]);
                        setSelectedRowKeys((prev) => prev.filter((k) => String(k) !== cur.rowId));
                      },
                      () => `已撤销拆分任务「${cur.groupName}」`,
                    );
                  }}
                >
                  🗑 撤销此次拆分
                </Button>
              ) : null}
              <Button
                key="copy-text"
                onClick={async () => {
                  await navigator.clipboard.writeText(promptEdit.prompt || '');
                  message.success('已复制描述词文本');
                }}
              >
                📋 复制指令文本
              </Button>
              <Button
                key="copy-row"
                onClick={() =>
                  copyRowsAsDeliveryTable(
                    [
                      {
                        id: promptEdit.rowId,
                        imageName: promptEdit.imageName,
                        groupName: promptEdit.groupName,
                        prompt: promptEdit.prompt,
                        status: 'pending',
                        attempts: 0,
                      },
                    ],
                    `「${promptEdit.groupName}」`,
                  )
                }
              >
                📄 复制此条 4 列表格数据
              </Button>
              <Button key="cancel" onClick={() => setPromptEdit(null)}>
                {promptEdit.isSplitNew ? '稍后再改（保留此行）' : '取 消'}
              </Button>
              <Button
                key="save-only"
                type={promptEdit.isSplitNew ? 'primary' : 'default'}
                onClick={async () => {
                  const cur = promptEdit;
                  setPromptEdit(null);
                  await run(
                    () =>
                      IPC.send('flowPoolUpdateRowFromReview', {
                        rowId: cur.rowId,
                        imageName: cur.imageName,
                        imagePath: cur.imagePath,
                        groupName: cur.groupName,
                        prompt: cur.prompt,
                        sourceRowId: cur.editSourcePrompt ? cur.sourceRowId : undefined,
                        sourcePrompt: cur.editSourcePrompt ? cur.sourcePrompt : undefined,
                        markRegen: false,
                        autoStart: false,
                      }),
                    () =>
                      cur.isSplitNew
                        ? `✅ 已保存拆分新任务「${cur.groupName}」（图片：${cur.imageName}）`
                        : `💾 已保存「${cur.groupName}」的修改`,
                  );
                }}
              >
                {promptEdit.isSplitNew ? '💾 确认保存新任务（待生成）' : '💾 保存修改'}
              </Button>
              {!promptEdit.isSplitNew ? (
                <Button
                  key="save-mark"
                  style={{ background: '#fa8c16', borderColor: '#fa8c16', color: '#fff' }}
                  onClick={async () => {
                    const cur = promptEdit;
                    setPromptEdit(null);
                    await run(
                      async () => {
                        const res = await IPC.send('flowPoolUpdateRowFromReview', {
                          rowId: cur.rowId,
                          imageName: cur.imageName,
                          imagePath: cur.imagePath,
                          groupName: cur.groupName,
                          prompt: cur.prompt,
                          markRegen: true,
                          autoStart: false,
                        });
                        setSelectedRowKeys([cur.rowId]);
                        return res;
                      },
                      () => `⚠️ 已保存修改并将「${cur.groupName}」标为「待重新生成」`,
                    );
                  }}
                >
                  ⚠️ 保存并标为「待重新生成」
                </Button>
              ) : null}
              <Button
                key="save-run"
                type="primary"
                style={promptEdit.isSplitNew ? { background: '#ea580c', borderColor: '#ea580c' } : undefined}
                onClick={async () => {
                  const cur = promptEdit;
                  setPromptEdit(null);
                  await run(
                    async () => {
                      const res = await IPC.send('flowPoolUpdateRowFromReview', {
                        rowId: cur.rowId,
                        imageName: cur.imageName,
                        imagePath: cur.imagePath,
                        groupName: cur.groupName,
                        prompt: cur.prompt,
                        sourceRowId: cur.editSourcePrompt ? cur.sourceRowId : undefined,
                        sourcePrompt: cur.editSourcePrompt ? cur.sourcePrompt : undefined,
                        markRegen: true,
                        autoStart: true,
                      });
                      setSelectedRowKeys((prev) => Array.from(new Set([...prev, cur.rowId])));
                      return res;
                    },
                    () =>
                      cur.isSplitNew
                        ? `🚀 已保存并立即开始生成拆分任务「${cur.groupName}」`
                        : `🚀 已保存修改并立即重新生成「${cur.groupName}」`,
                  );
                }}
              >
                {promptEdit.isSplitNew ? '🚀 保存并立即生成此新任务' : '🚀 保存并立即重新生成'}
              </Button>
            </Space>
          ) : null
        }
      >
        {promptEdit && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {promptEdit.isSplitNew ? (
              <div
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: '#f5f3ff',
                  border: '1px solid #c4b5fd',
                  color: '#4c1d95',
                  fontSize: 12,
                }}
              >
                ✂️ 已在「<b>{promptEdit.sourceGroupName}</b>」正下方新增拆分任务「<b>{promptEdit.groupName}</b>」。
                更换图片后<b>图片名字会自动同步为新图文件名</b>，修改下方描述词后即是一条独立的新任务。
              </div>
            ) : null}

            {/* 图片预览 + 选择新图片按钮 + 同目录图片快捷点选 */}
            <div
              style={{
                padding: 10,
                borderRadius: 8,
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                {promptEdit.imagePath ? (
                  <ImageThumb
                    key={`${promptEdit.imagePath}|${promptEdit.imageName}`}
                    path={promptEdit.imagePath}
                    version={promptEdit.imageName}
                    thumbHeight={86}
                  />
                ) : (
                  <div
                    style={{
                      width: 54,
                      height: 86,
                      borderRadius: 6,
                      background: '#f1f5f9',
                      border: '1px dashed #cbd5e1',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11,
                      color: '#64748b',
                      flex: 'none',
                    }}
                  >
                    无图
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                    <Text strong style={{ fontSize: 13 }}>
                      任务图片（更换图片后自动更新「图片名字」）：
                    </Text>
                    <Button
                      type="primary"
                      size="small"
                      onClick={async () => {
                        const res = await IPC.send('flowPoolPickRowImage', {
                          currentImagePath: promptEdit.imagePath,
                        });
                        if (!res?.canceled && res?.imagePath && res?.imageName) {
                          setPromptEdit((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  imagePath: res.imagePath,
                                  imageName: res.imageName!,
                                }
                              : null,
                          );
                          loadSiblingImagesFor(res.imagePath, promptEdit.groupName);
                          message.success(`🖼 已选择新图片：${res.imageName}`);
                        }
                      }}
                    >
                      📂 从文件夹选择新图片…
                    </Button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        图片名字（第 1 列 · 换图时自动同步）：
                      </Text>
                      <Input
                        value={promptEdit.imageName}
                        onChange={(e) => {
                          const nextName = e.target.value;
                          const matchedSibling = siblingImages.find(
                            (img) => img.name.toLowerCase() === nextName.trim().toLowerCase(),
                          );
                          setPromptEdit({
                            ...promptEdit,
                            imageName: nextName,
                            imagePath: matchedSibling ? matchedSibling.path : promptEdit.imagePath,
                          });
                        }}
                      />
                    </div>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        图片组名字 / 导出文件名（第 3 列 · 默认加(2)）：
                      </Text>
                      <Input
                        value={promptEdit.groupName}
                        onChange={(e) => setPromptEdit({ ...promptEdit, groupName: e.target.value })}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* 同文件夹图片缩略图一键切换条（保持原图比例展示 + 悬浮看大图） */}
              {siblingImages.length > 0 ? (
                <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: 8 }}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 6, fontSize: 12 }}>
                    📸 同文件夹图片快速点选（共 {siblingImages.length} 张 · 原图比例展示 · 悬停可看大图 · 点击直接切换并自动更新「图片名字」）：
                  </Text>
                  <div
                    style={{
                      display: 'flex',
                      gap: 10,
                      overflowX: 'auto',
                      paddingBottom: 6,
                      alignItems: 'stretch',
                    }}
                  >
                    {siblingImages.map((img) => {
                      const isCurrent =
                        img.path === promptEdit.imagePath ||
                        img.name.toLowerCase() === (promptEdit.imageName || '').trim().toLowerCase();
                      const src = mediaUrl(img.path, (img as any).mtimeMs || img.name);
                      return (
                        <Popover
                          key={img.path}
                          placement="top"
                          mouseEnterDelay={0.2}
                          mouseLeaveDelay={0.05}
                          destroyTooltipOnHide
                          overlayStyle={{ pointerEvents: 'none' }}
                          overlayInnerStyle={{ padding: 6, pointerEvents: 'none' }}
                          content={
                            <div style={{ textAlign: 'center' }}>
                              <img
                                src={src}
                                alt={img.name}
                                style={{
                                  display: 'block',
                                  width: 'auto',
                                  height: 'auto',
                                  maxWidth: 'min(70vw, 560px)',
                                  maxHeight: 'min(72vh, 640px)',
                                  objectFit: 'contain',
                                  background: '#0f172a',
                                  borderRadius: 6,
                                }}
                              />
                              <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>
                                {img.name}
                              </div>
                            </div>
                          }
                        >
                          <div
                            onClick={() => {
                              setPromptEdit({
                                ...promptEdit,
                                imagePath: img.path,
                                imageName: img.name,
                              });
                            }}
                            style={{
                              flex: 'none',
                              minWidth: 78,
                              maxWidth: 196,
                              padding: 5,
                              borderRadius: 8,
                              cursor: 'pointer',
                              border: isCurrent ? '2px solid #7c3aed' : '1px solid #cbd5e1',
                              background: isCurrent ? '#ede9fe' : '#ffffff',
                              boxShadow: isCurrent ? '0 2px 6px rgba(124, 58, 237, 0.22)' : 'none',
                              textAlign: 'center',
                              transition: 'all .15s',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                            }}
                          >
                            <div
                              style={{
                                height: 116,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: '#f8fafc',
                                borderRadius: 5,
                                overflow: 'hidden',
                                width: '100%',
                              }}
                            >
                              <img
                                src={src}
                                alt={img.name}
                                style={{
                                  height: 116,
                                  width: 'auto',
                                  maxWidth: 184,
                                  objectFit: 'contain',
                                  borderRadius: 4,
                                  display: 'block',
                                }}
                              />
                            </div>
                            <div
                              style={{
                                marginTop: 4,
                                width: '100%',
                                maxWidth: 170,
                                fontSize: 11,
                                fontWeight: isCurrent ? 700 : 400,
                                color: isCurrent ? '#5b21b6' : '#334155',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {isCurrent ? '✓ ' : ''}
                              {img.name}
                            </div>
                          </div>
                        </Popover>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {promptEdit.isSplitNew && promptEdit.sourceRowId ? (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                }}
              >
                <Checkbox
                  checked={!!promptEdit.editSourcePrompt}
                  onChange={(e) =>
                    setPromptEdit({ ...promptEdit, editSourcePrompt: e.target.checked })
                  }
                >
                  <span style={{ fontSize: 12, fontWeight: 600, color: '#92400e' }}>
                    同时修改原任务（第 1 段：{promptEdit.sourceGroupName}）的描述词
                  </span>
                </Checkbox>
                {promptEdit.editSourcePrompt ? (
                  <div style={{ marginTop: 6 }}>
                    <Input.TextArea
                      rows={4}
                      value={promptEdit.sourcePrompt || ''}
                      onChange={(e) =>
                        setPromptEdit({ ...promptEdit, sourcePrompt: e.target.value })
                      }
                      style={{ fontSize: 12, lineHeight: 1.55 }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            <div>
              <Text type="secondary" style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
                {promptEdit.isSplitNew
                  ? `新拆分任务（${promptEdit.groupName}）的最终描述词 / 生成指令（第 4 列，可直接编辑）：`
                  : '最终描述词 / 生成指令（第 4 列，可直接编辑）：'}
              </Text>
              <Input.TextArea
                rows={9}
                autoFocus
                value={promptEdit.prompt}
                onChange={(e) => setPromptEdit({ ...promptEdit, prompt: e.target.value })}
                style={{ fontSize: 13, lineHeight: 1.65 }}
              />
            </div>
          </div>
        )}
      </Modal>
      <VisualReviewModal
        open={visualReviewOpen}
        onClose={() => {
          setVisualReviewOpen(false);
          refresh();
        }}
        outputDir={settings.outputDir || ''}
        rows={rows}
        running={running}
        onSelectAndFocusRows={(ids) => {
          setSelectedRowKeys((prev) =>
            ids.length === 1 ? Array.from(new Set([...prev, ...ids])) : ids,
          );
        }}
      />
    </div>
    </ConfigProvider>
  );
}
