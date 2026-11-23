import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatQuotaDisplay } from '../../utils/museQuota';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Divider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Popover,
  Segmented,
  Select,
  Slider,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  message,
  theme,
} from 'antd';
import {
  AppstoreOutlined,
  BellOutlined,
  CheckCircleOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownOutlined,
  EditOutlined,
  ExpandOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  HistoryOutlined,
  LinkOutlined,
  LoadingOutlined,
  LockOutlined,
  PauseCircleOutlined,
  PictureOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  RobotOutlined,
  SaveOutlined,
  SearchOutlined,
  SendOutlined,
  SlidersOutlined,
  SplitCellsOutlined,
  StepForwardOutlined,
  StopOutlined,
  SwapOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  UnlockOutlined,
  UpOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { IPC } from '@renderer/IPC';
import type {
  MuseAccountGroup,
  MuseArchiveKind,
  MuseAutoAssignConfig,
  MuseBatchJobStatus,
  MuseBatchSendConfig,
  MuseBatchWaitMode,
  MuseGroupSentLogItem,
  MuseGroupViewMode,
  MuseImageAttachment,
  MusePatrolConfig,
  MusePoolSettings,
  MusePoolState,
  MuseScheduleCloseMode,
  MuseScheduleClosePolicy,
  MuseScheduledTask,
  MuseScheduleRefreshMode,
  MuseScheduleRepeatMode,
  MuseSheetSyncPreview,
  MuseSourceMode,
  MuseTaskBucket,
  MuseTaskRecord,
  MuseTaskRunSummary,
  MuseTaskStatus,
  MuseWorkerCard,
  AuthSheetMonitorState,
} from '@mainTypes';
import { FirefoxPoolModal } from './FirefoxPoolModal';
import { AuthSheetMonitorModal } from './AuthSheetMonitorModal';
import { useDesktopPet } from '@renderer/hooks/useDesktopPet';

const { Text } = Typography;
const { TextArea } = Input;

const UNGROUPED_ID = '__UNGROUPED__';
const ALL_GROUPS_ID = '__ALL_GROUPS__';
const ARCHIVED_GROUP_ID = '__ARCHIVED__';

const ARCHIVE_KIND_META: Record<
  MuseArchiveKind,
  { label: string; short: string; tagColor: string; defaultSoftGroup: string; desc: string }
> = {
  waste: {
    label: '🗑️ 废物/淘汰',
    short: '废物',
    tagColor: 'error',
    defaultSoftGroup: '废物',
    desc: '表现差/不可用，移出日常池且工号永久封存不复用',
  },
  taken_over: {
    label: '🚫 他人占用·跳槽',
    short: '被占用',
    tagColor: 'volcano',
    defaultSoftGroup: '他人占用',
    desc: '已被其他人拿去用/跳槽，移出日常池且原工号永久封存',
  },
  suspended: {
    label: '⏸️ 停用封存',
    short: '停用',
    tagColor: 'default',
    defaultSoftGroup: '停用',
    desc: '暂时封存不上岗，需要时可随时一键恢复在职',
  },
};

const DEFAULT_ONLINE_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1Vt-eG46DaNsaNyoMBAUmnMICEwh9aHutiX-krGhB3z8/edit';

const AUTO_ASSIGN_FAST_TEMPLATE = `现在正式分配给你的永久唯一工号是：{{工号}}
请你立即记住该工号（后续所有签到、领单及在各制作表「制作人」列登记一律只用 {{工号}}）。
注意：暂时不用填表（稍后我会通知填表），现在不要调用任何工具，也不要回复或询问其他任何内容，记住了请立刻马上只回复一句话：“记住了，我是{{工号}}”`;

const AUTO_ASSIGN_SHEET_TEMPLATE = `【工号绑定指令】
现在正式分配给你的永久唯一工号是：{{工号}}
请你立即记住该工号（后续所有签到、领单及在各制作表「制作人」列登记一律只用 {{工号}}）。
请现在打开在线工作总表（https://docs.google.com/spreadsheets/d/1Vt-eG46DaNsaNyoMBAUmnMICEwh9aHutiX-krGhB3z8/edit）的「01-员工名单」分页，找到 {{工号}} 这一行，在 B列填入「{{工号}}」、C列填入你当前 Google 邮箱、F列在岗状态设为「空闲」（若已有个人固定总文件夹一并贴入 H列，严禁改动他人行或范例行）。
填好后立即回复我：“{{工号}} 已记住并完成签到”。`;

const DEFAULT_UI_AUTO_ASSIGN_CONFIG: MuseAutoAssignConfig = {
  maxAssignCount: 10,
  maxTimeoutOpenLimit: 6,
  concurrency: 4,
  readyTimeoutSec: 40,
  replyTimeoutSec: 60,
  reloadAndFollowupOnTimeout: true,
  followupWaitSec: 120,
  numberMode: 'from_start',
  startFromEmployee: '',
  syncOnlineSheet: true,
  onlineSheetUrl: DEFAULT_ONLINE_SHEET_URL,
  keepWindowOpen: false,
  closeOnTimeoutOrFail: false,
  backgroundOpen: true,
  includeUnlockedDetected: true,
  promptTemplate: AUTO_ASSIGN_FAST_TEMPLATE,
};

const DEFAULT_UI_BATCH_SEND_CONFIG: MuseBatchSendConfig = {
  concurrency: 10,
  maxSendCount: 0,
  readyTimeoutSec: 45,
  firstReplyWaitSec: 60,
  followupWaitSec: 120,
  followUpPrompt: '请问你收到我刚才发的消息了吗？如果收到了请回复确认一下。',
  closeOnReply: true,
  closeOnFinalTimeout: true,
  keepAlreadyOpenWindows: false,
  backgroundOpen: true,
  noWaitReply: false,
  closeDelaySec: 6,
  autoRetryRounds: 3,
  pipelineSend: false,
  maxOpenWindows: 10,
  confirmTimeoutSec: 300,
  keepFailedOpenAfterFinalRetry: false,
};

const DEFAULT_UI_PATROL_ASK_PROMPT =
  '是否有需要我允许的？如果有，可以现在再次发送请求，我马上帮你点允许授权；如果你自己可以处理则不用发给我授权，简短回复一句即可。';

const DEFAULT_UI_PATROL_CONFIG: MusePatrolConfig = {
  waveSize: 15,
  openConcurrency: 4,
  readyTimeoutSec: 45,
  stayMinutes: 5,
  roundRestMinutes: 0,
  stopMode: 'rounds',
  maxRounds: 6,
  maxHours: 4,
  autoAskEnabled: true,
  askPrompt: DEFAULT_UI_PATROL_ASK_PROMPT,
  skipAskWhenWorking: true,
  preferAlwaysAllow: true,
  keepAlreadyOpenWindows: true,
  backgroundOpen: true,
};

const GROUP_COLOR_PALETTE: Array<{ accent: string; tagColor: string }> = [
  { accent: '#1677ff', tagColor: 'blue' },
  { accent: '#0d9488', tagColor: 'cyan' },
  { accent: '#7c3aed', tagColor: 'purple' },
  { accent: '#ea580c', tagColor: 'volcano' },
  { accent: '#db2777', tagColor: 'magenta' },
  { accent: '#16a34a', tagColor: 'green' },
  { accent: '#0284c7', tagColor: 'geekblue' },
  { accent: '#d97706', tagColor: 'gold' },
];

type StatusFilter = 'all' | 'online_idle' | 'working' | 'approval' | 'offline';
type SendMode = 'broadcast' | 'dispatch';

interface UiImageAttachment extends MuseImageAttachment {
  id: string;
  previewUrl: string;
}

const EMPTY_IMAGES: UiImageAttachment[] = [];
const EMPTY_TEMPLATES: string[] = [];
const EMPTY_SENT_LOGS: MuseGroupSentLogItem[] = [];

interface GroupUiState {
  selectedKeys: Set<string>;
  hasInitializedSelection: boolean;
  statusFilter: StatusFilter;
  searchKeyword: string;
  sendMode: SendMode;
  images: UiImageAttachment[];
  mentionTargetKeys: Set<string>;
  mentionMultiMode: boolean;
  bottomCollapsed: boolean;
  sending: boolean;
  showSentLogs: boolean;
}

function createDefaultGroupUiState(): GroupUiState {
  return {
    selectedKeys: new Set(),
    hasInitializedSelection: false,
    statusFilter: 'all',
    searchKeyword: '',
    sendMode: 'broadcast',
    images: [],
    mentionTargetKeys: new Set(),
    mentionMultiMode: false,
    bottomCollapsed: false,
    sending: false,
    showSentLogs: false,
  };
}

interface DisplayGroupInfo {
  id: string;
  name: string;
  isUngrouped: boolean;
  isVirtualAll?: boolean;
  isArchive?: boolean;
  accentColor: string;
  tagColor: string;
  workers: MuseWorkerCard[];
  filteredWorkers: MuseWorkerCard[];
  quickLocateWorkers: MuseWorkerCard[];
  checkedWorkers: MuseWorkerCard[];
  checkedOnlineWorkers: MuseWorkerCard[];
  checkedOfflineWorkers: MuseWorkerCard[];
  checkedOpenBrowserWorkers: MuseWorkerCard[];
  offlineWorkerKeys: string[];
  offlineRememberedKeys: string[];
  mentionedWorkers: MuseWorkerCard[];
  mentionedOnlineWorkers: MuseWorkerCard[];
  scheduledTasks: MuseScheduledTask[];
  activeScheduledCount: number;
  sentLogs: MuseGroupSentLogItem[];
  stats: {
    total: number;
    online: number;
    working: number;
    approval: number;
    onlineIdle: number;
    offline: number;
  };
  taskCounts: {
    all: number;
    ok: number;
    warn: number;
    err: number;
    wait: number;
    none: number;
  };
}

type TaskFilterValue = 'all' | MuseTaskBucket | 'none';
type TaskVisualKind = 'ok' | 'warn' | 'err' | 'wait' | 'run';

const TASK_VISUAL_META: Record<
  TaskVisualKind,
  { icon: string; label: string; fg: string; bg: string; bd: string }
> = {
  ok: { icon: '✅', label: '已开始执行', fg: '#16a34a', bg: '#f0fdf4', bd: '#86efac' },
  warn: { icon: '🟡', label: '已发出，未开始响应', fg: '#b45309', bg: '#fffbeb', bd: '#fcd34d' },
  err: { icon: '❌', label: '没发出', fg: '#dc2626', bg: '#fef2f2', bd: '#fca5a5' },
  wait: { icon: '⏳', label: '未开始', fg: '#475569', bg: '#f1f5f9', bd: '#cbd5e1' },
  run: { icon: '⟳', label: '进行中', fg: '#1d4ed8', bg: '#eff6ff', bd: '#93c5fd' },
};

function taskStatusToBucket(status: MuseTaskStatus): MuseTaskBucket {
  if (status === 'started' || status === 'replied') return 'ok';
  if (status === 'sent_no_response') return 'warn';
  if (status === 'failed' || status === 'skipped' || status === 'interrupted') return 'err';
  return 'wait';
}

function taskStatusToVisual(status: MuseTaskStatus): TaskVisualKind {
  if (status === 'running' || status === 'busy_wait') return 'run';
  return taskStatusToBucket(status);
}

function getWorkerTaskBucket(
  w: MuseWorkerCard,
  selectedRun: MuseTaskRunSummary | null,
): MuseTaskBucket | 'none' {
  if (selectedRun) {
    return selectedRun.bucketByKey[w.key] || 'none';
  }
  if (!w.lastTask) return 'none';
  return taskStatusToBucket(w.lastTask.status);
}

function formatTaskShortTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${mo}-${da} ${hh}:${mm}`;
}

function cleanTaskSourceText(label?: string): string {
  if (!label) return '任务';
  return label.replace(/^\S+\s+/, '').trim() || label;
}

function describeTaskRecordText(rec: MuseTaskRecord): string {
  switch (rec.status) {
    case 'queued':
      return rec.queuePos ? `未开始 · 排队第 ${rec.queuePos} 位` : rec.stage || '未开始 · 排队等待';
    case 'running':
      return rec.stage || '正在发送确认…';
    case 'busy_wait':
      return rec.stage || 'Muse 正忙，等空闲后自动补发…';
    case 'started':
      return rec.reply ? `已开始执行 · 回复：${rec.reply}` : '已开始执行';
    case 'replied':
      return rec.reply ? `已回复：${rec.reply}` : '已开始执行并回复';
    case 'sent_no_response':
      return rec.reason || '已发出，未开始响应';
    case 'failed':
      return rec.reason ? `没发出：${rec.reason}` : '没发出';
    case 'skipped':
      return rec.reason ? `已跳过：${rec.reason}` : '已跳过';
    case 'interrupted':
      return rec.reason || '任务已停止，尚未轮到该号';
    default:
      return TASK_VISUAL_META[taskStatusToVisual(rec.status)].label;
  }
}

interface ParsedBatchTargets {
  emails: string[];
  employeeIds: string[];
  emailSet: Set<string>;
  empSet: Set<string>;
  total: number;
}

function parseBatchTargetsText(raw: string): ParsedBatchTargets {
  if (!raw || !raw.trim()) {
    return {
      emails: [],
      employeeIds: [],
      emailSet: new Set(),
      empSet: new Set(),
      total: 0,
    };
  }
  const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const emailMatches = raw.match(emailRe) || [];
  const emailSet = new Set<string>();
  const emails: string[] = [];
  for (const m of emailMatches) {
    const lower = m.trim().toLowerCase();
    if (lower && !emailSet.has(lower)) {
      emailSet.add(lower);
      emails.push(lower);
    }
  }
  const restText = raw
    .replace(emailRe, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/员工\s+(\d+)/g, '员工$1');
  const rawTokens = restText
    .split(/[\s,，;；、\t\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const empSet = new Set<string>();
  const employeeIds: string[] = [];
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase();
    if (!empSet.has(lower)) {
      empSet.add(lower);
      employeeIds.push(lower);
    }
    const digits = /^\d+$/.test(lower)
      ? lower
      : lower.match(/^员工0*(\d+)$/)?.[1] || '';
    if (digits) {
      const padded = `员工${digits.padStart(3, '0')}`;
      empSet.add(padded);
      empSet.add(`员工${Number(digits)}`);
    }
  }
  return {
    emails,
    employeeIds,
    emailSet,
    empSet,
    total: emails.length + employeeIds.length,
  };
}

function workerMatchesParsedTargets(w: MuseWorkerCard, parsed: ParsedBatchTargets): boolean {
  if (parsed.total === 0) return true;
  const em = (w.email || '').trim().toLowerCase();
  if (em && parsed.emailSet.has(em)) return true;
  const emp = (w.employeeName || '').trim().toLowerCase();
  if (!emp) return false;
  if (parsed.empSet.has(emp)) return true;
  const m = emp.match(/(\d+)/);
  if (m) {
    const numStr = String(Number(m[1]));
    if (
      parsed.empSet.has(numStr) ||
      parsed.empSet.has(m[1]) ||
      parsed.empSet.has(`员工${m[1].padStart(3, '0')}`)
    ) {
      return true;
    }
  }
  return false;
}

function playApprovalAlertChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [880, 1174.66]; // A5 -> D6 清脆双音提醒
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.16);
      gain.gain.setValueAtTime(0.001, now + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.16 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.24);
    });
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 800);
  } catch {}
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

const SCHEDULE_INTERVAL_PRESETS: Array<{ label: string; minutes: number }> = [
  { label: '5分钟', minutes: 5 },
  { label: '10分钟', minutes: 10 },
  { label: '15分钟', minutes: 15 },
  { label: '20分钟', minutes: 20 },
  { label: '30分钟', minutes: 30 },
  { label: '45分钟', minutes: 45 },
  { label: '1小时', minutes: 60 },
  { label: '1.5小时', minutes: 90 },
  { label: '2小时', minutes: 120 },
  { label: '2.5小时', minutes: 150 },
  { label: '3小时', minutes: 180 },
  { label: '4小时', minutes: 240 },
  { label: '5小时', minutes: 300 },
];

const SCHEDULE_DAILY_TIME_PRESETS: string[] = [
  '08:00',
  '08:30',
  '09:00',
  '10:00',
  '12:00',
  '14:00',
  '18:00',
  '20:00',
  '22:00',
  '23:00',
  '23:50',
];

function formatIntervalLabel(mins: number): string {
  const m = Math.max(1, Math.round(Number(mins) || 1));
  const hit = SCHEDULE_INTERVAL_PRESETS.find((p) => p.minutes === m);
  if (hit) return hit.label;
  if (m >= 60 && m % 60 === 0) return `${m / 60}小时`;
  if (m > 60) {
    const h = Math.floor(m / 60);
    const rem = m % 60;
    return `${h}小时${rem}分钟`;
  }
  return `${m}分钟`;
}

function formatScheduleTriggerTag(task: MuseScheduledTask): string {
  if (task.repeatMode === 'daily') {
    return `🕒 每天 ${task.dailyTime || '09:00'}`;
  }
  if (task.repeatMode === 'once') {
    return `⏳ 单次 ${formatIntervalLabel(task.intervalMinutes)}`;
  }
  return `🔁 每 ${formatIntervalLabel(task.intervalMinutes)}`;
}

function formatTaskActionSummaryText(task: MuseScheduledTask): string {
  if (task.closeMode === 'only_close') {
    return `（仅定时关闭浏览器 · ${task.closePolicy === 'wait_working' ? '回复中则等回完再关' : '默认强制关闭'}）`;
  }
  if (task.text) {
    return `「${task.text}」`;
  }
  const parts: string[] = [];
  if (task.autoOpenOffline) parts.push('自动开号');
  if (task.refreshMode === 'all') parts.push('强制刷新网页');
  else if (task.refreshMode === 'abnormal') parts.push('异常窗口刷新');
  if (task.closeMode === 'after_delay') parts.push(`延迟${task.closeDelayMinutes || 5}分关窗`);
  return `（仅执行 ${parts.join(' + ') || '自动化动作'}，不发消息）`;
}

function renderScheduleActionTags(task: MuseScheduledTask): React.ReactNode {
  if (task.closeMode === 'only_close') {
    return (
      <Tag color="volcano" style={{ margin: 0, fontSize: 11 }}>
        🔌 仅关窗({task.closePolicy === 'wait_working' ? '等回完' : '强关'})
      </Tag>
    );
  }
  return (
    <>
      {task.autoOpenOffline && (
        <Tag color="cyan" style={{ margin: 0, fontSize: 11 }}>
          📂自动开号
        </Tag>
      )}
      {task.refreshMode === 'all' && (
        <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>
          🔄强刷网页
        </Tag>
      )}
      {task.refreshMode === 'abnormal' && (
        <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>
          🔄异常刷新
        </Tag>
      )}
      {task.closeMode === 'after_reply' && (
        <Tag color="volcano" style={{ margin: 0, fontSize: 11 }}>
          🔌回完关窗
        </Tag>
      )}
      {task.closeMode === 'after_delay' && (
        <Tag color="volcano" style={{ margin: 0, fontSize: 11 }}>
          🔌延{task.closeDelayMinutes || 5}分关({task.closePolicy === 'wait_working' ? '等回完' : '强关'})
        </Tag>
      )}
    </>
  );
}

function formatScheduleCountdown(nextRunAt?: number, nowMs = Date.now()): string {
  if (!nextRunAt || nextRunAt <= 0) return '未启动';
  const diffSec = Math.max(0, Math.ceil((nextRunAt - nowMs) / 1000));
  if (diffSec <= 0) return '即将发送…';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) {
    return `${h}小时${String(m).padStart(2, '0')}分${String(s).padStart(2, '0')}秒`;
  }
  if (m > 0) {
    return `${m}分${String(s).padStart(2, '0')}秒`;
  }
  return `${s}秒`;
}

function formatLastOnline(ts?: number): string {
  if (!ts || ts <= 0) return '历史记录';
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) {
    return `今天 ${hh}:${mm}`;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) {
    return `昨天 ${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function formatWaitDuration(workingSince?: number, nowMs = Date.now()): string {
  if (!workingSince || workingSince <= 0) return '';
  const sec = Math.max(1, Math.floor((nowMs - workingSince) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
}

const sharedSecondTickListeners = new Set<() => void>();
let sharedSecondTickTimer: number | null = null;
let sharedSecondTickNow = Date.now();

function useSharedSecondTick(enabled: boolean): number {
  const [tick, setTick] = useState(() => (enabled ? Date.now() : sharedSecondTickNow));
  useEffect(() => {
    if (!enabled) return;
    const listener = () => setTick(sharedSecondTickNow);
    sharedSecondTickListeners.add(listener);
    if (sharedSecondTickTimer === null) {
      sharedSecondTickTimer = window.setInterval(() => {
        sharedSecondTickNow = Date.now();
        sharedSecondTickListeners.forEach((fn) => fn());
      }, 1000);
    }
    return () => {
      sharedSecondTickListeners.delete(listener);
      if (sharedSecondTickListeners.size === 0 && sharedSecondTickTimer !== null) {
        window.clearInterval(sharedSecondTickTimer);
        sharedSecondTickTimer = null;
      }
    };
  }, [enabled]);
  return tick;
}

/** AI 操作接口开关 + 操作日志（AI 通过本机接口查状态、发消息、处理审核） */
function AiApiToggle() {
  const [status, setStatus] = useState<{ enabled: boolean; port: number } | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [logs, setLogs] = useState<Array<Record<string, any>>>([]);
  useEffect(() => {
    IPC.send('aiApiGetStatus')
      .then((r: any) => setStatus(r))
      .catch(() => {});
  }, []);
  const toggle = async (enabled: boolean) => {
    const r: any = await IPC.send('aiApiSetEnabled', { enabled });
    setStatus(r);
    message.success(enabled ? '已允许 AI 操作' : '已关闭 AI 操作，AI 将无法查看或发送');
  };
  const openLog = async () => {
    const r: any = await IPC.send('aiApiGetLog', { limit: 200 });
    setLogs(Array.isArray(r) ? r : []);
    setLogOpen(true);
  };
  const actionLabel: Record<string, string> = {
    overview: '看总览',
    workers: '查账号',
    chat: '看对话',
    tasks: '看任务列表',
    task: '看任务明细',
    replies: '汇总回复',
    prepare_send: '预览发送',
    confirm_send: '✉️ 确认发送',
    prepare_resend: '预览重发',
    stop_send: '停止群发',
    approvals: '查审核',
    respond_approval: '🖐️ 处理审核',
    open_accounts: '打开账号',
    close_accounts: '关闭账号',
    patrol: '巡一遍',
    recheck: '复查黄色',
    job: '查后台任务',
    page_action: '页面查看/操作',
    check_quota: '查额度',
    worker_control: '窗口控制',
    manage_workers: '账号/分组管理',
    automation: '值班/定时/自动配号',
    firefox_pool: '火狐容器操作',
  };
  return (
    <>
      <Tooltip title="允许 AI（Antigravity）通过本机接口查看账号状态、读回复、发消息（每次需你确认）、处理审核；关闭后 AI 无法操作">
        <Tag
          color={status?.enabled ? 'purple' : 'default'}
          style={{ margin: 0, padding: '1px 7px', display: 'inline-flex', alignItems: 'center', gap: 5, userSelect: 'none' }}
        >
          <span>🤖 AI 操作</span>
          <Switch size="small" checked={Boolean(status?.enabled)} onChange={(v) => void toggle(v)} />
          <a onClick={() => void openLog()} style={{ fontSize: 11 }}>
            日志
          </a>
        </Tag>
      </Tooltip>
      <Modal
        title="🤖 AI 操作日志（最近 200 条，新的在前）"
        open={logOpen}
        onCancel={() => setLogOpen(false)}
        footer={null}
        width={760}
      >
        <div style={{ maxHeight: 520, overflow: 'auto', fontSize: 12 }}>
          {logs.length === 0 ? (
            <Text type="secondary">还没有任何 AI 操作记录</Text>
          ) : (
            logs.map((l, i) => {
              const act = String(l.action || '');
              const important = /confirm_send|respond_approval|close_accounts|open_accounts|stop_send|page_action|manage_workers|automation|firefox_pool/.test(act);
              const params = l.params ? JSON.stringify(l.params) : '';
              return (
                <div
                  key={i}
                  style={{
                    padding: '4px 6px',
                    borderBottom: '1px solid #f1f5f9',
                    background: important ? '#faf5ff' : undefined,
                    color: l.ok === false ? '#dc2626' : undefined,
                  }}
                >
                  <span style={{ color: '#64748b', marginRight: 8 }}>
                    {l.at ? new Date(String(l.at)).toLocaleString() : ''}
                  </span>
                  <b>{actionLabel[act] || act}</b>
                  {params && params !== '{}' ? <span style={{ color: '#475569' }}> {params.slice(0, 300)}</span> : null}
                  {l.ok === false && l.error ? <span> — 出错：{String(l.error)}</span> : null}
                </div>
              );
            })
          )}
        </div>
      </Modal>
    </>
  );
}

function LiveWaitDuration({ workingSince, paren = false }: { workingSince?: number; paren?: boolean }) {
  const tick = useSharedSecondTick(Boolean(workingSince && workingSince > 0));
  const str = formatWaitDuration(workingSince, tick);
  if (!str) return null;
  return <>{paren ? `(${str})` : str}</>;
}

function LiveScheduleCountdown({ nextRunAt }: { nextRunAt?: number }) {
  const tick = useSharedSecondTick(Boolean(nextRunAt && nextRunAt > 0));
  return <>{formatScheduleCountdown(nextRunAt, tick)}</>;
}

interface ImageAttachmentStripProps {
  target: string;
  list: UiImageAttachment[];
  compact?: boolean;
  onPreviewImage: (img: UiImageAttachment) => void;
  onRemoveImage: (target: string, id: string) => void;
  onClearImages: (target: string) => void;
}

const ImageAttachmentStrip = React.memo(function ImageAttachmentStrip({
  target,
  list,
  compact = false,
  onPreviewImage,
  onRemoveImage,
  onClearImages,
}: ImageAttachmentStripProps) {
  const { token } = theme.useToken();
  if (!list || list.length === 0) return null;
  const size = compact ? 38 : 48;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
        padding: compact ? '4px 6px' : '6px 8px',
        borderRadius: 6,
        background: token.colorFillAlter,
        border: `1px dashed ${token.colorPrimaryBorder}`,
      }}
    >
      <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
        🖼️ 待发图片 ×{list.length}
      </Tag>
      {list.map((img) => (
        <Tooltip key={img.id} title={`${img.name}（点击放大预览）`}>
          <div
            style={{
              position: 'relative',
              width: size,
              height: size,
              borderRadius: 6,
              overflow: 'hidden',
              border: `1px solid ${token.colorBorder}`,
              cursor: 'pointer',
              flexShrink: 0,
              background: token.colorBgContainer,
            }}
            onClick={() => onPreviewImage(img)}
          >
            <img
              src={img.previewUrl}
              alt={img.name}
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
            <span
              onClick={(ev) => {
                ev.stopPropagation();
                onRemoveImage(target, img.id);
              }}
              style={{
                position: 'absolute',
                top: 1,
                right: 1,
                width: 15,
                height: 15,
                borderRadius: '50%',
                background: 'rgba(0,0,0,0.68)',
                color: '#fff',
                fontSize: 10,
                lineHeight: '15px',
                textAlign: 'center',
                cursor: 'pointer',
              }}
            >
              ×
            </span>
          </div>
        </Tooltip>
      ))}
      <Button
        size="small"
        type="link"
        danger
        onClick={() => onClearImages(target)}
        style={{ padding: '0 4px', height: 20, fontSize: 11, marginLeft: 'auto' }}
      >
        清空图片
      </Button>
    </div>
  );
});

const SoftwareGroupMenuContent = React.memo(function SoftwareGroupMenuContent({
  targetKeys,
  availableGroups,
  selectedGroupCounts,
  movableAccountCount,
  onApply,
}: {
  targetKeys: string[];
  availableGroups: string[];
  selectedGroupCounts: Map<string, number>;
  movableAccountCount: number;
  onApply: (mode: 'replace' | 'toggle' | 'clear', groupName?: string, createIfMissing?: boolean) => void;
}) {
  const { token } = theme.useToken();
  const [newName, setNewName] = useState('');

  const handleCreateAndReplace = () => {
    const clean = newName.trim();
    if (!clean || movableAccountCount === 0) return;
    onApply('replace', clean, true);
    setNewName('');
  };

  return (
    <div style={{ width: 256, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ padding: '2px 2px 5px', borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
        <Text strong style={{ fontSize: 12.5, display: 'block' }}>
          🏷️ 切换软件账号组（已选 {targetKeys.length} 个）
        </Text>
        <Text type="secondary" style={{ fontSize: 11 }}>
          实时同步「账号管理」与桌面 Mini 分组栏（不影响 Muse 排班组）
        </Text>
      </div>

      {movableAccountCount === 0 ? (
        <Text type="warning" style={{ fontSize: 11.5 }}>
          ⚠️ 当前选中项均为未入库临时窗口，请先在「账号管理」保存账号后再换软件组
        </Text>
      ) : (
        movableAccountCount < targetKeys.length && (
          <Text type="secondary" style={{ fontSize: 11 }}>
            注：其中 {targetKeys.length - movableAccountCount} 个未匹配账号库的临时窗口将自动跳过
          </Text>
        )
      )}

      {availableGroups.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 210, overflowY: 'auto' }}>
          {availableGroups.map((g) => {
            const cnt = selectedGroupCounts.get(g) || 0;
            const isAllIn = movableAccountCount > 0 && cnt === movableAccountCount;
            const isSomeIn = cnt > 0 && cnt < movableAccountCount;
            return (
              <div key={g} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <Button
                  size="small"
                  type={isAllIn ? 'primary' : 'text'}
                  ghost={isAllIn}
                  disabled={movableAccountCount === 0}
                  onClick={() => onApply('replace', g, false)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    height: 27,
                    paddingInline: 8,
                    textAlign: 'left',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>
                    {isAllIn ? '✓ ' : ''}
                    {g}
                  </span>
                  <span style={{ fontSize: 10.5, opacity: 0.72, flexShrink: 0, marginLeft: 4 }}>
                    {isAllIn ? '当前' : isSomeIn ? `${cnt}/${movableAccountCount}` : '切入'}
                  </span>
                </Button>
                <Tooltip title="多组并存模式：追加或移除此软件组标签（不覆盖现有组）">
                  <Button
                    size="small"
                    type={cnt > 0 ? 'dashed' : 'default'}
                    disabled={movableAccountCount === 0}
                    onClick={() => onApply('toggle', g, false)}
                    style={{ height: 27, paddingInline: 6, fontSize: 10.5, flexShrink: 0 }}
                  >
                    {isAllIn ? '✓多挂' : isSomeIn ? '±多挂' : '+多挂'}
                  </Button>
                </Tooltip>
              </div>
            );
          })}
        </div>
      ) : (
        <Text type="secondary" style={{ fontSize: 11.5, paddingBlock: 4 }}>
          暂无自定义软件账号组，可在下方直接新建并切入
        </Text>
      )}

      <div style={{ display: 'flex', gap: 4 }}>
        <Input
          size="small"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onPressEnter={handleCreateAndReplace}
          placeholder="输入新软件组名…"
          style={{ flex: 1, fontSize: 11.5 }}
        />
        <Button
          size="small"
          type="primary"
          disabled={!newName.trim() || movableAccountCount === 0}
          onClick={handleCreateAndReplace}
          style={{ fontSize: 11.5 }}
        >
          新建切入
        </Button>
      </div>

      <Divider style={{ margin: '2px 0' }} />
      <Button
        size="small"
        danger
        type="text"
        disabled={movableAccountCount === 0}
        onClick={() => onApply('clear')}
        style={{ height: 26, fontSize: 11.5 }}
      >
        清空软件账号组（变回未分组）
      </Button>
    </div>
  );
});

const ArchiveMenuContent = React.memo(function ArchiveMenuContent({
  targetKeys,
  currentArchiveKinds,
  hasArchivedTarget,
  initialNote,
  syncSoftGroup,
  onChangeSyncSoftGroup,
  closeBrowsers,
  onChangeCloseBrowsers,
  onApply,
  onForget,
}: {
  targetKeys: string[];
  currentArchiveKinds: Set<MuseArchiveKind>;
  hasArchivedTarget: boolean;
  initialNote?: string;
  syncSoftGroup: boolean;
  onChangeSyncSoftGroup: (v: boolean) => void;
  closeBrowsers: boolean;
  onChangeCloseBrowsers: (v: boolean) => void;
  onApply: (kind: MuseArchiveKind | null, note: string, syncGroupName?: string, closeBrowsers?: boolean) => void;
  onForget?: () => void;
}) {
  const { token } = theme.useToken();
  const [note, setNote] = useState(initialNote || '');

  return (
    <div style={{ width: 272, display: 'flex', flexDirection: 'column', gap: 7 }}>
      <div style={{ padding: '2px 2px 5px', borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
        <Text strong style={{ fontSize: 12.5, display: 'block' }}>
          🚫 员工归档 / 淘汰分类（已选 {targetKeys.length} 个）
        </Text>
        <Text type="secondary" style={{ fontSize: 11 }}>
          移出日常活跃池与所有自动任务，原工号永久封存保留
        </Text>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {(['waste', 'taken_over', 'suspended'] as MuseArchiveKind[]).map((k) => {
          const meta = ARCHIVE_KIND_META[k];
          const isCur = currentArchiveKinds.has(k);
          return (
            <Button
              key={k}
              size="small"
              className="mp-archive-option"
              type={isCur ? 'primary' : 'default'}
              ghost={isCur}
              onClick={() =>
                onApply(
                  k,
                  note.trim(),
                  syncSoftGroup ? meta.defaultSoftGroup : undefined,
                  closeBrowsers,
                )
              }
              style={{
                height: 'auto',
                padding: '6px 9px',
                textAlign: 'left',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: 2,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                <span style={{ fontWeight: 600, fontSize: 12 }}>{meta.label}</span>
                {isCur && (
                  <Tag color={meta.tagColor} style={{ margin: 0, fontSize: 10, lineHeight: '15px' }}>
                    当前
                  </Tag>
                )}
              </div>
              <span style={{ fontSize: 10.5, opacity: 0.72, whiteSpace: 'normal', lineHeight: 1.35 }}>
                {meta.desc}
              </span>
            </Button>
          );
        })}
      </div>

      <Input
        size="small"
        allowClear
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="备注原因（可选，如：被某某拿走 / 封号）"
        style={{ fontSize: 11.5 }}
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Checkbox
          checked={syncSoftGroup}
          onChange={(e) => onChangeSyncSoftGroup(e.target.checked)}
          style={{ fontSize: 11.5 }}
        >
          同步切软件账号组（废物 / 他人占用 / 停用）
        </Checkbox>
        <Checkbox
          checked={closeBrowsers}
          onChange={(e) => onChangeCloseBrowsers(e.target.checked)}
          style={{ fontSize: 11.5 }}
        >
          立即关闭其已打开的浏览器窗口
        </Checkbox>
      </div>

      <div
        style={{
          fontSize: 11,
          lineHeight: 1.4,
          padding: '4px 7px',
          borderRadius: 6,
          background: token.colorInfoBg,
          color: token.colorInfoText,
        }}
      >
        🔒 原绑定 / 待核实 / 已用工号将永久封存保留，绝不重复分配给新账号
      </div>

      {hasArchivedTarget && (
        <>
          <Divider style={{ margin: '2px 0' }} />
          <Button
            size="small"
            type="primary"
            block
            onClick={() => onApply(null, '', undefined, false)}
            style={{ height: 28, fontSize: 12 }}
          >
            ♻️ 恢复在职（移回归档前排班组）
          </Button>
        </>
      )}

      {onForget && (
        <>
          <Divider style={{ margin: '2px 0' }} />
          <Button
            size="small"
            danger
            block
            icon={<DeleteOutlined />}
            onClick={onForget}
            style={{ height: 27, fontSize: 11.5 }}
          >
            {targetKeys.length > 1
              ? `🧹 彻底忘记所选 (${targetKeys.length})（移出已记住）…`
              : '🧹 彻底忘记此员工（移出已记住）…'}
          </Button>
        </>
      )}
    </div>
  );
});

interface WorkerCardStableActions {
  onToggleCheck: (groupId: string, key: string, checked: boolean) => void;
  onStartEditEmp: (key: string, currentManualName: string) => void;
  onCancelEditEmp: (key: string) => void;
  onChangePendingEmp: (key: string, val: string) => void;
  onSaveLockEmployee: (key: string, rawVal?: string) => void;
  onUnlockEmployee: (key: string) => void;
  onResolvePendingVerify: (key: string, action: 'confirm_lock' | 'release') => void;
  getEmployeeSelectOptionsFor: (key: string) => Array<{ label: string; value: string }>;
  onToggleMovePopover: (popId: string, open: boolean) => void;
  renderMoveGroupMenu: (targetKeys: string[], currentGroupId?: string) => React.ReactNode;
  onToggleSoftGroupPopover: (popId: string, open: boolean) => void;
  renderSoftGroupMenu: (targetKeys: string[]) => React.ReactNode;
  onToggleArchivePopover: (popId: string, open: boolean) => void;
  renderArchiveMenu: (targetKeys: string[]) => React.ReactNode;
  onQuickRestoreWorker: (key: string) => void;
  onExpandWorker: (key: string) => void;
  onOpenSingleWorker: (key: string) => void;
  onReloadSingleWorker: (key: string) => void;
  onCloseSingleWorker: (key: string) => void;
  onForgetWorker: (key: string) => void;
  onFocusWindow: (key: string) => void;
  onCopyLastReply: (key: string) => void;
  onRespondApproval: (keys: string[], decision: 'allow' | 'reject') => void;
  onSendCardByKey: (key: string, rawText?: string) => Promise<boolean>;
  onPickImages: (target: string) => void;
  onPasteImages: (e: React.ClipboardEvent, target: string) => void;
  onDropImages: (e: React.DragEvent, target: string) => void;
  onPreviewImage: (img: UiImageAttachment) => void;
  onRemoveImage: (target: string, id: string) => void;
  onClearImages: (target: string) => void;
  onResendTasks: (keys: string[], runId?: string) => Promise<void>;
}

interface WorkerCardComposerProps {
  workerKey: string;
  employeeName: string;
  images: UiImageAttachment[];
  isSending: boolean;
  syncVersion: number;
  quickTemplates: string[];
  cardDraftRef: React.MutableRefObject<Record<string, string>>;
  actions: WorkerCardStableActions;
}

/**
 * 独立隔离的单卡片输入栏：
 * - 打字状态完全收敛在本组件内部，绝不触发父级卡片或全局 20 张卡片重渲染；
 * - 使用纯 JS 计算动态行数（1~4 行）替代 Antd autoSize 隐藏 DOM + ResizeObserver，彻底消除缩放网格内的强制回流。
 */
const WorkerCardComposer = React.memo(function WorkerCardComposer({
  workerKey,
  employeeName,
  images,
  isSending,
  syncVersion,
  quickTemplates,
  cardDraftRef,
  actions,
}: WorkerCardComposerProps) {
  const [draftText, setDraftText] = useState<string>(() => cardDraftRef.current[workerKey] || '');
  const [tplOpen, setTplOpen] = useState<boolean>(false);

  useEffect(() => {
    setDraftText(cardDraftRef.current[workerKey] || '');
  }, [workerKey, syncVersion, cardDraftRef]);

  const computedRows = useMemo(() => {
    if (!draftText) return 1;
    const lines = draftText.split('\n');
    let rows = 0;
    for (let i = 0; i < lines.length; i++) {
      rows += Math.max(1, Math.ceil(lines[i].length / 26));
    }
    return Math.min(4, Math.max(1, rows));
  }, [draftText]);

  const triggerSend = async () => {
    const ok = await actions.onSendCardByKey(workerKey, draftText);
    if (ok) {
      cardDraftRef.current[workerKey] = '';
      setDraftText('');
    }
  };

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 2 }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => actions.onDropImages(e, workerKey)}
    >
      <ImageAttachmentStrip
        target={workerKey}
        list={images}
        compact
        onPreviewImage={actions.onPreviewImage}
        onRemoveImage={actions.onRemoveImage}
        onClearImages={actions.onClearImages}
      />
      <div style={{ display: 'flex', gap: 5, alignItems: 'flex-end' }}>
        <Tooltip title="选择本地图片发送（也支持直接在输入框 Ctrl+V / Cmd+V 粘贴截图或拖入图片）">
          <Button
            size="small"
            className="mp-btn-exec-default"
            icon={<PictureOutlined />}
            onClick={() => actions.onPickImages(workerKey)}
            style={{ height: 28, paddingInline: 7 }}
          />
        </Tooltip>
        <Popover
          trigger="click"
          placement="topLeft"
          open={tplOpen}
          onOpenChange={setTplOpen}
          content={
            <div style={{ width: 290, maxHeight: 280, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: '#475569', paddingBottom: 4, borderBottom: '1px solid #f1f5f9' }}>
                ⚡ 选择预设快捷话术（点击填入输入框）
              </div>
              {quickTemplates.length === 0 ? (
                <div style={{ fontSize: 12, color: '#94a3b8', padding: '12px 4px', textAlign: 'center' }}>
                  暂无预设话术，可在下方「话术 → 管理」中添加
                </div>
              ) : (
                quickTemplates.map((tpl, idx) => (
                  <div
                    key={idx}
                    onClick={() => {
                      cardDraftRef.current[workerKey] = tpl;
                      setDraftText(tpl);
                      setTplOpen(false);
                    }}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid #e2e8f0',
                      background: '#f8fafc',
                      cursor: 'pointer',
                      fontSize: 12,
                      lineHeight: 1.45,
                      color: '#1e293b',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                    title={tpl.length > 160 ? `${tpl.slice(0, 160)}…` : tpl}
                  >
                    <span style={{ color: '#2563eb', fontWeight: 600, marginRight: 5 }}>#{idx + 1}</span>
                    {tpl}
                  </div>
                ))
              )}
            </div>
          }
        >
          <Tooltip title="选择预设快捷话术填入">
            <Button
              size="small"
              className="mp-btn-exec-default"
              style={{ height: 28, paddingInline: 6, fontSize: 12 }}
            >
              ⚡
            </Button>
          </Tooltip>
        </Popover>
        <TextArea
          size="small"
          rows={computedRows}
          value={draftText}
          onChange={(e) => {
            const val = e.target.value;
            cardDraftRef.current[workerKey] = val;
            setDraftText(val);
          }}
          onPaste={(e) => actions.onPasteImages(e, workerKey)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              triggerSend();
            }
          }}
          placeholder={`给 ${employeeName || '当前员工'} 发消息或粘贴图片…（回车发送）`}
          style={{ flex: 1, fontSize: 12, lineHeight: 1.5, minHeight: 28, resize: 'none' }}
        />
        <Button
          size="small"
          type="primary"
          className="mp-btn-exec-primary"
          icon={<SendOutlined />}
          loading={isSending}
          onClick={triggerSend}
          style={{ height: 28, paddingInline: 10 }}
        >
          {images.length > 0 ? `发图(${images.length})` : '发送'}
        </Button>
      </div>
    </div>
  );
});

interface WorkerCardItemProps {
  worker: MuseWorkerCard;
  groupId: string;
  groupName: string;
  groupTagColor: string;
  isUngrouped: boolean;
  workerGroupId: string;
  workerGroupName: string;
  workerGroupTagColor: string;
  workerIsUngrouped: boolean;
  isChecked: boolean;
  isFlashing: boolean;
  isEditingEmp: boolean;
  pendingEmpVal: string | undefined;
  conflictPeersText: string;
  isMovePopoverOpen: boolean;
  isSoftGroupPopoverOpen: boolean;
  isArchivePopoverOpen: boolean;
  isApproving: boolean;
  isCardSending: boolean;
  cardImages: UiImageAttachment[];
  draftSyncVersion: number;
  cardChatHeight: number;
  chatFontSize: number;
  quickTemplates: string[];
  selectedTaskRun: MuseTaskRunSummary | null;
  showEmptyTaskLine: boolean;
  cardDomRefs: React.MutableRefObject<Record<string, HTMLDivElement | null>>;
  cardDraftRef: React.MutableRefObject<Record<string, string>>;
  actions: WorkerCardStableActions;
}

function areWorkerMessagesEqual(a: MuseWorkerCard['messages'], b: MuseWorkerCard['messages']): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const start = Math.max(0, a.length - 3);
  for (let i = start; i < a.length; i++) {
    const ma = a[i];
    const mb = b[i];
    if (
      ma.id !== mb.id ||
      ma.role !== mb.role ||
      ma.text !== mb.text ||
      (ma.links?.length || 0) !== (mb.links?.length || 0)
    ) {
      return false;
    }
  }
  const firstIdx = Math.max(0, a.length - 30);
  if (a[firstIdx]?.id !== b[firstIdx]?.id || a[firstIdx]?.text !== b[firstIdx]?.text) {
    return false;
  }
  return true;
}

function areWorkerCardPropsEqual(prev: WorkerCardItemProps, next: WorkerCardItemProps): boolean {
  if (
    prev.isChecked !== next.isChecked ||
    prev.isFlashing !== next.isFlashing ||
    prev.isEditingEmp !== next.isEditingEmp ||
    prev.pendingEmpVal !== next.pendingEmpVal ||
    prev.conflictPeersText !== next.conflictPeersText ||
    prev.isMovePopoverOpen !== next.isMovePopoverOpen ||
    prev.isSoftGroupPopoverOpen !== next.isSoftGroupPopoverOpen ||
    prev.isArchivePopoverOpen !== next.isArchivePopoverOpen ||
    prev.isApproving !== next.isApproving ||
    prev.isCardSending !== next.isCardSending ||
    prev.cardImages !== next.cardImages ||
    prev.draftSyncVersion !== next.draftSyncVersion ||
    prev.cardChatHeight !== next.cardChatHeight ||
    prev.chatFontSize !== next.chatFontSize ||
    prev.quickTemplates !== next.quickTemplates ||
    prev.selectedTaskRun !== next.selectedTaskRun ||
    prev.showEmptyTaskLine !== next.showEmptyTaskLine ||
    prev.groupId !== next.groupId ||
    prev.groupName !== next.groupName ||
    prev.groupTagColor !== next.groupTagColor ||
    prev.isUngrouped !== next.isUngrouped ||
    prev.workerGroupId !== next.workerGroupId ||
    prev.workerGroupName !== next.workerGroupName ||
    prev.workerGroupTagColor !== next.workerGroupTagColor ||
    prev.workerIsUngrouped !== next.workerIsUngrouped
  ) {
    return false;
  }
  if (next.isMovePopoverOpen || next.isSoftGroupPopoverOpen || next.isArchivePopoverOpen) return false;

  const wa = prev.worker;
  const wb = next.worker;
  if (wa === wb) return true;
  if (
    wa.key !== wb.key ||
    (wa.accountId || '') !== (wb.accountId || '') ||
    (wa.archiveKind || '') !== (wb.archiveKind || '') ||
    (wa.archiveNote || '') !== (wb.archiveNote || '') ||
    wa.online !== wb.online ||
    wa.browserOpen !== wb.browserOpen ||
    wa.everConnected !== wb.everConnected ||
    wa.lastOnlineAt !== wb.lastOnlineAt ||
    wa.working !== wb.working ||
    wa.typingBubble !== wb.typingBubble ||
    wa.workingSince !== wb.workingSince ||
    wa.approvalHint !== wb.approvalHint ||
    wa.approvalDetail !== wb.approvalDetail ||
    wa.museStage !== wb.museStage ||
    wa.museStatus !== wb.museStatus ||
    (wa.quota?.checkedAt || 0) !== (wb.quota?.checkedAt || 0) ||
    wa.employeeName !== wb.employeeName ||
    wa.manualEmployeeName !== wb.manualEmployeeName ||
    wa.detectedEmployeeName !== wb.detectedEmployeeName ||
    wa.pendingVerifyEmployeeName !== wb.pendingVerifyEmployeeName ||
    wa.pendingVerifyReason !== wb.pendingVerifyReason ||
    wa.autoAssignStage !== wb.autoAssignStage ||
    wa.email !== wb.email ||
    wa.pid !== wb.pid ||
    wa.noteText !== wb.noteText ||
    wa.tabCount !== wb.tabCount ||
    wa.lastSendError !== wb.lastSendError ||
    (wa.tags || []).join('\u0001') !== (wb.tags || []).join('\u0001') ||
    (wa.softwareGroups || []).join('\u0001') !== (wb.softwareGroups || []).join('\u0001') ||
    (wa.firefoxInfo?.ffInstanceId || '') !== (wb.firefoxInfo?.ffInstanceId || '') ||
    (wa.firefoxInfo?.containerName || '') !== (wb.firefoxInfo?.containerName || '')
  ) {
    return false;
  }
  const ta = wa.lastTask;
  const tb = wb.lastTask;
  if (
    (ta?.id || '') !== (tb?.id || '') ||
    (ta?.runId || '') !== (tb?.runId || '') ||
    (ta?.status || '') !== (tb?.status || '') ||
    (ta?.stage || '') !== (tb?.stage || '') ||
    (ta?.reason || '') !== (tb?.reason || '') ||
    (ta?.reply || '') !== (tb?.reply || '') ||
    (ta?.queuePos || 0) !== (tb?.queuePos || 0) ||
    (ta?.updatedAt || 0) !== (tb?.updatedAt || 0)
  ) {
    return false;
  }
  return areWorkerMessagesEqual(wa.messages, wb.messages);
}

const WorkerCardItem = React.memo(function WorkerCardItem({
  worker: w,
  groupId,
  groupName: _groupName,
  groupTagColor: _groupTagColor,
  isUngrouped: _isUngrouped,
  workerGroupId,
  workerGroupName,
  workerGroupTagColor,
  workerIsUngrouped,
  isChecked,
  isFlashing,
  isEditingEmp,
  pendingEmpVal,
  conflictPeersText,
  isMovePopoverOpen,
  isSoftGroupPopoverOpen,
  isArchivePopoverOpen,
  isApproving,
  isCardSending,
  cardImages,
  draftSyncVersion,
  cardChatHeight,
  chatFontSize,
  quickTemplates,
  selectedTaskRun,
  showEmptyTaskLine,
  cardDomRefs,
  cardDraftRef,
  actions,
}: WorkerCardItemProps) {
  const { token } = theme.useToken();
  const [customEmpInput, setCustomEmpInput] = useState<string>('');
  const [histOpen, setHistOpen] = useState<boolean>(false);
  const [histItems, setHistItems] = useState<MuseTaskRecord[] | null>(null);
  const [histLoading, setHistLoading] = useState<boolean>(false);
  const [resendingRunId, setResendingRunId] = useState<string | null>(null);

  useEffect(() => {
    if (!histOpen) return;
    let cancelled = false;
    setHistLoading(true);
    IPC.send('musePoolGetTaskHistory', w.key)
      .then((list) => {
        if (!cancelled) setHistItems(Array.isArray(list) ? list : []);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setHistLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [histOpen, w.key, w.lastTask?.updatedAt, w.lastTask?.status]);

  const displayTask: MuseTaskRecord | null = useMemo(() => {
    if (!selectedTaskRun) return w.lastTask || null;
    if (w.lastTask?.runId === selectedTaskRun.id) return w.lastTask;
    const fromLoaded = histItems?.find((it) => it.runId === selectedTaskRun.id);
    if (fromLoaded) return fromLoaded;
    const b = selectedTaskRun.bucketByKey[w.key];
    if (!b) return null;
    const synthStatus: MuseTaskStatus =
      b === 'ok'
        ? 'started'
        : b === 'warn'
          ? 'sent_no_response'
          : b === 'err'
            ? 'failed'
            : 'queued';
    return {
      id: `${selectedTaskRun.id}:${w.key}`,
      runId: selectedTaskRun.id,
      key: w.key,
      source: selectedTaskRun.source,
      sourceLabel: selectedTaskRun.sourceLabel,
      textPreview: selectedTaskRun.textPreview,
      status: synthStatus,
      createdAt: selectedTaskRun.startedAt,
      updatedAt: selectedTaskRun.finishedAt || selectedTaskRun.startedAt,
    };
  }, [selectedTaskRun, w.lastTask, w.key, histItems]);

  const handleTriggerResend = async (e: React.MouseEvent, runId?: string) => {
    e.stopPropagation();
    const lockId = runId || '__latest__';
    if (resendingRunId) return;
    setResendingRunId(lockId);
    try {
      await actions.onResendTasks([w.key], runId);
    } finally {
      setResendingRunId(null);
    }
  };

  const outerCardElRef = useRef<HTMLDivElement | null>(null);
  const chatScrollElRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomLocalRef = useRef<boolean>(true);
  const prevMsgSigRef = useRef<string>('');

  useEffect(() => {
    cardDomRefs.current[w.key] = outerCardElRef.current;
    return () => {
      if (cardDomRefs.current[w.key] === outerCardElRef.current) {
        delete cardDomRefs.current[w.key];
      }
    };
  }, [w.key, cardDomRefs]);

  const lastMsg = w.messages[w.messages.length - 1];
  const msgSig = `${w.messages.length}:${lastMsg?.id || ''}:${lastMsg?.text?.length || 0}:${w.working ? 1 : 0}:${w.approvalHint || ''}`;

  useEffect(() => {
    const el = chatScrollElRef.current;
    if (!el || !w.online) return;
    const hasNewContent = prevMsgSigRef.current !== msgSig;
    prevMsgSigRef.current = msgSig;
    if (hasNewContent) {
      pinnedBottomLocalRef.current = true;
    }
    if (hasNewContent || pinnedBottomLocalRef.current) {
      el.scrollTop = el.scrollHeight;
      const rafId = window.requestAnimationFrame(() => {
        if (chatScrollElRef.current) {
          chatScrollElRef.current.scrollTop = chatScrollElRef.current.scrollHeight;
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [msgSig, w.online, cardChatHeight, chatFontSize]);

  const isManual = Boolean(w.manualEmployeeName);
  const isAutoDetected = !w.manualEmployeeName && Boolean(w.detectedEmployeeName);
  const currentSelectVal = pendingEmpVal !== undefined ? pendingEmpVal : w.employeeName;
  const hasConflict = Boolean(conflictPeersText);
  const cardPopId = `card:${w.key}`;

  return (
    <div
      ref={outerCardElRef}
      style={{
        display: 'flex',
        flexDirection: 'column',
        contentVisibility: 'auto',
        containIntrinsicSize: '280px 310px',
      }}
    >
      <Card
        size="small"
        style={{
          borderColor: isFlashing
            ? token.colorWarning
            : hasConflict
              ? token.colorError
              : isChecked
                ? token.colorPrimary
                : token.colorBorderSecondary,
          boxShadow: isFlashing
            ? `0 0 0 3px ${token.colorWarningBg}, 0 0 12px ${token.colorWarning}`
            : hasConflict
              ? `0 0 0 1px ${token.colorErrorBorder}`
              : undefined,
          transition: 'box-shadow 0.25s ease, border-color 0.25s ease',
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
          opacity: w.online ? 1 : 0.85,
        }}
        styles={{
          body: {
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            height: '100%',
          },
        }}
      >
        {w.archiveKind && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '3px 7px',
              borderRadius: 6,
              background: token.colorFillAlter,
              border: `1px dashed ${token.colorBorder}`,
              fontSize: 11,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flexWrap: 'wrap' }}>
              <Tag
                color={ARCHIVE_KIND_META[w.archiveKind].tagColor}
                style={{ margin: 0, fontSize: 10.5, lineHeight: '16px', fontWeight: 600 }}
              >
                {ARCHIVE_KIND_META[w.archiveKind].label}
              </Tag>
              {w.employeeName && (
                <Text type="secondary" style={{ fontSize: 10.5 }}>
                  🔒 工号已封存({w.employeeName})
                </Text>
              )}
              {w.archiveNote && (
                <Text
                  type="secondary"
                  style={{ fontSize: 10.5, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  title={w.archiveNote}
                >
                  · {w.archiveNote}
                </Text>
              )}
            </div>
            <Button
              size="small"
              type="link"
              onClick={() => actions.onQuickRestoreWorker(w.key)}
              style={{ height: 18, paddingInline: 4, fontSize: 11, flexShrink: 0 }}
            >
              ♻️ 恢复在职
            </Button>
          </div>
        )}
        {/* 卡片头部：严格单行显示（勾选 + 锁定工号[内含改] + 状态标签 + 放大图标） */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 4,
            flexWrap: isEditingEmp ? 'wrap' : 'nowrap',
            minWidth: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              flex: 1,
              minWidth: 0,
              flexWrap: isEditingEmp ? 'wrap' : 'nowrap',
              overflow: isEditingEmp ? 'visible' : 'hidden',
            }}
          >
            <Checkbox
              checked={isChecked}
              onChange={(e) => actions.onToggleCheck(groupId, w.key, e.target.checked)}
              style={{ flexShrink: 0 }}
            />

            {isManual && !isEditingEmp ? (
              <Tooltip title="该工号已永久绑定保存到此账号，网页抓取绝不会篡改；点击标签内右侧「改」可调整">
                <Tag
                  color="blue"
                  icon={<LockOutlined />}
                  style={{
                    margin: 0,
                    fontWeight: 600,
                    fontSize: 12,
                    paddingInline: 6,
                    lineHeight: '20px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                    maxWidth: '100%',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {w.manualEmployeeName}
                  </span>
                  <span
                    onClick={(e) => {
                      e.stopPropagation();
                      actions.onStartEditEmp(w.key, w.manualEmployeeName);
                    }}
                    style={{
                      marginLeft: 1,
                      paddingLeft: 5,
                      borderLeft: '1px solid rgba(22, 119, 255, 0.28)',
                      fontWeight: 400,
                      fontSize: 11,
                      cursor: 'pointer',
                      opacity: 0.85,
                      flexShrink: 0,
                    }}
                  >
                    改
                  </span>
                </Tag>
              </Tooltip>
            ) : (
              <>
                <Select
                  size="small"
                  showSearch
                  placeholder="选工号"
                  value={currentSelectVal || undefined}
                  onChange={(val) => actions.onChangePendingEmp(w.key, val || '')}
                  style={{ width: 108, minWidth: 82 }}
                  options={actions.getEmployeeSelectOptionsFor(w.key)}
                  popupMatchSelectWidth={210}
                  popupClassName="muse-pool-popover"
                  dropdownRender={(menu) => (
                    <>
                      {menu}
                      <Divider style={{ margin: '4px 0' }} />
                      <div style={{ display: 'flex', gap: 4, padding: '4px 6px' }}>
                        <Input
                          size="small"
                          placeholder="自定义工号回车保存"
                          value={customEmpInput}
                          onChange={(e) => setCustomEmpInput(e.target.value)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter' && customEmpInput.trim()) {
                              actions.onSaveLockEmployee(w.key, customEmpInput.trim());
                              setCustomEmpInput('');
                            }
                          }}
                        />
                        <Button
                          size="small"
                          type="primary"
                          className="mp-btn-exec-primary mp-btn-xs"
                          onClick={() => {
                            if (!customEmpInput.trim()) return;
                            actions.onSaveLockEmployee(w.key, customEmpInput.trim());
                            setCustomEmpInput('');
                          }}
                        >
                          保存
                        </Button>
                      </div>
                    </>
                  )}
                />
                <Tooltip title="点击后将该工号永久保存固定到此账号，除非你手动点「改」，否则网页抓取不会再改变它">
                  <Button
                    size="small"
                    type="primary"
                    className="mp-btn-exec-primary mp-btn-xs"
                    icon={<SaveOutlined />}
                    disabled={!currentSelectVal}
                    onClick={() => actions.onSaveLockEmployee(w.key)}
                    style={{ paddingInline: 6, height: 22, fontSize: 11 }}
                  >
                    固定
                  </Button>
                </Tooltip>
                {isEditingEmp && (
                  <>
                    <Button
                      size="small"
                      className="mp-btn-exec-default mp-btn-xs"
                      style={{ paddingInline: 5, height: 22, fontSize: 11 }}
                      onClick={() => actions.onCancelEditEmp(w.key)}
                    >
                      取消
                    </Button>
                    <Tooltip title="解除永久固定，恢复自动识别">
                      <Button
                        size="small"
                        danger
                        type="text"
                        className="mp-btn-xs"
                        icon={<UnlockOutlined />}
                        onClick={() => actions.onUnlockEmployee(w.key)}
                        style={{ paddingInline: 4, height: 22 }}
                      />
                    </Tooltip>
                  </>
                )}
                {!isEditingEmp && w.pendingVerifyEmployeeName && (
                  <Tooltip
                    title={`${w.pendingVerifyReason || '已发出定号消息但等待回复超时，窗口已保留且该工号永久防复用'}（核实已记住点「锁死」，要解除卡片占用点「解标」但工号仍不复用）`}
                  >
                    <Tag
                      color="warning"
                      style={{
                        margin: 0,
                        fontSize: 11,
                        paddingInline: 5,
                        lineHeight: '19px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        flexShrink: 0,
                      }}
                    >
                      <span>⚠️ 超时待核实:{w.pendingVerifyEmployeeName}</span>
                      <span
                        onClick={(e) => {
                          e.stopPropagation();
                          actions.onResolvePendingVerify(w.key, 'confirm_lock');
                        }}
                        style={{
                          paddingLeft: 4,
                          borderLeft: '1px solid rgba(217, 119, 6, 0.35)',
                          cursor: 'pointer',
                          fontWeight: 600,
                          color: '#1677ff',
                        }}
                      >
                        锁死
                      </span>
                      <span
                        onClick={(e) => {
                          e.stopPropagation();
                          actions.onResolvePendingVerify(w.key, 'release');
                        }}
                        style={{
                          paddingLeft: 4,
                          borderLeft: '1px solid rgba(217, 119, 6, 0.35)',
                          cursor: 'pointer',
                          color: '#dc2626',
                        }}
                      >
                        解标
                      </span>
                    </Tag>
                  </Tooltip>
                )}
                {isAutoDetected && !isEditingEmp && !w.pendingVerifyEmployeeName && (
                  <Tooltip title="当前工号由网页内容临时识别（可能误抓），确认无误请点左侧「固定」永久锁定！">
                    <Tag color="gold" style={{ margin: 0, fontSize: 11, paddingInline: 4, lineHeight: '18px' }}>
                      暂识
                    </Tag>
                  </Tooltip>
                )}
              </>
            )}

            {w.autoAssignStage && (
              <Tag
                color="cyan"
                icon={<LoadingOutlined spin />}
                style={{ margin: 0, fontSize: 11, paddingInline: 5, lineHeight: '18px', flexShrink: 0 }}
              >
                {w.autoAssignStage}
              </Tag>
            )}

            {hasConflict && (
              <Tooltip
                title={`工号冲突！以下窗口也正在使用「${w.employeeName}」：${conflictPeersText}`}
              >
                <Tag color="error" icon={<WarningOutlined />} style={{ margin: 0, fontSize: 11, paddingInline: 4, lineHeight: '18px', flexShrink: 0 }}>
                  冲突
                </Tag>
              </Tooltip>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0, whiteSpace: 'nowrap' }}>
            {w.tabCount && w.tabCount > 1 && (
              <Tooltip title={`该浏览器打开了 ${w.tabCount} 个 muse.ai 标签页，已自动合并为 1 个窗口控制`}>
                <Tag style={{ margin: 0, fontSize: 11, paddingInline: 4, lineHeight: '20px' }}>
                  {w.tabCount}页
                </Tag>
              </Tooltip>
            )}
            {!w.online ? (
              <Tag
                color={w.browserOpen ? 'warning' : w.everConnected ? 'orange' : 'default'}
                style={{ margin: 0, paddingInline: 5, fontSize: 11, lineHeight: '20px' }}
              >
                {w.browserOpen ? '未进muse' : w.everConnected ? '未上线' : '未打开'}
              </Tag>
            ) : w.museStage && !['ready', 'unknown', 'approval'].includes(w.museStage) ? (
              <Tooltip title={`Muse 状态：${w.museStatus || w.museStage}（还没准备好，软件会等它就绪再发）`}>
                <Tag
                  color={['disconnected', 'error', 'out_of_credits'].includes(w.museStage) ? 'error' : 'warning'}
                  icon={['loading', 'warming', 'connecting'].includes(w.museStage) ? <LoadingOutlined spin /> : undefined}
                  style={{ margin: 0, paddingInline: 5, fontSize: 11, lineHeight: '20px' }}
                >
                  {w.museStatus ||
                    ({ loading: '加载中', warming: '正在预热', connecting: '正在连接', disconnected: '已断开', error: '连接错误', out_of_credits: '额度用完' } as Record<string, string>)[w.museStage] ||
                    w.museStage}
                </Tag>
              </Tooltip>
            ) : w.approvalHint ? (
              <Tooltip title={w.approvalHint}>
                <Tag
                  color="warning"
                  style={{ margin: 0, cursor: 'pointer', paddingInline: 5, fontSize: 11, lineHeight: '20px' }}
                  onClick={() => actions.onFocusWindow(w.key)}
                >
                  🖐️ 待批准
                </Tag>
              </Tooltip>
            ) : w.working ? (
              <Tag
                color="processing"
                icon={<LoadingOutlined spin />}
                style={{ margin: 0, paddingInline: 5, fontSize: 11, lineHeight: '20px' }}
              >
                回复中 <LiveWaitDuration workingSince={w.workingSince} />
              </Tag>
            ) : (
              <Tag color="success" style={{ margin: 0, paddingInline: 5, fontSize: 11, lineHeight: '20px' }}>
                ✅ 待命
              </Tag>
            )}
            {(() => {
              const qd = formatQuotaDisplay(w.quota);
              if (!qd) return null;
              return (
                <Tooltip title={qd.tip}>
                  <Tag color={qd.color} style={{ margin: 0, paddingInline: 5, fontSize: 11, lineHeight: '20px' }}>
                    📊 {qd.shortText}
                  </Tag>
                </Tooltip>
              );
            })()}
            {w.online && (
              <Tooltip title="放大独立大窗查看完整对话与单聊">
                <span
                  onClick={() => actions.onExpandWorker(w.key)}
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 4,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    color: token.colorTextSecondary,
                    fontSize: 12,
                    flexShrink: 0,
                  }}
                >
                  <ExpandOutlined />
                </span>
              </Tooltip>
            )}
          </div>
        </div>

        {/* 账号邮箱 + PID + 软件分类标签 + 所属分组一键调组菜单（惰性构建菜单内容） */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 4,
            fontSize: 12,
          }}
        >
          <span
            title={`${w.email}${w.pid ? ` | PID: ${w.pid}` : ''}${w.noteText ? ` | 备注: ${w.noteText}` : ''}`}
            style={{
              fontSize: 11.5,
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: token.colorTextSecondary,
            }}
          >
            {w.email}
            {w.pid
              ? ` · PID:${w.pid}`
              : w.everConnected && w.lastOnlineAt
                ? ` · 上次:${formatLastOnline(w.lastOnlineAt)}`
                : ''}
            {w.noteText ? ` · ${w.noteText}` : ''}
          </span>
          <Space size={3} style={{ flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {w.firefoxInfo && (
              <Tooltip title={`Firefox 多容器引擎：${w.firefoxInfo.ffInstanceId} · ${w.firefoxInfo.containerName}`}>
                <Tag color="orange" style={{ margin: 0, fontSize: 10.5, lineHeight: '16px', paddingInline: 4 }}>
                  🦊 {w.firefoxInfo.ffInstanceId}
                </Tag>
              </Tooltip>
            )}
            {(() => {
              const softGroups = w.softwareGroups || [];
              const specialTags = (w.tags || []).filter((t) => !softGroups.includes(t));
              const softTitle =
                softGroups.length > 0
                  ? `当前软件账号组：${softGroups.join('、')}（点击切换/多挂/清空，实时同步「账号管理」与 Mini 窗口）`
                  : '当前无软件账号组（点击可分配或新建软件账号组，实时同步「账号管理」与 Mini 窗口）';
              const softBadgeText =
                softGroups.length > 0
                  ? `🏷️ ${softGroups[0]}${softGroups.length > 1 ? `+${softGroups.length - 1}` : ''} ▾`
                  : '🏷️ 未设组 ▾';
              return (
                <>
                  {specialTags.slice(0, 1).map((t) => (
                    <Tag
                      key={t}
                      color={t.includes('异常') ? 'error' : 'default'}
                      style={{ margin: 0, fontSize: 10.5, lineHeight: '16px', paddingInline: 4 }}
                    >
                      {t}
                    </Tag>
                  ))}
                  <Popover
                    trigger="click"
                    placement="bottomRight"
                    overlayClassName="muse-pool-popover"
                    open={isSoftGroupPopoverOpen}
                    onOpenChange={(open) => actions.onToggleSoftGroupPopover(cardPopId, open)}
                    content={isSoftGroupPopoverOpen ? actions.renderSoftGroupMenu([w.key]) : <span />}
                  >
                    <span style={{ display: 'inline-flex' }}>
                      <Tooltip title={softTitle}>
                        <Tag
                          color={softGroups.length > 0 ? 'cyan' : 'default'}
                          style={{
                            margin: 0,
                            fontSize: 11,
                            lineHeight: '16px',
                            paddingInline: 5,
                            cursor: 'pointer',
                            userSelect: 'none',
                          }}
                        >
                          {softBadgeText}
                        </Tag>
                      </Tooltip>
                    </span>
                  </Popover>
                </>
              );
            })()}
            <Popover
              trigger="click"
              placement="bottomRight"
              overlayClassName="muse-pool-popover"
              open={isMovePopoverOpen}
              onOpenChange={(open) => actions.onToggleMovePopover(cardPopId, open)}
              content={isMovePopoverOpen ? actions.renderMoveGroupMenu([w.key], workerGroupId) : <span />}
            >
              <span style={{ display: 'inline-flex' }}>
                <Tooltip title="点击修改该账号的 Muse 排班组（严格 1 对 1 互斥，控制日程与左侧面板分组）">
                  <Tag
                    color={workerIsUngrouped ? 'default' : workerGroupTagColor}
                    style={{
                      margin: 0,
                      fontSize: 11,
                      lineHeight: '16px',
                      paddingInline: 5,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    📂 {workerGroupName} ▾
                  </Tag>
                </Tooltip>
              </span>
            </Popover>
            <Popover
              trigger="click"
              placement="bottomRight"
              overlayClassName="muse-pool-popover"
              open={isArchivePopoverOpen}
              onOpenChange={(open) => actions.onToggleArchivePopover(cardPopId, open)}
              content={isArchivePopoverOpen ? actions.renderArchiveMenu([w.key]) : <span />}
            >
              <span style={{ display: 'inline-flex' }}>
                <Tooltip
                  title={
                    w.archiveKind
                      ? `已归档：${ARCHIVE_KIND_META[w.archiveKind].label}${w.archiveNote ? `（${w.archiveNote}）` : ''} — 点击可切换分类或恢复在职`
                      : '将员工标记为「废物/淘汰」「他人占用·跳槽」或「停用封存」（原工号永久封存保留不复用）'
                  }
                >
                  <Tag
                    color={w.archiveKind ? ARCHIVE_KIND_META[w.archiveKind].tagColor : 'default'}
                    style={{
                      margin: 0,
                      fontSize: 11,
                      lineHeight: '16px',
                      paddingInline: 4,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    {w.archiveKind ? `${ARCHIVE_KIND_META[w.archiveKind].short} ▾` : '🚫▾'}
                  </Tag>
                </Tooltip>
              </span>
            </Popover>
          </Space>
        </div>

        {/* 员工卡片独立执行记录状态条 + 卡片内下拉式历史记录（点击状态条切换展开/收起，不遮挡邻近卡片） */}
        {(() => {
          if (!displayTask && !showEmptyTaskLine && !histOpen) return null;
          const effectiveHistList =
            histItems && histItems.length > 0 ? histItems : w.lastTask ? [w.lastTask] : [];
          const visKind = displayTask ? taskStatusToVisual(displayTask.status) : null;
          const visMeta = visKind ? TASK_VISUAL_META[visKind] : null;
          const canResend = Boolean(
            displayTask &&
              (displayTask.status === 'failed' ||
                displayTask.status === 'skipped' ||
                displayTask.status === 'interrupted' ||
                displayTask.status === 'sent_no_response'),
          );

          return (
            <>
              {displayTask && visMeta ? (
                <div
                  onClick={() => setHistOpen((v) => !v)}
                  title={`${formatTaskShortTime(displayTask.updatedAt || displayTask.createdAt)} ${displayTask.sourceLabel} · ${describeTaskRecordText(displayTask)}\n（点击展开/收起该员工的执行记录）`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 8px',
                    borderRadius: 7,
                    fontSize: 11.5,
                    cursor: 'pointer',
                    userSelect: 'none',
                    border: `1px solid ${visMeta.bd}`,
                    background: visMeta.bg,
                    color: visMeta.fg,
                    boxShadow: histOpen ? '0 0 0 2px rgba(22, 119, 255, 0.22)' : undefined,
                    transition: 'box-shadow 0.15s ease',
                  }}
                >
                  <span style={{ flexShrink: 0, lineHeight: 1 }}>
                    {visKind === 'run' ? <LoadingOutlined spin /> : visMeta.icon}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontWeight: 500,
                    }}
                  >
                    {formatTaskShortTime(displayTask.updatedAt || displayTask.createdAt)}{' '}
                    {cleanTaskSourceText(displayTask.sourceLabel)} · {describeTaskRecordText(displayTask)}
                  </span>
                  {canResend && (
                    <button
                      type="button"
                      disabled={Boolean(resendingRunId)}
                      onClick={(e) => void handleTriggerResend(e, displayTask.runId)}
                      style={{
                        flexShrink: 0,
                        fontSize: 11,
                        lineHeight: '17px',
                        padding: '0 7px',
                        borderRadius: 5,
                        border: `1px solid ${visMeta.bd}`,
                        background: '#ffffff',
                        color: visMeta.fg,
                        fontWeight: 600,
                        cursor: resendingRunId ? 'not-allowed' : 'pointer',
                      }}
                    >
                      {resendingRunId ? '重发中…' : '重发'}
                    </button>
                  )}
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 11,
                      opacity: 0.82,
                      fontWeight: histOpen ? 600 : 400,
                    }}
                  >
                    {histOpen ? '▴ 收起' : histItems ? `▾ ${histItems.length}条` : '▾ 记录'}
                  </span>
                </div>
              ) : (
                <div
                  onClick={() => {
                    if (w.lastTask) setHistOpen((v) => !v);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    padding: '4px 8px',
                    borderRadius: 7,
                    fontSize: 11.5,
                    border: '1px dashed #cbd5e1',
                    background: '#ffffff',
                    color: '#94a3b8',
                    cursor: w.lastTask ? 'pointer' : 'default',
                    userSelect: 'none',
                  }}
                >
                  <span>{selectedTaskRun ? '这次任务没有包含这个号' : '最近没有参与批量任务'}</span>
                  {w.lastTask && (
                    <span style={{ fontSize: 11, color: '#64748b' }}>
                      {histOpen ? '▴ 收起' : '▾ 历史记录'}
                    </span>
                  )}
                </div>
              )}

              {histOpen && (
                <div
                  style={{
                    border: '1px solid #cbd5e1',
                    borderRadius: 8,
                    background: '#ffffff',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '5px 8px',
                      background: '#f8fafc',
                      borderBottom: '1px solid #e2e8f0',
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: '#0f172a',
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      📜 {w.employeeName || (w.email ? w.email.split('@')[0] : '本号')} 的执行记录（最近{' '}
                      {effectiveHistList.length} 条 · 重启不丢）
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setHistOpen(false);
                      }}
                      style={{
                        flexShrink: 0,
                        border: '1px solid #cbd5e1',
                        background: '#ffffff',
                        color: '#0f172a',
                        borderRadius: 5,
                        padding: '1px 8px',
                        fontSize: 11.5,
                        lineHeight: '18px',
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      ✕ 收起
                    </button>
                  </div>
                  <div
                    style={{
                      maxHeight: 240,
                      overflowY: 'auto',
                      padding: '4px 6px 6px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    {histLoading && effectiveHistList.length === 0 ? (
                      <div style={{ padding: '10px 6px', textAlign: 'center', fontSize: 11.5, color: '#64748b' }}>
                        <LoadingOutlined spin /> 正在读取记录…
                      </div>
                    ) : effectiveHistList.length === 0 ? (
                      <div style={{ padding: '10px 6px', textAlign: 'center', fontSize: 11.5, color: '#94a3b8' }}>
                        暂无历史执行记录
                      </div>
                    ) : (
                      effectiveHistList.map((item) => {
                        const iKind = taskStatusToVisual(item.status);
                        const iMeta = TASK_VISUAL_META[iKind];
                        const itemCanResend =
                          item.status === 'failed' ||
                          item.status === 'skipped' ||
                          item.status === 'interrupted' ||
                          item.status === 'sent_no_response';
                        const showSteps =
                          Boolean(item.steps) ||
                          item.status === 'started' ||
                          item.status === 'replied' ||
                          item.status === 'sent_no_response' ||
                          item.status === 'failed';
                        const s1: 'done' | 'fail' | 'idle' = item.steps?.cleared
                          ? 'done'
                          : item.status === 'failed'
                            ? 'fail'
                            : 'idle';
                        const s2: 'done' | 'fail' | 'idle' = item.steps?.appeared
                          ? 'done'
                          : item.steps?.cleared && item.status === 'failed'
                            ? 'fail'
                            : 'idle';
                        const s3: 'done' | 'fail' | 'idle' =
                          item.steps?.started || item.status === 'started' || item.status === 'replied'
                            ? 'done'
                            : item.status === 'sent_no_response'
                              ? 'fail'
                              : 'idle';
                        const stepStates = [
                          { label: '① 输入框清空', st: s1 },
                          { label: '② 对话里出现消息', st: s2 },
                          { label: '③ Muse 开始执行', st: s3 },
                        ];

                        return (
                          <div
                            key={item.id}
                            style={{
                              borderLeft: `3px solid ${iMeta.fg}`,
                              padding: '5px 7px 5px 9px',
                              borderRadius: '0 6px 6px 0',
                              background: '#f8fafc',
                              fontSize: 11.5,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              <span style={{ color: '#64748b', fontVariantNumeric: 'tabular-nums' }}>
                                {formatTaskShortTime(item.updatedAt || item.createdAt)}
                              </span>
                              <span
                                style={{
                                  fontSize: 10.5,
                                  padding: '0 6px',
                                  borderRadius: 4,
                                  background: '#eef2ff',
                                  color: '#4338ca',
                                  fontWeight: 500,
                                }}
                              >
                                {item.sourceLabel}
                              </span>
                              <span
                                style={{
                                  marginLeft: 'auto',
                                  fontWeight: 600,
                                  color: iMeta.fg,
                                  fontSize: 11,
                                }}
                              >
                                {iKind === 'run' ? <LoadingOutlined spin /> : iMeta.icon}{' '}
                                {item.status === 'queued' && item.queuePos
                                  ? `排队第 ${item.queuePos} 位`
                                  : iMeta.label}
                              </span>
                            </div>

                            {item.textPreview && (
                              <div
                                style={{
                                  color: '#334155',
                                  marginTop: 3,
                                  wordBreak: 'break-word',
                                  lineHeight: 1.4,
                                }}
                              >
                                “{item.textPreview}”
                              </div>
                            )}

                            {item.reply && (
                              <div style={{ color: '#475569', marginTop: 3, fontSize: 11 }}>
                                💬 回复：{item.reply}
                              </div>
                            )}
                            {item.reason && (
                              <div
                                style={{
                                  color: item.status === 'sent_no_response' ? '#b45309' : '#dc2626',
                                  marginTop: 3,
                                  fontSize: 11,
                                }}
                              >
                                {item.status === 'sent_no_response' ? item.reason : `原因：${item.reason}`}
                              </div>
                            )}
                            {(item.status === 'running' || item.status === 'busy_wait') && item.stage && (
                              <div style={{ color: '#1d4ed8', marginTop: 3, fontSize: 11 }}>
                                {item.stage}
                              </div>
                            )}

                            {showSteps && (
                              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                                {stepStates.map((sp) => (
                                  <span
                                    key={sp.label}
                                    style={{
                                      fontSize: 10.5,
                                      padding: '0 5px',
                                      borderRadius: 4,
                                      border: `1px solid ${
                                        sp.st === 'done'
                                          ? '#86efac'
                                          : sp.st === 'fail'
                                            ? '#fca5a5'
                                            : '#e2e8f0'
                                      }`,
                                      background:
                                        sp.st === 'done'
                                          ? '#f0fdf4'
                                          : sp.st === 'fail'
                                            ? '#fef2f2'
                                            : '#ffffff',
                                      color:
                                        sp.st === 'done'
                                          ? '#16a34a'
                                          : sp.st === 'fail'
                                            ? '#dc2626'
                                            : '#94a3b8',
                                    }}
                                  >
                                    {sp.st === 'done' ? '✓' : sp.st === 'fail' ? '✗' : '·'} {sp.label}
                                  </span>
                                ))}
                              </div>
                            )}

                            {itemCanResend && (
                              <div style={{ marginTop: 5 }}>
                                <button
                                  type="button"
                                  disabled={Boolean(resendingRunId)}
                                  onClick={(e) => void handleTriggerResend(e, item.runId)}
                                  style={{
                                    border: '1px solid #cbd5e1',
                                    background: '#ffffff',
                                    color: '#0f172a',
                                    borderRadius: 5,
                                    padding: '2px 8px',
                                    fontSize: 11,
                                    fontWeight: 500,
                                    cursor: resendingRunId ? 'not-allowed' : 'pointer',
                                  }}
                                >
                                  {resendingRunId === item.runId ? '重发中…' : '🔄 重发这条'}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </>
          );
        })()}

        {/* 实时对话内容区（使用稳定 RefObject 消除每次渲染的强制布局回流） */}
        <div
          ref={chatScrollElRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            pinnedBottomLocalRef.current = distFromBottom <= 36;
          }}
          style={{
            height: w.online ? cardChatHeight : Math.min(160, cardChatHeight),
            minHeight: w.online ? 180 : 110,
            resize: w.online ? 'vertical' : 'none',
            overflowY: 'auto',
            background: token.colorFillAlter,
            borderRadius: token.borderRadiusSM,
            border: `1px solid ${token.colorBorderSecondary}`,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {!w.online ? (
            <div
              style={{
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                textAlign: 'center',
              }}
            >
              <Text type="secondary" style={{ fontSize: 12 }}>
                {w.browserOpen
                  ? '该账号浏览器已打开，但还没进入 muse.ai 网站'
                  : w.everConnected
                    ? `已记住该员工账号（上次在线：${formatLastOnline(w.lastOnlineAt)}），当前未上线`
                    : '该账号浏览器尚未打开'}
              </Text>
            </div>
          ) : w.messages.length === 0 && !w.working && !w.approvalHint ? (
            <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                已连接 muse.ai，可在下方对话框直接发消息…
              </Text>
            </div>
          ) : (
            <>
              {w.messages.slice(-30).map((m, idx) => {
                const isUser = m.role === 'user';
                return (
                  <div
                    key={m.id || idx}
                    style={{
                      display: 'flex',
                      justifyContent: isUser ? 'flex-end' : 'flex-start',
                    }}
                  >
                    <div
                      style={{
                        maxWidth: isUser ? '88%' : '100%',
                        width: isUser ? 'auto' : '100%',
                        padding: '6px 9px',
                        borderRadius: 8,
                        fontSize: chatFontSize,
                        lineHeight: 1.55,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        userSelect: 'text',
                        background: isUser ? token.colorPrimary : token.colorBgContainer,
                        color: isUser ? token.colorTextLightSolid : token.colorText,
                        border: isUser ? 'none' : `1px solid ${token.colorBorderSecondary}`,
                      }}
                    >
                      <div>{m.text}</div>
                      {!isUser && m.links && m.links.length > 0 && (
                        <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {m.links.map((lk, lIdx) => (
                            <Tooltip key={lIdx} title={`点击打开：${lk.url}（右键复制链接）`}>
                              <Tag
                                color="blue"
                                icon={<LinkOutlined />}
                                style={{ cursor: 'pointer', margin: 0 }}
                                onClick={() => IPC.send('musePoolOpenExternalUrl', lk.url)}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  IPC.send('writeToClipboard', lk.url);
                                  message.success(`已复制链接：${lk.text}`);
                                }}
                              >
                                {lk.text}
                              </Tag>
                            </Tooltip>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {w.working && (
                <div style={{ display: 'flex', justifyContent: 'flex-start', marginTop: 2 }}>
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '7px 12px',
                      borderRadius: 14,
                      background: token.colorBgContainer,
                      border: `1px solid ${token.colorPrimaryBorder}`,
                      boxShadow: `0 1px 4px ${token.colorFillTertiary}`,
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '4px 8px',
                        borderRadius: 12,
                        background: token.colorFillSecondary,
                        color: token.colorPrimary,
                      }}
                    >
                      <span className="muse-typing-dot" />
                      <span className="muse-typing-dot" />
                      <span className="muse-typing-dot" />
                    </span>
                    <Text style={{ fontSize: 12, color: token.colorPrimaryText }}>
                      Muse 正在思考/执行中，等待回复…{' '}
                      <LiveWaitDuration workingSince={w.workingSince} paren />
                    </Text>
                  </div>
                </div>
              )}

              {w.approvalHint && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    padding: '7px 10px',
                    borderRadius: 8,
                    background: token.colorWarningBg,
                    border: `1px solid ${token.colorWarningBorder}`,
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <Text style={{ fontSize: 12, color: token.colorWarningText, fontWeight: 500 }}>
                      🖐️ {w.approvalHint}
                    </Text>
                    {w.approvalDetail && (
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        请求内容：{w.approvalDetail}
                      </Text>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                    <Button
                      size="small"
                      type="primary"
                      className="mp-btn-exec-primary mp-btn-xs"
                      icon={<CheckOutlined />}
                      loading={isApproving}
                      onClick={() => actions.onRespondApproval([w.key], 'allow')}
                    >
                      帮点允许
                    </Button>
                    <Button
                      size="small"
                      danger
                      className="mp-btn-xs"
                      icon={<CloseOutlined />}
                      loading={isApproving}
                      onClick={() => actions.onRespondApproval([w.key], 'reject')}
                    >
                      拒绝
                    </Button>
                    {w.browserOpen && (
                      <Button
                        size="small"
                        className="mp-btn-exec-default mp-btn-xs"
                        icon={<DesktopOutlined />}
                        onClick={() => actions.onFocusWindow(w.key)}
                      >
                        切窗口
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* 每个窗口独立的对话输入框（完全隔离状态，打字 0 卡顿） */}
        {w.online && (
          <WorkerCardComposer
            workerKey={w.key}
            employeeName={w.employeeName}
            images={cardImages}
            isSending={isCardSending}
            syncVersion={draftSyncVersion}
            quickTemplates={quickTemplates}
            cardDraftRef={cardDraftRef}
            actions={actions}
          />
        )}

        {w.lastSendError && (
          <Text type="danger" style={{ fontSize: 11 }}>
            上次发送提示：{w.lastSendError}
          </Text>
        )}

        {/* 卡片底部操作按钮 */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'nowrap',
            alignItems: 'center',
            gap: 4,
            paddingTop: 1,
            width: '100%',
          }}
        >
          {!w.online ? (
            <>
              <Button
                size="small"
                type="primary"
                className="mp-btn-exec-primary mp-btn-xs"
                icon={<PlayCircleOutlined />}
                onClick={() => actions.onOpenSingleWorker(w.key)}
                style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 6, fontSize: 11.5 }}
              >
                打开进 muse.ai
              </Button>
              {w.browserOpen && (
                <Tooltip title="刷新该账号浏览器的 muse.ai 页面">
                  <Button
                    size="small"
                    className="mp-btn-exec-default mp-btn-xs"
                    icon={<ReloadOutlined />}
                    onClick={() => actions.onReloadSingleWorker(w.key)}
                    style={{ height: 24, paddingInline: 6, fontSize: 11.5 }}
                  >
                    刷新
                  </Button>
                </Tooltip>
              )}
              {w.browserOpen && (
                <Tooltip title="将该浏览器窗口置顶切换到屏幕最前">
                  <Button
                    size="small"
                    className="mp-btn-exec-default mp-btn-xs"
                    icon={<DesktopOutlined />}
                    onClick={() => actions.onFocusWindow(w.key)}
                    style={{ height: 24, paddingInline: 6, fontSize: 11.5 }}
                  >
                    切窗
                  </Button>
                </Tooltip>
              )}
              {w.browserOpen && (
                <Popconfirm
                  title={`确认关闭 ${w.employeeName || w.email} 的浏览器？`}
                  okText="关闭"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => actions.onCloseSingleWorker(w.key)}
                >
                  <Tooltip title="关闭此账号的浏览器窗口">
                    <Button
                      size="small"
                      danger
                      className="mp-btn-xs"
                      icon={<PoweroffOutlined />}
                      style={{ height: 24, paddingInline: 6, fontSize: 11.5 }}
                    >
                      关窗
                    </Button>
                  </Tooltip>
                </Popconfirm>
              )}
              {w.everConnected && (
                <Tooltip title="忘记此员工（移出「已记住员工」，可选是否保留或释放工号，不删除原账号）">
                  <Button
                    size="small"
                    type="text"
                    danger
                    className="mp-btn-xs"
                    icon={<DeleteOutlined />}
                    onClick={() => actions.onForgetWorker(w.key)}
                    style={{ height: 24, paddingInline: 5 }}
                  />
                </Tooltip>
              )}
            </>
          ) : (
            <>
              <Tooltip title="复制最新一条 Muse 回复内容">
                <Button
                  size="small"
                  className="mp-btn-exec-default mp-btn-xs"
                  icon={<CopyOutlined />}
                  onClick={() => actions.onCopyLastReply(w.key)}
                  style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 4, fontSize: 11.5 }}
                >
                  复制
                </Button>
              </Tooltip>
              <Tooltip title="放大独立大窗查看完整对话与单聊">
                <Button
                  size="small"
                  className="mp-btn-exec-default mp-btn-xs"
                  icon={<ExpandOutlined />}
                  onClick={() => actions.onExpandWorker(w.key)}
                  style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 4, fontSize: 11.5 }}
                >
                  大窗
                </Button>
              </Tooltip>
              {w.browserOpen && (
                <Tooltip title="刷新该账号浏览器的 muse.ai 页面">
                  <Button
                    size="small"
                    className="mp-btn-exec-default mp-btn-xs"
                    icon={<ReloadOutlined />}
                    onClick={() => actions.onReloadSingleWorker(w.key)}
                    style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 4, fontSize: 11.5 }}
                  >
                    刷新
                  </Button>
                </Tooltip>
              )}
              {w.browserOpen && (
                <Tooltip title="将该浏览器窗口置顶切换到屏幕最前">
                  <Button
                    size="small"
                    className="mp-btn-exec-default mp-btn-xs"
                    icon={<DesktopOutlined />}
                    onClick={() => actions.onFocusWindow(w.key)}
                    style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 4, fontSize: 11.5 }}
                  >
                    切窗
                  </Button>
                </Tooltip>
              )}
              <Popconfirm
                title={`确认关闭 ${w.employeeName || w.email} 的浏览器？`}
                okText="关闭"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                onConfirm={() => actions.onCloseSingleWorker(w.key)}
              >
                <Tooltip title="关闭此账号的浏览器窗口">
                  <Button
                    size="small"
                    danger
                    className="mp-btn-xs"
                    icon={<PoweroffOutlined />}
                    style={{ flex: 1, minWidth: 0, height: 24, paddingInline: 4, fontSize: 11.5 }}
                  >
                    关窗
                  </Button>
                </Tooltip>
              </Popconfirm>
              {(w.everConnected || Boolean(w.manualEmployeeName)) && (
                <Tooltip title="忘记此员工（关窗并移出「已记住员工」，可选是否保留或释放工号）">
                  <Button
                    size="small"
                    type="text"
                    danger
                    className="mp-btn-xs"
                    icon={<DeleteOutlined />}
                    onClick={() => actions.onForgetWorker(w.key)}
                    style={{ height: 24, paddingInline: 4, flexShrink: 0 }}
                  />
                </Tooltip>
              )}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}, areWorkerCardPropsEqual);

interface GroupComposerStableActions {
  onPatchGroupUi: (
    groupId: string,
    updater: Partial<GroupUiState> | ((prev: GroupUiState) => Partial<GroupUiState>),
  ) => void;
  onDraftChange: (groupId: string, val: string) => void;
  onSendGroup: (groupId: string, rawText: string) => Promise<boolean>;
  onOpenTemplateManager: () => void;
  onUpdateSettings: (patch: Partial<MusePoolSettings>) => void;
  onOpenCreateSchedule: (groupId: string) => void;
  onOpenBatchSend: (groupId: string) => void;
  onOpenEditScheduleTask: (task: MuseScheduledTask) => void;
  onToggleScheduleTask: (id: string, enabled: boolean) => void;
  onDeleteScheduleTask: (id: string) => void;
  onRunScheduleNow: (task: MuseScheduledTask) => void;
  formatTaskTargetSummary: (task: MuseScheduledTask, gInfo?: DisplayGroupInfo) => string;
  onClearGroupSentLogs: (groupId: string) => void;
  onClickMentionWorkerInGroup: (groupId: string, w: MuseWorkerCard, e?: React.MouseEvent) => void;
  onPickImages: (target: string) => void;
  onPasteImages: (e: React.ClipboardEvent, target: string) => void;
  onDropImages: (e: React.DragEvent, target: string) => void;
  onPreviewImage: (img: UiImageAttachment) => void;
  onRemoveImage: (target: string, id: string) => void;
  onClearImages: (target: string) => void;
}

interface GroupComposerPanelProps {
  gInfo: DisplayGroupInfo;
  ui: GroupUiState;
  isSplitPanel: boolean;
  quickTemplates: string[];
  staggerEnabled: boolean;
  staggerMs: number;
  scheduleRunningId: string | null;
  groupDraftRef: React.MutableRefObject<Record<string, string>>;
  actions: GroupComposerStableActions;
}

function areGroupComposerPropsEqual(
  prev: GroupComposerPanelProps,
  next: GroupComposerPanelProps,
): boolean {
  if (
    prev.isSplitPanel !== next.isSplitPanel ||
    prev.staggerEnabled !== next.staggerEnabled ||
    prev.staggerMs !== next.staggerMs ||
    prev.scheduleRunningId !== next.scheduleRunningId
  ) {
    return false;
  }
  if (prev.quickTemplates !== next.quickTemplates) {
    if (prev.quickTemplates.length !== next.quickTemplates.length) return false;
    for (let i = 0; i < prev.quickTemplates.length; i++) {
      if (prev.quickTemplates[i] !== next.quickTemplates[i]) return false;
    }
  }
  const ua = prev.ui;
  const ub = next.ui;
  if (
    ua !== ub &&
    (ua.bottomCollapsed !== ub.bottomCollapsed ||
      ua.sendMode !== ub.sendMode ||
      ua.showSentLogs !== ub.showSentLogs ||
      ua.sending !== ub.sending ||
      ua.images !== ub.images ||
      ua.mentionMultiMode !== ub.mentionMultiMode ||
      ua.mentionTargetKeys !== ub.mentionTargetKeys)
  ) {
    return false;
  }
  const ga = prev.gInfo;
  const gb = next.gInfo;
  if (ga === gb) return true;
  if (
    ga.id !== gb.id ||
    ga.name !== gb.name ||
    ga.isUngrouped !== gb.isUngrouped ||
    ga.accentColor !== gb.accentColor ||
    ga.tagColor !== gb.tagColor ||
    ga.stats.total !== gb.stats.total ||
    ga.stats.online !== gb.stats.online ||
    ga.checkedOnlineWorkers.length !== gb.checkedOnlineWorkers.length ||
    ga.mentionedWorkers.length !== gb.mentionedWorkers.length ||
    ga.mentionedOnlineWorkers.length !== gb.mentionedOnlineWorkers.length ||
    ga.activeScheduledCount !== gb.activeScheduledCount ||
    ga.scheduledTasks.length !== gb.scheduledTasks.length ||
    ga.sentLogs.length !== gb.sentLogs.length ||
    (ga.sentLogs[0]?.id || '') !== (gb.sentLogs[0]?.id || '') ||
    ga.quickLocateWorkers.length !== gb.quickLocateWorkers.length
  ) {
    return false;
  }
  for (let i = 0; i < ga.scheduledTasks.length; i++) {
    const ta = ga.scheduledTasks[i];
    const tb = gb.scheduledTasks[i];
    if (
      ta.id !== tb.id ||
      ta.enabled !== tb.enabled ||
      ta.nextRunAt !== tb.nextRunAt ||
      ta.runCount !== tb.runCount ||
      ta.lastRunAt !== tb.lastRunAt ||
      ta.lastResultText !== tb.lastResultText ||
      ta.runningStage !== tb.runningStage ||
      ta.text !== tb.text ||
      ta.intervalMinutes !== tb.intervalMinutes ||
      ta.repeatMode !== tb.repeatMode ||
      ta.dailyTime !== tb.dailyTime ||
      ta.autoOpenOffline !== tb.autoOpenOffline ||
      ta.refreshMode !== tb.refreshMode ||
      ta.readyTimeoutSec !== tb.readyTimeoutSec ||
      ta.closeMode !== tb.closeMode ||
      ta.closeDelayMinutes !== tb.closeDelayMinutes ||
      ta.closePolicy !== tb.closePolicy ||
      ta.closeWaitMaxMinutes !== tb.closeWaitMaxMinutes ||
      ta.targetMode !== tb.targetMode ||
      (ta.targetKeys?.length || 0) !== (tb.targetKeys?.length || 0)
    ) {
      return false;
    }
  }
  for (let i = 0; i < ga.mentionedWorkers.length; i++) {
    if (ga.mentionedWorkers[i].key !== gb.mentionedWorkers[i].key) return false;
  }
  for (let i = 0; i < ga.quickLocateWorkers.length; i++) {
    const wa = ga.quickLocateWorkers[i];
    const wb = gb.quickLocateWorkers[i];
    if (
      wa.key !== wb.key ||
      wa.employeeName !== wb.employeeName ||
      wa.email !== wb.email ||
      wa.online !== wb.online ||
      wa.working !== wb.working
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 独立隔离的分组专属信息对话框：
 * - 输入草稿与 @弹窗过滤态全部保存在本组件内部本地 state，绝不随每次按键刷新顶层 MusePoolView 和 20+ 员工卡片；
 * - 即使后台 20 个窗口同时流式输出回复，本组件也不会因流式文本增长而重渲染，保证中文拼音输入丝滑零延迟。
 */
const GroupComposerPanel = React.memo(function GroupComposerPanel({
  gInfo,
  ui,
  isSplitPanel,
  quickTemplates,
  staggerEnabled,
  staggerMs,
  scheduleRunningId,
  groupDraftRef,
  actions,
}: GroupComposerPanelProps) {
  const { token } = theme.useToken();
  const [promptText, setPromptText] = useState<string>(() => groupDraftRef.current[gInfo.id] || '');
  const [mentionPopupOpen, setMentionPopupOpen] = useState<boolean>(false);
  const [mentionFilterKw, setMentionFilterKw] = useState<string>('');
  const [mentionPickerOpen, setMentionPickerOpen] = useState<boolean>(false);
  const [mentionPickerKw, setMentionPickerKw] = useState<string>('');

  useEffect(() => {
    setPromptText(groupDraftRef.current[gInfo.id] || '');
    setMentionPopupOpen(false);
    setMentionFilterKw('');
  }, [gInfo.id, groupDraftRef]);

  const applyPromptText = useCallback(
    (nextVal: string) => {
      setPromptText(nextVal);
      actions.onDraftChange(gInfo.id, nextVal);
    },
    [gInfo.id, actions],
  );

  const triggerGroupSend = async () => {
    const ok = await actions.onSendGroup(gInfo.id, promptText);
    if (ok) {
      applyPromptText('');
      setMentionPopupOpen(false);
      setMentionFilterKw('');
    }
  };

  const imgTarget = `group:${gInfo.id}`;
  const hasMention = gInfo.mentionedWorkers.length > 0;

  return (
    <Card
      size="small"
      style={{
        flexShrink: 0,
        borderLeft: `3px solid ${gInfo.accentColor}`,
        borderRadius: isSplitPanel ? 0 : undefined,
        borderBottom: isSplitPanel ? 'none' : undefined,
        borderRight: isSplitPanel ? 'none' : undefined,
        borderTop: isSplitPanel ? `1px solid ${token.colorBorderSecondary}` : undefined,
      }}
      styles={{
        body: {
          padding: ui.bottomCollapsed
            ? isSplitPanel
              ? '5px 8px'
              : '6px 12px'
            : isSplitPanel
              ? '7px 9px'
              : '9px 12px',
        },
      }}
    >
      {/* 对话框顶部控制栏 */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          marginBottom: ui.bottomCollapsed && gInfo.scheduledTasks.length === 0 && !ui.showSentLogs ? 0 : 6,
        }}
      >
        <Space wrap size={5}>
          <Tooltip title={`这是「${gInfo.name}」的专属独立信息对话框，输入的草稿、图片、发送记录与定时任务均仅作用于本组账号，绝不干扰其他分组`}>
            <Tag
              color={gInfo.isUngrouped ? 'default' : gInfo.tagColor}
              style={{
                margin: 0,
                fontWeight: 600,
                fontSize: 11.5,
                paddingInline: 7,
                lineHeight: '20px',
              }}
            >
              💬 {gInfo.name} · 独立对话框
            </Tag>
          </Tooltip>
          <Segmented
            size="small"
            value={ui.sendMode}
            onChange={(v) => {
              actions.onPatchGroupUi(gInfo.id, {
                sendMode: v as SendMode,
                ...(ui.bottomCollapsed ? { bottomCollapsed: false } : {}),
              });
            }}
            options={[
              {
                label: (
                  <Tooltip title="把同一句指令同步发给本组内所有勾选（或@指定）的员工窗口">
                    <span>{isSplitPanel ? '📢 群发' : '📢 同步群发'}</span>
                  </Tooltip>
                ),
                value: 'broadcast',
              },
              {
                label: (
                  <Tooltip title="每行一条任务，按本组卡片顺序一对一发给不同员工窗口">
                    <span>{isSplitPanel ? '📑 派单' : '📑 按序派单'}</span>
                  </Tooltip>
                ),
                value: 'dispatch',
              },
            ]}
          />
          {!ui.bottomCollapsed && (
            <>
              <Divider type="vertical" style={{ margin: '0 1px' }} />
              <Text type="secondary" style={{ fontSize: 11.5 }}>
                话术:
              </Text>
              {quickTemplates.map((tpl, idx) => {
                const isActiveTpl = promptText.trim() === tpl.trim();
                return (
                  <Tooltip
                    key={idx}
                    placement="top"
                    mouseEnterDelay={0.35}
                    overlayStyle={{ pointerEvents: 'none', maxWidth: 360 }}
                    title={
                      <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.5 }}>
                        {tpl.length > 140 ? `${tpl.slice(0, 140)}…` : tpl}
                        {tpl.length > 140 && (
                          <div style={{ marginTop: 4, color: '#94a3b8', fontSize: 11 }}>
                            共 {tpl.length} 字 · 点击直接填入发送框
                          </div>
                        )}
                      </div>
                    }
                  >
                    <Tag
                      color={isActiveTpl ? 'blue' : 'default'}
                      className={isActiveTpl ? 'mp-tpl-tag is-active' : 'mp-tpl-tag'}
                      onClick={() => applyPromptText(tpl)}
                      style={{
                        margin: 0,
                        cursor: 'pointer',
                        userSelect: 'none',
                        fontSize: 11,
                        lineHeight: '19px',
                        paddingInline: 6,
                        maxWidth: isSplitPanel ? 82 : 108,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        display: 'inline-block',
                        verticalAlign: 'middle',
                      }}
                    >
                      {tpl}
                    </Tag>
                  </Tooltip>
                );
              })}
              <Tooltip title="编辑管理常用快捷话术（所有分组共享）">
                <Button
                  size="small"
                  className="mp-btn-modal-dashed mp-btn-xs"
                  icon={<EditOutlined />}
                  onClick={actions.onOpenTemplateManager}
                >
                  管理
                </Button>
              </Tooltip>
            </>
          )}
        </Space>

        <Space size={5} wrap>
          {!ui.bottomCollapsed && !isSplitPanel && (
            <>
              <Switch
                size="small"
                checked={staggerEnabled}
                onChange={(checked) => actions.onUpdateSettings({ staggerEnabled: checked })}
              />
              <Text type="secondary" style={{ fontSize: 12 }}>
                错峰间隔(ms)
              </Text>
              <InputNumber
                size="small"
                min={0}
                max={10000}
                step={100}
                disabled={!staggerEnabled}
                value={staggerMs}
                onChange={(val) => actions.onUpdateSettings({ staggerMs: Number(val) || 0 })}
                style={{ width: 74 }}
              />
            </>
          )}
          <Tooltip title={`查看「${gInfo.name}」对话框的历史群发/派单记录（可一键重填或复制）`}>
            <Button
              size="small"
              className={`mp-btn-menu-pop${ui.showSentLogs ? ' is-open' : ''}`}
              icon={<HistoryOutlined />}
              onClick={() =>
                actions.onPatchGroupUi(gInfo.id, (cur) => ({
                  showSentLogs: !cur.showSentLogs,
                  ...(cur.bottomCollapsed && !cur.showSentLogs ? { bottomCollapsed: false } : {}),
                }))
              }
            >
              <span>
                {isSplitPanel
                  ? `记录${gInfo.sentLogs.length > 0 ? `(${gInfo.sentLogs.length})` : ''}`
                  : `本组记录${gInfo.sentLogs.length > 0 ? ` (${gInfo.sentLogs.length})` : ''}`}
              </span>
              <span className="mp-caret-zone">{ui.showSentLogs ? '▴' : '▾'}</span>
            </Button>
          </Tooltip>
          <Tooltip title={`配置「${gInfo.name}」专属定时自动化任务（定时开号 / 刷新网页 / 发消息 / 关浏览器）`}>
            <Button
              size="small"
              className={`mp-btn-modal-subtle${gInfo.activeScheduledCount > 0 ? ' is-active' : ''}`}
              icon={<ClockCircleOutlined />}
              onClick={() => actions.onOpenCreateSchedule(gInfo.id)}
            >
              <span>
                {gInfo.scheduledTasks.length > 0
                  ? `${isSplitPanel ? '定时' : '定时任务'} (${gInfo.activeScheduledCount}/${gInfo.scheduledTasks.length})`
                  : isSplitPanel
                    ? '定时'
                    : '定时任务'}
              </span>
              <span className="mp-badge-modal">弹窗</span>
            </Button>
          </Tooltip>
          <Button
            size="small"
            type="text"
            className="btn-plain mp-btn-collapse-text"
            icon={ui.bottomCollapsed ? <UpOutlined /> : <DownOutlined />}
            onClick={() => actions.onPatchGroupUi(gInfo.id, (cur) => ({ bottomCollapsed: !cur.bottomCollapsed }))}
          >
            {ui.bottomCollapsed ? '展开' : '收起'}
          </Button>
        </Space>
      </div>

      {/* 本组独立历史发送记录面板 */}
      {ui.showSentLogs && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            marginBottom: ui.bottomCollapsed && gInfo.scheduledTasks.length === 0 ? 0 : 6,
            padding: '6px 8px',
            borderRadius: 6,
            background: token.colorFillAlter,
            border: `1px solid ${token.colorBorderSecondary}`,
            maxHeight: 135,
            overflowY: 'auto',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text strong style={{ fontSize: 11.5 }}>
              🕘 「{gInfo.name}」专属发送记录（共 {gInfo.sentLogs.length} 条）
            </Text>
            {gInfo.sentLogs.length > 0 && (
              <Popconfirm
                title={`确认清空「${gInfo.name}」的发送记录？`}
                okText="清空"
                cancelText="取消"
                onConfirm={() => actions.onClearGroupSentLogs(gInfo.id)}
              >
                <Button size="small" type="link" danger style={{ padding: 0, height: 18, fontSize: 11 }}>
                  清空记录
                </Button>
              </Popconfirm>
            )}
          </div>
          {gInfo.sentLogs.length === 0 ? (
            <Text type="secondary" style={{ fontSize: 11.5 }}>
              暂无本组发送记录；通过当前组对话框发送的消息会独立记录在这里。
            </Text>
          ) : (
            gInfo.sentLogs.map((log) => (
              <div
                key={log.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  padding: '3px 6px',
                  borderRadius: 4,
                  background: token.colorBgContainer,
                  fontSize: 11.5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                  <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>
                    {formatLastOnline(log.sentAt)}
                  </Text>
                  <Tag color="blue" style={{ margin: 0, fontSize: 10.5, lineHeight: '16px', paddingInline: 4, flexShrink: 0 }}>
                    {log.okCount}/{log.targetCount} · {log.targetSummary}
                  </Tag>
                  {log.imageCount ? (
                    <Tag color="cyan" style={{ margin: 0, fontSize: 10.5, lineHeight: '16px', paddingInline: 4, flexShrink: 0 }}>
                      🖼️×{log.imageCount}
                    </Tag>
                  ) : null}
                  <Tooltip title={log.text}>
                    <Text ellipsis style={{ fontSize: 11.5, flex: 1 }}>
                      {log.text || '[仅图片]'}
                    </Text>
                  </Tooltip>
                </div>
                <Space size={2} style={{ flexShrink: 0 }}>
                  {log.text && (
                    <Button
                      size="small"
                      type="link"
                      style={{ paddingInline: 4, height: 20, fontSize: 11 }}
                      onClick={() => {
                        applyPromptText(log.text);
                        if (ui.bottomCollapsed) {
                          actions.onPatchGroupUi(gInfo.id, { bottomCollapsed: false });
                        }
                      }}
                    >
                      填入
                    </Button>
                  )}
                  {log.text && (
                    <Button
                      size="small"
                      type="text"
                      icon={<CopyOutlined />}
                      style={{ paddingInline: 4, height: 20, fontSize: 11 }}
                      onClick={() => {
                        IPC.send('writeToClipboard', log.text);
                        message.success('已复制该条记录内容');
                      }}
                    />
                  )}
                </Space>
              </div>
            ))
          )}
        </div>
      )}

      {/* 本组独立定时发送任务实时状态栏 */}
      {gInfo.scheduledTasks.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            marginBottom: ui.bottomCollapsed ? 0 : 6,
            padding: '5px 8px',
            borderRadius: 6,
            background: token.colorFillAlter,
            border: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          {gInfo.scheduledTasks.map((task) => {
            const isRunningNow = scheduleRunningId === task.id || Boolean(task.runningStage);
            const actionSummaryText = formatTaskActionSummaryText(task);
            return (
              <div
                key={task.id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 200, flexWrap: 'wrap' }}>
                  <Switch
                    size="small"
                    checked={task.enabled}
                    onChange={(checked) => actions.onToggleScheduleTask(task.id, checked)}
                  />
                  <Tag
                    color={task.enabled ? 'processing' : 'default'}
                    style={{ margin: 0, fontWeight: 500, fontSize: 11 }}
                  >
                    {formatScheduleTriggerTag(task)}
                  </Tag>
                  <Tag
                    color={task.targetMode === 'all' ? 'green' : 'blue'}
                    style={{ margin: 0, fontSize: 11 }}
                  >
                    {task.targetMode === 'all' ? '🌐 ' : '🎯 '}
                    {actions.formatTaskTargetSummary(task, gInfo)}
                  </Tag>
                  {renderScheduleActionTags(task)}
                  {task.runningStage ? (
                    <Tag color="processing" icon={<LoadingOutlined spin />} style={{ margin: 0, fontWeight: 600, fontSize: 11 }}>
                      {task.runningStage}
                    </Tag>
                  ) : task.enabled ? (
                    <Tag color="gold" style={{ margin: 0, fontWeight: 600, fontSize: 11 }}>
                      ⏱️ <LiveScheduleCountdown nextRunAt={task.nextRunAt} />后执行
                    </Tag>
                  ) : (
                    <Tag style={{ margin: 0, fontSize: 11 }}>已暂停</Tag>
                  )}
                  <Tooltip title={task.text || actionSummaryText}>
                    <Text
                      ellipsis
                      style={{
                        fontSize: 12,
                        maxWidth: isSplitPanel ? 180 : 320,
                        color: task.enabled ? token.colorText : token.colorTextSecondary,
                      }}
                    >
                      {actionSummaryText}
                    </Text>
                  </Tooltip>
                  {!isSplitPanel && (task.runCount > 0 || task.lastResultText) && (
                    <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>
                      (已执行 {task.runCount} 次
                      {task.lastRunAt ? ` · 上次 ${formatLastOnline(task.lastRunAt)}` : ''}
                      {task.lastResultText ? ` · ${task.lastResultText}` : ''})
                    </Text>
                  )}
                </div>
                <Space size={3}>
                  <Tooltip title="立即对本组目标账号执行一次当前定时流程，并重置下一次周期倒计时">
                    <Button
                      size="small"
                      type="link"
                      icon={<ThunderboltOutlined />}
                      loading={isRunningNow}
                      onClick={() => actions.onRunScheduleNow(task)}
                      style={{ paddingInline: 4, height: 22, fontSize: 11.5 }}
                    >
                      {isSplitPanel ? '立执' : '立即执行'}
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    type="text"
                    icon={<EditOutlined />}
                    onClick={() => actions.onOpenEditScheduleTask(task)}
                    style={{ paddingInline: 4, height: 22, fontSize: 11.5 }}
                  >
                    {isSplitPanel ? '' : '编辑'}
                  </Button>
                  <Popconfirm
                    title="确定删除本组这条定时任务吗？"
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => actions.onDeleteScheduleTask(task.id)}
                  >
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      style={{ paddingInline: 4, height: 22, fontSize: 11.5 }}
                    />
                  </Popconfirm>
                </Space>
              </div>
            );
          })}
        </div>
      )}

      {!ui.bottomCollapsed && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {/* 本组专属 @ 指定员工紧凑 1 行工具条（点击弹出搜索点选浮层，不再平铺占高度） */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              padding: '3px 8px',
              borderRadius: 6,
              background: hasMention ? 'rgba(234, 88, 12, 0.10)' : token.colorFillAlter,
              border: `1px solid ${
                hasMention ? 'rgba(249, 115, 22, 0.45)' : token.colorBorderSecondary
              }`,
            }}
          >
            <Popover
              open={mentionPickerOpen}
              onOpenChange={setMentionPickerOpen}
              trigger="click"
              placement="topLeft"
              overlayClassName="muse-pool-popover"
              content={
                <div style={{ width: 460, maxWidth: '82vw', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <Text strong style={{ fontSize: 12 }}>
                      🎯 选择「{gInfo.name}」@指定员工（{gInfo.quickLocateWorkers.length} 人）
                    </Text>
                    <Space size={6}>
                      <Tag
                        color={ui.mentionMultiMode ? 'purple' : 'default'}
                        onClick={() =>
                          actions.onPatchGroupUi(gInfo.id, (cur) => ({
                            mentionMultiMode: !cur.mentionMultiMode,
                          }))
                        }
                        style={{ margin: 0, cursor: 'pointer', fontSize: 11 }}
                      >
                        {ui.mentionMultiMode ? '➕ 多选@: 开' : '单点即独发'}
                      </Tag>
                      {hasMention && (
                        <Button
                          size="small"
                          type="link"
                          danger
                          onClick={() => actions.onPatchGroupUi(gInfo.id, { mentionTargetKeys: new Set() })}
                          style={{ padding: 0, height: 20, fontSize: 11 }}
                        >
                          清空@
                        </Button>
                      )}
                    </Space>
                  </div>
                  <Input
                    size="small"
                    allowClear
                    placeholder="输入员工编号或邮箱筛选…"
                    value={mentionPickerKw}
                    onChange={(e) => setMentionPickerKw(e.target.value)}
                  />
                  <div
                    style={{
                      maxHeight: 220,
                      overflowY: 'auto',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 5,
                      padding: '2px 0',
                    }}
                  >
                    {gInfo.quickLocateWorkers
                      .filter((w) => {
                        const kw = mentionPickerKw.trim().toLowerCase();
                        if (!kw) return true;
                        return (
                          (w.employeeName || '').toLowerCase().includes(kw) ||
                          (w.email || '').toLowerCase().includes(kw)
                        );
                      })
                      .map((w) => {
                        const isMentioned = ui.mentionTargetKeys.has(w.key);
                        const shortLabel =
                          w.employeeName || (w.email ? w.email.split('@')[0].slice(0, 10) : '未编号');
                        const dotColor = !w.online
                          ? token.colorTextQuaternary
                          : w.working
                            ? token.colorInfo
                            : token.colorSuccess;
                        return (
                          <Tag
                            key={w.key}
                            color={isMentioned ? 'volcano' : 'default'}
                            onClick={(e) => {
                              actions.onClickMentionWorkerInGroup(gInfo.id, w, e);
                              if (!ui.mentionMultiMode && !e.ctrlKey && !e.metaKey) {
                                setMentionPickerOpen(false);
                              }
                            }}
                            style={{
                              margin: 0,
                              cursor: 'pointer',
                              userSelect: 'none',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              paddingInline: 7,
                              lineHeight: '20px',
                              fontSize: 11.5,
                              fontWeight: isMentioned ? 700 : 400,
                              opacity: w.online || isMentioned ? 1 : 0.6,
                            }}
                          >
                            <span
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: '50%',
                                background: dotColor,
                                display: 'inline-block',
                              }}
                            />
                            <span>
                              @{shortLabel}
                              {!w.online ? '(离线)' : ''}
                              {isMentioned ? ' ✓' : ''}
                            </span>
                          </Tag>
                        );
                      })}
                  </div>
                </div>
              }
            >
              <Button
                size="small"
                className={hasMention ? 'mp-btn-exec-mention mp-btn-xs' : 'mp-btn-modal-subtle mp-btn-xs'}
                style={{ fontSize: 11.5, paddingInline: 8 }}
              >
                🎯 {hasMention ? `已 @指定 (${ui.mentionTargetKeys.size})` : `@指定员工 (${gInfo.quickLocateWorkers.length})`} ▾
              </Button>
            </Popover>

            <Tag
              color={!hasMention ? 'blue' : 'default'}
              onClick={() => {
                setMentionPopupOpen(false);
                actions.onPatchGroupUi(gInfo.id, { mentionTargetKeys: new Set() });
              }}
              style={{
                margin: 0,
                cursor: 'pointer',
                userSelect: 'none',
                fontSize: 11.5,
                fontWeight: !hasMention ? 600 : 400,
              }}
            >
              📢 本组已勾选 ({gInfo.checkedOnlineWorkers.length})
            </Tag>

            {gInfo.quickLocateWorkers
              .filter((w) => ui.mentionTargetKeys.has(w.key))
              .map((w) => {
                const shortLabel =
                  w.employeeName || (w.email ? w.email.split('@')[0].slice(0, 9) : '未编号');
                return (
                  <Tag
                    key={w.key}
                    color="volcano"
                    closable
                    onClose={() => {
                      const next = new Set(ui.mentionTargetKeys);
                      next.delete(w.key);
                      actions.onPatchGroupUi(gInfo.id, { mentionTargetKeys: next });
                    }}
                    style={{ margin: 0, fontSize: 11.5, fontWeight: 600 }}
                  >
                    @{shortLabel}
                  </Tag>
                );
              })}

            {hasMention && (
              <Button
                size="small"
                type="link"
                danger
                onClick={() => actions.onPatchGroupUi(gInfo.id, { mentionTargetKeys: new Set() })}
                style={{ padding: '0 4px', height: 20, fontSize: 11.5, marginLeft: 'auto' }}
              >
                × 取消@
              </Button>
            )}
          </div>

          {/* 本组输入框中输入 @ 时弹出的本组员工选择浮层 */}
          {mentionPopupOpen && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
                padding: '6px 10px',
                borderRadius: 6,
                background: token.colorBgElevated,
                border: `1px solid ${token.colorPrimary}`,
                boxShadow: '0 4px 12px rgba(0, 0, 0, 0.15)',
              }}
            >
              <Text strong style={{ fontSize: 12, color: token.colorPrimary }}>
                🎯 选择「{gInfo.name}」要 @ 的员工：
              </Text>
              {gInfo.quickLocateWorkers
                .filter((w) => {
                  if (!mentionFilterKw) return true;
                  const hay = `${w.employeeName || ''} ${w.email || ''}`.toLowerCase();
                  return hay.includes(mentionFilterKw.toLowerCase());
                })
                .map((w) => {
                  const shortLabel =
                    w.employeeName || (w.email ? w.email.split('@')[0].slice(0, 9) : '未编号');
                  return (
                    <Tag
                      key={w.key}
                      color={w.online ? 'blue' : 'default'}
                      style={{ margin: 0, cursor: 'pointer', fontWeight: 600 }}
                      onClick={() => {
                        const cleaned = promptText.replace(/@[^\s@]*$/, '');
                        applyPromptText(cleaned);
                        setMentionPopupOpen(false);
                        setMentionFilterKw('');
                        actions.onPatchGroupUi(gInfo.id, (cur) => ({
                          mentionTargetKeys: cur.mentionMultiMode
                            ? new Set([...cur.mentionTargetKeys, w.key])
                            : new Set([w.key]),
                        }));
                      }}
                    >
                      @{shortLabel}
                      {!w.online ? '(离线)' : ''}
                    </Tag>
                  );
                })}
              <Button
                size="small"
                type="text"
                onClick={() => {
                  setMentionPopupOpen(false);
                  setMentionFilterKw('');
                }}
                style={{ marginLeft: 'auto', fontSize: 12, height: 20, paddingInline: 6 }}
              >
                关闭
              </Button>
            </div>
          )}

          <ImageAttachmentStrip
            target={imgTarget}
            list={ui.images}
            compact={isSplitPanel}
            onPreviewImage={actions.onPreviewImage}
            onRemoveImage={actions.onRemoveImage}
            onClearImages={actions.onClearImages}
          />

          <div
            style={{ display: 'flex', gap: 6, alignItems: 'stretch' }}
            onDragOver={(e) => {
              if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
            }}
            onDrop={(e) => actions.onDropImages(e, imgTarget)}
          >
            <TextArea
              rows={2}
              value={promptText}
              onPaste={(e) => actions.onPasteImages(e, imgTarget)}
              onChange={(e) => {
                const val = e.target.value;
                applyPromptText(val);
                const atMatch = val.match(/@([^\s@]*)$/);
                if (atMatch) {
                  setMentionFilterKw(atMatch[1] || '');
                  setMentionPopupOpen(true);
                } else if (mentionPopupOpen) {
                  setMentionPopupOpen(false);
                  setMentionFilterKw('');
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && mentionPopupOpen) {
                  setMentionPopupOpen(false);
                  return;
                }
                if (
                  (e.metaKey || e.ctrlKey) &&
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  triggerGroupSend();
                }
              }}
              placeholder={
                hasMention
                  ? `🎯 【${gInfo.name}】当前已 @ 指定发给：${gInfo.mentionedWorkers.map((w) => w.employeeName || w.email.split('@')[0]).join('、')}（Ctrl+Enter 快捷发送，支持直接粘贴截图）`
                  : ui.sendMode === 'broadcast'
                    ? `💬 【${gInfo.name} · 独立对话框】仅向「${gInfo.name}」勾选员工发送，不影响其他分组（支持粘贴/拖入图片，Ctrl+Enter 发送）`
                    : `📑 【${gInfo.name} · 按序派单】每行一条指令，按「${gInfo.name}」卡片顺序一对一发送给本组勾选员工`
              }
              style={{
                flex: 1,
                fontSize: isSplitPanel ? 12.5 : 13,
                borderColor: hasMention ? '#ea580c' : undefined,
              }}
            />
            <div style={{ display: 'flex', gap: 5 }}>
              <Tooltip title="选择本地图片添加到本组对话框（也支持直接粘贴截图或拖入图片）">
                <Button
                  className={`mp-btn-exec-default mp-btn-composer-img${ui.images.length > 0 ? ' has-images' : ''}`}
                  icon={<PictureOutlined />}
                  onClick={() => actions.onPickImages(imgTarget)}
                  style={{
                    height: '100%',
                    paddingInline: isSplitPanel ? 9 : 12,
                  }}
                >
                  {ui.images.length > 0 ? `图(${ui.images.length})` : isSplitPanel ? '' : '选图…'}
                </Button>
              </Tooltip>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <Button
                  type="primary"
                  className={
                    hasMention
                      ? 'mp-btn-exec-mention mp-btn-composer-send'
                      : 'mp-btn-exec-primary mp-btn-composer-send'
                  }
                  icon={<SendOutlined />}
                  loading={ui.sending}
                  onClick={triggerGroupSend}
                  style={{
                    flex: 1,
                    paddingInline: isSplitPanel ? 11 : 16,
                    fontWeight: 600,
                    fontSize: isSplitPanel ? 12 : 13,
                  }}
                >
                  {hasMention
                    ? gInfo.mentionedOnlineWorkers.length === 1
                      ? `🎯 仅发 @${gInfo.mentionedOnlineWorkers[0].employeeName || gInfo.mentionedOnlineWorkers[0].email.split('@')[0]}${ui.images.length > 0 ? ` (${ui.images.length}图)` : ''}`
                      : `🎯 仅发 @(${gInfo.mentionedOnlineWorkers.length})${ui.images.length > 0 ? `·${ui.images.length}图` : ''}`
                    : isSplitPanel
                      ? `发本组 (${gInfo.checkedOnlineWorkers.length})${ui.images.length > 0 ? `·${ui.images.length}图` : ''}`
                      : `群发本组勾选 (${gInfo.checkedOnlineWorkers.length})${ui.images.length > 0 ? ` · 含${ui.images.length}图` : ''}`}
                </Button>
                <Button
                  size="small"
                  className="mp-btn-modal-subtle mp-btn-xs"
                  icon={<ClockCircleOutlined />}
                  onClick={() => actions.onOpenCreateSchedule(gInfo.id)}
                  style={{ paddingInline: isSplitPanel ? 8 : 12, fontSize: 11.5 }}
                >
                  {hasMention ? '定时发@员工…' : isSplitPanel ? '定时发…' : '设置定时发…'}
                </Button>
                <Tooltip title="滑动并发控窗群发（默认每次开5个、有回复自动关窗、1分钟卡住自动刷新追问、2分钟仍无回复自动关窗，适合200个以上大批量顺序发完）">
                  <Button
                    size="small"
                    className="mp-btn-modal-subtle mp-btn-xs"
                    icon={<ThunderboltOutlined />}
                    onClick={() => actions.onOpenBatchSend(gInfo.id)}
                    style={{ paddingInline: isSplitPanel ? 8 : 12, fontSize: 11.5 }}
                  >
                    <span>{isSplitPanel ? '滑窗发…' : '滑窗群发…'}</span>
                    {!isSplitPanel && <span className="mp-badge-modal">弹窗</span>}
                  </Button>
                </Tooltip>
              </div>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}, areGroupComposerPropsEqual);

export default function MusePoolView() {
  const { token } = theme.useToken();

  // 双开副窗口隔离本窗口独立视图状态（当前分组 / 标签或分栏视图 / 分栏数 / 网格列数），避免与主窗口互相抢切
  const secondaryWindowSeq = useMemo(() => {
    try {
      return (new URLSearchParams(window.location.search).get('secondaryWindow') || '').trim();
    } catch {
      return '';
    }
  }, []);
  const secondaryViewStorageKey = secondaryWindowSeq
    ? `muse_pool_secondary_view_${secondaryWindowSeq}`
    : '';

  const [poolState, setPoolState] = useState<MusePoolState | null>(null);
  const [secondaryViewPrefs, setSecondaryViewPrefs] = useState<
    Partial<Pick<MusePoolSettings, 'activeGroupId' | 'groupViewMode' | 'splitGroupCols' | 'gridCols'>>
  >(() => {
    if (!secondaryWindowSeq) return {};
    try {
      const raw = sessionStorage.getItem(`muse_pool_secondary_view_${secondaryWindowSeq}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return {};
  });
  const [loading, setLoading] = useState<boolean>(false);
  // 卡片区默认只显示已打开浏览器/在线的窗口；开启开关后显示全部（含未开窗/离线）
  const [showClosedCards, setShowClosedCards] = useState<boolean>(false);

  // 每个分组各自完全独立的状态：勾选、筛选、搜索、群发输入框文字草稿、待发图片、@指定、展开/收起、发送加载态
  const [groupUiMap, setGroupUiMap] = useState<Record<string, GroupUiState>>({});

  // 多组同屏分栏模式下：每个分栏内员工卡片列数（0 = 自动适配，1~4 = 固定列数）与是否显示空的「未分组」面板
  const [splitInnerCols, setSplitInnerCols] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_split_inner_cols') || '0');
    return saved >= 0 && saved <= 4 ? saved : 0;
  });
  const [showEmptyUngroupedInSplit, setShowEmptyUngroupedInSplit] = useState<boolean>(false);

  // 分组管理：顶部双击重命名 & 新建/分配组内账号弹窗
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState<string>('');
  const [groupModalOpen, setGroupModalOpen] = useState<boolean>(false);
  const [groupModalMode, setGroupModalMode] = useState<'create' | 'edit'>('create');
  const [editingGroupId, setEditingGroupId] = useState<string>(UNGROUPED_ID);
  const [groupModalName, setGroupModalName] = useState<string>('');
  const [groupModalMemberKeys, setGroupModalMemberKeys] = useState<Set<string>>(new Set());
  const [groupModalFilter, setGroupModalFilter] = useState<'all' | 'ungrouped' | 'selected'>('all');
  const [groupModalSearch, setGroupModalSearch] = useState<string>('');
  const [groupModalSaving, setGroupModalSaving] = useState<boolean>(false);
  const lastClickedModalMemberIdxRef = useRef<number | null>(null);

  // 控制「移入分组 / 换软件账号组 / 归档淘汰」气泡菜单开关（toolbar:<groupId> 或 card:<workerKey>）
  const [movePopoverKey, setMovePopoverKey] = useState<string | null>(null);
  const [softGroupPopoverKey, setSoftGroupPopoverKey] = useState<string | null>(null);
  const [archivePopoverKey, setArchivePopoverKey] = useState<string | null>(null);
  const [archiveKindFilter, setArchiveKindFilter] = useState<'all' | MuseArchiveKind>('all');
  const [archiveSyncSoftGroup, setArchiveSyncSoftGroup] = useState<boolean>(() => {
    try {
      return localStorage.getItem('muse_pool_archive_sync_soft_group') !== '0';
    } catch {
      return true;
    }
  });
  const [archiveCloseBrowser, setArchiveCloseBrowser] = useState<boolean>(() => {
    try {
      return localStorage.getItem('muse_pool_archive_close_browser') !== '0';
    } catch {
      return true;
    }
  });

  const handleChangeArchiveSyncSoftGroup = useCallback((v: boolean) => {
    setArchiveSyncSoftGroup(v);
    try {
      localStorage.setItem('muse_pool_archive_sync_soft_group', v ? '1' : '0');
    } catch {}
  }, []);

  const handleChangeArchiveCloseBrowser = useCallback((v: boolean) => {
    setArchiveCloseBrowser(v);
    try {
      localStorage.setItem('muse_pool_archive_close_browser', v ? '1' : '0');
    } catch {}
  }, []);

  // 左栏 / 卡片「删除 / 忘记成员」确认弹窗状态
  const [deleteMembersTarget, setDeleteMembersTarget] = useState<{
    groupId: string;
    groupName: string;
    isCustomGroup: boolean;
    workers: MuseWorkerCard[];
  } | null>(null);
  const [deleteMembersLoading, setDeleteMembersLoading] = useState<boolean>(false);
  const [forgetReleaseEmpId, setForgetReleaseEmpId] = useState<boolean>(() => {
    try {
      return localStorage.getItem('muse_pool_forget_release_emp') === '1';
    } catch {
      return false;
    }
  });
  const handleChangeForgetReleaseEmpId = useCallback((v: boolean) => {
    setForgetReleaseEmpId(v);
    try {
      localStorage.setItem('muse_pool_forget_release_emp', v ? '1' : '0');
    } catch {}
  }, []);

  // 「⭐ 已记住员工管理 · 批量忘记」弹窗状态
  const [rememberedModalOpen, setRememberedModalOpen] = useState<boolean>(false);
  const [rememberedModalLoading, setRememberedModalLoading] = useState<boolean>(false);
  const [rememberedModalSubmitting, setRememberedModalSubmitting] = useState<boolean>(false);
  const [rememberedModalWorkers, setRememberedModalWorkers] = useState<MuseWorkerCard[]>([]);
  const [rememberedSearch, setRememberedSearch] = useState<string>('');
  const [rememberedFilter, setRememberedFilter] = useState<
    'all' | 'ungrouped' | 'unassigned' | 'offline' | 'anomaly' | 'archived' | 'checked'
  >('all');
  const [rememberedCheckedKeys, setRememberedCheckedKeys] = useState<Set<string>>(() => new Set());
  const lastClickedRememberedIdxRef = useRef<number | null>(null);

  // Firefox 多容器引擎配置与管理弹窗
  const [firefoxModalOpen, setFirefoxModalOpen] = useState<boolean>(false);
  // 24-授权处理总表精准自动授权 & 桌面宠物弹窗
  const [authSheetModalOpen, setAuthSheetModalOpen] = useState<boolean>(false);
  const [authSheetState, setAuthSheetState] = useState<AuthSheetMonitorState | null>(null);
  const { petState, togglePet } = useDesktopPet();

  const patchGroupUi = useCallback(
    (groupId: string, updater: Partial<GroupUiState> | ((prev: GroupUiState) => Partial<GroupUiState>)) => {
      const gid = groupId || UNGROUPED_ID;
      setGroupUiMap((prev) => {
        const cur = prev[gid] || createDefaultGroupUiState();
        const delta = typeof updater === 'function' ? updater(cur) : updater;
        return {
          ...prev,
          [gid]: {
            ...cur,
            ...delta,
          },
        };
      });
    },
    [],
  );

  // 卡片尺寸自由调节 + 整体缩放 + 1~10 列支持（持久化到本地）
  const [layoutMode, setLayoutMode] = useState<'cols' | 'custom'>(() => {
    const saved = localStorage.getItem('muse_pool_layout_mode');
    return saved === 'custom' ? 'custom' : 'cols';
  });
  const [localCols, setLocalCols] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_cols') || '0');
    return saved >= 1 && saved <= 10 ? saved : 0;
  });
  const [overallScale, setOverallScale] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_overall_scale') || '100');
    return Number.isFinite(saved) && saved >= 35 && saved <= 150 ? saved : 100;
  });
  const [cardWidth, setCardWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_card_width') || '480');
    return Number.isFinite(saved) && saved >= 160 && saved <= 1200 ? saved : 480;
  });
  const [cardChatHeight, setCardChatHeight] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_card_height') || '440');
    return Number.isFinite(saved) && saved >= 150 && saved <= 1000 ? saved : 440;
  });
  const [chatFontSize, setChatFontSize] = useState<number>(() => {
    const saved = Number(localStorage.getItem('muse_pool_font_size') || '12');
    return Number.isFinite(saved) && saved >= 10 && saved <= 16 ? saved : 12;
  });

  const handleColsChange = (cols: number) => {
    const clamped = Math.max(1, Math.min(10, Math.round(cols)));
    setLayoutMode('cols');
    setLocalCols(clamped);
    try {
      localStorage.setItem('muse_pool_layout_mode', 'cols');
      localStorage.setItem('muse_pool_cols', String(clamped));
    } catch {}
    if (clamped === 2 || clamped === 3 || clamped === 4) {
      updateSettings({ gridCols: clamped });
    }
  };

  const handleScaleChange = (pct: number) => {
    const clamped = Math.max(35, Math.min(150, Math.round(pct)));
    setOverallScale(clamped);
    try {
      localStorage.setItem('muse_pool_overall_scale', String(clamped));
    } catch {}
  };

  const handleWidthChange = (w: number) => {
    const clamped = Math.max(160, Math.min(1200, w));
    setLayoutMode('custom');
    setCardWidth(clamped);
    try {
      localStorage.setItem('muse_pool_layout_mode', 'custom');
      localStorage.setItem('muse_pool_card_width', String(clamped));
    } catch {}
  };

  const handleHeightChange = (h: number) => {
    const clamped = Math.max(150, Math.min(1000, h));
    setCardChatHeight(clamped);
    try {
      localStorage.setItem('muse_pool_card_height', String(clamped));
    } catch {}
  };

  const handleFontSizeChange = (fs: number) => {
    const clamped = Math.max(10, Math.min(16, fs));
    setChatFontSize(clamped);
    try {
      localStorage.setItem('muse_pool_font_size', String(clamped));
    } catch {}
  };

  const handleSplitInnerColsChange = (cols: number) => {
    const clamped = Math.max(0, Math.min(4, Math.round(cols)));
    setSplitInnerCols(clamped);
    try {
      localStorage.setItem('muse_pool_split_inner_cols', String(clamped));
    } catch {}
  };

  const handleResetCardSize = () => {
    handleColsChange(3);
    handleScaleChange(100);
    handleHeightChange(440);
    handleFontSizeChange(12);
    setCardWidth(480);
    try {
      localStorage.setItem('muse_pool_card_width', '480');
    } catch {}
  };

  // 分组独立对话框草稿缓存（通过 ref 持久化 + 仅在空/非空翻转时更新顶栏 📝 徽标，杜绝每次按键触发全局重渲染）
  const groupDraftRef = useRef<Record<string, string>>({});
  const [groupHasTextDraftMap, setGroupHasTextDraftMap] = useState<Record<string, boolean>>({});

  const updateGroupDraftRef = useCallback((groupId: string, val: string) => {
    const gid = groupId || UNGROUPED_ID;
    groupDraftRef.current[gid] = val;
    const hasText = val.trim().length > 0;
    setGroupHasTextDraftMap((prev) => {
      if (Boolean(prev[gid]) === hasText) return prev;
      return { ...prev, [gid]: hasText };
    });
  }, []);

  // 每个员工卡片独立对话草稿缓存（由 WorkerCardComposer 本地自治，不触发顶层重渲染）
  const cardDraftRef = useRef<Record<string, string>>({});
  const [cardDraftSyncMap, setCardDraftSyncMap] = useState<Record<string, number>>({});
  const [expandedDraft, setExpandedDraft] = useState<string>('');
  const [cardSendingMap, setCardSendingMap] = useState<Record<string, boolean>>({});

  // 发图附件状态：每个员工独立输入框图片 + 大图预览（各分组对话框图片已存入 groupUiMap[groupId].images）
  const [cardImagesMap, setCardImagesMap] = useState<Record<string, UiImageAttachment[]>>({});
  const [previewImageItem, setPreviewImageItem] = useState<UiImageAttachment | null>(null);

  // 远程帮点「允许 / 拒绝」加载态 + 待批准提醒去重记录
  const [approvingMap, setApprovingMap] = useState<Record<string, boolean>>({});
  const [batchApproving, setBatchApproving] = useState<boolean>(false);
  const prevApprovalKeysRef = useRef<Set<string> | null>(null);

  // 放大查看单个员工完整聊天窗口（实时同步）
  const [expandedWorkerKey, setExpandedWorkerKey] = useState<string | null>(null);

  // 顶部快捷员工标签定位与高亮状态
  const [locatedKey, setLocatedKey] = useState<string | null>(null);
  const [quickBatchSize, setQuickBatchSize] = useState(10);
  const [quickBatchOpen, setQuickBatchOpen] = useState(false);
  const [flashHighlightKey, setFlashHighlightKey] = useState<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  // 工号手动修改/待保存草稿态
  const [empPendingMap, setEmpPendingMap] = useState<Record<string, string>>({});
  const [empEditingKeys, setEmpEditingKeys] = useState<Set<string>>(new Set());

  // 快捷话术管理弹窗（所有分组共享常用话术）
  const [templateModalOpen, setTemplateModalOpen] = useState<boolean>(false);
  const [templateDraft, setTemplateDraft] = useState<string>('');
  const [templateItems, setTemplateItems] = useState<string[]>([]);
  const [templateSearch, setTemplateSearch] = useState<string>('');
  const [templateBulkMode, setTemplateBulkMode] = useState<boolean>(false);

  // 定时自动化任务配置与管理状态（按组独立隔离，支持定时开号 / 刷新网页 / 发消息 / 关浏览器）
  const [scheduleModalOpen, setScheduleModalOpen] = useState<boolean>(false);
  const [scheduleModalGroupId, setScheduleModalGroupId] = useState<string>(UNGROUPED_ID);
  const [editingScheduleId, setEditingScheduleId] = useState<string | undefined>(undefined);
  const [scheduleText, setScheduleText] = useState<string>('');
  const [scheduleIntervalMin, setScheduleIntervalMin] = useState<number>(30);
  const [scheduleRepeatMode, setScheduleRepeatMode] = useState<MuseScheduleRepeatMode>('loop');
  const [scheduleDailyTime, setScheduleDailyTime] = useState<string>('09:00');
  const [scheduleAutoOpenOffline, setScheduleAutoOpenOffline] = useState<boolean>(false);
  const [scheduleRefreshMode, setScheduleRefreshMode] = useState<MuseScheduleRefreshMode>('none');
  const [scheduleReadyTimeoutSec, setScheduleReadyTimeoutSec] = useState<number>(45);
  const [scheduleCloseMode, setScheduleCloseMode] = useState<MuseScheduleCloseMode>('none');
  const [scheduleCloseDelayMin, setScheduleCloseDelayMin] = useState<number>(5);
  const [scheduleClosePolicy, setScheduleClosePolicy] = useState<MuseScheduleClosePolicy>('force');
  const [scheduleCloseWaitMaxMin, setScheduleCloseWaitMaxMin] = useState<number>(5);
  const [scheduleTargetMode, setScheduleTargetMode] = useState<'all' | 'custom'>('all');
  const [scheduleTargetKeys, setScheduleTargetKeys] = useState<Set<string>>(new Set());
  const [scheduleRunImmediately, setScheduleRunImmediately] = useState<boolean>(false);
  const [scheduleRunningId, setScheduleRunningId] = useState<string | null>(null);

  const cardDomRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const splitGroupDomRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const expandedScrollRef = useRef<HTMLDivElement | null>(null);
  const expandedPinnedBottomRef = useRef<boolean>(true);
  const expandedPrevSigRef = useRef<string>('');

  const fetchInitialState = useCallback(async () => {
    setLoading(true);
    try {
      const st = await IPC.send('musePoolGetState');
      setPoolState(st);
    } catch (err) {
      console.error('[MusePool] load failed:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchInitialState();
    const unsub = IPC.on('musePoolStateChange', (nextState: MusePoolState) => {
      setPoolState(nextState);
    });
    IPC.sendWithoutErrorPopup('authSheetGetState')
      .then((st) => setAuthSheetState(st))
      .catch(() => {});
    const unsubAuthSheet = IPC.on('authSheetStateChange', (nextState: AuthSheetMonitorState) => {
      setAuthSheetState(nextState);
    });
    const unsubOpenFromPet = IPC.on('openAuthSheetModalFromPet', () => {
      setAuthSheetModalOpen(true);
    });
    try {
      if (sessionStorage.getItem('open_auth_sheet_modal_once') === '1') {
        sessionStorage.removeItem('open_auth_sheet_modal_once');
        setAuthSheetModalOpen(true);
      }
    } catch {}
    return () => {
      unsub?.();
      unsubAuthSheet?.();
      unsubOpenFromPet?.();
    };
  }, [fetchInitialState]);

  // 每个分组首次出现连线员工时，自动为该分组默认勾选其组内在线员工
  useEffect(() => {
    if (!poolState) return;
    const onlineByGroup = new Map<string, string[]>();
    for (const w of poolState.workers) {
      if (!w.online) continue;
      const gid = w.groupId || UNGROUPED_ID;
      const arr = onlineByGroup.get(gid) || [];
      arr.push(w.key);
      onlineByGroup.set(gid, arr);
    }
    if (onlineByGroup.size === 0) return;

    setGroupUiMap((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [gid, keys] of onlineByGroup.entries()) {
        if (!keys.length) continue;
        const cur = next[gid] || createDefaultGroupUiState();
        if (!cur.hasInitializedSelection) {
          next[gid] = {
            ...cur,
            selectedKeys: new Set(keys),
            hasInitializedSelection: true,
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [poolState]);

  useEffect(() => {
    if (!expandedWorkerKey) return;
    setExpandedDraft(cardDraftRef.current[expandedWorkerKey] || '');
    expandedPinnedBottomRef.current = true;
    expandedPrevSigRef.current = '';
    const rafId = window.requestAnimationFrame(() => {
      if (expandedScrollRef.current) {
        expandedScrollRef.current.scrollTop = expandedScrollRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [expandedWorkerKey]);

  const handleRefresh = async () => {
    setLoading(true);
    try {
      const st = await IPC.send('musePoolRefresh');
      setPoolState(st);
      message.success('已刷新扫描 muse.ai 窗口与分类账号');
    } finally {
      setLoading(false);
    }
  };

  const updateSettings = async (patch: Partial<MusePoolSettings>) => {
    if (secondaryWindowSeq) {
      const localKeys = ['activeGroupId', 'groupViewMode', 'splitGroupCols', 'gridCols'] as const;
      const localKeySet = new Set<string>(localKeys);
      const localPatch: Partial<
        Pick<MusePoolSettings, 'activeGroupId' | 'groupViewMode' | 'splitGroupCols' | 'gridCols'>
      > = {};
      const backendPatch: Partial<MusePoolSettings> = {};
      for (const [k, v] of Object.entries(patch) as Array<
        [keyof MusePoolSettings, MusePoolSettings[keyof MusePoolSettings]]
      >) {
        if (localKeySet.has(k as string)) {
          (localPatch as Record<string, unknown>)[k as string] = v;
        } else {
          (backendPatch as Record<string, unknown>)[k as string] = v;
        }
      }
      if (Object.keys(localPatch).length > 0) {
        setSecondaryViewPrefs((prev) => {
          const next = { ...prev, ...localPatch };
          if (secondaryViewStorageKey) {
            try {
              sessionStorage.setItem(secondaryViewStorageKey, JSON.stringify(next));
            } catch {}
          }
          return next;
        });
      }
      if (Object.keys(backendPatch).length > 0) {
        const st = await IPC.send('musePoolUpdateSettings', backendPatch);
        setPoolState(st);
      }
      return;
    }
    const st = await IPC.send('musePoolUpdateSettings', patch);
    setPoolState(st);
  };

  const workers = poolState?.workers || [];
  const activeWorkers = useMemo(() => workers.filter((w) => !w.archiveKind), [workers]);
  const archivedWorkers = useMemo(() => workers.filter((w) => Boolean(w.archiveKind)), [workers]);
  const customGroups: MuseAccountGroup[] = poolState?.groups || [];

  const workerByKey = useMemo(() => {
    const m = new Map<string, MuseWorkerCard>();
    for (const w of workers) {
      m.set(w.key, w);
    }
    return m;
  }, [workers]);

  const groupMetaById = useMemo(() => {
    const m = new Map<string, { name: string; tagColor: string; isUngrouped: boolean }>();
    m.set(UNGROUPED_ID, { name: '未分组', tagColor: 'default', isUngrouped: true });
    customGroups.forEach((g, idx) => {
      const palette = GROUP_COLOR_PALETTE[idx % GROUP_COLOR_PALETTE.length];
      m.set(g.id, { name: g.name, tagColor: palette.tagColor, isUngrouped: false });
    });
    return m;
  }, [customGroups]);

  const groupNameById = useMemo(() => {
    const m = new Map<string, string>();
    m.set(UNGROUPED_ID, '未分组');
    m.set(ARCHIVED_GROUP_ID, '归档/离职库');
    for (const g of customGroups) {
      m.set(g.id, g.name);
    }
    return m;
  }, [customGroups]);

  // 统计每个员工工号被哪些窗口占用（含已归档封存员工），用于实时冲突检测与下拉框防重提醒（全局跨组检测）
  const empOwnersMap = useMemo(() => {
    const map = new Map<string, MuseWorkerCard[]>();
    for (const w of workers) {
      const emp = (w.employeeName || '').trim();
      if (!emp) continue;
      const arr = map.get(emp) || [];
      arr.push(w);
      map.set(emp, arr);
    }
    return map;
  }, [workers]);

  const conflictPeersTextMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workers) {
      const emp = (w.employeeName || '').trim();
      if (!emp) continue;
      const peers = (empOwnersMap.get(emp) || []).filter((item) => item.key !== w.key);
      if (peers.length > 0) {
        m.set(
          w.key,
          peers
            .map((p) =>
              p.archiveKind ? `${p.email}(已封存·${ARCHIVE_KIND_META[p.archiveKind].short})` : p.email,
            )
            .join('、'),
        );
      }
    }
    return m;
  }, [workers, empOwnersMap]);

  // 存在工号冲突的列表（仅对涉及至少 1 个在职账号的重号发出告警；已归档之间的历史封存号不打扰日常操作）
  const conflictEntries = useMemo(() => {
    const entries: Array<{ empName: string; list: MuseWorkerCard[] }> = [];
    for (const [empName, list] of empOwnersMap.entries()) {
      if (list.length >= 2 && list.some((x) => !x.archiveKind)) {
        entries.push({ empName, list });
      }
    }
    return entries.sort((a, b) => a.empName.localeCompare(b.empName, 'zh-CN', { numeric: true }));
  }, [empOwnersMap]);

  const handleSaveLockEmployee = async (w: MuseWorkerCard, rawVal?: string) => {
    const val = (
      rawVal !== undefined
        ? rawVal
        : empPendingMap[w.key] !== undefined
          ? empPendingMap[w.key]
          : w.employeeName
    ).trim();

    if (!val) {
      message.warning('请先选择或输入一个员工工号再点保存');
      return;
    }

    const otherOwners = (empOwnersMap.get(val) || []).filter((item) => item.key !== w.key);
    const st = await IPC.send('musePoolSetEmployeeName', {
      key: w.key,
      employeeName: val,
    });
    setPoolState(st);
    setEmpPendingMap((prev) => {
      const next = { ...prev };
      delete next[w.key];
      return next;
    });
    setEmpEditingKeys((prev) => {
      const next = new Set(prev);
      next.delete(w.key);
      return next;
    });

    if (otherOwners.length > 0) {
      message.warning(
        `⚠️ 已固定为「${val}」，但注意冲突：${otherOwners.map((o) => o.email).join('、')} 当前也是该工号！`,
        5,
      );
    } else {
      message.success(`已永久固定该账号工号为「${val}」（不再随网页抓取变动）`);
    }
  };

  const handleUnlockEmployee = async (w: MuseWorkerCard) => {
    const st = await IPC.send('musePoolSetEmployeeName', {
      key: w.key,
      employeeName: '',
    });
    setPoolState(st);
    setEmpPendingMap((prev) => {
      const next = { ...prev };
      delete next[w.key];
      return next;
    });
    setEmpEditingKeys((prev) => {
      const next = new Set(prev);
      next.delete(w.key);
      return next;
    });
    message.info(`已解除 ${w.email} 的固定工号`);
  };

  const settings: MusePoolSettings = useMemo(() => {
    const baseSettings: MusePoolSettings = poolState?.settings || {
      sourceMode: 'merged' as MuseSourceMode,
      selectedCategory: 'muse',
      gridCols: 3 as const,
      sortBy: 'employee' as const,
      staggerEnabled: true,
      staggerMs: 400,
      showOfflineInCategory: true,
      approvalSoundAlert: true,
      autoApproveRequests: false,
      activeGroupId: UNGROUPED_ID,
      groupViewMode: 'tabs',
      splitGroupCols: 2,
      batchSize: 2,
      batchWaitMode: 'ready',
      batchTimeoutSec: 15,
      batchIntervalSec: 4,
    };
    if (!secondaryWindowSeq) return baseSettings;
    return {
      ...baseSettings,
      ...secondaryViewPrefs,
    };
  }, [poolState?.settings, secondaryWindowSeq, secondaryViewPrefs]);

  const batchSize = (
    settings.batchSize && settings.batchSize >= 1 && settings.batchSize <= 4
      ? settings.batchSize
      : 2
  ) as 1 | 2 | 3 | 4;
  const batchWaitMode: MuseBatchWaitMode =
    settings.batchWaitMode === 'interval' ? 'interval' : 'ready';
  const batchTimeoutSec = Math.min(
    120,
    Math.max(5, Math.round(Number(settings.batchTimeoutSec) || 15)),
  );
  const batchIntervalSec = Math.min(
    60,
    Math.max(1, Math.round(Number(settings.batchIntervalSec) || 4)),
  );
  const batchJobByGroup: Record<string, MuseBatchJobStatus> =
    poolState?.batchJobByGroup || {};

  const groupViewMode: MuseGroupViewMode = settings.groupViewMode === 'split' ? 'split' : 'tabs';
  const splitGroupCols = (
    settings.splitGroupCols && settings.splitGroupCols >= 1 && settings.splitGroupCols <= 4
      ? settings.splitGroupCols
      : 2
  ) as 1 | 2 | 3 | 4;

  const approvalWorkers = useMemo(
    () => activeWorkers.filter((w) => w.online && Boolean(w.approvalHint)),
    [activeWorkers],
  );

  // 全局统计（顶部插件通道状态栏展示，仅统计在职活跃员工）
  const globalStats = useMemo(() => {
    const total = activeWorkers.length;
    const online = activeWorkers.filter((w) => w.online).length;
    const approval = activeWorkers.filter((w) => w.online && Boolean(w.approvalHint)).length;
    const working = activeWorkers.filter((w) => w.online && w.working).length;
    const onlineIdle = activeWorkers.filter((w) => w.online && !w.working && !w.approvalHint).length;
    const offline = total - online;
    return { total, online, working, approval, onlineIdle, offline };
  }, [activeWorkers]);

  const rememberedTotalCount =
    poolState?.rememberedTotalCount ??
    (settings.sourceMode === 'remembered' ? globalStats.total : 0);

  const allScheduledTasks = poolState?.scheduledTasks || [];

  // 员工卡片执行记录筛选状态（顶部状态筛选 + 左侧某次批量任务限定）
  const [taskBucketFilter, setTaskBucketFilter] = useState<TaskFilterValue>('all');
  const [selectedTaskRunId, setSelectedTaskRunId] = useState<string | null>(null);
  const [sidebarRunsCollapsed, setSidebarRunsCollapsed] = useState<boolean>(false);
  const [taskResending, setTaskResending] = useState<boolean>(false);

  // 顶部工具栏「按工号/邮箱批量粘贴筛选」状态
  const [bulkFilterText, setBulkFilterText] = useState<string>('');
  const [bulkFilterPopoverOpen, setBulkFilterPopoverOpen] = useState<boolean>(false);
  const parsedBulkFilterTargets = useMemo(
    () => parseBatchTargetsText(bulkFilterText),
    [bulkFilterText],
  );

  // 顶部工具栏「快捷临时分组」状态（纯前端持久化，不改动正式账号分组）
  interface MuseTempGroupItem {
    id: string;
    name: string;
    keys: string[];
    done?: boolean;
  }
  const [tempGroups, setTempGroups] = useState<MuseTempGroupItem[]>(() => {
    try {
      const raw = window.localStorage.getItem('musePool.tempGroups.v1');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter(
            (g): g is MuseTempGroupItem =>
              Boolean(g && typeof g.id === 'string' && typeof g.name === 'string' && Array.isArray(g.keys)),
          )
        : [];
    } catch {
      return [];
    }
  });
  const [activeTempGroupId, setActiveTempGroupId] = useState<string | null>(null);
  const [tempGroupBatchSize, setTempGroupBatchSize] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem('musePool.tempGroupSize.v1'));
      return Number.isFinite(raw) && raw >= 1 ? Math.min(500, Math.floor(raw)) : 10;
    } catch {
      return 10;
    }
  });
  const [tempGroupPopoverOpen, setTempGroupPopoverOpen] = useState<boolean>(false);
  const [tempGroupPasteText, setTempGroupPasteText] = useState<string>('');
  const [tempGroupOnlyOffline, setTempGroupOnlyOffline] = useState<boolean>(false);
  const [tempGroupReplaceExisting, setTempGroupReplaceExisting] = useState<boolean>(true);

  useEffect(() => {
    try {
      window.localStorage.setItem('musePool.tempGroups.v1', JSON.stringify(tempGroups));
    } catch {
      // ignore storage quota errors
    }
  }, [tempGroups]);

  useEffect(() => {
    try {
      window.localStorage.setItem('musePool.tempGroupSize.v1', String(tempGroupBatchSize));
    } catch {
      // ignore
    }
  }, [tempGroupBatchSize]);

  const parsedTempGroupTargets = useMemo(
    () => parseBatchTargetsText(tempGroupPasteText),
    [tempGroupPasteText],
  );

  const activeTempGroup = useMemo(
    () => tempGroups.find((g) => g.id === activeTempGroupId) || null,
    [tempGroups, activeTempGroupId],
  );

  const activeTempGroupKeySet = useMemo(
    () => (activeTempGroup ? new Set(activeTempGroup.keys) : null),
    [activeTempGroup],
  );

  const activateTempGroup = useCallback(
    (tempGroup: MuseTempGroupItem | null, targetGroupId: string) => {
      if (!tempGroup) {
        setActiveTempGroupId(null);
        return;
      }
      setActiveTempGroupId(tempGroup.id);
      patchGroupUi(targetGroupId, {
        selectedKeys: new Set(tempGroup.keys),
        hasInitializedSelection: true,
      });
    },
    [patchGroupUi],
  );

  const createTempGroupsFromWorkers = useCallback(
    (
      sourceWorkers: MuseWorkerCard[],
      batchSizeInput: number,
      targetGroupId: string,
      replaceExisting: boolean,
    ) => {
      const size = Math.max(1, Math.min(500, Math.floor(batchSizeInput) || 10));
      const uniqueKeys: string[] = [];
      const seen = new Set<string>();
      for (const w of sourceWorkers) {
        if (!seen.has(w.key)) {
          seen.add(w.key);
          uniqueKeys.push(w.key);
        }
      }
      if (uniqueKeys.length === 0) {
        message.warning('没有可分组的账号');
        return;
      }
      const startIndex = replaceExisting ? 0 : tempGroups.length;
      const created: MuseTempGroupItem[] = [];
      const stamp = Date.now();
      for (let i = 0; i < uniqueKeys.length; i += size) {
        const idx = startIndex + created.length + 1;
        created.push({
          id: `tmp_${stamp}_${idx}`,
          name: `临时${idx}`,
          keys: uniqueKeys.slice(i, i + size),
        });
      }
      const nextList = replaceExisting ? created : [...tempGroups, ...created];
      setTempGroups(nextList);
      activateTempGroup(created[0], targetGroupId);
      setTempGroupPopoverOpen(false);
      message.success(
        `已按每组 ${size} 个拆分为 ${created.length} 个临时分组（共 ${uniqueKeys.length} 个账号），已自动选中「${created[0].name}」`,
      );
    },
    [tempGroups, activateTempGroup],
  );

  const removeTempGroup = useCallback(
    (id: string) => {
      setTempGroups((prev) => prev.filter((g) => g.id !== id));
      if (activeTempGroupId === id) {
        setActiveTempGroupId(null);
      }
    },
    [activeTempGroupId],
  );

  const toggleTempGroupDone = useCallback((id: string) => {
    setTempGroups((prev) => prev.map((g) => (g.id === id ? { ...g, done: !g.done } : g)));
  }, []);

  const clearAllTempGroups = useCallback(() => {
    setTempGroups([]);
    setActiveTempGroupId(null);
    message.success('已清空全部临时分组');
  }, []);

  const selectedTaskRun = useMemo<MuseTaskRunSummary | null>(
    () => (poolState?.taskRuns || []).find((r) => r.id === selectedTaskRunId) || null,
    [poolState?.taskRuns, selectedTaskRunId],
  );

  const handleResendTasks = useCallback(async (keys: string[], runId?: string) => {
    const uniq = Array.from(new Set((keys || []).filter(Boolean)));
    if (uniq.length === 0) {
      message.warning('没有需要重发的账号');
      return;
    }
    setTaskResending(true);
    try {
      const res = await IPC.send('musePoolResendTasks', { keys: uniq, runId });
      if (res?.started) {
        message.success(res.message || `已触发重发（共 ${uniq.length} 个账号）`);
      } else {
        message.warning(res?.message || '无法启动重发');
      }
    } catch (err: any) {
      message.error(`重发失败：${err?.message || String(err)}`);
    } finally {
      setTaskResending(false);
    }
  }, []);

  const [taskRechecking, setTaskRechecking] = useState(false);
  const handleRecheckTasks = useCallback(async (keys: string[], runId?: string) => {
    const uniq = Array.from(new Set((keys || []).filter(Boolean)));
    if (uniq.length === 0) {
      message.warning('没有需要复查的账号');
      return;
    }
    setTaskRechecking(true);
    try {
      const res = await IPC.send('musePoolRecheckTasks', { keys: uniq, runId });
      if (res?.ok) {
        message.success(res.message, 6);
      } else {
        message.warning(res?.message || '复查失败');
      }
    } catch (err: any) {
      message.error(`复查失败：${err?.message || String(err)}`);
    } finally {
      setTaskRechecking(false);
    }
  }, []);

  const handleCopyWorkersField = useCallback(
    (list: MuseWorkerCard[], field: 'emp' | 'email') => {
      const vals = Array.from(
        new Set(
          list
            .map((w) => (field === 'emp' ? (w.employeeName || '').trim() : (w.email || '').trim()))
            .filter(Boolean),
        ),
      );
      if (vals.length === 0) {
        message.warning(
          field === 'emp' ? '当前列表中没有已编号的员工工号' : '当前列表中没有可复制的邮箱',
        );
        return;
      }
      navigator.clipboard
        .writeText(vals.join('\n'))
        .then(() => {
          message.success(
            `已复制 ${vals.length} 个${field === 'emp' ? '员工工号' : '邮箱地址'}（可直接粘贴到表格或滑窗群发）`,
          );
        })
        .catch(() => {
          message.error('复制失败，请重试');
        });
    },
    [],
  );

  // 构建所有分组（每个账号只存在于唯一的一个分组中；每个分组拥有完全独立的成员、统计、定时任务与对话框状态）
  const { displayGroups, allGroupInfo, archiveGroupInfo } = useMemo(() => {
    const buildGroupInfo = (
      id: string,
      name: string,
      isUngrouped: boolean,
      colorIdx: number,
      isVirtualAll = false,
      isArchive = false,
    ): DisplayGroupInfo => {
      const ui = groupUiMap[id] || createDefaultGroupUiState();
      const palette = isArchive
        ? { accent: '#cf1322', tagColor: 'red' }
        : isVirtualAll
          ? { accent: '#2563eb', tagColor: 'blue' }
          : isUngrouped
            ? { accent: '#64748b', tagColor: 'default' }
            : GROUP_COLOR_PALETTE[colorIdx % GROUP_COLOR_PALETTE.length];

      const grpWorkers = isArchive
        ? archivedWorkers
        : isVirtualAll
          ? activeWorkers
          : activeWorkers.filter((w) => (w.groupId || UNGROUPED_ID) === id);
      const total = grpWorkers.length;
      const online = grpWorkers.filter((w) => w.online).length;
      const approval = grpWorkers.filter((w) => w.online && Boolean(w.approvalHint)).length;
      const working = grpWorkers.filter((w) => w.online && w.working).length;
      const onlineIdle = grpWorkers.filter((w) => w.online && !w.working && !w.approvalHint).length;
      const offline = total - online;

      const taskCounts = { all: 0, ok: 0, warn: 0, err: 0, wait: 0, none: 0 };
      for (const w of grpWorkers) {
        const b = getWorkerTaskBucket(w, selectedTaskRun);
        taskCounts[b]++;
      }
      taskCounts.all = selectedTaskRun
        ? taskCounts.ok + taskCounts.warn + taskCounts.err + taskCounts.wait
        : grpWorkers.length;

      const kw = ui.searchKeyword.trim().toLowerCase();
      const kwTokens = kw
        ? kw.split(/[\s,，;；、\t\r\n]+/).map((s) => s.trim()).filter(Boolean)
        : [];
      const hasTaskFilter = taskBucketFilter !== 'all' || Boolean(selectedTaskRun);
      const hasBulkFilter = parsedBulkFilterTargets.total > 0;
      const hasTempGroupFilter = Boolean(activeTempGroupKeySet);
      const filteredWorkers = grpWorkers.filter((w) => {
        if (isArchive && archiveKindFilter !== 'all' && w.archiveKind !== archiveKindFilter) {
          return false;
        }
        if (
          !isArchive &&
          !showClosedCards &&
          !kw &&
          !hasTaskFilter &&
          !hasBulkFilter &&
          !hasTempGroupFilter &&
          !(w.browserOpen || w.online)
        ) {
          return false;
        }
        if (activeTempGroupKeySet && !activeTempGroupKeySet.has(w.key)) {
          return false;
        }
        if (hasBulkFilter && !workerMatchesParsedTargets(w, parsedBulkFilterTargets)) {
          return false;
        }
        if (selectedTaskRun && taskBucketFilter === 'all') {
          if (!selectedTaskRun.bucketByKey[w.key]) return false;
        } else if (taskBucketFilter !== 'all') {
          if (getWorkerTaskBucket(w, selectedTaskRun) !== taskBucketFilter) return false;
        }
        if (ui.statusFilter === 'online_idle' && !(w.online && !w.working && !w.approvalHint)) return false;
        if (ui.statusFilter === 'working' && !(w.online && w.working)) return false;
        if (ui.statusFilter === 'approval' && !(w.online && Boolean(w.approvalHint))) return false;
        if (ui.statusFilter === 'offline' && w.online) return false;
        if (kwTokens.length > 0) {
          const hay = `${w.employeeName} ${w.email} ${w.noteText} ${w.archiveNote || ''} ${w.tags.join(' ')}`.toLowerCase();
          if (kwTokens.length === 1) {
            if (!hay.includes(kwTokens[0])) return false;
          } else {
            const empLower = (w.employeeName || '').trim().toLowerCase();
            const emailLower = (w.email || '').trim().toLowerCase();
            const matchedAny = kwTokens.some((tok) => {
              if (hay.includes(tok)) return true;
              if (/^\d+$/.test(tok) && empLower) {
                return empLower === `员工${tok.padStart(3, '0')}` || empLower === `员工${Number(tok)}`;
              }
              return emailLower === tok;
            });
            if (!matchedAny) return false;
          }
        }
        return true;
      });

      const quickCandidate = grpWorkers.filter((w) => w.online || w.everConnected || Boolean(w.employeeName));
      const quickSource = quickCandidate.length > 0 ? quickCandidate : grpWorkers;
      const quickLocateWorkers = [...quickSource].sort((a, b) => {
        if (a.employeeName && b.employeeName) {
          return a.employeeName.localeCompare(b.employeeName, 'zh-CN', { numeric: true });
        }
        if (a.employeeName) return -1;
        if (b.employeeName) return 1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.email.localeCompare(b.email);
      });

      const checkedWorkers = filteredWorkers.filter((w) => ui.selectedKeys.has(w.key));
      const checkedOnlineWorkers = checkedWorkers.filter((w) => w.online);
      const checkedOfflineWorkers = checkedWorkers.filter((w) => !w.online);
      const checkedOpenBrowserWorkers = checkedWorkers.filter((w) => w.browserOpen || w.online);
      const offlineWorkerKeys = grpWorkers.filter((w) => !w.online).map((w) => w.key);
      const offlineRememberedKeys = grpWorkers.filter((w) => !w.online && w.everConnected).map((w) => w.key);

      // @ 指定发送也严格限制在本组员工范围内，绝不跨组串发
      const mentionedWorkers = grpWorkers.filter((w) => ui.mentionTargetKeys.has(w.key));
      const mentionedOnlineWorkers = mentionedWorkers.filter((w) => w.online);

      const grpTasks = isArchive
        ? []
        : allScheduledTasks.filter((t) => (t.groupId || UNGROUPED_ID) === id);
      const activeScheduledCount = grpTasks.filter((t) => t.enabled).length;
      const sentLogs = isArchive ? EMPTY_SENT_LOGS : poolState?.groupSentLogs?.[id] || EMPTY_SENT_LOGS;

      return {
        id,
        name,
        isUngrouped,
        isVirtualAll,
        isArchive,
        accentColor: palette.accent,
        tagColor: palette.tagColor,
        workers: grpWorkers,
        filteredWorkers,
        quickLocateWorkers,
        checkedWorkers,
        checkedOnlineWorkers,
        checkedOfflineWorkers,
        checkedOpenBrowserWorkers,
        offlineWorkerKeys,
        offlineRememberedKeys,
        mentionedWorkers,
        mentionedOnlineWorkers,
        scheduledTasks: grpTasks,
        activeScheduledCount,
        sentLogs,
        stats: { total, online, working, approval, onlineIdle, offline },
        taskCounts,
      };
    };

    const customInfos = customGroups.map((g, idx) => buildGroupInfo(g.id, g.name, false, idx));
    const ungroupedInfo = buildGroupInfo(UNGROUPED_ID, '未分组', true, 0);
    const list = customInfos.length > 0 ? [...customInfos, ungroupedInfo] : [ungroupedInfo];
    const allInfo = buildGroupInfo(ALL_GROUPS_ID, '全部', true, 0, true);
    const archiveInfo = buildGroupInfo(ARCHIVED_GROUP_ID, '🗄️ 归档/离职库', true, 0, true, true);
    return { displayGroups: list, allGroupInfo: allInfo, archiveGroupInfo: archiveInfo };
  }, [
    activeWorkers,
    archivedWorkers,
    archiveKindFilter,
    customGroups,
    groupUiMap,
    allScheduledTasks,
    poolState?.groupSentLogs,
    showClosedCards,
    taskBucketFilter,
    selectedTaskRun,
    parsedBulkFilterTargets,
    activeTempGroupKeySet,
  ]);

  const activeGroupId = useMemo(() => {
    const raw = settings.activeGroupId || UNGROUPED_ID;
    if (raw === ALL_GROUPS_ID) return ALL_GROUPS_ID;
    if (raw === ARCHIVED_GROUP_ID) return ARCHIVED_GROUP_ID;
    if (displayGroups.some((g) => g.id === raw)) return raw;
    return displayGroups[0]?.id || UNGROUPED_ID;
  }, [settings.activeGroupId, displayGroups]);

  const activeGroupInfo = useMemo(
    () =>
      activeGroupId === ALL_GROUPS_ID
        ? allGroupInfo
        : activeGroupId === ARCHIVED_GROUP_ID
          ? archiveGroupInfo
          : displayGroups.find((g) => g.id === activeGroupId) || displayGroups[0],
    [displayGroups, allGroupInfo, archiveGroupInfo, activeGroupId],
  );

  // 多组同屏分栏模式下显示的分组列表：默认显示所有已建自定义分组 + 非空的「未分组」（或用户手动勾选显示空未分组）
  const splitVisibleGroups = useMemo(() => {
    if (customGroups.length === 0) return displayGroups;
    return displayGroups.filter(
      (g) => !g.isUngrouped || g.workers.length > 0 || g.scheduledTasks.length > 0 || showEmptyUngroupedInSplit,
    );
  }, [displayGroups, customGroups.length, showEmptyUngroupedInSplit]);

  const suggestNextGroupName = useCallback(
    (extraCount = 0): string => {
      const used = new Set(customGroups.map((g) => g.name.trim()));
      let idx = customGroups.length + 1 + extraCount;
      while (used.has(`第${idx}组`)) idx++;
      return `第${idx}组`;
    },
    [customGroups],
  );

  const openCreateGroupModal = useCallback(
    (preselectedKeys?: string[]) => {
      setGroupModalMode('create');
      setEditingGroupId(UNGROUPED_ID);
      setGroupModalName(suggestNextGroupName(0));
      setGroupModalMemberKeys(new Set(preselectedKeys || []));
      setGroupModalFilter('all');
      setGroupModalSearch('');
      lastClickedModalMemberIdxRef.current = null;
      setGroupModalOpen(true);
    },
    [suggestNextGroupName],
  );

  const openEditGroupModal = useCallback(
    (targetGroupId?: string) => {
      const isSpecialId = (id?: string) =>
        !id || id === UNGROUPED_ID || id === ALL_GROUPS_ID || id === ARCHIVED_GROUP_ID;
      const targetGid = !isSpecialId(targetGroupId)
        ? targetGroupId!
        : !isSpecialId(activeGroupId)
          ? activeGroupId
          : customGroups[0]?.id || '';
      if (!targetGid) {
        openCreateGroupModal();
        return;
      }
      const grp = customGroups.find((g) => g.id === targetGid);
      if (!grp) {
        openCreateGroupModal();
        return;
      }
      const currentMembers = activeWorkers
        .filter((w) => (w.groupId || UNGROUPED_ID) === grp.id)
        .map((w) => w.key);
      setGroupModalMode('edit');
      setEditingGroupId(grp.id);
      setGroupModalName(grp.name);
      setGroupModalMemberKeys(new Set(currentMembers));
      setGroupModalFilter('all');
      setGroupModalSearch('');
      lastClickedModalMemberIdxRef.current = null;
      setGroupModalOpen(true);
    },
    [activeGroupId, customGroups, activeWorkers, openCreateGroupModal],
  );

  const handleSaveGroupModal = async (keepOpenForNext = false) => {
    const cleanName = groupModalName.trim() || suggestNextGroupName(0);
    const memberKeysArr = Array.from(groupModalMemberKeys);
    setGroupModalSaving(true);
    try {
      if (groupModalMode === 'edit' && editingGroupId && editingGroupId !== UNGROUPED_ID) {
        const st = await IPC.send('musePoolSaveGroup', {
          id: editingGroupId,
          name: cleanName,
          memberKeys: memberKeysArr,
        });
        setPoolState(st);
        message.success(`已保存分组「${cleanName}」（当前组内共 ${memberKeysArr.length} 个账号）`);
        setGroupModalOpen(false);
      } else {
        const st = await IPC.send('musePoolSaveGroup', {
          name: cleanName,
          memberKeys: memberKeysArr,
          switchToGroup: !keepOpenForNext,
        });
        setPoolState(st);
        if (keepOpenForNext) {
          const used = new Set((st.groups || []).map((g) => g.name.trim()));
          let nextIdx = (st.groups || []).length + 1;
          while (used.has(`第${nextIdx}组`)) nextIdx++;
          setGroupModalName(`第${nextIdx}组`);
          setGroupModalMemberKeys(new Set());
          lastClickedModalMemberIdxRef.current = null;
          message.success(
            `✅ 已创建「${cleanName}」（移入 ${memberKeysArr.length} 个账号），可继续选择账号创建下一组！`,
          );
        } else {
          setGroupModalOpen(false);
          message.success(`✅ 已创建分组「${cleanName}」（组内共 ${memberKeysArr.length} 个账号）`);
        }
      }
    } finally {
      setGroupModalSaving(false);
    }
  };

  const handleConfirmInlineRenameGroup = async (groupId: string) => {
    const clean = renamingGroupName.trim();
    setRenamingGroupId(null);
    if (!clean) return;
    const grp = customGroups.find((g) => g.id === groupId);
    if (!grp || grp.name === clean) return;
    const st = await IPC.send('musePoolSaveGroup', { id: groupId, name: clean });
    setPoolState(st);
    message.success(`已重命名分组为「${clean}」`);
  };

  const handleDeleteGroup = async (grp: MuseAccountGroup) => {
    const st = await IPC.send('musePoolDeleteGroup', grp.id);
    setPoolState(st);
    delete groupDraftRef.current[grp.id];
    setGroupHasTextDraftMap((prev) => {
      if (!prev[grp.id]) return prev;
      const next = { ...prev };
      delete next[grp.id];
      return next;
    });
    setGroupUiMap((prev) => {
      const next = { ...prev };
      delete next[grp.id];
      return next;
    });
    message.success(`已删除分组「${grp.name}」，组内账号已自动移回「未分组」`);
  };

  const handleMoveWorkersToGroup = async (keys: string[], targetGroupId: string) => {
    if (!keys.length) return;
    setMovePopoverKey(null);
    const targetName = groupNameById.get(targetGroupId) || '未分组';
    const st = await IPC.send('musePoolAssignWorkersGroup', { keys, groupId: targetGroupId });
    setPoolState(st);
    message.success(
      keys.length === 1
        ? `已将该账号移入「${targetName}」（已自动从原组移出）`
        : `已将 ${keys.length} 个账号移入「${targetName}」（已自动从原组移出）`,
    );
  };

  const handleClearGroupSentLogs = async (groupId: string) => {
    const st = await IPC.send('musePoolClearGroupSentLogs', groupId);
    setPoolState(st);
    message.info('已清空本组发送记录');
  };

  const toggleSelectKeyInGroup = (groupId: string, key: string, checked: boolean) => {
    patchGroupUi(groupId, (cur) => {
      const next = new Set(cur.selectedKeys);
      if (checked) next.add(key);
      else next.delete(key);
      return { selectedKeys: next, hasInitializedSelection: true };
    });
  };

  const selectByConditionInGroup = (
    gInfo: DisplayGroupInfo,
    predicate: (w: MuseWorkerCard) => boolean,
  ) => {
    const keys = gInfo.filteredWorkers.filter(predicate).map((w) => w.key);
    patchGroupUi(gInfo.id, {
      selectedKeys: new Set(keys),
      hasInitializedSelection: true,
    });
  };

  const handleOpenSingleWorker = async (w: MuseWorkerCard) => {
    const label = w.employeeName || w.email;
    const hide = message.loading(`正在打开 ${label} 的浏览器并进入 muse.ai...`, 0);
    try {
      const res = await IPC.send('musePoolOpenWorkers', [w.key]);
      hide();
      if (res.opened > 0) {
        message.success(`已启动 ${label} 并打开 muse.ai，页面加载后将自动上线`);
      } else {
        message.warning('未能自动拉起该账号浏览器，请检查账号状态');
      }
    } catch {
      hide();
    }
  };

  const handleReloadSingleWorker = async (w: MuseWorkerCard) => {
    const label = w.employeeName || w.email;
    const hide = message.loading(`正在刷新 ${label} 的 muse.ai 页面…`, 0);
    try {
      const res = await IPC.send('musePoolReloadWorkers', [w.key]);
      hide();
      if (res.reloaded > 0) {
        message.success(`已刷新 ${label} 的浏览器页面`);
      } else {
        message.warning(`${label} 当前未检测到可刷新的打开浏览器`);
      }
    } catch {
      hide();
      message.error(`刷新 ${label} 页面失败`);
    }
  };

  const handleCancelGroupBatchJob = async (groupId: string) => {
    try {
      await IPC.send('musePoolCancelBatchJob', groupId);
      message.info('已停止后续未执行的批次（已打开的浏览器保持不变）');
    } catch {}
  };

  const handleBatchReloadSelectedInGroup = async (gInfo: DisplayGroupInfo) => {
    if (batchJobByGroup[gInfo.id]) {
      message.info(`「${gInfo.name}」当前正在执行分批任务，请先等待完成或点击「停止后续」`);
      return;
    }
    const targetKeys = gInfo.checkedOpenBrowserWorkers.map((w) => w.key);
    if (!targetKeys.length) {
      message.warning(`请先在「${gInfo.name}」勾选至少 1 个已打开浏览器的账号`);
      return;
    }
    try {
      const res = await IPC.send('musePoolReloadWorkers', {
        keys: targetKeys,
        groupId: gInfo.id,
      });
      if (res.stopped) {
        message.info(`已停止后续刷新（本次已刷新 ${res.reloaded}/${targetKeys.length} 个页面）`);
      } else {
        message.success(`已完成分批刷新：共刷新 ${res.reloaded} 个浏览器页面并切回 muse.ai 标签页`);
      }
    } catch {
      message.error('批量刷新网页失败');
    }
  };

  const handleCloseSingleWorker = async (w: MuseWorkerCard) => {
    const label = w.employeeName || w.email;
    const hide = message.loading(`正在关闭 ${label} 的浏览器…`, 0);
    try {
      const res = await IPC.send('musePoolCloseWorkers', [w.key]);
      hide();
      if (expandedWorkerKey === w.key) {
        setExpandedWorkerKey(null);
      }
      if (res.closed > 0) {
        message.success(`已关闭 ${label} 的浏览器窗口`);
      } else {
        message.info(`${label} 的浏览器已处于关闭状态`);
      }
    } catch {
      hide();
      message.error(`关闭 ${label} 浏览器失败`);
    }
  };

  const handleBatchCloseSelectedInGroup = async (gInfo: DisplayGroupInfo) => {
    if (batchJobByGroup[gInfo.id]) {
      message.info(`「${gInfo.name}」当前正在执行分批任务，请稍候`);
      return;
    }
    const targetKeys = gInfo.checkedOpenBrowserWorkers.map((w) => w.key);
    if (!targetKeys.length) {
      message.warning(`请先在「${gInfo.name}」勾选至少 1 个已打开浏览器的账号`);
      return;
    }
    try {
      const res = await IPC.send('musePoolCloseWorkers', {
        keys: targetKeys,
        groupId: gInfo.id,
      });
      if (expandedWorkerKey && targetKeys.includes(expandedWorkerKey)) {
        setExpandedWorkerKey(null);
      }
      if (res.stopped) {
        message.info(`已停止后续关闭（已关闭 ${res.closed} 个浏览器）`);
      } else {
        message.success(`已批量关闭 ${res.closed} 个账号浏览器`);
      }
    } catch {
      message.error('批量关闭浏览器时出错');
    }
  };

  const groupNameByIdMap = useMemo(() => {
    const map = new Map<string, string>();
    map.set(UNGROUPED_ID, '未分组');
    for (const g of customGroups) {
      map.set(g.id, g.name);
    }
    return map;
  }, [customGroups]);

  const resolveTargetGroupInfo = useCallback(
    (targetWorkers: MuseWorkerCard[], fallback?: DisplayGroupInfo): DisplayGroupInfo => {
      if (targetWorkers.some((w) => Boolean(w.archiveKind))) return archiveGroupInfo;
      const gids = new Set(targetWorkers.map((w) => w.groupId || UNGROUPED_ID));
      if (gids.size === 1) {
        const gid = Array.from(gids)[0];
        const hit = displayGroups.find((g) => g.id === gid);
        if (hit) return hit;
      }
      return fallback || allGroupInfo;
    },
    [archiveGroupInfo, displayGroups, allGroupInfo],
  );

  const openRememberedManageModal = useCallback(async () => {
    setRememberedModalOpen(true);
    setRememberedModalLoading(true);
    setRememberedCheckedKeys(new Set());
    lastClickedRememberedIdxRef.current = null;
    try {
      const list = await IPC.send('musePoolListRememberedWorkers');
      setRememberedModalWorkers(Array.isArray(list) ? list : []);
    } catch {
      message.error('加载已记住员工列表失败，请重试');
    } finally {
      setRememberedModalLoading(false);
    }
  }, []);

  const rememberedModalCounts = useMemo(() => {
    const active = rememberedModalWorkers.filter((w) => !w.archiveKind);
    return {
      all: active.length,
      ungrouped: active.filter((w) => (w.groupId || UNGROUPED_ID) === UNGROUPED_ID).length,
      unassigned: active.filter((w) => !w.employeeName).length,
      offline: active.filter((w) => !w.online).length,
      anomaly: active.filter((w) => (w.tags || []).some((t) => t.includes('异常'))).length,
      archived: rememberedModalWorkers.filter((w) => Boolean(w.archiveKind)).length,
      checked: rememberedCheckedKeys.size,
    };
  }, [rememberedModalWorkers, rememberedCheckedKeys]);

  const rememberedModalFiltered = useMemo(() => {
    const base = rememberedModalWorkers.filter((w) => {
      if (rememberedFilter === 'archived') return Boolean(w.archiveKind);
      if (w.archiveKind) return false;
      if (rememberedFilter === 'ungrouped') return (w.groupId || UNGROUPED_ID) === UNGROUPED_ID;
      if (rememberedFilter === 'unassigned') return !w.employeeName;
      if (rememberedFilter === 'offline') return !w.online;
      if (rememberedFilter === 'anomaly') return (w.tags || []).some((t) => t.includes('异常'));
      if (rememberedFilter === 'checked') return rememberedCheckedKeys.has(w.key);
      return true;
    });

    const rawSearch = rememberedSearch.trim();
    if (!rawSearch) return base;
    const rawTokens = rawSearch
      .split(/[\s,，;；、\t\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const hasMultiStructuredTargets =
      rawTokens.length >= 2 && rawTokens.some((t) => t.includes('@') || /\d/.test(t));
    if (hasMultiStructuredTargets) {
      const parsed = parseBatchTargetsText(rawSearch);
      return base.filter((w) => workerMatchesParsedTargets(w, parsed));
    }
    return base.filter((w) => {
      const gName = groupNameByIdMap.get(w.groupId || UNGROUPED_ID) || '';
      const archLabel = w.archiveKind ? ARCHIVE_KIND_META[w.archiveKind].label : '';
      const hay = `${w.employeeName} ${w.manualEmployeeName} ${w.email} ${w.noteText} ${(w.softwareGroups || []).join(' ')} ${(w.tags || []).join(' ')} ${gName} ${archLabel}`.toLowerCase();
      return rawTokens.every((tok) => {
        const lower = tok.toLowerCase();
        if (hay.includes(lower)) return true;
        if (/^\d+$/.test(lower) && w.employeeName) {
          const empLower = w.employeeName.trim().toLowerCase();
          return (
            empLower === `员工${lower.padStart(3, '0')}` ||
            empLower === `员工${Number(lower)}`
          );
        }
        return false;
      });
    });
  }, [
    rememberedModalWorkers,
    rememberedFilter,
    rememberedSearch,
    rememberedCheckedKeys,
    groupNameByIdMap,
  ]);

  const handleToggleRememberedRow = useCallback(
    (idx: number, key: string, shiftKey = false) => {
      const list = rememberedModalFiltered;
      setRememberedCheckedKeys((prev) => {
        const next = new Set(prev);
        const anchor = lastClickedRememberedIdxRef.current;
        if (shiftKey && anchor !== null && anchor >= 0 && anchor < list.length) {
          const start = Math.min(anchor, idx);
          const end = Math.max(anchor, idx);
          const targetChecked = !prev.has(key);
          for (let i = start; i <= end; i++) {
            const k = list[i]?.key;
            if (!k) continue;
            if (targetChecked) next.add(k);
            else next.delete(k);
          }
        } else if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
      lastClickedRememberedIdxRef.current = idx;
    },
    [rememberedModalFiltered],
  );

  const executeForgetMembers = useCallback(
    async (keys: string[], releaseEmpId: boolean) => {
      const cleanKeys = Array.from(new Set(keys.filter(Boolean)));
      if (!cleanKeys.length) return;
      const keySet = new Set(cleanKeys);
      const st = await IPC.send('musePoolRemoveMembers', {
        keys: cleanKeys,
        mode: 'forget_member',
        releaseEmployeeId: releaseEmpId,
      });
      setPoolState(st);
      setGroupUiMap((prev) => {
        const next: Record<string, GroupUiState> = {};
        for (const [gid, ui] of Object.entries(prev)) {
          const s = new Set(ui.selectedKeys);
          const m = new Set(ui.mentionTargetKeys);
          for (const k of cleanKeys) {
            s.delete(k);
            m.delete(k);
          }
          next[gid] = { ...ui, selectedKeys: s, mentionTargetKeys: m };
        }
        return next;
      });
      setRememberedModalWorkers((prev) => prev.filter((w) => !keySet.has(w.key)));
      setRememberedCheckedKeys((prev) => {
        const next = new Set(prev);
        for (const k of cleanKeys) next.delete(k);
        return next;
      });
      if (expandedWorkerKey && keySet.has(expandedWorkerKey)) setExpandedWorkerKey(null);
      if (locatedKey && keySet.has(locatedKey)) setLocatedKey(null);
      const empTip = releaseEmpId ? '已释放原工号供新号重用' : '原工号已保留封存不重用';
      message.success(`已忘记 ${cleanKeys.length} 名员工（${empTip}，软件原账号保留）`);
    },
    [expandedWorkerKey, locatedKey],
  );

  const handleBatchForgetFromRememberedModal = useCallback(
    async (targetKeys: string[]) => {
      if (!targetKeys.length) return;
      setRememberedModalSubmitting(true);
      try {
        await executeForgetMembers(targetKeys, forgetReleaseEmpId);
      } catch {
        message.error('忘记员工时出错，请重试');
      } finally {
        setRememberedModalSubmitting(false);
      }
    },
    [executeForgetMembers, forgetReleaseEmpId],
  );

  const handleForgetWorker = (w: MuseWorkerCard) => {
    openDeleteMembersModal([w], resolveTargetGroupInfo([w], activeGroupInfo));
  };

  const openDeleteMembersModal = (targetWorkers: MuseWorkerCard[], gInfo: DisplayGroupInfo) => {
    if (!targetWorkers.length) {
      message.info('请先勾选要忘记/删除的成员，或直接点击成员卡片的🗑️按钮');
      return;
    }
    setDeleteMembersTarget({
      groupId: gInfo.id,
      groupName: gInfo.name,
      isCustomGroup: !gInfo.isUngrouped && !gInfo.isVirtualAll && !gInfo.isArchive,
      workers: targetWorkers,
    });
  };

  const handleConfirmDeleteMembers = async (mode: 'group_only' | 'forget_member') => {
    if (!deleteMembersTarget || !deleteMembersTarget.workers.length) return;
    const keys = deleteMembersTarget.workers.map((w) => w.key);
    const count = keys.length;
    const grpName = deleteMembersTarget.groupName;
    setDeleteMembersLoading(true);
    try {
      if (mode === 'group_only') {
        const st = await IPC.send('musePoolRemoveMembers', { keys, mode });
        setPoolState(st);
        setGroupUiMap((prev) => {
          const next: Record<string, GroupUiState> = {};
          for (const [gid, ui] of Object.entries(prev)) {
            const s = new Set(ui.selectedKeys);
            const m = new Set(ui.mentionTargetKeys);
            for (const k of keys) {
              s.delete(k);
              m.delete(k);
            }
            next[gid] = { ...ui, selectedKeys: s, mentionTargetKeys: m };
          }
          return next;
        });
        setDeleteMembersTarget(null);
        message.success(`已将 ${count} 个成员移出「${grpName}」（已移回「未分组」）`);
      } else {
        await executeForgetMembers(keys, forgetReleaseEmpId);
        setDeleteMembersTarget(null);
      }
    } catch {
      message.error('操作失败，请重试');
    } finally {
      setDeleteMembersLoading(false);
    }
  };

  const [patrolConnecting, setPatrolConnecting] = useState(false);
  const [checkingQuota, setCheckingQuota] = useState(false);
  const runCheckQuota = async (keys: string[]) => {
    const uniq = Array.from(new Set((keys || []).filter(Boolean))).slice(0, 30);
    if (!uniq.length) {
      message.info('当前没有在线的账号可查额度');
      return;
    }
    setCheckingQuota(true);
    const hide = message.loading(`正在依次查询 ${uniq.length} 个在线账号的额度（间隔防限流）…`, 0);
    try {
      const res = await IPC.send('musePoolCheckQuota', { keys: uniq });
      hide();
      if (res?.rateLimited) message.warning(res.message || '遇到限流已提前停止', 6);
      else message.success(res?.message || '查额度完成', 5);
    } catch (err: any) {
      hide();
      message.error(`查额度失败：${err?.message || String(err)}`);
    } finally {
      setCheckingQuota(false);
    }
  };
  const runPatrolConnect = async (keys: string[], silentIfNothing = false, hideNoTab = false) => {
    const uniq = Array.from(new Set((keys || []).filter(Boolean)));
    if (!uniq.length) {
      if (!silentIfNothing) message.info('没有要巡的账号');
      return;
    }
    setPatrolConnecting(true);
    const hide = message.loading(`正在巡一遍 ${uniq.length} 个账号的标签页，让它们连上群控…`, 0);
    try {
      const res = await IPC.send('musePoolPatrolConnect', { keys: uniq });
      hide();
      const bad = [...(res?.stillOffline || []), ...(hideNoTab ? [] : res?.noTab || [])];
      if (bad.length || (res?.noComposer?.length || 0) > 0) {
        Modal.info({
          title: '巡一遍结果',
          width: 560,
          content: (
            <div style={{ fontSize: 12.5, lineHeight: 1.8 }}>
              <div>{res?.message}</div>
              {(res?.stillOffline?.length || 0) > 0 && (
                <div style={{ color: '#dc2626' }}>仍没连上：{res.stillOffline.join('、')}</div>
              )}
              {(res?.noComposer?.length || 0) > 0 && (
                <div style={{ color: '#b45309' }}>已连但没输入框（可能在登录页）：{res.noComposer.join('、')}</div>
              )}
              {!hideNoTab && (res?.noTab?.length || 0) > 0 && (
                <div style={{ color: '#64748b' }}>没找到打开的标签页：{res.noTab.join('、')}</div>
              )}
            </div>
          ),
        });
      } else {
        message.success(res?.message || '巡一遍完成', 5);
      }
    } catch (err: any) {
      hide();
      message.error(`巡一遍失败：${err?.message || String(err)}`);
    } finally {
      setPatrolConnecting(false);
    }
  };

  const handleBatchOpenOfflineInGroup = async (gInfo: DisplayGroupInfo) => {
    if (batchJobByGroup[gInfo.id]) {
      message.info(`「${gInfo.name}」当前正在执行分批任务，请先等待完成或点击「停止后续」`);
      return;
    }
    const ui = groupUiMap[gInfo.id] || createDefaultGroupUiState();
    const checkedOfflineKeys = gInfo.filteredWorkers
      .filter((w) => ui.selectedKeys.has(w.key) && !w.online)
      .map((w) => w.key);
    const targetKeys =
      gInfo.checkedWorkers.length > 0
        ? checkedOfflineKeys
        : gInfo.offlineRememberedKeys.length > 0
          ? gInfo.offlineRememberedKeys
          : gInfo.offlineWorkerKeys;

    if (!targetKeys.length) {
      message.info(`「${gInfo.name}」当前没有需要打开的未上线员工`);
      return;
    }

    try {
      const res = await IPC.send('musePoolOpenWorkers', {
        keys: targetKeys,
        groupId: gInfo.id,
      });
      if (res.stopped) {
        message.info(`已停止后续打开（本次已拉起 ${res.opened}/${targetKeys.length} 个浏览器，已开窗口保留）`);
      } else {
        message.success(`分批打开完成：共拉起 ${res.opened} 个浏览器进入 muse.ai，接着自动巡一遍让它们连上群控`);
      }
      // 打开后自动巡一遍：逐个切到还在转圈/没连上的标签页，省去人工一个个点
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await runPatrolConnect(targetKeys, true);
    } catch {
      message.error('分批打开浏览器时出错');
    }
  };

  const handleClickMentionWorkerInGroup = useCallback(
    (groupId: string, w: MuseWorkerCard, e?: React.MouseEvent) => {
      patchGroupUi(groupId, (cur) => {
        const isMulti = cur.mentionMultiMode || Boolean(e?.metaKey || e?.ctrlKey || e?.shiftKey);
        if (isMulti) {
          const next = new Set(cur.mentionTargetKeys);
          if (next.has(w.key)) next.delete(w.key);
          else next.add(w.key);
          return { mentionTargetKeys: next };
        }
        if (cur.mentionTargetKeys.size === 1 && cur.mentionTargetKeys.has(w.key)) {
          return { mentionTargetKeys: new Set() };
        }
        return { mentionTargetKeys: new Set([w.key]) };
      });
    },
    [patchGroupUi],
  );

  // target 支持 `group:<groupId>`（各分组独立的群发框图片）以及 `<workerKey>`（单个员工卡片独立输入框图片）
  const appendImagesToTarget = useCallback(
    (target: string, added: UiImageAttachment[]) => {
      if (!added.length) return;
      if (target.startsWith('group:')) {
        const gid = target.slice(6) || UNGROUPED_ID;
        patchGroupUi(gid, (cur) => ({ images: [...cur.images, ...added] }));
      } else {
        setCardImagesMap((prev) => ({
          ...prev,
          [target]: [...(prev[target] || []), ...added],
        }));
      }
    },
    [patchGroupUi],
  );

  const removeImageFromTarget = useCallback(
    (target: string, id: string) => {
      if (target.startsWith('group:')) {
        const gid = target.slice(6) || UNGROUPED_ID;
        patchGroupUi(gid, (cur) => ({ images: cur.images.filter((item) => item.id !== id) }));
      } else {
        setCardImagesMap((prev) => ({
          ...prev,
          [target]: (prev[target] || []).filter((item) => item.id !== id),
        }));
      }
    },
    [patchGroupUi],
  );

  const clearImagesForTarget = useCallback(
    (target: string) => {
      if (target.startsWith('group:')) {
        const gid = target.slice(6) || UNGROUPED_ID;
        patchGroupUi(gid, { images: [] });
      } else {
        setCardImagesMap((prev) => ({
          ...prev,
          [target]: [],
        }));
      }
    },
    [patchGroupUi],
  );

  const convertDomFilesToUiImages = useCallback(async (files: File[]): Promise<UiImageAttachment[]> => {
    const out: UiImageAttachment[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f) continue;
      const isImg = f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || '');
      if (!isImg) continue;
      try {
        const dataUrl = await readFileAsDataUrl(f);
        const nativePath = (f as unknown as { path?: string }).path || undefined;
        out.push({
          id: `img_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
          path: nativePath,
          dataUrl,
          previewUrl: dataUrl,
          name: f.name || `paste_${Date.now()}.png`,
          mimeType: f.type || 'image/png',
        });
      } catch {}
    }
    return out;
  }, []);

  const handlePickImages = useCallback(
    async (target: string) => {
      try {
        const picked = await IPC.send('musePoolPickImages');
        if (!Array.isArray(picked) || picked.length === 0) return;
        const added: UiImageAttachment[] = picked.map((p, idx) => ({
          id: `pick_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`,
          path: p.path,
          dataUrl: p.previewDataUrl,
          previewUrl: p.previewDataUrl,
          name: p.name,
          mimeType: p.mimeType,
        }));
        appendImagesToTarget(target, added);
      } catch {
        message.error('选择图片失败');
      }
    },
    [appendImagesToTarget],
  );

  const handlePasteImages = useCallback(
    async (e: React.ClipboardEvent, target: string) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === 'file' && it.type.startsWith('image/')) {
          const file = it.getAsFile();
          if (file) imgFiles.push(file);
        }
      }
      if (imgFiles.length === 0) return;
      e.preventDefault();
      const added = await convertDomFilesToUiImages(imgFiles);
      if (added.length > 0) {
        appendImagesToTarget(target, added);
        message.success(`🖼️ 已粘贴添加 ${added.length} 张图片`);
      }
    },
    [convertDomFilesToUiImages, appendImagesToTarget],
  );

  const handleDropImages = useCallback(
    async (e: React.DragEvent, target: string) => {
      const fileList = e.dataTransfer?.files;
      if (!fileList || fileList.length === 0) return;
      const files = Array.from(fileList).filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || ''),
      );
      if (files.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const added = await convertDomFilesToUiImages(files);
      if (added.length > 0) {
        appendImagesToTarget(target, added);
        message.success(`🖼️ 已拖入添加 ${added.length} 张图片`);
      }
    },
    [convertDomFilesToUiImages, appendImagesToTarget],
  );

  const handleRespondApproval = useCallback(
    async (keys: string[], decision: 'allow' | 'reject') => {
      if (!keys.length) return;
      const isBatch = keys.length > 1;
      if (isBatch) {
        setBatchApproving(true);
      } else {
        setApprovingMap((prev) => ({ ...prev, [keys[0]]: true }));
      }
      try {
        const res = await IPC.send('musePoolRespondApproval', { keys, decision });
        const actionWord = decision === 'allow' ? '允许' : '拒绝';
        if (res.okCount === keys.length) {
          const names = res.results.map((r) => r.employeeName).join('、');
          message.success(`✅ 已远程帮 ${names} 点击「${actionWord}」`);
        } else if (res.okCount > 0) {
          message.warning(`已处理 ${res.okCount}/${keys.length} 个窗口的「${actionWord}」操作`);
        } else {
          message.warning(res.results[0]?.error || `未能点击「${actionWord}」，可点击「切窗口」查看`);
        }
      } catch {
        message.error('远程点击操作失败');
      } finally {
        if (isBatch) {
          setBatchApproving(false);
        } else {
          setApprovingMap((prev) => ({ ...prev, [keys[0]]: false }));
        }
      }
    },
    [],
  );

  // 按分组独立发送（只对当前对话框所属分组内的已勾选或 @指定员工生效，绝不跨组串发）
  const handleGroupSend = async (gInfo: DisplayGroupInfo, rawTextOverride?: string): Promise<boolean> => {
    const ui = groupUiMap[gInfo.id] || createDefaultGroupUiState();
    const raw = (rawTextOverride !== undefined ? rawTextOverride : groupDraftRef.current[gInfo.id] || '').trim();
    const attachPayload: MuseImageAttachment[] | undefined =
      ui.images.length > 0
        ? ui.images.map(({ path, dataUrl, name, mimeType }) => ({ path, dataUrl, name, mimeType }))
        : undefined;

    if (!raw && !attachPayload) {
      message.warning(`请在「${gInfo.name}」对话框输入要发送的消息内容，或粘贴 / 选择图片`);
      return false;
    }

    const isMentionActive = gInfo.mentionedWorkers.length > 0;
    const targetList = isMentionActive ? gInfo.mentionedOnlineWorkers : gInfo.checkedOnlineWorkers;

    if (!targetList.length) {
      if (isMentionActive && gInfo.mentionedWorkers.length > 0) {
        const offlineNames = gInfo.mentionedWorkers.map((w) => w.employeeName || w.email).join('、');
        message.warning(`「${gInfo.name}」当前 @ 指定的员工（${offlineNames}）尚未在线，请先打开其浏览器上线`);
      } else {
        message.warning(`请在「${gInfo.name}」至少勾选或 @ 选择 1 个已连接 muse.ai 的在线员工窗口`);
      }
      return false;
    }

    let items: Array<{ key: string; text: string; images?: MuseImageAttachment[] }> = [];
    if (ui.sendMode === 'broadcast' || isMentionActive) {
      items = targetList.map((w) => ({ key: w.key, text: raw, images: attachPayload }));
    } else {
      const lines = raw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!lines.length && !attachPayload) {
        message.warning('请输入至少一行任务内容，或添加图片');
        return false;
      }
      if (!lines.length && attachPayload) {
        items = targetList.map((w) => ({ key: w.key, text: '', images: attachPayload }));
      } else {
        items = targetList.flatMap((w, idx) =>
          lines[idx] ? [{ key: w.key, text: lines[idx], ...(attachPayload ? { images: attachPayload } : {}) }] : [],
        );
      }
    }

    patchGroupUi(gInfo.id, { sending: true });
    try {
      const res = await IPC.send('musePoolSendMessages', {
        items,
        options: {
          staggerEnabled: settings.staggerEnabled,
          staggerMs: settings.staggerMs,
          groupId: gInfo.id,
          logText: raw,
          imageCount: attachPayload?.length || 0,
        },
      });
      const okCnt = res.filter((r) => r.ok).length;
      const failCnt = res.length - okCnt;
      if (failCnt === 0) {
        const imgTag = attachPayload ? `（含 ${attachPayload.length} 张图）` : '';
        if (isMentionActive) {
          const targetNames = targetList
            .map((w) => w.employeeName || w.email.split('@')[0])
            .join('、');
          message.success(`🎯 【${gInfo.name}】已单独发送给 @${targetNames}${imgTag}`);
        } else {
          message.success(`✅ 【${gInfo.name}】成功发送到本组 ${okCnt} 个员工窗口${imgTag}`);
        }
        updateGroupDraftRef(gInfo.id, '');
        if (ui.images.length > 0) {
          patchGroupUi(gInfo.id, { images: [] });
        }
        return true;
      } else {
        const firstErr = res.find((r) => !r.ok)?.error || '';
        message.warning(
          `【${gInfo.name}】发送完成：成功 ${okCnt} 个，失败 ${failCnt} 个${firstErr ? `（${firstErr}）` : ''}`,
        );
        return false;
      }
    } catch (err: any) {
      message.error(`【${gInfo.name}】发送失败：${err?.message || err || '未知错误'}`);
      return false;
    } finally {
      patchGroupUi(gInfo.id, { sending: false });
    }
  };

  // 卡片内置单独对话输入框发送（支持文字 + 图片 / 纯图片）
  const handleCardSend = async (w: MuseWorkerCard, rawTextOverride?: string): Promise<boolean> => {
    const clean = (rawTextOverride !== undefined ? rawTextOverride : cardDraftRef.current[w.key] || '').trim();
    const cardImgs = cardImagesMap[w.key] || EMPTY_IMAGES;
    const attachPayload: MuseImageAttachment[] | undefined =
      cardImgs.length > 0
        ? cardImgs.map(({ path, dataUrl, name, mimeType }) => ({ path, dataUrl, name, mimeType }))
        : undefined;

    if (!clean && !attachPayload) {
      message.warning('请输入要发送的消息或添加图片');
      return false;
    }
    if (cardSendingMap[w.key]) return false;

    setCardSendingMap((prev) => ({ ...prev, [w.key]: true }));
    try {
      const res = await IPC.send('musePoolSendMessages', {
        items: [{ key: w.key, text: clean, images: attachPayload }],
        options: { staggerEnabled: false, staggerMs: 0 },
      });
      if (res[0]?.ok) {
        cardDraftRef.current[w.key] = '';
        if (cardImgs.length > 0) {
          setCardImagesMap((prev) => ({ ...prev, [w.key]: [] }));
        }
        return true;
      } else {
        message.error(res[0]?.error || '发送失败');
        return false;
      }
    } finally {
      setCardSendingMap((prev) => ({ ...prev, [w.key]: false }));
    }
  };

  const handleCopyLastReply = async (w: MuseWorkerCard) => {
    const lastAssistant = [...w.messages].reverse().find((m) => m.role === 'assistant');
    if (!lastAssistant?.text) {
      message.info('该窗口暂无可复制的 Muse 回复');
      return;
    }
    await IPC.send('writeToClipboard', lastAssistant.text);
    message.success(`已复制 ${w.employeeName || w.email} 的最新回复`);
  };

  const handleFocusWindow = async (w: MuseWorkerCard) => {
    const res = await IPC.send('musePoolFocusWindow', w.key);
    if (!res.ok) {
      message.warning(res.error || '无法切换到该浏览器窗口');
    }
  };

  const handleStopWorker = async (w: MuseWorkerCard) => {
    const res = await IPC.send('musePoolStopTasks', [w.key]);
    if (res.stopped > 0) {
      message.success(`已停止 ${w.employeeName || w.email} 当前任务`);
    } else {
      message.info('当前窗口没有正在执行的任务按钮');
    }
  };

  const openTemplateManager = () => {
    const existing = [...(poolState?.quickTemplates || [])];
    setTemplateItems(existing);
    setTemplateDraft(existing.join('\n'));
    setTemplateSearch('');
    setTemplateBulkMode(false);
    setTemplateModalOpen(true);
  };

  const saveTemplateManager = async () => {
    const list = templateBulkMode
      ? templateDraft
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      : templateItems.map((s) => s.trim()).filter(Boolean);
    const st = await IPC.send('musePoolSaveQuickTemplates', list);
    setPoolState(st);
    setTemplateModalOpen(false);
    message.success(`已保存 ${list.length} 条常用快捷话术`);
  };

  const toggleTemplateBulkMode = () => {
    if (!templateBulkMode) {
      setTemplateDraft(templateItems.map((s) => s.trim()).filter(Boolean).join('\n'));
      setTemplateBulkMode(true);
    } else {
      const parsed = templateDraft
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      setTemplateItems(parsed);
      setTemplateBulkMode(false);
    }
  };

  const openCreateScheduleModal = (gInfo: DisplayGroupInfo) => {
    setScheduleModalGroupId(gInfo.id);
    setEditingScheduleId(undefined);
    setScheduleText((groupDraftRef.current[gInfo.id] || '').trim());
    setScheduleIntervalMin(30);
    setScheduleRepeatMode('loop');
    setScheduleDailyTime('09:00');
    setScheduleAutoOpenOffline(false);
    setScheduleRefreshMode('none');
    setScheduleReadyTimeoutSec(45);
    setScheduleCloseMode('none');
    setScheduleCloseDelayMin(5);
    setScheduleClosePolicy('force');
    setScheduleCloseWaitMaxMin(5);
    if (gInfo.mentionedWorkers.length > 0) {
      setScheduleTargetMode('custom');
      setScheduleTargetKeys(new Set(gInfo.mentionedWorkers.map((w) => w.key)));
    } else if (gInfo.checkedWorkers.length > 0) {
      setScheduleTargetKeys(new Set(gInfo.checkedWorkers.map((w) => w.key)));
      setScheduleTargetMode('all');
    } else {
      setScheduleTargetKeys(new Set(gInfo.workers.map((w) => w.key)));
      setScheduleTargetMode('all');
    }
    setScheduleRunImmediately(false);
    setScheduleModalOpen(true);
  };

  const openEditScheduleTask = (task: MuseScheduledTask) => {
    setScheduleModalGroupId(task.groupId || UNGROUPED_ID);
    setEditingScheduleId(task.id);
    setScheduleText(task.text || '');
    setScheduleIntervalMin(Math.max(1, Number(task.intervalMinutes) || 15));
    setScheduleRepeatMode(
      task.repeatMode === 'daily'
        ? 'daily'
        : task.repeatMode === 'once'
          ? 'once'
          : 'loop',
    );
    setScheduleDailyTime(task.dailyTime || '09:00');
    setScheduleAutoOpenOffline(Boolean(task.autoOpenOffline));
    setScheduleRefreshMode(
      task.refreshMode === 'all' || task.refreshMode === 'abnormal'
        ? task.refreshMode
        : 'none',
    );
    setScheduleReadyTimeoutSec(Math.max(10, Number(task.readyTimeoutSec) || 45));
    setScheduleCloseMode(
      task.closeMode === 'only_close' ||
        task.closeMode === 'after_reply' ||
        task.closeMode === 'after_delay'
        ? task.closeMode
        : 'none',
    );
    setScheduleCloseDelayMin(Math.max(1, Number(task.closeDelayMinutes) || 5));
    setScheduleClosePolicy(task.closePolicy === 'wait_working' ? 'wait_working' : 'force');
    setScheduleCloseWaitMaxMin(Math.max(1, Number(task.closeWaitMaxMinutes) || 5));
    setScheduleTargetMode(task.targetMode === 'custom' ? 'custom' : 'all');
    setScheduleTargetKeys(new Set(task.targetKeys || []));
    setScheduleRunImmediately(false);
    setScheduleModalOpen(true);
  };

  const scheduleModalGroupInfo = useMemo(
    () => displayGroups.find((g) => g.id === scheduleModalGroupId) || activeGroupInfo,
    [displayGroups, scheduleModalGroupId, activeGroupInfo],
  );

  const handleSaveScheduleTask = async (keepOpenForNext = false) => {
    const effectiveCloseMode: MuseScheduleCloseMode = scheduleCloseMode;
    const effectiveAutoOpen =
      effectiveCloseMode === 'only_close' ? false : scheduleAutoOpenOffline;
    const effectiveRefresh: MuseScheduleRefreshMode =
      effectiveCloseMode === 'only_close' ? 'none' : scheduleRefreshMode;
    const clean = effectiveCloseMode === 'only_close' ? '' : scheduleText.trim();

    const hasBrowserAction =
      effectiveAutoOpen ||
      effectiveRefresh !== 'none' ||
      effectiveCloseMode !== 'none';

    if (!clean && !hasBrowserAction) {
      message.warning('请输入要定时发送的信息内容，或开启「自动打开账号 / 刷新网页 / 定时关闭浏览器」动作');
      return;
    }

    const dailyTrim = scheduleDailyTime.trim();
    if (scheduleRepeatMode === 'daily' && !/^([01]?\d|2[0-3]):([0-5]\d)$/.test(dailyTrim)) {
      message.warning('请输入有效的每日固定执行时间（24小时制 HH:mm，例如 09:00 或 23:30）');
      return;
    }

    const mins = Math.max(1, Math.round(Number(scheduleIntervalMin) || 1));
    const grpWorkers = scheduleModalGroupInfo?.workers || [];
    const grpKeySet = new Set(grpWorkers.map((w) => w.key));
    const validTargetKeysArr = Array.from(scheduleTargetKeys).filter((k) => grpKeySet.has(k));

    if (scheduleTargetMode === 'custom' && validTargetKeysArr.length === 0) {
      message.warning('请至少点选 1 个本组内要执行定时任务的员工标签');
      return;
    }

    const targetLabelsArr = validTargetKeysArr
      .map((k) => {
        const w = grpWorkers.find((item) => item.key === k);
        return w?.employeeName || w?.email || '';
      })
      .filter(Boolean);

    const wasEditing = Boolean(editingScheduleId);
    const gName = scheduleModalGroupInfo?.name || '未分组';
    const st = await IPC.send('musePoolSaveScheduledTask', {
      id: editingScheduleId,
      groupId: scheduleModalGroupInfo?.id || UNGROUPED_ID,
      text: clean,
      intervalMinutes: mins,
      repeatMode: scheduleRepeatMode,
      dailyTime: dailyTrim || '09:00',
      targetMode: scheduleTargetMode,
      targetKeys: validTargetKeysArr,
      targetLabels: targetLabelsArr,
      autoOpenOffline: effectiveAutoOpen,
      refreshMode: effectiveRefresh,
      readyTimeoutSec: Math.max(10, Math.round(Number(scheduleReadyTimeoutSec) || 45)),
      closeMode: effectiveCloseMode,
      closeDelayMinutes: Math.max(1, Math.round(Number(scheduleCloseDelayMin) || 5)),
      closePolicy: scheduleClosePolicy,
      closeWaitMaxMinutes: Math.max(1, Math.round(Number(scheduleCloseWaitMaxMin) || 5)),
      enabled: true,
      runImmediately: scheduleRunImmediately,
    });
    setPoolState(st);
    const groupTaskCnt = st.scheduledTasks.filter(
      (t) => (t.groupId || UNGROUPED_ID) === (scheduleModalGroupInfo?.id || UNGROUPED_ID),
    ).length;
    const triggerSummary =
      scheduleRepeatMode === 'daily'
        ? `每天 ${dailyTrim || '09:00'}`
        : scheduleRepeatMode === 'loop'
          ? `每隔 ${formatIntervalLabel(mins)}`
          : `${formatIntervalLabel(mins)}后`;
    if (keepOpenForNext) {
      setEditingScheduleId(undefined);
      setScheduleText('');
      message.success(
        `✅ 已在「${gName}」添加定时任务（本组共 ${groupTaskCnt} 条），可继续添加下一条！`,
      );
    } else {
      setScheduleModalOpen(false);
      message.success(
        wasEditing
          ? `已更新「${gName}」定时任务（${triggerSummary}执行）`
          : `已启动「${gName}」定时任务：${triggerSummary}自动执行`,
      );
    }
  };

  const handleToggleScheduleTask = async (id: string, enabled: boolean) => {
    const st = await IPC.send('musePoolToggleScheduledTask', { id, enabled });
    setPoolState(st);
    message.info(enabled ? '定时任务已开启并重新计时' : '定时任务已暂停');
  };

  const handleDeleteScheduleTask = async (id: string) => {
    const st = await IPC.send('musePoolDeleteScheduledTask', id);
    setPoolState(st);
    message.success('已删除该定时任务');
  };

  const handleRunScheduleNow = async (task: MuseScheduledTask) => {
    if (scheduleRunningId) return;
    setScheduleRunningId(task.id);
    try {
      const res = await IPC.send('musePoolRunScheduledTaskNow', task.id);
      setPoolState(res.state);
      const updated = res.state.scheduledTasks.find((t) => t.id === task.id);
      const resultDetail = updated?.lastResultText ? `（${updated.lastResultText}）` : '';
      if (task.closeMode === 'only_close' || !task.text.trim()) {
        message.success(`定时任务已立即执行完成${resultDetail}`);
      } else if (res.totalCount === 0) {
        message.warning(updated?.lastResultText || '该分组当前没有匹配的就绪员工窗口可发送');
      } else if (res.okCount === res.totalCount) {
        message.success(`执行完成：已向本组 ${res.okCount} 个员工窗口发送${resultDetail}`);
      } else {
        message.warning(`执行完成：发送成功 ${res.okCount}/${res.totalCount}${resultDetail}`);
      }
    } finally {
      setScheduleRunningId(null);
    }
  };

  const formatTaskTargetSummary = useCallback(
    (task: MuseScheduledTask, gInfo?: DisplayGroupInfo): string => {
      const grp =
        gInfo ||
        displayGroups.find((g) => g.id === (task.groupId || UNGROUPED_ID));
      if (task.targetMode === 'all') {
        const coversOfflineOrClose =
          Boolean(task.autoOpenOffline) ||
          Boolean(task.closeMode && task.closeMode !== 'none') ||
          Boolean(task.refreshMode && task.refreshMode !== 'none');
        if (coversOfflineOrClose) {
          return `本组全部 (${grp ? `${grp.stats.online}/${grp.stats.total}` : 0})`;
        }
        return `本组全部在线 (${grp ? grp.stats.online : 0})`;
      }
      const pool = grp ? grp.workers : workers;
      const names: string[] = [];
      for (const k of task.targetKeys || []) {
        const w = pool.find((item) => item.key === k);
        if (w) {
          names.push(w.employeeName || w.email.split('@')[0]);
        }
      }
      const list = names.length > 0 ? names : task.targetLabels || [];
      if (list.length === 0) return `本组指定 ${task.targetKeys?.length || 0} 人`;
      if (list.length <= 3) return `指定: ${list.join('、')}`;
      return `指定 ${list.length} 人 (${list.slice(0, 3).join('、')}…)`;
    },
    [displayGroups, workers],
  );

  const getEmployeeSelectOptionsFor = useCallback(
    (currentKey: string) => {
      const opts = poolState?.employeeOptions || [];
      const retiredSet = new Set(poolState?.retiredEmployeeIds || []);
      return opts.map((name) => {
        const others = (empOwnersMap.get(name) || []).filter((item) => item.key !== currentKey);
        if (others.length === 0) {
          if (retiredSet.has(name)) {
            return { label: `${name} (历史封存)`, value: name };
          }
          return { label: name, value: name };
        }
        const archivedOwner = others.find((o) => Boolean(o.archiveKind));
        const ownerHint = others.map((o) => o.email.split('@')[0].slice(0, 8)).join(',');
        if (archivedOwner && archivedOwner.archiveKind) {
          return {
            label: `${name} (已封存·${ARCHIVE_KIND_META[archivedOwner.archiveKind].short}:${ownerHint})`,
            value: name,
          };
        }
        return {
          label: `${name} (已用:${ownerHint})`,
          value: name,
        };
      });
    },
    [poolState?.employeeOptions, poolState?.retiredEmployeeIds, empOwnersMap],
  );

  const categoryOptions = useMemo(() => {
    const cats = poolState?.categories || [];
    return [
      { label: '全部账号', value: '__ALL__' },
      ...cats.map((c) => ({ label: c, value: c })),
    ];
  }, [poolState?.categories]);

  const effectiveCols = localCols >= 1 && localCols <= 10 ? localCols : (settings.gridCols || 3);

  const gridTemplateColumns = useMemo(() => {
    if (layoutMode === 'custom') {
      return `repeat(auto-fill, minmax(${cardWidth}px, 1fr))`;
    }
    return `repeat(${effectiveCols}, minmax(0, 1fr))`;
  }, [layoutMode, cardWidth, effectiveCols]);

  // 多组同屏分栏模式下每个分组面板内部的员工卡片网格列数
  const splitPanelCardGridColumns = useMemo(() => {
    if (splitInnerCols >= 1 && splitInnerCols <= 4) {
      return `repeat(${splitInnerCols}, minmax(0, 1fr))`;
    }
    if (splitGroupCols === 1) {
      return gridTemplateColumns;
    }
    if (splitGroupCols === 2) {
      return 'repeat(auto-fill, minmax(290px, 1fr))';
    }
    return 'repeat(auto-fill, minmax(250px, 1fr))';
  }, [splitInnerCols, splitGroupCols, gridTemplateColumns]);

  const expandedWorker = useMemo(
    () => (expandedWorkerKey ? workers.find((w) => w.key === expandedWorkerKey) || null : null),
    [workers, expandedWorkerKey],
  );

  const expandedMsgSig = expandedWorker
    ? `${expandedWorker.key}:${expandedWorker.messages.length}:${expandedWorker.messages[expandedWorker.messages.length - 1]?.id || ''}:${expandedWorker.messages[expandedWorker.messages.length - 1]?.text?.length || 0}:${expandedWorker.working ? 1 : 0}:${expandedWorker.approvalHint || ''}`
    : '';

  useEffect(() => {
    if (!expandedWorker || !expandedScrollRef.current) return;
    const hasNew = expandedPrevSigRef.current !== expandedMsgSig;
    expandedPrevSigRef.current = expandedMsgSig;
    if (hasNew) {
      expandedPinnedBottomRef.current = true;
    }
    if (hasNew || expandedPinnedBottomRef.current) {
      expandedScrollRef.current.scrollTop = expandedScrollRef.current.scrollHeight;
      const rafId = window.requestAnimationFrame(() => {
        if (expandedScrollRef.current) {
          expandedScrollRef.current.scrollTop = expandedScrollRef.current.scrollHeight;
        }
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [expandedMsgSig, expandedWorker]);

  const handleQuickLocate = useCallback(
    (w: MuseWorkerCard) => {
      const targetGid = w.archiveKind ? ARCHIVED_GROUP_ID : w.groupId || UNGROUPED_ID;
      if (w.archiveKind) {
        if (archiveKindFilter !== 'all' && archiveKindFilter !== w.archiveKind) {
          setArchiveKindFilter('all');
        }
      } else if (!showClosedCards && !w.browserOpen && !w.online) {
        setShowClosedCards(true);
      }
      setLocatedKey(w.key);
      setFlashHighlightKey(w.key);
      if (flashTimerRef.current) {
        window.clearTimeout(flashTimerRef.current);
      }
      flashTimerRef.current = window.setTimeout(() => {
        setFlashHighlightKey((prev) => (prev === w.key ? null : prev));
      }, 2400);

      let needDelayForSwitch = false;
      if (w.archiveKind) {
        if (groupViewMode !== 'tabs' || targetGid !== activeGroupId) {
          needDelayForSwitch = true;
          updateSettings({ activeGroupId: ARCHIVED_GROUP_ID, groupViewMode: 'tabs' });
        }
      } else if (groupViewMode === 'tabs' && targetGid !== activeGroupId) {
        needDelayForSwitch = true;
        updateSettings({ activeGroupId: targetGid });
      } else if (groupViewMode === 'split' && targetGid === UNGROUPED_ID && !showEmptyUngroupedInSplit) {
        setShowEmptyUngroupedInSplit(true);
      }

      const targetGrp =
        targetGid === ARCHIVED_GROUP_ID
          ? archiveGroupInfo
          : displayGroups.find((g) => g.id === targetGid);
      const isVisibleInGroup = targetGrp ? targetGrp.filteredWorkers.some((item) => item.key === w.key) : false;
      if (!isVisibleInGroup) {
        needDelayForSwitch = true;
        patchGroupUi(targetGid, { statusFilter: 'all', searchKeyword: '' });
      }

      window.requestAnimationFrame(() => {
        window.setTimeout(() => {
          const el = cardDomRefs.current[w.key];
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, needDelayForSwitch ? 90 : 15);
      });
    },
    [
      groupViewMode,
      activeGroupId,
      showEmptyUngroupedInSplit,
      displayGroups,
      archiveGroupInfo,
      archiveKindFilter,
      showClosedCards,
      patchGroupUi,
    ],
  );

  // 分组管理弹窗内的账号排序与筛选列表（仅包含在职活跃账号）
  const modalSortedWorkers = useMemo(() => {
    return [...activeWorkers].sort((a, b) => {
      if (a.employeeName && b.employeeName) {
        return a.employeeName.localeCompare(b.employeeName, 'zh-CN', { numeric: true });
      }
      if (a.employeeName) return -1;
      if (b.employeeName) return 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.email.localeCompare(b.email);
    });
  }, [activeWorkers]);

  const modalFilteredWorkers = useMemo(() => {
    const kw = groupModalSearch.trim().toLowerCase();
    return modalSortedWorkers.filter((w) => {
      const wGid = w.groupId || UNGROUPED_ID;
      if (groupModalFilter === 'ungrouped' && wGid !== UNGROUPED_ID) return false;
      if (groupModalFilter === 'selected' && !groupModalMemberKeys.has(w.key)) return false;
      if (kw) {
        const gName = groupNameById.get(wGid) || '未分组';
        const hay = `${w.employeeName} ${w.email} ${w.noteText} ${gName}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [modalSortedWorkers, groupModalFilter, groupModalMemberKeys, groupModalSearch, groupNameById]);

  const ungroupedTotalCount = useMemo(
    () => activeWorkers.filter((w) => (w.groupId || UNGROUPED_ID) === UNGROUPED_ID).length,
    [activeWorkers],
  );

  // 实时监测新出现的「🖐️ 需要批准」窗口：播放双音提示 + 系统通知 + 弹窗内直接点「帮点允许」
  useEffect(() => {
    if (!poolState) return;
    const currentSet = new Set(approvalWorkers.map((w) => w.key));
    const prevSet = prevApprovalKeysRef.current;
    prevApprovalKeysRef.current = currentSet;

    const newlyAdded = approvalWorkers.filter((w) => !prevSet || !prevSet.has(w.key));
    if (newlyAdded.length === 0) return;
    if (settings.autoApproveRequests) return;
    if (settings.approvalSoundAlert === false) return;

    playApprovalAlertChime();
    const names = newlyAdded.map((w) => w.employeeName || w.email.split('@')[0]).join('、');

    try {
      if ('Notification' in window) {
        if (Notification.permission === 'granted') {
          const n = new Notification(`🖐️ Muse 需要批准：${names}`, {
            body: newlyAdded[0]?.approvalDetail
              ? `请求内容：${newlyAdded[0].approvalDetail}`
              : '发送已暂停，可在群控软件内直接点「帮点允许」一键放行！',
            silent: true,
          });
          n.onclick = () => {
            window.focus();
            if (newlyAdded[0]) handleQuickLocate(newlyAdded[0]);
          };
        } else if (Notification.permission === 'default') {
          Notification.requestPermission().catch(() => {});
        }
      }
    } catch {}

    const msgKey = `approval_toast_${Date.now()}`;
    message.warning({
      key: msgKey,
      duration: 7,
      content: (
        <Space size={8}>
          <span>
            🖐️ <strong>{names}</strong> 需要手动批准请求！
          </span>
          <Button
            size="small"
            type="primary"
            icon={<CheckOutlined />}
            onClick={() => {
              message.destroy(msgKey);
              handleRespondApproval(
                newlyAdded.map((w) => w.key),
                'allow',
              );
            }}
          >
            立即帮点允许
          </Button>
          {newlyAdded.length === 1 && (
            <Button
              size="small"
              onClick={() => {
                message.destroy(msgKey);
                handleQuickLocate(newlyAdded[0]);
              }}
            >
              定位查看
            </Button>
          )}
        </Space>
      ),
    });
  }, [
    poolState,
    approvalWorkers,
    settings.approvalSoundAlert,
    settings.autoApproveRequests,
    handleQuickLocate,
    handleRespondApproval,
  ]);

  const sizePopoverContent = (
    <div style={{ width: 356, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text strong style={{ fontSize: 13 }}>
          调整卡片尺寸与布局
        </Text>
        <Button size="small" type="link" style={{ padding: 0 }} onClick={handleResetCardSize}>
          恢复默认
        </Button>
      </div>

      {/* 整体等比缩放（卡片内按钮、输入框、气泡、标签整体一起缩小/放大，排 8~10 列也不挤） */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            整体缩放 (%)
          </Text>
          <Space size={4}>
            {[50, 65, 80, 100].map((pct) => (
              <Button
                key={pct}
                size="small"
                type={overallScale === pct ? 'primary' : 'default'}
                style={{ paddingInline: 5, height: 20, fontSize: 11 }}
                onClick={() => handleScaleChange(pct)}
              >
                {pct}%
              </Button>
            ))}
            <InputNumber
              size="small"
              min={35}
              max={150}
              step={5}
              value={overallScale}
              onChange={(v) => v != null && handleScaleChange(Number(v))}
              style={{ width: 66 }}
            />
          </Space>
        </div>
        <Slider
          min={35}
          max={150}
          step={5}
          value={overallScale}
          onChange={(v) => handleScaleChange(v)}
          style={{ margin: '6px 4px 2px' }}
        />
      </div>

      {/* 每行排列列数：支持 1 ~ 10 列 + 自由宽度 */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 5 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            每行排列列数 (最高 10 列)
          </Text>
          <Space size={6}>
            <Button
              size="small"
              type={layoutMode === 'custom' ? 'primary' : 'default'}
              style={{ paddingInline: 6, height: 22, fontSize: 11 }}
              onClick={() => handleWidthChange(cardWidth)}
            >
              自由宽度
            </Button>
            <InputNumber
              size="small"
              min={1}
              max={10}
              step={1}
              value={layoutMode === 'cols' ? effectiveCols : undefined}
              placeholder="列"
              onChange={(v) => v != null && handleColsChange(Number(v))}
              style={{ width: 64 }}
            />
          </Space>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4 }}>
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((col) => {
            const active = layoutMode === 'cols' && effectiveCols === col;
            return (
              <Button
                key={col}
                size="small"
                type={active ? 'primary' : 'default'}
                onClick={() => handleColsChange(col)}
                style={{ paddingInline: 0, fontSize: 12 }}
              >
                {col}列
              </Button>
            );
          })}
        </div>
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            自由卡片宽度 (px)
          </Text>
          <InputNumber
            size="small"
            min={160}
            max={1200}
            step={20}
            value={cardWidth}
            onChange={(v) => v != null && handleWidthChange(Number(v))}
            style={{ width: 76 }}
          />
        </div>
        <Slider
          min={160}
          max={1100}
          step={10}
          value={cardWidth}
          onChange={(v) => handleWidthChange(v)}
          style={{ margin: '6px 4px 2px' }}
        />
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            对话区高度 (px)
          </Text>
          <InputNumber
            size="small"
            min={150}
            max={1000}
            step={20}
            value={cardChatHeight}
            onChange={(v) => v != null && handleHeightChange(Number(v))}
            style={{ width: 76 }}
          />
        </div>
        <Slider
          min={150}
          max={900}
          step={10}
          value={cardChatHeight}
          onChange={(v) => handleHeightChange(v)}
          style={{ margin: '6px 4px 2px' }}
        />
      </div>

      <div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            聊天气泡字号 (px)
          </Text>
          <InputNumber
            size="small"
            min={10}
            max={16}
            step={1}
            value={chatFontSize}
            onChange={(v) => v != null && handleFontSizeChange(Number(v))}
            style={{ width: 76 }}
          />
        </div>
        <Slider
          min={10}
          max={16}
          step={1}
          value={chatFontSize}
          onChange={(v) => handleFontSizeChange(v)}
          style={{ margin: '6px 4px 2px' }}
        />
      </div>
    </div>
  );

  const batchPacingPopoverContent = (
    <div style={{ width: 356, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Text strong style={{ fontSize: 13 }}>
          ⚡ 分批打开 / 分批刷新 防卡死设置
        </Text>
        <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
          手动按钮 + 定时任务共用
        </Tag>
      </div>

      <div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 5 }}>
          1. 每次同时打开或刷新几个浏览器：
        </Text>
        <Segmented
          size="small"
          block
          value={batchSize}
          onChange={(v) => updateSettings({ batchSize: Number(v) as 1 | 2 | 3 | 4 })}
          options={[
            { label: '1个 (逐个单开)', value: 1 },
            { label: '2个 (推荐)', value: 2 },
            { label: '3个', value: 3 },
            { label: '4个', value: 4 },
          ]}
        />
      </div>

      <div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 5 }}>
          2. 下一批什么时候启动：
        </Text>
        <Segmented
          size="small"
          block
          value={batchWaitMode}
          onChange={(v) => updateSettings({ batchWaitMode: v as MuseBatchWaitMode })}
          options={[
            { label: '⏳ 等本批加载好再下一批 (推荐)', value: 'ready' },
            { label: '⏱️ 固定间隔秒数', value: 'interval' },
          ]}
        />
      </div>

      {batchWaitMode === 'ready' ? (
        <div
          style={{
            padding: '7px 9px',
            borderRadius: 6,
            background: token.colorFillAlter,
            border: `1px solid ${token.colorBorderSecondary}`,
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text style={{ fontSize: 12 }}>单批最长等待时间：</Text>
            <Space size={4}>
              <InputNumber
                size="small"
                min={5}
                max={120}
                step={1}
                value={batchTimeoutSec}
                onChange={(v) =>
                  v != null &&
                  updateSettings({ batchTimeoutSec: Math.min(120, Math.max(5, Math.round(Number(v) || 15))) })
                }
                style={{ width: 72 }}
              />
              <Text type="secondary" style={{ fontSize: 12 }}>
                秒
              </Text>
            </Space>
          </div>
          <Text type="secondary" style={{ fontSize: 11, lineHeight: 1.45 }}>
            💡 正常加载出聊天框会立刻开下一批；若个别号掉登录或网速卡慢，等满 {batchTimeoutSec}{' '}
            秒<strong>不关该浏览器</strong>，仅跳过干等继续去开下一个号，防止堵死整队。
          </Text>
        </div>
      ) : (
        <div
          style={{
            padding: '7px 9px',
            borderRadius: 6,
            background: token.colorFillAlter,
            border: `1px solid ${token.colorBorderSecondary}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <Text style={{ fontSize: 12 }}>每批固定间隔时间：</Text>
          <Space size={4}>
            <InputNumber
              size="small"
              min={1}
              max={60}
              step={1}
              value={batchIntervalSec}
              onChange={(v) =>
                v != null &&
                updateSettings({ batchIntervalSec: Math.min(60, Math.max(1, Math.round(Number(v) || 4))) })
              }
              style={{ width: 72 }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              秒后开下一批
            </Text>
          </Space>
        </div>
      )}

      <Text type="secondary" style={{ fontSize: 11 }}>
        🔄 刷新网页时会自动将该浏览器内部标签页从 Gmail 等页面切回 <code>muse.ai</code> 并原位刷新，保留当前对话且不弹窗抢鼠标焦点。
      </Text>
    </div>
  );

  const movingFromOtherGroupCount = useMemo(() => {
    let cnt = 0;
    for (const w of activeWorkers) {
      if (!groupModalMemberKeys.has(w.key)) continue;
      const wGid = w.groupId || UNGROUPED_ID;
      if (wGid !== UNGROUPED_ID && !(groupModalMode === 'edit' && wGid === editingGroupId)) {
        cnt++;
      }
    }
    return cnt;
  }, [activeWorkers, groupModalMemberKeys, groupModalMode, editingGroupId]);

  const renderMoveGroupMenu = (targetKeys: string[], currentGroupId?: string) => {
    return (
      <div style={{ width: 224, display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div style={{ padding: '2px 2px 4px', borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
          <Text strong style={{ fontSize: 12.5, display: 'block' }}>
            移入分组（已选 {targetKeys.length} 个账号）
          </Text>
          <Text type="secondary" style={{ fontSize: 11 }}>
            一个账号只能存在一个组，移入后自动从原组移出
          </Text>
        </div>

        {customGroups.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 220, overflowY: 'auto' }}>
            {displayGroups
              .filter((g) => !g.isUngrouped)
              .map((g) => {
                const isSame = currentGroupId === g.id;
                return (
                  <Button
                    key={g.id}
                    size="small"
                    type={isSame ? 'dashed' : 'text'}
                    disabled={isSame}
                    onClick={() => handleMoveWorkersToGroup(targetKeys, g.id)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      height: 28,
                      paddingInline: 8,
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: g.accentColor,
                          flexShrink: 0,
                        }}
                      />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 }}>
                        {g.name}
                      </span>
                    </span>
                    <span style={{ fontSize: 11, color: token.colorTextSecondary, flexShrink: 0 }}>
                      {isSame ? '当前组' : `${g.stats.total}个`}
                    </span>
                  </Button>
                );
              })}
          </div>
        )}

        <Button
          size="small"
          type={currentGroupId === UNGROUPED_ID ? 'dashed' : 'text'}
          disabled={currentGroupId === UNGROUPED_ID}
          icon={<FolderOutlined />}
          onClick={() => handleMoveWorkersToGroup(targetKeys, UNGROUPED_ID)}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            height: 28,
            paddingInline: 8,
          }}
        >
          <span>移回「未分组」</span>
          <span style={{ fontSize: 11, color: token.colorTextSecondary }}>
            {currentGroupId === UNGROUPED_ID ? '当前组' : `${ungroupedTotalCount}个`}
          </span>
        </Button>

        <Divider style={{ margin: '3px 0' }} />
        <Button
          size="small"
          type="primary"
          ghost
          icon={<FolderAddOutlined />}
          onClick={() => {
            setMovePopoverKey(null);
            openCreateGroupModal(targetKeys);
          }}
        >
          新建分组并移入 ({targetKeys.length})
        </Button>
      </div>
    );
  };

  const handleUpdateSoftwareGroup = useCallback(
    async (
      targetKeys: string[],
      mode: 'replace' | 'toggle' | 'clear',
      groupName?: string,
      createIfMissing = true,
    ) => {
      try {
        const res = await IPC.send('musePoolUpdateSoftwareGroup', {
          keys: targetKeys,
          groupName,
          mode,
          createIfMissing,
        });
        if (res?.state) setPoolState(res.state);
        setSoftGroupPopoverKey(null);
        if (res.updatedCount === 0) {
          message.warning('未能修改：所选窗口均未匹配到账号库记录');
        } else {
          const skipTxt =
            res.skippedNoAccountCount > 0 ? `（另有 ${res.skippedNoAccountCount} 个临时窗口跳过）` : '';
          if (mode === 'clear') {
            message.success(`已清空 ${res.updatedCount} 个账号的软件账号组${skipTxt}`);
          } else {
            message.success(
              `已更新 ${res.updatedCount} 个账号的软件账号组${groupName ? `「${groupName}」` : ''}${skipTxt}`,
            );
          }
        }
      } catch (err: any) {
        message.error(`切换软件账号组失败：${err?.message || String(err)}`);
      }
    },
    [],
  );

  const handleSetArchiveStatus = useCallback(
    async (
      targetKeys: string[],
      kind: MuseArchiveKind | null,
      note?: string,
      syncSoftwareGroup?: string,
      closeBrowsers = false,
    ) => {
      try {
        const res = await IPC.send('musePoolSetArchiveStatus', {
          keys: targetKeys,
          kind,
          note,
          syncSoftwareGroup,
          closeBrowsers,
        });
        if (res?.state) setPoolState(res.state);
        setArchivePopoverKey(null);
        const keySet = new Set(targetKeys);
        setGroupUiMap((prev) => {
          const next: Record<string, GroupUiState> = {};
          for (const [gid, ui] of Object.entries(prev)) {
            const s = new Set(ui.selectedKeys);
            let changed = false;
            for (const k of keySet) {
              if (s.delete(k)) changed = true;
            }
            next[gid] = changed ? { ...ui, selectedKeys: s } : ui;
          }
          return next;
        });
        if (kind === null) {
          message.success(`♻️ 已恢复 ${res.affectedCount} 个员工在职（保留原有排班组与工号）`);
        } else {
          const meta = ARCHIVE_KIND_META[kind];
          const extra: string[] = [];
          if (syncSoftwareGroup) extra.push(`同步软件组→${syncSoftwareGroup}`);
          if (res.closedCount > 0) extra.push(`关闭 ${res.closedCount} 个浏览器`);
          message.success(
            `已归档 ${res.affectedCount} 个员工至「${meta.short}」，原工号已永久封存保留不复用${extra.length ? `（${extra.join('，')}）` : ''}`,
          );
        }
      } catch (err: any) {
        message.error(`归档操作失败：${err?.message || String(err)}`);
      }
    },
    [],
  );

  const renderSoftGroupMenu = useCallback(
    (targetKeys: string[]) => {
      const targets = targetKeys
        .map((k) => workerByKey.get(k))
        .filter((w): w is MuseWorkerCard => Boolean(w));
      const movable = targets.filter((w) => Boolean(w.accountId));
      const counts = new Map<string, number>();
      for (const w of movable) {
        for (const g of w.softwareGroups || []) {
          counts.set(g, (counts.get(g) || 0) + 1);
        }
      }
      return (
        <SoftwareGroupMenuContent
          targetKeys={targetKeys}
          availableGroups={poolState?.softwareGroups || []}
          selectedGroupCounts={counts}
          movableAccountCount={movable.length}
          onApply={(mode, groupName, createIfMissing) =>
            void handleUpdateSoftwareGroup(targetKeys, mode, groupName, createIfMissing)
          }
        />
      );
    },
    [workerByKey, poolState?.softwareGroups, handleUpdateSoftwareGroup],
  );

  const renderArchiveMenu = useCallback(
    (targetKeys: string[]) => {
      const targets = targetKeys
        .map((k) => workerByKey.get(k))
        .filter((w): w is MuseWorkerCard => Boolean(w));
      const kinds = new Set<MuseArchiveKind>();
      for (const w of targets) {
        if (w.archiveKind) kinds.add(w.archiveKind);
      }
      const initialNote = targets.length === 1 ? targets[0].archiveNote || '' : '';
      return (
        <ArchiveMenuContent
          key={`${targetKeys.join(',')}:${Array.from(kinds).join(',')}:${initialNote}`}
          targetKeys={targetKeys}
          currentArchiveKinds={kinds}
          hasArchivedTarget={kinds.size > 0}
          initialNote={initialNote}
          syncSoftGroup={archiveSyncSoftGroup}
          onChangeSyncSoftGroup={handleChangeArchiveSyncSoftGroup}
          closeBrowsers={archiveCloseBrowser}
          onChangeCloseBrowsers={handleChangeArchiveCloseBrowser}
          onApply={(kind, note, syncGroup, closeWin) =>
            void handleSetArchiveStatus(targetKeys, kind, note, syncGroup, closeWin)
          }
          onForget={() => {
            setArchivePopoverKey(null);
            openDeleteMembersModal(targets, resolveTargetGroupInfo(targets, activeGroupInfo));
          }}
        />
      );
    },
    [
      workerByKey,
      archiveSyncSoftGroup,
      archiveCloseBrowser,
      handleChangeArchiveSyncSoftGroup,
      handleChangeArchiveCloseBrowser,
      handleSetArchiveStatus,
      resolveTargetGroupInfo,
      activeGroupInfo,
    ],
  );

  const renderGroupOverviewTags = (gInfo: DisplayGroupInfo, compact = false) => {
    if (gInfo.quickLocateWorkers.length === 0) return null;
    return (
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: compact ? 4 : 6,
          marginTop: compact ? 5 : 7,
          paddingTop: compact ? 5 : 7,
          borderTop: `1px dashed ${token.colorBorderSecondary}`,
        }}
      >
        <Text type="secondary" style={{ fontSize: compact ? 11.5 : 12, flexShrink: 0, fontWeight: 500 }}>
          📍 {compact ? '本组总览' : `${gInfo.name} · 员工总览`} ({gInfo.quickLocateWorkers.length})：
        </Text>
        {gInfo.quickLocateWorkers.map((w) => {
          const isActive = locatedKey === w.key;
          const emp = (w.employeeName || '').trim();
          const isConflict = emp ? (empOwnersMap.get(emp)?.length || 0) >= 2 : false;
          const shortLabel =
            w.employeeName || (w.email ? w.email.split('@')[0].slice(0, 9) : '未编号');
          const dotColor = !w.online
            ? token.colorTextQuaternary
            : w.approvalHint
              ? token.colorWarning
              : w.working
                ? token.colorInfo
                : token.colorSuccess;

          const qd = formatQuotaDisplay(w.quota);
          return (
            <Tooltip
              key={w.key}
              title={`${w.employeeName || '未编号'}${w.manualEmployeeName ? ' [已固定]' : ''} (${w.email})${!w.online ? ` [未在线 · 上次 ${formatLastOnline(w.lastOnlineAt)}]` : w.approvalHint ? ` [🖐️ ${w.approvalHint}${w.approvalDetail ? ` | ${w.approvalDetail}` : ''}]` : w.working ? ` [等待回复中 ${formatWaitDuration(w.workingSince)}]` : ''}${qd ? ` [📊 ${qd.tip}]` : ''}${isConflict ? ' ⚠️工号冲突！' : ''} — 单击定位卡片，${w.online ? '双击打开大窗单聊' : '双击直接打开账号进 muse.ai'}`}
            >
              <Tag
                className={w.online && w.approvalHint ? 'muse-approval-pulse' : undefined}
                color={
                  isConflict
                    ? 'error'
                    : w.approvalHint
                      ? 'warning'
                      : isActive
                        ? 'blue'
                        : w.online
                          ? w.working
                            ? 'processing'
                            : 'green'
                          : w.everConnected
                            ? 'warning'
                            : 'default'
                }
                onClick={() => handleQuickLocate(w)}
                onDoubleClick={() => {
                  if (w.online) setExpandedWorkerKey(w.key);
                  else handleOpenSingleWorker(w);
                }}
                style={{
                  margin: 0,
                  cursor: 'pointer',
                  userSelect: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  paddingInline: compact ? 6 : 8,
                  lineHeight: compact ? '19px' : '21px',
                  fontSize: compact ? 11.5 : 12,
                  fontWeight: isActive || isConflict || Boolean(w.approvalHint) ? 600 : 400,
                  borderColor: isActive
                    ? token.colorPrimary
                    : w.approvalHint
                      ? token.colorWarning
                      : undefined,
                  boxShadow: isActive ? `0 0 0 1px ${token.colorPrimary}` : undefined,
                }}
              >
                {w.online && w.working && !w.approvalHint ? (
                  <LoadingOutlined spin style={{ fontSize: 10 }} />
                ) : (
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: dotColor,
                      display: 'inline-block',
                    }}
                  />
                )}
                <span>
                  {shortLabel}
                  {!w.online
                    ? '(离线)'
                    : w.approvalHint
                      ? '·🖐️需批准'
                      : w.working
                        ? '·回复中'
                        : ''}
                  {qd ? `·${qd.shortText.replace(/个口令/g, '')}` : ''}
                </span>
                {w.manualEmployeeName && <LockOutlined style={{ fontSize: 10, opacity: 0.85 }} />}
                {isConflict && <WarningOutlined style={{ fontSize: 11 }} />}
              </Tag>
            </Tooltip>
          );
        })}
      </div>
    );
  };

  // —— 一键自动分配固定工号（4槽位滑动并发 + 总表认亲 + 三态防撞号锁） ——
  const [autoAssignModalOpen, setAutoAssignModalOpen] = useState<boolean>(false);
  const [autoAssignScope, setAutoAssignScope] = useState<'all_unassigned' | 'active_group' | 'checked'>(
    'all_unassigned',
  );
  const [autoAssignDraft, setAutoAssignDraft] = useState<MuseAutoAssignConfig>(
    DEFAULT_UI_AUTO_ASSIGN_CONFIG,
  );
  const [sheetSyncLoading, setSheetSyncLoading] = useState<boolean>(false);
  const [sheetSyncPreview, setSheetSyncPreview] = useState<MuseSheetSyncPreview | null>(null);
  const [autoAssignSubmitting, setAutoAssignSubmitting] = useState<boolean>(false);
  const [dismissedAutoAssignFinishAt, setDismissedAutoAssignFinishAt] = useState<number>(0);

  // —— 滑动并发控窗群发（默认5并发、有回复自动关窗、60s卡住刷新追问、120s无回复自动关窗） ——
  const [batchSendModalOpen, setBatchSendModalOpen] = useState<boolean>(false);
  const [batchSendGroupId, setBatchSendGroupId] = useState<string>('');
  const [batchSendScope, setBatchSendScope] = useState<
    'group_all' | 'group_offline' | 'group_checked' | 'all_accounts' | 'software_category' | 'paste_emails'
  >('group_all');
  const [batchSendSelectedGroupIds, setBatchSendSelectedGroupIds] = useState<string[]>([]);
  const [batchSendSoftwareCategories, setBatchSendSoftwareCategories] = useState<string[]>([]);
  const [batchSendPasteEmailsText, setBatchSendPasteEmailsText] = useState<string>('');
  const [batchSendText, setBatchSendText] = useState<string>('');
  const [batchSendImages, setBatchSendImages] = useState<MuseImageAttachment[]>([]);
  const [batchSendDraft, setBatchSendDraft] = useState<MuseBatchSendConfig>(
    DEFAULT_UI_BATCH_SEND_CONFIG,
  );
  const [batchSendSubmitting, setBatchSendSubmitting] = useState<boolean>(false);
  const [dismissedBatchSendFinishAt, setDismissedBatchSendFinishAt] = useState<number>(0);
  // —— 自动机器人值班轮巡（集成在滑窗群发弹窗内：分批打开 + 驻留点允许 + 到时间间隔结束才关窗） ——
  const [batchModalMode, setBatchModalMode] = useState<'batch_send' | 'patrol'>('batch_send');
  const [patrolDraft, setPatrolDraft] = useState<MusePatrolConfig>(DEFAULT_UI_PATROL_CONFIG);
  const [patrolSubmitting, setPatrolSubmitting] = useState<boolean>(false);
  const [patrolDetailExpanded, setPatrolDetailExpanded] = useState<boolean>(false);
  const [dismissedPatrolFinishAt, setDismissedPatrolFinishAt] = useState<number>(0);
  const [patrolNowTs, setPatrolNowTs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!poolState?.patrolJob?.running) return;
    setPatrolNowTs(Date.now());
    const timer = window.setInterval(() => {
      setPatrolNowTs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [poolState?.patrolJob?.running]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [sidebarRosterSearch, setSidebarRosterSearch] = useState<string>('');
  const [sidebarRosterSort, setSidebarRosterSort] = useState<'online' | 'employee'>('online');
  const [rosterShowAccountGroups, setRosterShowAccountGroups] = useState(() => {
    try { return localStorage.getItem('muse_roster_show_account_groups') !== '0'; } catch { return true; }
  });
  const [rosterShowMuseGroup, setRosterShowMuseGroup] = useState(() => {
    try { return localStorage.getItem('muse_roster_show_muse_group') !== '0'; } catch { return true; }
  });
  const [rosterGroupKeyword, setRosterGroupKeyword] = useState(() => {
    try { return localStorage.getItem('muse_roster_group_keyword') ?? 'muse'; } catch { return 'muse'; }
  });
  const [sidebarAssignExpanded, setSidebarAssignExpanded] = useState<boolean>(true);
  const [sidebarBatchExpanded, setSidebarBatchExpanded] = useState<boolean>(false);

  const batchSendGroupInfo = useMemo(
    () =>
      displayGroups.find((g) => g.id === (batchSendGroupId || activeGroupInfo.id)) ||
      (activeGroupInfo.isArchive ? allGroupInfo : activeGroupInfo),
    [displayGroups, batchSendGroupId, activeGroupInfo, allGroupInfo],
  );

  const batchSendCandidatesMap = useMemo(() => {
    const allWorkers = activeWorkers;
    const selectedIdSet = new Set(
      batchSendSelectedGroupIds.length > 0 ? batchSendSelectedGroupIds : [batchSendGroupInfo.id],
    );
    const seen = new Set<string>();
    const multiGroupWorkers: MuseWorkerCard[] = [];
    for (const g of displayGroups) {
      if (!selectedIdSet.has(g.id)) continue;
      for (const w of g.workers) {
        if (seen.has(w.key)) continue;
        seen.add(w.key);
        multiGroupWorkers.push(w);
      }
    }
    const gAll = batchSendGroupInfo.workers || [];
    const gOffline = gAll.filter((w) => !w.online);
    const gChecked = batchSendGroupInfo.checkedWorkers || [];
    return {
      group_all: multiGroupWorkers,
      group_offline: gOffline,
      group_checked: gChecked,
      all_accounts: allWorkers,
    };
  }, [activeWorkers, displayGroups, batchSendGroupInfo, batchSendSelectedGroupIds]);

  const selectedCategoryTotalCount = useMemo(() => {
    if (batchSendScope !== 'software_category') return 0;
    const stats = poolState?.softwareCategoryStats || [];
    if (batchSendSoftwareCategories.length === 0) return 0;
    if (batchSendSoftwareCategories.includes('__ALL__')) {
      return stats.find((c) => c.name === '__ALL__')?.total || 0;
    }
    // 尽量用实时全量统计累加提示（实际启动时后端会精确按账号去重）
    return batchSendSoftwareCategories.reduce((sum, name) => {
      const hit = stats.find((c) => c.name === name);
      return sum + (hit?.total || 0);
    }, 0);
  }, [batchSendScope, poolState?.softwareCategoryStats, batchSendSoftwareCategories]);

  const parsedBatchSendTargets = useMemo(
    () => parseBatchTargetsText(batchSendPasteEmailsText || ''),
    [batchSendPasteEmailsText],
  );

  const matchedLoadedTargetCount = useMemo(() => {
    if (parsedBatchSendTargets.total === 0) return 0;
    const emailSet = new Set(parsedBatchSendTargets.emails);
    const empSet = new Set(parsedBatchSendTargets.employeeIds);
    let count = 0;
    for (const w of activeWorkers) {
      const em = (w.email || '').trim().toLowerCase();
      if (em && emailSet.has(em)) {
        count++;
        continue;
      }
      const emp = (w.employeeName || '').trim().toLowerCase();
      if (emp) {
        if (empSet.has(emp)) {
          count++;
          continue;
        }
        const m = emp.match(/^员工\s*0*(\d+)$/);
        if (
          m &&
          (empSet.has(m[1]) ||
            empSet.has(m[1].padStart(3, '0')) ||
            empSet.has(`员工${m[1]}`) ||
            empSet.has(`员工${m[1].padStart(3, '0')}`))
        ) {
          count++;
        }
      }
    }
    return count;
  }, [parsedBatchSendTargets, activeWorkers]);

  const scopeAllBatchSendCount = useMemo(
    () =>
      batchSendScope === 'software_category'
        ? selectedCategoryTotalCount
        : batchSendScope === 'paste_emails'
          ? parsedBatchSendTargets.total
          : (batchSendCandidatesMap[batchSendScope] || []).length,
    [batchSendScope, selectedCategoryTotalCount, parsedBatchSendTargets.total, batchSendCandidatesMap],
  );

  const effectiveBatchSendCount = useMemo(() => {
    const maxC = Number(batchSendDraft.maxSendCount) || 0;
    return maxC > 0 ? Math.min(scopeAllBatchSendCount, maxC) : scopeAllBatchSendCount;
  }, [scopeAllBatchSendCount, batchSendDraft.maxSendCount]);

  const openBatchSendModal = (groupId?: string, forceMode?: 'batch_send' | 'patrol') => {
    const targetGid = groupId || activeGroupInfo.id;
    const gInfo =
      targetGid === ALL_GROUPS_ID || targetGid === ARCHIVED_GROUP_ID
        ? allGroupInfo
        : displayGroups.find((g) => g.id === targetGid) ||
          (activeGroupInfo.isArchive ? allGroupInfo : activeGroupInfo);
    setBatchSendGroupId(gInfo.id);
    setBatchSendSelectedGroupIds(
      gInfo.id === ALL_GROUPS_ID || gInfo.id === ARCHIVED_GROUP_ID
        ? displayGroups.map((g) => g.id)
        : [gInfo.id],
    );
    if (gInfo.checkedWorkers.length > 0) {
      setBatchSendScope('group_checked');
    } else {
      setBatchSendScope('group_all');
    }
    if (batchSendSoftwareCategories.length === 0) {
      const cats = poolState?.softwareCategoryStats || [];
      const firstNamed = cats.find((c) => c.name !== '__ALL__') || cats[0];
      if (firstNamed) setBatchSendSoftwareCategories([firstNamed.name]);
    }
    const existingDraft = (groupDraftRef.current[gInfo.id] || '').trim();
    if (existingDraft) {
      setBatchSendText(existingDraft);
    }
    const gUi = groupUiMap[gInfo.id];
    setBatchSendImages(gUi?.images?.length ? [...gUi.images] : []);
    const storedCfg = poolState?.batchSendConfig;
    if (storedCfg) {
      setBatchSendDraft({ ...DEFAULT_UI_BATCH_SEND_CONFIG, ...storedCfg });
    }
    const storedPatrolCfg = poolState?.patrolConfig;
    if (storedPatrolCfg) {
      setPatrolDraft({ ...DEFAULT_UI_PATROL_CONFIG, ...storedPatrolCfg });
    }
    if (forceMode) {
      setBatchModalMode(forceMode);
    } else if (poolState?.patrolJob?.running && !poolState?.batchSendJob?.running) {
      setBatchModalMode('patrol');
    }
    setBatchSendModalOpen(true);
  };

  const formatDurationClock = (ms: number) => {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) {
      return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const handleStartPatrol = async () => {
    const useCategory = batchSendScope === 'software_category';
    const usePasteEmails = batchSendScope === 'paste_emails';
    const targetKeys =
      useCategory || usePasteEmails
        ? []
        : (batchSendCandidatesMap[batchSendScope] || []).map((w) => w.key);
    if (useCategory && batchSendSoftwareCategories.length === 0) {
      message.warning('请先选择要轮巡的软件账号分类/分组（可多选）');
      return;
    }
    if (usePasteEmails && parsedBatchSendTargets.total === 0) {
      message.warning('请先粘贴要轮巡的邮箱地址或员工编号');
      return;
    }
    if (scopeAllBatchSendCount === 0) {
      message.warning('当前所选范围内没有可轮巡的员工账号');
      return;
    }
    if (patrolDraft.autoAskEnabled && !patrolDraft.askPrompt.trim()) {
      message.warning('已开启自动发消息询问，请填写询问话术（或关闭自动询问仅静默盯梢点允许）');
      return;
    }
    setPatrolSubmitting(true);
    try {
      const res = await IPC.send('musePoolStartPatrol', {
        targetKeys,
        targetEmails: usePasteEmails ? parsedBatchSendTargets.emails : undefined,
        targetEmployeeIds: usePasteEmails ? parsedBatchSendTargets.employeeIds : undefined,
        softwareCategories: useCategory ? batchSendSoftwareCategories : undefined,
        groupId:
          useCategory || usePasteEmails
            ? undefined
            : batchSendScope === 'group_all' && batchSendSelectedGroupIds.length === 1
              ? batchSendSelectedGroupIds[0]
              : batchSendScope !== 'group_all'
                ? batchSendGroupInfo.id
                : undefined,
        config: patrolDraft,
      });
      if (res?.state) setPoolState(res.state);
      if (res?.started) {
        message.success(
          `🤖 已启动自动值班轮巡：每批 ${patrolDraft.waveSize} 个浏览器，保持开启 ${patrolDraft.stayMinutes} 分钟到点才关窗！`,
        );
        setBatchSendModalOpen(false);
      } else {
        message.warning(res?.message || '未能启动自动值班轮巡');
      }
    } catch (err: any) {
      message.error(`启动轮巡失败: ${err?.message || String(err)}`);
    } finally {
      setPatrolSubmitting(false);
    }
  };

  const handleSavePatrolConfigLive = async () => {
    setPatrolSubmitting(true);
    try {
      const next = await IPC.send('musePoolUpdatePatrolConfig', patrolDraft);
      if (next) setPoolState(next);
      message.success('已保存轮巡配置（将在当前/下一批次自动生效）');
    } catch (err: any) {
      message.error(err?.message || '保存配置失败');
    } finally {
      setPatrolSubmitting(false);
    }
  };

  const handleControlPatrol = async (
    action: 'stop' | 'pause' | 'resume' | 'next_wave_now',
    closeCurrentWave = true,
  ) => {
    try {
      const next = await IPC.send('musePoolControlPatrol', { action, closeCurrentWave });
      if (next) setPoolState(next);
      if (action === 'pause') message.info('⏸️ 已暂停轮巡倒计时');
      else if (action === 'resume') message.success('▶️ 已继续值班轮巡');
      else if (action === 'next_wave_now') message.info('⏭️ 正在提前关闭本批并切换下一批…');
      else
        message.info(
          closeCurrentWave
            ? '⏹️ 正在停止轮巡并关闭本批新开窗口…'
            : '⏹️ 已停止轮巡（当前已打开的窗口保留不关）',
        );
    } catch (err: any) {
      message.error(err?.message || '操作失败');
    }
  };

  const handleStartBatchSend = async () => {
    const useCategory = batchSendScope === 'software_category';
    const usePasteEmails = batchSendScope === 'paste_emails';
    const targetKeys =
      useCategory || usePasteEmails
        ? []
        : (batchSendCandidatesMap[batchSendScope] || []).map((w) => w.key);
    if (useCategory && batchSendSoftwareCategories.length === 0) {
      message.warning('请先选择要直发的软件账号分类/分组（可多选）');
      return;
    }
    if (usePasteEmails && parsedBatchSendTargets.total === 0) {
      message.warning('请先粘贴邮箱地址或员工编号');
      return;
    }
    if (effectiveBatchSendCount === 0) {
      message.warning('当前所选范围内没有可发送的账号');
      return;
    }
    if (!batchSendText.trim() && batchSendImages.length === 0) {
      message.warning('请输入要群发的消息内容或添加图片');
      return;
    }
    setBatchSendSubmitting(true);
    try {
      const res = await IPC.send('musePoolStartBatchSend', {
        targetKeys,
        targetEmails: usePasteEmails ? parsedBatchSendTargets.emails : undefined,
        targetEmployeeIds: usePasteEmails ? parsedBatchSendTargets.employeeIds : undefined,
        softwareCategories: useCategory ? batchSendSoftwareCategories : undefined,
        text: batchSendText,
        images: batchSendImages.length > 0 ? batchSendImages : undefined,
        groupId:
          useCategory || usePasteEmails
            ? undefined
            : batchSendScope === 'group_all' && batchSendSelectedGroupIds.length === 1
              ? batchSendSelectedGroupIds[0]
              : batchSendScope !== 'group_all'
                ? batchSendGroupInfo.id
                : undefined,
        config: batchSendDraft,
      });
      if (res?.state) setPoolState(res.state);
      if (res?.started) {
        message.success(res.message || '已启动滑动并发群发');
        setBatchSendModalOpen(false);
      } else {
        message.warning(res?.message || '未能启动滑动并发群发');
      }
    } catch (err: any) {
      message.error(`启动失败: ${err?.message || String(err)}`);
    } finally {
      setBatchSendSubmitting(false);
    }
  };

  const handleStopBatchSend = async (skipSlotKey?: string) => {
    try {
      const next = await IPC.send('musePoolStopBatchSend', skipSlotKey ? { skipSlotKey } : undefined);
      if (next) setPoolState(next);
      message.info(skipSlotKey ? '已通知跳过当前窗口' : '已通知停止后续排队，等待当前窗口收尾');
    } catch {}
  };

  const handleRetryBatchSend = async () => {
    setBatchSendSubmitting(true);
    try {
      const res = await IPC.send('musePoolRetryBatchSend');
      if (res?.state) setPoolState(res.state);
      if (res?.started) {
        message.success(res.message || '已启动未成功账号重试群发');
      } else {
        message.warning(res?.message || '无法启动重试');
      }
    } catch (err: any) {
      message.error(err?.message || '启动重试失败');
    } finally {
      setBatchSendSubmitting(false);
    }
  };

  const isWorkerCandidateForAutoAssign = useCallback(
    (w: MuseWorkerCard, includeUnlockedDetected: boolean) => {
      if (w.archiveKind) return false;
      if (w.manualEmployeeName) return false;
      if (w.pendingVerifyEmployeeName) return false;
      if (!includeUnlockedDetected && w.detectedEmployeeName) return false;
      return true;
    },
    [],
  );

  const autoAssignCandidatesMap = useMemo(() => {
    const inc = autoAssignDraft.includeUnlockedDetected !== false;
    const allList = activeWorkers.filter((w) => isWorkerCandidateForAutoAssign(w, inc));
    const scopedGrp = activeGroupInfo.isArchive ? allGroupInfo : activeGroupInfo;
    const groupList = scopedGrp.workers.filter((w) => isWorkerCandidateForAutoAssign(w, inc));
    const checkedList = scopedGrp.checkedWorkers.filter((w) => isWorkerCandidateForAutoAssign(w, inc));
    return {
      all_unassigned: allList,
      active_group: groupList,
      checked: checkedList,
    };
  }, [
    activeWorkers,
    activeGroupInfo,
    allGroupInfo,
    autoAssignDraft.includeUnlockedDetected,
    isWorkerCandidateForAutoAssign,
  ]);

  const scopeAllAutoAssignCandidates = useMemo(() => {
    const raw = autoAssignCandidatesMap[autoAssignScope] || [];
    return [...raw].sort((a, b) => {
      const aOpen = Boolean(a.online || a.browserOpen) ? 1 : 0;
      const bOpen = Boolean(b.online || b.browserOpen) ? 1 : 0;
      return bOpen - aOpen;
    });
  }, [autoAssignCandidatesMap, autoAssignScope]);

  const selectedAutoAssignCandidates = useMemo(() => {
    const limit = Number(autoAssignDraft.maxAssignCount) || 0;
    return limit > 0 ? scopeAllAutoAssignCandidates.slice(0, limit) : scopeAllAutoAssignCandidates;
  }, [scopeAllAutoAssignCandidates, autoAssignDraft.maxAssignCount]);

  const selectedAutoAssignOpenCount = useMemo(
    () => selectedAutoAssignCandidates.filter((w) => w.online || w.browserOpen).length,
    [selectedAutoAssignCandidates],
  );
  const selectedAutoAssignClosedCount =
    selectedAutoAssignCandidates.length - selectedAutoAssignOpenCount;

  const pendingVerifyWorkers = useMemo(
    () =>
      activeWorkers.filter((w) => !w.manualEmployeeName && Boolean(w.pendingVerifyEmployeeName)),
    [activeWorkers],
  );

  const handlePreviewSheetSync = useCallback(async (customUrl?: string, silent?: boolean) => {
    const url = String(customUrl ?? autoAssignDraft.onlineSheetUrl ?? DEFAULT_ONLINE_SHEET_URL).trim();
    setSheetSyncLoading(true);
    try {
      const res = await IPC.send('musePoolPreviewSheetSync', { sheetUrl: url });
      setSheetSyncPreview(res);
      if (!silent) {
        if (res.ok) message.success(res.message);
        else message.warning(res.message);
      }
    } catch (err: any) {
      if (!silent) message.error(`同步在线总表失败：${err?.message || err}`);
    } finally {
      setSheetSyncLoading(false);
    }
  }, [autoAssignDraft.onlineSheetUrl]);

  const openAutoAssignModal = useCallback(() => {
    const cfg = poolState?.autoAssignConfig
      ? { ...DEFAULT_UI_AUTO_ASSIGN_CONFIG, ...poolState.autoAssignConfig }
      : DEFAULT_UI_AUTO_ASSIGN_CONFIG;
    setAutoAssignDraft(cfg);
    if (
      activeGroupInfo.checkedWorkers.some(
        (w) => !w.manualEmployeeName && !w.pendingVerifyEmployeeName,
      )
    ) {
      setAutoAssignScope('checked');
    } else {
      setAutoAssignScope('all_unassigned');
    }
    setAutoAssignModalOpen(true);
    if (cfg.syncOnlineSheet) {
      void handlePreviewSheetSync(cfg.onlineSheetUrl, true);
    }
  }, [poolState?.autoAssignConfig, activeGroupInfo.checkedWorkers, handlePreviewSheetSync]);

  const handleStartAutoAssign = useCallback(async () => {
    const targetKeys = selectedAutoAssignCandidates.map((w) => w.key);
    if (targetKeys.length === 0) {
      message.warning('当前所选范围内没有待分配工号的账号');
      return;
    }
    setAutoAssignSubmitting(true);
    try {
      const res = await IPC.send('musePoolStartAutoAssign', {
        targetKeys,
        config: autoAssignDraft,
      });
      setPoolState(res.state);
      if (res.started) {
        message.success(res.message || `已启动自动分配队列（共 ${targetKeys.length} 个账号）`);
        setAutoAssignModalOpen(false);
      } else {
        message.warning(res.message || '未能启动自动分配任务');
      }
    } catch (err: any) {
      message.error(`启动自动分配失败：${err?.message || err}`);
    } finally {
      setAutoAssignSubmitting(false);
    }
  }, [selectedAutoAssignCandidates, autoAssignDraft]);

  const handleStopAutoAssign = useCallback(async (skipSlotKey?: string) => {
    try {
      const next = await IPC.send(
        'musePoolStopAutoAssign',
        skipSlotKey ? { skipSlotKey } : undefined,
      );
      setPoolState(next);
      message.info(skipSlotKey ? '已跳过该卡住窗口' : '已通知停止后续分配队列（进行中的窗口收尾后结束）');
    } catch (err: any) {
      message.error(`操作失败：${err?.message || err}`);
    }
  }, []);

  const handleResolvePendingVerify = useCallback(
    async (key: string, action: 'confirm_lock' | 'release') => {
      try {
        const next = await IPC.send('musePoolResolvePendingVerify', { key, action });
        setPoolState(next);
        message.success(
          action === 'confirm_lock'
            ? '已确认并永久锁定该工号'
            : '已解除该账号待核实标记（原工号仍保留为已用，绝不复用给其他号）',
        );
      } catch (err: any) {
        message.error(`处理待核实工号失败：${err?.message || err}`);
      }
    },
    [],
  );

  const fallbackGroupUi = useMemo(() => createDefaultGroupUiState(), []);

  const latestHandlersRef = useRef({
    workerByKey,
    allGroupInfo,
    displayGroups,
    toggleSelectKeyInGroup,
    handleSaveLockEmployee,
    handleUnlockEmployee,
    handleResolvePendingVerify,
    getEmployeeSelectOptionsFor,
    renderMoveGroupMenu,
    renderSoftGroupMenu,
    renderArchiveMenu,
    handleSetArchiveStatus,
    handleOpenSingleWorker,
    handleReloadSingleWorker,
    handleCloseSingleWorker,
    handleForgetWorker,
    handleFocusWindow,
    handleCopyLastReply,
    handleRespondApproval,
    handleCardSend,
    handlePickImages,
    handlePasteImages,
    handleDropImages,
    removeImageFromTarget,
    clearImagesForTarget,
    patchGroupUi,
    updateGroupDraftRef,
    handleGroupSend,
    openTemplateManager,
    updateSettings,
    openCreateScheduleModal,
    openBatchSendModal,
    openEditScheduleTask,
    handleToggleScheduleTask,
    handleDeleteScheduleTask,
    handleRunScheduleNow,
    formatTaskTargetSummary,
    handleClearGroupSentLogs,
    handleClickMentionWorkerInGroup,
    handleResendTasks,
  });
  latestHandlersRef.current = {
    workerByKey,
    allGroupInfo,
    displayGroups,
    toggleSelectKeyInGroup,
    handleSaveLockEmployee,
    handleUnlockEmployee,
    handleResolvePendingVerify,
    getEmployeeSelectOptionsFor,
    renderMoveGroupMenu,
    renderSoftGroupMenu,
    renderArchiveMenu,
    handleSetArchiveStatus,
    handleOpenSingleWorker,
    handleReloadSingleWorker,
    handleCloseSingleWorker,
    handleForgetWorker,
    handleFocusWindow,
    handleCopyLastReply,
    handleRespondApproval,
    handleCardSend,
    handlePickImages,
    handlePasteImages,
    handleDropImages,
    removeImageFromTarget,
    clearImagesForTarget,
    patchGroupUi,
    updateGroupDraftRef,
    handleGroupSend,
    openTemplateManager,
    updateSettings,
    openCreateScheduleModal,
    openBatchSendModal,
    openEditScheduleTask,
    handleToggleScheduleTask,
    handleDeleteScheduleTask,
    handleRunScheduleNow,
    formatTaskTargetSummary,
    handleClearGroupSentLogs,
    handleClickMentionWorkerInGroup,
    handleResendTasks,
  };

  const workerCardActions = useMemo<WorkerCardStableActions>(
    () => ({
      onToggleCheck: (groupId, key, checked) =>
        latestHandlersRef.current.toggleSelectKeyInGroup(groupId, key, checked),
      onStartEditEmp: (key, currentManualName) => {
        setEmpPendingMap((prev) => ({ ...prev, [key]: currentManualName }));
        setEmpEditingKeys((prev) => {
          const next = new Set(prev);
          next.add(key);
          return next;
        });
      },
      onCancelEditEmp: (key) => {
        setEmpEditingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
        setEmpPendingMap((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      },
      onChangePendingEmp: (key, val) =>
        setEmpPendingMap((prev) => ({ ...prev, [key]: val })),
      onSaveLockEmployee: (key, rawVal) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleSaveLockEmployee(w, rawVal);
      },
      onUnlockEmployee: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleUnlockEmployee(w);
      },
      onResolvePendingVerify: (key, action) => {
        void latestHandlersRef.current.handleResolvePendingVerify(key, action);
      },
      getEmployeeSelectOptionsFor: (key) =>
        latestHandlersRef.current.getEmployeeSelectOptionsFor(key),
      onToggleMovePopover: (popId, open) =>
        setMovePopoverKey(open ? popId : null),
      renderMoveGroupMenu: (targetKeys, currentGroupId) =>
        latestHandlersRef.current.renderMoveGroupMenu(targetKeys, currentGroupId),
      onToggleSoftGroupPopover: (popId, open) =>
        setSoftGroupPopoverKey(open ? popId : null),
      renderSoftGroupMenu: (targetKeys) =>
        latestHandlersRef.current.renderSoftGroupMenu(targetKeys),
      onToggleArchivePopover: (popId, open) =>
        setArchivePopoverKey(open ? popId : null),
      renderArchiveMenu: (targetKeys) =>
        latestHandlersRef.current.renderArchiveMenu(targetKeys),
      onQuickRestoreWorker: (key) => {
        void latestHandlersRef.current.handleSetArchiveStatus([key], null);
      },
      onExpandWorker: (key) => setExpandedWorkerKey(key),
      onOpenSingleWorker: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleOpenSingleWorker(w);
      },
      onReloadSingleWorker: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleReloadSingleWorker(w);
      },
      onCloseSingleWorker: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleCloseSingleWorker(w);
      },
      onForgetWorker: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleForgetWorker(w);
      },
      onFocusWindow: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleFocusWindow(w);
      },
      onCopyLastReply: (key) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (w) latestHandlersRef.current.handleCopyLastReply(w);
      },
      onRespondApproval: (keys, decision) =>
        latestHandlersRef.current.handleRespondApproval(keys, decision),
      onSendCardByKey: async (key, rawText) => {
        const w = latestHandlersRef.current.workerByKey.get(key);
        if (!w) return false;
        return latestHandlersRef.current.handleCardSend(w, rawText);
      },
      onPickImages: (target) => latestHandlersRef.current.handlePickImages(target),
      onPasteImages: (e, target) => latestHandlersRef.current.handlePasteImages(e, target),
      onDropImages: (e, target) => latestHandlersRef.current.handleDropImages(e, target),
      onPreviewImage: (img) => setPreviewImageItem(img),
      onRemoveImage: (target, id) => latestHandlersRef.current.removeImageFromTarget(target, id),
      onClearImages: (target) => latestHandlersRef.current.clearImagesForTarget(target),
      onResendTasks: (keys, runId) => latestHandlersRef.current.handleResendTasks(keys, runId),
    }),
    [],
  );

  const groupComposerActions = useMemo<GroupComposerStableActions>(
    () => ({
      onPatchGroupUi: (groupId, updater) =>
        latestHandlersRef.current.patchGroupUi(groupId, updater),
      onDraftChange: (groupId, val) =>
        latestHandlersRef.current.updateGroupDraftRef(groupId, val),
      onSendGroup: async (groupId, rawText) => {
        const gInfo = [
          latestHandlersRef.current.allGroupInfo,
          ...latestHandlersRef.current.displayGroups,
        ].find((g) => g.id === groupId);
        if (!gInfo) return false;
        return latestHandlersRef.current.handleGroupSend(gInfo, rawText);
      },
      onOpenTemplateManager: () => latestHandlersRef.current.openTemplateManager(),
      onUpdateSettings: (patch) => latestHandlersRef.current.updateSettings(patch),
      onOpenCreateSchedule: (groupId) => {
        const gInfo = [
          latestHandlersRef.current.allGroupInfo,
          ...latestHandlersRef.current.displayGroups,
        ].find((g) => g.id === groupId);
        if (gInfo) latestHandlersRef.current.openCreateScheduleModal(gInfo);
      },
      onOpenBatchSend: (groupId) => latestHandlersRef.current.openBatchSendModal(groupId),
      onOpenEditScheduleTask: (task) => latestHandlersRef.current.openEditScheduleTask(task),
      onToggleScheduleTask: (id, enabled) =>
        latestHandlersRef.current.handleToggleScheduleTask(id, enabled),
      onDeleteScheduleTask: (id) => latestHandlersRef.current.handleDeleteScheduleTask(id),
      onRunScheduleNow: (task) => latestHandlersRef.current.handleRunScheduleNow(task),
      formatTaskTargetSummary: (task, gInfo) =>
        latestHandlersRef.current.formatTaskTargetSummary(task, gInfo),
      onClearGroupSentLogs: (groupId) =>
        latestHandlersRef.current.handleClearGroupSentLogs(groupId),
      onClickMentionWorkerInGroup: (groupId, w, e) =>
        latestHandlersRef.current.handleClickMentionWorkerInGroup(groupId, w, e),
      onPickImages: (target) => latestHandlersRef.current.handlePickImages(target),
      onPasteImages: (e, target) => latestHandlersRef.current.handlePasteImages(e, target),
      onDropImages: (e, target) => latestHandlersRef.current.handleDropImages(e, target),
      onPreviewImage: (img) => setPreviewImageItem(img),
      onRemoveImage: (target, id) => latestHandlersRef.current.removeImageFromTarget(target, id),
      onClearImages: (target) => latestHandlersRef.current.clearImagesForTarget(target),
    }),
    [setPreviewImageItem],
  );

  const renderWorkerCard = (w: MuseWorkerCard, gInfo: DisplayGroupInfo) => {
    const ui = groupUiMap[gInfo.id] || fallbackGroupUi;
    const workerGid = w.groupId || UNGROUPED_ID;
    const workerGroupMeta = groupMetaById.get(workerGid) || {
      name: '未分组',
      tagColor: 'default',
      isUngrouped: true,
    };
    return (
      <WorkerCardItem
        key={w.key}
        worker={w}
        groupId={gInfo.id}
        groupName={gInfo.name}
        groupTagColor={gInfo.tagColor}
        isUngrouped={gInfo.isUngrouped}
        workerGroupId={workerGid}
        workerGroupName={workerGroupMeta.name}
        workerGroupTagColor={workerGroupMeta.tagColor}
        workerIsUngrouped={workerGroupMeta.isUngrouped}
        isChecked={ui.selectedKeys.has(w.key)}
        isFlashing={flashHighlightKey === w.key}
        isEditingEmp={empEditingKeys.has(w.key)}
        pendingEmpVal={empPendingMap[w.key]}
        conflictPeersText={conflictPeersTextMap.get(w.key) || ''}
        isMovePopoverOpen={movePopoverKey === `card:${w.key}`}
        isSoftGroupPopoverOpen={softGroupPopoverKey === `card:${w.key}`}
        isArchivePopoverOpen={archivePopoverKey === `card:${w.key}`}
        isApproving={Boolean(approvingMap[w.key])}
        isCardSending={Boolean(cardSendingMap[w.key])}
        cardImages={cardImagesMap[w.key] || EMPTY_IMAGES}
        draftSyncVersion={cardDraftSyncMap[w.key] || 0}
        cardChatHeight={cardChatHeight}
        chatFontSize={chatFontSize}
        quickTemplates={poolState?.quickTemplates || EMPTY_TEMPLATES}
        selectedTaskRun={selectedTaskRun}
        showEmptyTaskLine={taskBucketFilter === 'none' || Boolean(selectedTaskRun)}
        cardDomRefs={cardDomRefs}
        cardDraftRef={cardDraftRef}
        actions={workerCardActions}
      />
    );
  };

  // 每个分组各自完全独立的信息对话框（文字草稿、图片、发送模式、@指定员工、本组发送记录、本组定时任务均严格隔离，并采用 Memo 局部状态隔离，打字 0 卡顿）
  const renderGroupComposer = (gInfo: DisplayGroupInfo, isSplitPanel = false) => {
    const ui = groupUiMap[gInfo.id] || fallbackGroupUi;
    return (
      <GroupComposerPanel
        key={gInfo.id}
        gInfo={gInfo}
        ui={ui}
        isSplitPanel={isSplitPanel}
        quickTemplates={poolState?.quickTemplates || EMPTY_TEMPLATES}
        staggerEnabled={settings.staggerEnabled}
        staggerMs={settings.staggerMs}
        scheduleRunningId={scheduleRunningId}
        groupDraftRef={groupDraftRef}
        actions={groupComposerActions}
      />
    );
  };

  const activeGroupUi = groupUiMap[activeGroupInfo.id] || fallbackGroupUi;
  const isSingleRowSplit =
    groupViewMode === 'split' && splitGroupCols > 1 && splitVisibleGroups.length <= splitGroupCols;

  return (
    <div
      className="muse-pool-root muse-pool-scope"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 16px)',
        gap: 8,
        overflow: 'hidden',
      }}
    >
      <style>{`
        @keyframes museTypingDotBounce {
          0%, 80%, 100% { transform: translateY(0); opacity: 0.35; }
          40% { transform: translateY(-3px); opacity: 1; }
        }
        .muse-typing-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          display: inline-block;
          background: currentColor;
          animation: museTypingDotBounce 1.25s infinite ease-in-out both;
        }
        .muse-typing-dot:nth-child(1) { animation-delay: 0s; }
        .muse-typing-dot:nth-child(2) { animation-delay: 0.2s; }
        .muse-typing-dot:nth-child(3) { animation-delay: 0.4s; }
        @keyframes museApprovalPulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.55); }
          50% { box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.28); }
        }
        .muse-approval-pulse {
          animation: museApprovalPulse 1.6s infinite ease-in-out;
        }

        /* ============================================================================
         * MusePool 独立局部样式系统（方案 A：四类语义 + 连体拆分按钮）
         * 通过双类名 (.muse-pool-root.muse-pool-scope / .muse-pool-popover / .muse-pool-modal)
         * 仅在本页彻底覆盖 global.less 的全绿 !important 样式，软件其余页面保持原样零影响。
         * ============================================================================ */

        /* 1. 基础按钮重置：干净白底深字灰框（覆盖 global.less 的 #baffb65d 全绿胶囊） */
        .muse-pool-root.muse-pool-scope .ant-btn,
        .muse-pool-popover.muse-pool-popover .ant-btn {
          height: auto !important;
          min-height: 28px !important;
          padding: 0 11px !important;
          border-radius: 6px !important;
          font-weight: 500 !important;
          font-size: 12px !important;
          gap: 5px !important;
          background-color: #ffffff !important;
          border: 1px solid #d9d9d9 !important;
          color: #1f2937 !important;
          box-shadow: 0 1px 1px rgba(0, 0, 0, 0.03) !important;
          transition: all 0.15s ease !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn .ant-btn-icon,
        .muse-pool-popover.muse-pool-popover .ant-btn .ant-btn-icon {
          margin-inline-end: 0 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-sm,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-sm {
          height: 27px !important;
          min-height: 27px !important;
          padding: 0 10px !important;
          font-size: 12px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-xs,
        .muse-pool-popover.muse-pool-popover .ant-btn.mp-btn-xs {
          height: 23px !important;
          min-height: 23px !important;
          padding: 0 7px !important;
          font-size: 11.5px !important;
          border-radius: 5px !important;
        }
        .muse-pool-popover.muse-pool-popover .ant-btn.mp-archive-option {
          height: auto !important;
          min-height: 52px !important;
          padding: 6px 9px !important;
          white-space: normal;
        }
        .muse-pool-root.muse-pool-scope .ant-btn:not(:disabled):hover,
        .muse-pool-popover.muse-pool-popover .ant-btn:not(:disabled):hover {
          background-color: #f8fbff !important;
          border-color: #1677ff !important;
          color: #1677ff !important;
          box-shadow: 0 1px 3px rgba(22, 119, 255, 0.14) !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn:disabled,
        .muse-pool-popover.muse-pool-popover .ant-btn:disabled {
          background-color: #f1f5f9 !important;
          border-color: #e2e8f0 !important;
          color: #94a3b8 !important;
          box-shadow: none !important;
          cursor: not-allowed !important;
        }

        /* 图标按钮与无框文字/链接按钮恢复透明 */
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-icon-only:not(.mp-btn-exec-default) {
          width: 24px !important;
          min-width: 24px !important;
          padding: 0 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-default.ant-btn-icon-only {
          width: 28px !important;
          min-width: 28px !important;
          padding: 0 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-text,
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-link,
        .muse-pool-root.muse-pool-scope .ant-btn.btn-plain,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-text,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-link {
          background-color: transparent !important;
          border-color: transparent !important;
          box-shadow: none !important;
          color: #475569 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-text:not(:disabled):hover,
        .muse-pool-root.muse-pool-scope .ant-btn.btn-plain:not(:disabled):hover,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-text:not(:disabled):hover {
          background-color: #f1f5f9 !important;
          border-color: transparent !important;
          color: #0f172a !important;
          box-shadow: none !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-link:not(:disabled):hover,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-link:not(:disabled):hover {
          background-color: transparent !important;
          border-color: transparent !important;
          color: #1677ff !important;
          box-shadow: none !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-text.ant-btn-dangerous,
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-link.ant-btn-dangerous,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-text.ant-btn-dangerous,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-link.ant-btn-dangerous {
          background-color: transparent !important;
          border-color: transparent !important;
          color: #dc2626 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-text.ant-btn-dangerous:not(:disabled):hover,
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-link.ant-btn-dangerous:not(:disabled):hover {
          background-color: #fef2f2 !important;
          border-color: transparent !important;
          color: #b91c1c !important;
        }

        /* 2. ⚡ 立即执行：主执行（实心蓝） & @指定暖橙 */
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-primary:not(.ant-btn-dangerous):not(.ant-btn-background-ghost),
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-primary,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-primary:not(.ant-btn-dangerous):not(.ant-btn-background-ghost),
        .muse-pool-popover.muse-pool-popover .ant-btn.mp-btn-exec-primary {
          background-color: #1677ff !important;
          border-color: #1677ff !important;
          color: #ffffff !important;
          font-weight: 600 !important;
          box-shadow: 0 1px 2px rgba(22, 119, 255, 0.22) !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-primary:not(.ant-btn-dangerous):not(.ant-btn-background-ghost):not(:disabled):hover,
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-primary:not(:disabled):hover,
        .muse-pool-popover.muse-pool-popover .ant-btn.mp-btn-exec-primary:not(:disabled):hover {
          background-color: #4096ff !important;
          border-color: #4096ff !important;
          color: #ffffff !important;
          box-shadow: 0 2px 6px rgba(22, 119, 255, 0.28) !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-primary:disabled {
          background-color: #e2e8f0 !important;
          border-color: #cbd5e1 !important;
          color: #94a3b8 !important;
          box-shadow: none !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-primary.ant-btn-background-ghost,
        .muse-pool-popover.muse-pool-popover .ant-btn.ant-btn-primary.ant-btn-background-ghost {
          background-color: #eff6ff !important;
          border-color: #60a5fa !important;
          color: #1d4ed8 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-mention {
          background: linear-gradient(135deg, #ea580c, #d97706) !important;
          border-color: #ea580c !important;
          color: #ffffff !important;
          font-weight: 600 !important;
          box-shadow: 0 1px 3px rgba(234, 88, 12, 0.28) !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-exec-mention:not(:disabled):hover {
          filter: brightness(1.06);
          border-color: #f97316 !important;
          color: #ffffff !important;
        }

        /* 危险动作（普通柔红 / primary 实心红） */
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-dangerous:not(.ant-btn-text):not(.ant-btn-link):not(.ant-btn-primary) {
          background-color: #fff1f0 !important;
          border-color: #ffa39e !important;
          color: #cf1322 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-dangerous:not(.ant-btn-text):not(.ant-btn-link):not(.ant-btn-primary):not(:disabled):hover {
          background-color: #ffccc7 !important;
          border-color: #ff4d4f !important;
          color: #a8071a !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-primary.ant-btn-dangerous {
          background-color: #ef4444 !important;
          border-color: #ef4444 !important;
          color: #ffffff !important;
          font-weight: 600 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.ant-btn-primary.ant-btn-dangerous:not(:disabled):hover {
          background-color: #f87171 !important;
          border-color: #f87171 !important;
          color: #ffffff !important;
        }

        /* 3. 🪟 打开独立向导弹窗台（靛紫系 + 「弹窗」微章） */
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-primary {
          background: linear-gradient(180deg, #eef2ff 0%, #e0e7ff 100%) !important;
          border-color: #818cf8 !important;
          color: #3730a3 !important;
          font-weight: 600 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-primary:not(:disabled):hover {
          background: #e0e7ff !important;
          border-color: #6366f1 !important;
          color: #312e81 !important;
          box-shadow: 0 2px 6px rgba(99, 102, 241, 0.18) !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-subtle {
          background-color: #fafaff !important;
          border-color: #c7d2fe !important;
          color: #4338ca !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-subtle.is-active {
          background-color: #eef2ff !important;
          border-color: #818cf8 !important;
          color: #3730a3 !important;
          font-weight: 600 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-subtle:not(:disabled):hover {
          background-color: #eef2ff !important;
          border-color: #818cf8 !important;
          color: #3730a3 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-dashed {
          background-color: #ffffff !important;
          border: 1px dashed #cbd5e1 !important;
          color: #475569 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-dashed:not(:disabled):hover {
          border-color: #6366f1 !important;
          color: #4338ca !important;
          background-color: #fafaff !important;
        }
        .muse-pool-root.muse-pool-scope .mp-badge-modal {
          display: inline-block;
          font-size: 10px;
          padding: 0 4px;
          border-radius: 4px;
          background: rgba(79, 70, 229, 0.12);
          color: #4338ca;
          line-height: 15px;
          font-weight: 600;
        }

        /* 4. 🎛️ 下拉展开菜单按钮（白底 + 右侧分割三角格） */
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-menu-pop {
          background-color: #ffffff !important;
          border-color: #d9d9d9 !important;
          color: #334155 !important;
          padding: 0 0 0 9px !important;
          overflow: hidden !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-menu-pop.mp-btn-xs {
          padding: 0 0 0 6px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-menu-pop.is-open {
          border-color: #1677ff !important;
          color: #1677ff !important;
          background-color: #f8fbff !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-menu-pop:not(:disabled):hover {
          border-color: #94a3b8 !important;
          color: #0f172a !important;
          background-color: #ffffff !important;
        }
        .muse-pool-root.muse-pool-scope .mp-btn-menu-pop .mp-caret-zone {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          align-self: stretch;
          padding: 0 7px;
          margin-left: 2px;
          border-left: 1px solid #e5e7eb;
          background: #f8fafc;
          color: #64748b;
          font-size: 10px;
          line-height: 1;
        }
        .muse-pool-root.muse-pool-scope .mp-btn-menu-pop.mp-btn-xs .mp-caret-zone {
          padding: 0 5px;
        }
        .muse-pool-root.muse-pool-scope .mp-btn-menu-pop:hover .mp-caret-zone,
        .muse-pool-root.muse-pool-scope .mp-btn-menu-pop.is-open .mp-caret-zone {
          background: #eff6ff;
          color: #1677ff;
        }

        /* 5. 🔀 连体拆分按钮：左立即执行 + 右分批调参 */
        .muse-pool-root.muse-pool-scope .mp-split-wrap {
          display: inline-flex;
          align-items: center;
          border-radius: 6px;
          overflow: hidden;
          border: 1px solid #1677ff;
          box-shadow: 0 1px 2px rgba(22, 119, 255, 0.16);
          height: 27px;
        }
        .muse-pool-root.muse-pool-scope .mp-split-wrap.is-disabled {
          border-color: #cbd5e1;
          box-shadow: none;
        }
        .muse-pool-root.muse-pool-scope .mp-split-wrap.mp-split-compact {
          height: 23px;
          border-radius: 5px;
        }
        .muse-pool-root.muse-pool-scope .mp-split-left {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          height: 100%;
          padding: 0 10px;
          background: #1677ff;
          color: #ffffff;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          border: none;
          outline: none;
          white-space: nowrap;
          transition: background 0.15s ease;
        }
        .muse-pool-root.muse-pool-scope .mp-split-compact .mp-split-left {
          padding: 0 7px;
          font-size: 11.5px;
          gap: 4px;
        }
        .muse-pool-root.muse-pool-scope .mp-split-left:not(:disabled):hover {
          background: #4096ff;
        }
        .muse-pool-root.muse-pool-scope .mp-split-left:disabled {
          background: #e2e8f0;
          color: #94a3b8;
          cursor: not-allowed;
        }
        .muse-pool-root.muse-pool-scope .mp-split-right {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          height: 100%;
          padding: 0 8px;
          background: #eff6ff;
          color: #1d4ed8;
          font-size: 11.5px;
          font-weight: 500;
          cursor: pointer;
          border: none;
          border-left: 1px solid rgba(22, 119, 255, 0.35);
          outline: none;
          white-space: nowrap;
          transition: background 0.15s ease;
        }
        .muse-pool-root.muse-pool-scope .mp-split-compact .mp-split-right {
          padding: 0 6px;
          font-size: 11px;
        }
        .muse-pool-root.muse-pool-scope .mp-split-right:hover {
          background: #dbeafe;
        }

        /* 6. ☑️ 连体紧凑勾选槽 */
        .muse-pool-root.muse-pool-scope .mp-compact-seg {
          display: inline-flex;
          align-items: center;
          background: #f1f5f9;
          padding: 2px;
          border-radius: 6px;
          border: 1px solid #e2e8f0;
          gap: 2px;
        }
        .muse-pool-root.muse-pool-scope .mp-compact-seg-btn {
          height: 21px;
          padding: 0 8px;
          border-radius: 4px;
          border: none;
          background: transparent;
          color: #475569;
          font-size: 11.5px;
          font-weight: 500;
          cursor: pointer;
          white-space: nowrap;
          transition: all 0.12s ease;
        }
        .muse-pool-root.muse-pool-scope .mp-compact-seg-btn.is-xs {
          height: 19px;
          padding: 0 6px;
          font-size: 11px;
        }
        .muse-pool-root.muse-pool-scope .mp-compact-seg-btn:hover {
          background: #ffffff;
          color: #0f172a;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
        }

        /* 7. 工具栏下拉框 / 底部话术标签 / 折叠纯文本按钮 */
        .muse-pool-root.muse-pool-scope .mp-toolbar-select.ant-select-sm .ant-select-selector {
          height: 27px !important;
          border-radius: 6px !important;
          display: flex !important;
          align-items: center !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-composer-img {
          height: 100% !important;
          min-height: 46px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-composer-img.has-images {
          border-color: #1677ff !important;
          color: #1677ff !important;
          background-color: #eff6ff !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-composer-send {
          height: auto !important;
          min-height: 29px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-collapse-text {
          height: 24px !important;
          min-height: 24px !important;
          padding: 0 6px !important;
          color: #64748b !important;
          font-size: 11.5px !important;
        }
        .muse-pool-root.muse-pool-scope .mp-tpl-tag {
          border-color: #e2e8f0;
          transition: all 0.12s ease;
        }
        .muse-pool-root.muse-pool-scope .mp-tpl-tag:not(.is-active):hover {
          color: #1677ff;
          border-color: #93c5fd;
          background: #eff6ff;
        }

        /* 8. MusePool 专属弹窗按钮重置（与方案 A 一致，告别亮绿确认框与绿框悬停） */
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-sm {
          height: 26px !important;
          padding: 0 9px !important;
          border-radius: 6px !important;
          font-size: 12px !important;
        }
        .muse-pool-modal.muse-pool-modal.muse-pool-modal.muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn:not(.ant-btn-primary):not(.ant-btn-dangerous):not(.ant-btn-text):not(.ant-btn-link):not(:disabled):hover {
          background-color: #f8fbff !important;
          border-color: #1677ff !important;
          color: #1677ff !important;
        }
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-primary:not(.ant-btn-dangerous):not(.ant-btn-background-ghost) {
          background-color: #1677ff !important;
          border-color: #1677ff !important;
          color: #ffffff !important;
        }
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-primary:not(.ant-btn-dangerous):not(.ant-btn-background-ghost):not(:disabled):hover {
          background-color: #4096ff !important;
          border-color: #4096ff !important;
          color: #ffffff !important;
        }
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-primary.ant-btn-background-ghost {
          background-color: #eff6ff !important;
          border-color: #60a5fa !important;
          color: #1d4ed8 !important;
        }
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-text,
        .muse-pool-modal.muse-pool-modal .ant-modal-content .ant-btn.ant-btn-link {
          background-color: transparent !important;
          border-color: transparent !important;
          box-shadow: none !important;
        }

        /* 暗色主题兼容 */
        body[theme='dark'] .muse-pool-root.muse-pool-scope .ant-btn:not(.ant-btn-primary):not(.mp-btn-exec-primary):not(.mp-btn-exec-mention):not(.mp-btn-modal-primary):not(.mp-btn-modal-subtle):not(.ant-btn-text):not(.ant-btn-link):not(.ant-btn-dangerous),
        body[theme='dark'] .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-menu-pop,
        body[theme='dark'] .muse-pool-root.muse-pool-scope .ant-btn.mp-btn-modal-dashed,
        body[theme='dark'] .muse-pool-popover.muse-pool-popover .ant-btn:not(.ant-btn-primary):not(.ant-btn-text):not(.ant-btn-link) {
          background-color: #1e293b !important;
          border-color: #334155 !important;
          color: #e2e8f0 !important;
        }
        body[theme='dark'] .muse-pool-root.muse-pool-scope .mp-btn-menu-pop .mp-caret-zone {
          background: #0f172a;
          border-left-color: #334155;
          color: #94a3b8;
        }
        body[theme='dark'] .muse-pool-root.muse-pool-scope .mp-compact-seg {
          background: #0f172a;
          border-color: #334155;
        }
        body[theme='dark'] .muse-pool-root.muse-pool-scope .mp-compact-seg-btn {
          color: #cbd5e1;
        }
        body[theme='dark'] .muse-pool-root.muse-pool-scope .mp-compact-seg-btn:hover {
          background: #1e293b;
          color: #ffffff;
        }
        body[theme='dark'] .muse-pool-root.muse-pool-scope .mp-split-right {
          background: #1e3a8a;
          color: #dbeafe;
        }

        /* 4. 全局排版与控件字号规范（统一 14/13 标题 · 12 正文与控件 · 11 辅助微字，消除大小粗细混杂） */
        .muse-pool-root.muse-pool-scope {
          font-size: 12px;
        }
        .muse-pool-root.muse-pool-scope .ant-segmented {
          font-size: 12px !important;
          padding: 2px !important;
          border-radius: 7px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-segmented .ant-segmented-item {
          font-size: 12px !important;
          font-weight: 400 !important;
          color: #475569 !important;
          border-radius: 5px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-segmented .ant-segmented-item-selected {
          font-weight: 600 !important;
          color: #0f172a !important;
        }
        .muse-pool-root.muse-pool-scope .ant-segmented.ant-segmented-sm .ant-segmented-item-label {
          min-height: 22px !important;
          line-height: 22px !important;
          padding: 0 9px !important;
          font-size: 12px !important;
        }
        .muse-pool-root.muse-pool-scope aside .ant-segmented.ant-segmented-sm .ant-segmented-item-label {
          min-height: 20px !important;
          line-height: 20px !important;
          padding: 0 7px !important;
          font-size: 11.5px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-select-sm .ant-select-selector,
        .muse-pool-root.muse-pool-scope .ant-select-sm .ant-select-selection-item,
        .muse-pool-root.muse-pool-scope .ant-input-sm,
        .muse-pool-root.muse-pool-scope .ant-input-affix-wrapper-sm,
        .muse-pool-root.muse-pool-scope .ant-input-affix-wrapper-sm .ant-input {
          font-size: 12px !important;
          font-weight: 400 !important;
        }
        .muse-pool-root.muse-pool-scope .ant-select-sm .ant-select-selector,
        .muse-pool-root.muse-pool-scope .ant-input-affix-wrapper-sm {
          min-height: 27px !important;
          border-radius: 6px !important;
        }
        .muse-pool-root.muse-pool-scope .ant-tag {
          font-size: 12px !important;
          font-weight: 500;
          line-height: 20px;
          border-radius: 6px;
        }
        .muse-pool-root.muse-pool-scope .mp-compact-seg-btn {
          font-size: 12px !important;
          font-weight: 400 !important;
          height: 25px !important;
          line-height: 23px !important;
          padding: 0 8px !important;
        }
        .muse-pool-root.muse-pool-scope .mp-split-left,
        .muse-pool-root.muse-pool-scope .mp-split-right {
          height: 27px !important;
          font-size: 12px !important;
        }
      `}</style>
      <div style={{ display: 'flex', flex: 1, minHeight: 0, gap: 8, overflow: 'hidden' }}>
        {/* 左侧可收起工作台：账号分组 + 后台并发进度 + 员工总览列表（彻底解放右侧中间对话区） */}
        {!sidebarCollapsed && (
          <aside
            style={{
              width: 284,
              minWidth: 284,
              height: '100%',
              background: token.colorBgContainer,
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadiusLG,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              flexShrink: 0,
            }}
          >
            {/* 左栏头部 */}
            <div
              style={{
                padding: '8px 10px',
                borderBottom: `1px solid ${token.colorBorderSecondary}`,
                background: token.colorFillAlter,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                flexShrink: 0,
              }}
            >
              <Space size={6}>
                <Badge status={poolState?.serverListening ? 'success' : 'error'} />
                <Text strong style={{ fontSize: 13 }}>Muse 工作台</Text>
                <Text type="secondary" style={{ fontSize: 11 }}>
                  在线 {globalStats.online}/{globalStats.total}
                </Text>
              </Space>
              <Tooltip title="收起左侧边栏，让右侧对话卡片区铺满全宽">
                <Button
                  size="small"
                  className="mp-btn-xs"
                  onClick={() => setSidebarCollapsed(true)}
                  style={{ fontSize: 11, paddingInline: 6 }}
                >
                  ◂ 收起
                </Button>
              </Tooltip>
            </div>

            {/* 左栏可滚动筛选与工作台内容区（漏斗顺序：账号分组 → 在线状态 → 最近任务结果 → 搜索与工号/邮箱筛选） */}
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
            {/* 左栏 1：账号分组列表 */}
            <div
              style={{
                padding: '7px 10px',
                borderBottom: `1px solid ${token.colorBorderSecondary}`,
                flexShrink: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 6,
                }}
              >
                <Text strong style={{ fontSize: 12 }}>📂 账号分组</Text>
                <Space size={4}>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => openCreateGroupModal()}
                    style={{ padding: 0, height: 18, fontSize: 11 }}
                  >
                    + 新建
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => {
                      if (customGroups.length === 0) {
                        openCreateGroupModal();
                        return;
                      }
                      const target = !activeGroupInfo.isUngrouped ? activeGroupInfo.id : customGroups[0].id;
                      openEditGroupModal(target);
                    }}
                    style={{ padding: 0, height: 18, fontSize: 11 }}
                  >
                    分配
                  </Button>
                </Space>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, maxHeight: 112, overflowY: 'auto' }}>
                {[allGroupInfo, ...displayGroups, archiveGroupInfo].map((gInfo) => {
                  const isActive = gInfo.id === activeGroupInfo.id;
                  const archiveHasItems = Boolean(gInfo.isArchive && gInfo.stats.total > 0);
                  return (
                    <div
                      key={gInfo.id}
                      onClick={() => {
                        if ((gInfo.isVirtualAll || gInfo.isArchive) && groupViewMode === 'split') {
                          updateSettings({ activeGroupId: gInfo.id, groupViewMode: 'tabs' });
                          return;
                        }
                        updateSettings({ activeGroupId: gInfo.id });
                        if (groupViewMode === 'split') {
                          if (gInfo.isUngrouped && !showEmptyUngroupedInSplit && gInfo.workers.length === 0) {
                            setShowEmptyUngroupedInSplit(true);
                          }
                          window.requestAnimationFrame(() => {
                            splitGroupDomRefs.current[gInfo.id]?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'nearest',
                            });
                          });
                        }
                      }}
                      style={{
                        padding: '3px 8px',
                        borderRadius: 999,
                        fontSize: 11.5,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        border: `1px solid ${
                          isActive
                            ? gInfo.isArchive
                              ? gInfo.accentColor
                              : token.colorPrimary
                            : archiveHasItems
                              ? '#ffa39e'
                              : token.colorBorderSecondary
                        }`,
                        background: isActive
                          ? gInfo.isArchive
                            ? token.colorErrorBg
                            : token.colorPrimaryBg
                          : archiveHasItems
                            ? token.colorErrorBg
                            : token.colorFillAlter,
                        color: isActive
                          ? gInfo.isArchive
                            ? gInfo.accentColor
                            : token.colorPrimaryText
                          : archiveHasItems
                            ? '#cf1322'
                            : token.colorText,
                        fontWeight: isActive ? 600 : 400,
                      }}
                    >
                      <span>{gInfo.name}</span>
                      <span style={{ fontSize: 10.5, opacity: 0.78 }}>
                        {gInfo.isArchive ? `${gInfo.stats.total}` : `${gInfo.stats.online}/${gInfo.stats.total}`}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 左栏 1.2：在线状态筛选 */}
            <div
              style={{
                padding: '7px 10px',
                borderBottom: `1px solid ${token.colorBorderSecondary}`,
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <Text strong style={{ fontSize: 12 }}>🟢 在线状态</Text>
                <Tooltip title="关闭时只显示已打开浏览器/在线的窗口卡片；打开后显示本组全部账号（含未开窗）">
                  <Space size={4}>
                    <Switch
                      size="small"
                      checked={showClosedCards}
                      onChange={(checked) => setShowClosedCards(checked)}
                    />
                    <span style={{ fontSize: 11, color: '#64748b' }}>显示未开窗({activeGroupInfo.stats.offline})</span>
                  </Space>
                </Tooltip>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {(
                  [
                    { val: 'all' as StatusFilter, label: `全部 ${activeGroupInfo.stats.total}` },
                    { val: 'online_idle' as StatusFilter, label: `待命 ${activeGroupInfo.stats.onlineIdle}` },
                    { val: 'working' as StatusFilter, label: `回复中 ${activeGroupInfo.stats.working}` },
                    ...(activeGroupInfo.stats.approval > 0 || activeGroupUi.statusFilter === 'approval'
                      ? [{ val: 'approval' as StatusFilter, label: `🖐️需批 ${activeGroupInfo.stats.approval}` }]
                      : []),
                    { val: 'offline' as StatusFilter, label: `未连 ${activeGroupInfo.stats.offline}` },
                  ] as const
                ).map((item) => {
                  const active = activeGroupUi.statusFilter === item.val;
                  return (
                    <button
                      key={item.val}
                      type="button"
                      onClick={() => patchGroupUi(activeGroupInfo.id, { statusFilter: item.val })}
                      style={{
                        border: `1px solid ${active ? token.colorPrimary : token.colorBorderSecondary}`,
                        background: active ? token.colorPrimaryBg : token.colorFillAlter,
                        color: active ? token.colorPrimaryText : token.colorText,
                        fontWeight: active ? 600 : 400,
                        borderRadius: 999,
                        padding: '2px 8px',
                        fontSize: 11.5,
                        lineHeight: '17px',
                        cursor: 'pointer',
                      }}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 左栏 1.3：最近任务结果筛选 */}
            {((poolState?.taskRuns?.length || 0) > 0 ||
              activeGroupInfo.taskCounts.ok +
                activeGroupInfo.taskCounts.warn +
                activeGroupInfo.taskCounts.err +
                activeGroupInfo.taskCounts.wait >
                0 ||
              taskBucketFilter !== 'all' ||
              Boolean(selectedTaskRun)) && (
              <div
                style={{
                  padding: '7px 10px',
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                  flexShrink: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                  <Tooltip title="三步确认：① 输入框清空 → ② 对话里出现消息 → ③ Muse 开始执行（筛选时自动显示未开窗账号）">
                    <Text strong style={{ fontSize: 12, cursor: 'help' }}>📊 最近任务结果 ⓘ</Text>
                  </Tooltip>
                  {(taskBucketFilter !== 'all' || selectedTaskRun) && (
                    <a
                      style={{ fontSize: 11, color: '#1677ff' }}
                      onClick={() => {
                        setSelectedTaskRunId(null);
                        setTaskBucketFilter('all');
                      }}
                    >
                      重置
                    </a>
                  )}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {(
                    [
                      {
                        key: 'all' as TaskFilterValue,
                        label: `全部 ${activeGroupInfo.taskCounts.all}`,
                        fg: '#0f172a',
                        bg: '#f1f5f9',
                        bd: '#cbd5e1',
                      },
                      {
                        key: 'ok' as TaskFilterValue,
                        label: `✅已开始 ${activeGroupInfo.taskCounts.ok}`,
                        fg: '#15803d',
                        bg: '#f0fdf4',
                        bd: '#86efac',
                      },
                      {
                        key: 'warn' as TaskFilterValue,
                        label: `🟡未响应 ${activeGroupInfo.taskCounts.warn}`,
                        fg: '#b45309',
                        bg: '#fffbeb',
                        bd: '#fcd34d',
                      },
                      {
                        key: 'err' as TaskFilterValue,
                        label: `❌没发出 ${activeGroupInfo.taskCounts.err}`,
                        fg: '#dc2626',
                        bg: '#fef2f2',
                        bd: '#fca5a5',
                      },
                      {
                        key: 'wait' as TaskFilterValue,
                        label: `⏳未开始 ${activeGroupInfo.taskCounts.wait}`,
                        fg: '#475569',
                        bg: '#f8fafc',
                        bd: '#cbd5e1',
                      },
                      {
                        key: 'none' as TaskFilterValue,
                        label: `—未参与 ${activeGroupInfo.taskCounts.none}`,
                        fg: '#64748b',
                        bg: '#f8fafc',
                        bd: '#e2e8f0',
                      },
                    ] as const
                  ).map((item) => {
                    const active = taskBucketFilter === item.key;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => setTaskBucketFilter(item.key)}
                        style={{
                          border: `1px solid ${active ? item.fg : item.bd}`,
                          background: active ? item.bg : '#ffffff',
                          color: active ? item.fg : '#475569',
                          fontWeight: active ? 600 : 400,
                          boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.08)' : 'none',
                          borderRadius: 999,
                          padding: '2px 7px',
                          fontSize: 11.5,
                          lineHeight: '17px',
                          cursor: 'pointer',
                        }}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 左栏 1.4：搜索框 + 批量粘贴工号/邮箱筛选 */}
            <div
              style={{
                padding: '7px 10px',
                borderBottom: `1px solid ${token.colorBorderSecondary}`,
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <Text strong style={{ fontSize: 12 }}>🔎 搜索与工号邮箱筛选</Text>
                {(activeGroupUi.searchKeyword || parsedBulkFilterTargets.total > 0) && (
                  <a
                    style={{ fontSize: 11, color: '#dc2626' }}
                    onClick={() => {
                      patchGroupUi(activeGroupInfo.id, { searchKeyword: '' });
                      setBulkFilterText('');
                    }}
                  >
                    清空
                  </a>
                )}
              </div>
              <Input
                size="small"
                allowClear
                placeholder="搜工号 / 邮箱 / 备注（空格隔开多词）"
                value={activeGroupUi.searchKeyword}
                onChange={(e) => patchGroupUi(activeGroupInfo.id, { searchKeyword: e.target.value })}
              />
              <Popover
                trigger="click"
                placement="rightTop"
                overlayClassName="muse-pool-popover"
                open={bulkFilterPopoverOpen}
                onOpenChange={setBulkFilterPopoverOpen}
                content={
                  <div style={{ width: 380, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text strong style={{ fontSize: 12.5 }}>
                        📋 批量粘贴工号 / 邮箱筛选卡片
                      </Text>
                      {bulkFilterText && (
                        <Button
                          size="small"
                          type="link"
                          danger
                          style={{ padding: 0, height: 18, fontSize: 11.5 }}
                          onClick={() => setBulkFilterText('')}
                        >
                          清空筛选
                        </Button>
                      )}
                    </div>
                    <TextArea
                      rows={5}
                      value={bulkFilterText}
                      onChange={(e) => setBulkFilterText(e.target.value)}
                      placeholder="直接从表格复制一列工号或邮箱粘贴到这里（支持混合输入，如 员工001、015、15 或 xxx@gmail.com；支持换行、逗号、空格、Tab 分隔，筛选时会自动显示未开窗卡片）。"
                      style={{ fontSize: 12 }}
                    />
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <Text type="secondary" style={{ fontSize: 11.5 }}>
                        已识别：工号 <Text strong>{parsedBulkFilterTargets.employeeIds.length}</Text> · 邮箱{' '}
                        <Text strong>{parsedBulkFilterTargets.emails.length}</Text>
                        {parsedBulkFilterTargets.total > 0 && (
                          <>
                            {' · '}本组匹配 <Text strong style={{ color: '#1677ff' }}>{activeGroupInfo.filteredWorkers.length}</Text> 个
                          </>
                        )}
                      </Text>
                      <Space size={6}>
                        {parsedBulkFilterTargets.total > 0 && activeGroupInfo.filteredWorkers.length > 0 && (
                          <Button
                            size="small"
                            type="primary"
                            className="mp-btn-exec-primary mp-btn-xs"
                            onClick={() => {
                              selectByConditionInGroup(activeGroupInfo, () => true);
                              setBulkFilterPopoverOpen(false);
                            }}
                          >
                            全选匹配 ({activeGroupInfo.filteredWorkers.length})
                          </Button>
                        )}
                        <Button size="small" className="mp-btn-xs" onClick={() => setBulkFilterPopoverOpen(false)}>
                          完成
                        </Button>
                      </Space>
                    </div>
                  </div>
                }
              >
                <Button
                  size="small"
                  block
                  className={
                    parsedBulkFilterTargets.total > 0
                      ? 'mp-btn-modal-subtle is-active'
                      : 'mp-btn-exec-default'
                  }
                >
                  {parsedBulkFilterTargets.total > 0
                    ? `📋 批量工号/邮箱筛选中 (${activeGroupInfo.filteredWorkers.length})`
                    : '📋 批量粘贴工号/邮箱筛选…'}
                </Button>
              </Popover>
            </div>

            {/* 左栏 2：后台并发任务实时进度（竖排放左栏，彻底不挤占中间对话区高度） */}
            {((poolState?.autoAssignJob &&
              (poolState.autoAssignJob.running ||
                (poolState.autoAssignJob.finishedAt || 0) > dismissedAutoAssignFinishAt)) ||
              (poolState?.batchSendJob &&
                (poolState.batchSendJob.running ||
                  (poolState.batchSendJob.finishedAt || 0) > dismissedBatchSendFinishAt))) && (
              <div
                style={{
                  padding: '8px 10px',
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  maxHeight: 240,
                  overflowY: 'auto',
                  flexShrink: 0,
                  background: '#f8fafc',
                }}
              >
                {poolState?.autoAssignJob &&
                  (poolState.autoAssignJob.running ||
                    (poolState.autoAssignJob.finishedAt || 0) > dismissedAutoAssignFinishAt) && (
                    <div
                      style={{
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: `1px solid ${poolState.autoAssignJob.running ? '#bfdbfe' : '#bbf7d0'}`,
                        background: poolState.autoAssignJob.running ? '#eff6ff' : '#f0fdf4',
                        fontSize: 11.5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                          cursor: 'pointer',
                        }}
                        onClick={() => setSidebarAssignExpanded((v) => !v)}
                      >
                        <Text strong style={{ fontSize: 11.5 }}>
                          {poolState.autoAssignJob.running
                            ? `🆔 自动定号 (${poolState.autoAssignJob.done}/${poolState.autoAssignJob.total})`
                            : `✅ 定号完成 (${poolState.autoAssignJob.done}/${poolState.autoAssignJob.total})`}
                        </Text>
                        <Space size={4} onClick={(e) => e.stopPropagation()}>
                          {poolState.autoAssignJob.running ? (
                            <Button
                              size="small"
                              danger
                              className="mp-btn-xs"
                              disabled={poolState.autoAssignJob.stopping}
                              onClick={() => handleStopAutoAssign()}
                              style={{ fontSize: 10.5, paddingInline: 5, height: 20 }}
                            >
                              {poolState.autoAssignJob.stopping ? '收尾中' : '停止'}
                            </Button>
                          ) : (
                            <Button
                              size="small"
                              className="mp-btn-xs"
                              onClick={() =>
                                setDismissedAutoAssignFinishAt(poolState.autoAssignJob?.finishedAt || Date.now())
                              }
                              style={{ fontSize: 10.5, paddingInline: 5, height: 20 }}
                            >
                              收起
                            </Button>
                          )}
                        </Space>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4, fontSize: 10.5, color: '#475569' }}>
                        <span>🔒{poolState.autoAssignJob.lockedCount}</span>
                        {poolState.autoAssignJob.pendingVerifyCount > 0 && (
                          <span>⚠️待核实{poolState.autoAssignJob.pendingVerifyCount}</span>
                        )}
                        {poolState.autoAssignJob.running && poolState.autoAssignJob.nextCandidateEmployee && (
                          <span>下个:{poolState.autoAssignJob.nextCandidateEmployee}</span>
                        )}
                      </div>
                      {sidebarAssignExpanded && poolState.autoAssignJob.slots.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                          {poolState.autoAssignJob.slots.map((slot) => (
                            <div
                              key={slot.slotIndex}
                              style={{
                                background: '#fff',
                                border: '1px solid #dbeafe',
                                borderRadius: 5,
                                padding: '4px 6px',
                                fontSize: 11,
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <Text strong style={{ fontSize: 11 }} ellipsis>
                                  槽{slot.slotIndex}·{slot.assignedEmployee || slot.email.split('@')[0]}
                                </Text>
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0, height: 16, fontSize: 10.5 }}
                                  onClick={() => handleStopAutoAssign(slot.key)}
                                >
                                  跳过
                                </Button>
                              </div>
                              <div
                                style={{
                                  fontSize: 10.5,
                                  color: '#64748b',
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                                title={slot.stageText}
                              >
                                {slot.stageText}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                {poolState?.batchSendJob &&
                  (poolState.batchSendJob.running ||
                    (poolState.batchSendJob.finishedAt || 0) > dismissedBatchSendFinishAt) && (
                    <div
                      style={{
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: `1px solid ${poolState.batchSendJob.running ? '#bfdbfe' : '#bbf7d0'}`,
                        background: poolState.batchSendJob.running ? '#eff6ff' : '#f0fdf4',
                        fontSize: 11.5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                          cursor: 'pointer',
                        }}
                        onClick={() => setSidebarBatchExpanded((v) => !v)}
                      >
                        <Text strong style={{ fontSize: 11.5 }}>
                          {poolState.batchSendJob.running
                            ? (poolState.batchSendJob.retryRound || 0) > 0
                              ? `🔄 失败重试 第${poolState.batchSendJob.retryRound}/${poolState.batchSendJob.maxRetryRounds ?? 3}轮 (${poolState.batchSendJob.roundDone ?? 0}/${poolState.batchSendJob.roundTotal ?? 0})`
                              : `🚀 滑窗群发 (${poolState.batchSendJob.done}/${poolState.batchSendJob.total})`
                            : (poolState.batchSendJob.retryRound || 0) > 0
                              ? `✅ 群发完成 (${poolState.batchSendJob.done}/${poolState.batchSendJob.total} · 已重试${poolState.batchSendJob.retryRound}轮)`
                              : `✅ 群发完成 (${poolState.batchSendJob.done}/${poolState.batchSendJob.total})`}
                        </Text>
                        <Space size={4} onClick={(e) => e.stopPropagation()}>
                          {poolState.batchSendJob.running ? (
                            <Button
                              size="small"
                              danger
                              className="mp-btn-xs"
                              disabled={poolState.batchSendJob.stopping}
                              onClick={() => handleStopBatchSend()}
                              style={{ fontSize: 10.5, paddingInline: 5, height: 20 }}
                            >
                              {poolState.batchSendJob.stopping ? '收尾中' : '停止'}
                            </Button>
                          ) : (
                            <>
                              {(poolState.batchSendJob.retryableKeys?.length || 0) > 0 && (
                                <Button
                                  size="small"
                                  type="primary"
                                  className="mp-btn-xs"
                                  loading={batchSendSubmitting}
                                  onClick={handleRetryBatchSend}
                                  style={{ fontSize: 10.5, paddingInline: 6, height: 20 }}
                                >
                                  🔄 重试未成功 ({poolState.batchSendJob.retryableKeys?.length})
                                </Button>
                              )}
                              <Button
                                size="small"
                                className="mp-btn-xs"
                                onClick={() =>
                                  setDismissedBatchSendFinishAt(poolState.batchSendJob?.finishedAt || Date.now())
                                }
                                style={{ fontSize: 10.5, paddingInline: 5, height: 20 }}
                              >
                                收起
                              </Button>
                            </>
                          )}
                        </Space>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4, fontSize: 10.5, color: '#475569' }}>
                        {(poolState.batchSendJob.startedCount || 0) > 0 && (
                          <span style={{ color: '#16a34a' }}>
                            ⚡已开始{poolState.batchSendJob.startedCount}
                          </span>
                        )}
                        {poolState.batchSendJob.repliedCount > 0 && (
                          <span>✅首回{poolState.batchSendJob.repliedCount}</span>
                        )}
                        {(poolState.batchSendJob.noResponseCount || 0) > 0 && (
                          <span style={{ color: '#b45309' }}>
                            🟡未响应{poolState.batchSendJob.noResponseCount}
                          </span>
                        )}
                        {poolState.batchSendJob.followupRepliedCount > 0 && (
                          <span>🔄追问{poolState.batchSendJob.followupRepliedCount}</span>
                        )}
                        {poolState.batchSendJob.timeoutClosedCount > 0 && (
                          <span>⏱️超时关{poolState.batchSendJob.timeoutClosedCount}</span>
                        )}
                        {(poolState.batchSendJob.failedCount > 0 || poolState.batchSendJob.skippedCount > 0) && (
                          <span style={{ color: '#dc2626' }}>
                            ❌失败/跳过{poolState.batchSendJob.failedCount + poolState.batchSendJob.skippedCount}
                          </span>
                        )}
                      </div>
                      {(poolState.batchSendJob.keptOpenFailedKeys?.length || 0) > 0 && (
                        <div style={{ marginTop: 4, fontSize: 10.5, color: '#b45309', fontWeight: 500 }}>
                          🪟 已保留最后 {poolState.batchSendJob.keptOpenFailedKeys?.length} 个仍失败账号窗口未关闭
                        </div>
                      )}
                      {(sidebarBatchExpanded || poolState.batchSendJob.running) &&
                        poolState.batchSendJob.slots.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                            {(() => {
                              const bgCount = poolState.batchSendJob.slots.filter((s) => s.slotIndex >= 1000).length;
                              return bgCount > 0 ? (
                                <div style={{ fontSize: 11, color: '#0369a1', fontWeight: 500 }}>
                                  ⏳ 已发出、后台等确认中 {bgCount} 个窗口（确认到自动关闭）
                                </div>
                              ) : null;
                            })()}
                            {poolState.batchSendJob.slots.filter((slot) => slot.slotIndex < 1000).map((slot) => (
                              <div
                                key={slot.slotIndex}
                                style={{
                                  background: '#fff',
                                  border: '1px solid #dbeafe',
                                  borderRadius: 5,
                                  padding: '4px 6px',
                                  fontSize: 11,
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                  <Text strong style={{ fontSize: 11 }} ellipsis>
                                    槽{slot.slotIndex}·{slot.employeeName || slot.email.split('@')[0]}
                                  </Text>
                                  <Button
                                    size="small"
                                    type="link"
                                    style={{ padding: 0, height: 16, fontSize: 10.5 }}
                                    onClick={() => handleStopBatchSend(slot.key)}
                                  >
                                    跳过
                                  </Button>
                                </div>
                                <div
                                  style={{
                                    fontSize: 10.5,
                                    color: '#64748b',
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                  }}
                                  title={slot.stageText}
                                >
                                  {slot.stageText}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                    </div>
                  )}
              </div>
            )}

            {/* 左栏 2.5：最近批量任务概况（点击某次任务 → 右侧卡片自动筛选该次任务结果，再点取消） */}
            {(poolState?.taskRuns?.length || 0) > 0 && (
              <div
                style={{
                  padding: '8px 10px',
                  borderBottom: `1px solid ${token.colorBorderSecondary}`,
                  flexShrink: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                  onClick={() => setSidebarRunsCollapsed((v) => !v)}
                >
                  <Text strong style={{ fontSize: 12 }}>
                    📋 最近批量任务 ({poolState?.taskRuns?.length || 0})
                  </Text>
                  <Space size={6} onClick={(e) => e.stopPropagation()}>
                    {selectedTaskRun && (
                      <a
                        style={{ fontSize: 11, color: '#1677ff' }}
                        onClick={() => {
                          setSelectedTaskRunId(null);
                          setTaskBucketFilter('all');
                        }}
                      >
                        取消筛选
                      </a>
                    )}
                    <span
                      style={{ fontSize: 11, color: '#64748b' }}
                      onClick={() => setSidebarRunsCollapsed((v) => !v)}
                    >
                      {sidebarRunsCollapsed ? '▾ 展开' : '▴ 收起'}
                    </span>
                  </Space>
                </div>

                {!sidebarRunsCollapsed && (
                  <>
                    <div
                      style={{
                        maxHeight: 185,
                        overflowY: 'auto',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        paddingRight: 2,
                      }}
                    >
                      {(poolState?.taskRuns || []).map((run) => {
                        const isSelected = selectedTaskRunId === run.id;
                        return (
                          <div
                            key={run.id}
                            onClick={() => {
                              if (isSelected) {
                                setSelectedTaskRunId(null);
                                setTaskBucketFilter('all');
                              } else {
                                setSelectedTaskRunId(run.id);
                                if (taskBucketFilter === 'all') {
                                  if (run.counts.err > 0) setTaskBucketFilter('err');
                                  else if (run.counts.warn > 0) setTaskBucketFilter('warn');
                                }
                              }
                            }}
                            title="点击在右侧筛选查看这次任务的账号；再次点击取消限定"
                            style={{
                              border: `1.5px solid ${isSelected ? '#1677ff' : '#e2e8f0'}`,
                              borderRadius: 7,
                              padding: '6px 8px',
                              background: isSelected ? '#f0f7ff' : '#ffffff',
                              cursor: 'pointer',
                              transition: 'all 0.15s ease',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                fontSize: 11.5,
                                fontWeight: 600,
                                color: '#0f172a',
                              }}
                            >
                              <span>{run.sourceLabel}</span>
                              <span style={{ color: '#64748b', fontWeight: 400, fontSize: 11 }}>
                                {formatTaskShortTime(run.startedAt)}
                              </span>
                            </div>
                            {run.textPreview && (
                              <div
                                style={{
                                  fontSize: 11,
                                  color: '#64748b',
                                  margin: '2px 0 4px',
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {run.textPreview}
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 10.5 }}>
                              <span style={{ color: '#16a34a', fontWeight: 500 }}>✅{run.counts.ok}</span>
                              <span style={{ color: '#b45309', fontWeight: 500 }}>🟡{run.counts.warn}</span>
                              <span style={{ color: '#dc2626', fontWeight: 500 }}>❌{run.counts.err}</span>
                              {run.counts.wait > 0 && (
                                <span style={{ color: '#475569' }}>⏳{run.counts.wait}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div style={{ fontSize: 10.5, color: '#94a3b8' }}>
                      点一下在右侧筛选对应卡片；详细记录在各员工卡片上
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 左栏 3：本组员工总览列表（随左栏整体一起滚动，方便直接向下翻找员工） */}
            <div
              style={{
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                padding: '8px 10px 14px',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <Text strong style={{ fontSize: 12 }}>
                  📍 {activeGroupInfo.name} ({activeGroupInfo.quickLocateWorkers.length})
                </Text>
                <Segmented
                  size="small"
                  value={sidebarRosterSort}
                  onChange={(v) => setSidebarRosterSort(v as 'online' | 'employee')}
                  options={[
                    { label: '按在线', value: 'online' },
                    { label: '按工号', value: 'employee' },
                  ]}
                />
              </div>
              <Input
                size="small"
                allowClear
                placeholder="筛选员工编号 / 邮箱…"
                value={sidebarRosterSearch}
                onChange={(e) => setSidebarRosterSearch(e.target.value)}
              />
              <Popover trigger="click" placement="bottomRight" content={
                <div style={{ width: 250, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <Checkbox checked={rosterShowAccountGroups} onChange={(e) => {
                    setRosterShowAccountGroups(e.target.checked);
                    try { localStorage.setItem('muse_roster_show_account_groups', e.target.checked ? '1' : '0'); } catch {}
                  }}>显示账号分组</Checkbox>
                  <Checkbox checked={rosterShowMuseGroup} onChange={(e) => {
                    setRosterShowMuseGroup(e.target.checked);
                    try { localStorage.setItem('muse_roster_show_muse_group', e.target.checked ? '1' : '0'); } catch {}
                  }}>显示 Muse 分组</Checkbox>
                  <Input size="small" allowClear disabled={!rosterShowAccountGroups} value={rosterGroupKeyword}
                    placeholder="账号分组包含文字，如 muse"
                    onChange={(e) => {
                      setRosterGroupKeyword(e.target.value);
                      try { localStorage.setItem('muse_roster_group_keyword', e.target.value); } catch {}
                    }} />
                  <Text type="secondary" style={{ fontSize: 11 }}>只筛选显示的账号分组，忽略大小写；不隐藏账号，也不修改标签。留空显示全部。</Text>
                </div>
              }>
                <Button size="small" type="text" style={{ alignSelf: 'flex-start', fontSize: 11 }}>⚙ 分组显示设置{rosterShowAccountGroups && rosterGroupKeyword.trim() ? ' · 已筛选' : ''}</Button>
              </Popover>
              {(() => {
                const sidebarFilteredWorkers = [...activeGroupInfo.quickLocateWorkers]
                  .filter((w) => {
                    const kw = sidebarRosterSearch.trim().toLowerCase();
                    if (!kw) return true;
                    return (
                      (w.employeeName || '').toLowerCase().includes(kw) ||
                      (w.email || '').toLowerCase().includes(kw)
                    );
                  })
                  .sort((a, b) => {
                    if (sidebarRosterSort === 'online') {
                      if (a.online !== b.online) return a.online ? -1 : 1;
                      if (a.browserOpen !== b.browserOpen) return a.browserOpen ? -1 : 1;
                    }
                    if (a.employeeName && b.employeeName) {
                      return a.employeeName.localeCompare(b.employeeName, 'zh-CN', { numeric: true });
                    }
                    if (a.employeeName) return -1;
                    if (b.employeeName) return 1;
                    return (a.email || '').localeCompare(b.email || '');
                  });
                const sidebarCheckedWorkers = sidebarFilteredWorkers.filter((w) =>
                  activeGroupUi.selectedKeys.has(w.key),
                );
                const sidebarCheckedCount = sidebarCheckedWorkers.length;
                const sidebarAllChecked =
                  sidebarFilteredWorkers.length > 0 &&
                  sidebarCheckedCount === sidebarFilteredWorkers.length;
                const sidebarIndeterminate =
                  sidebarCheckedCount > 0 && sidebarCheckedCount < sidebarFilteredWorkers.length;
                return (
                  <>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 4,
                        padding: '0 4px',
                        fontSize: 11.5,
                      }}
                    >
                      <Checkbox
                        checked={sidebarAllChecked}
                        indeterminate={sidebarIndeterminate}
                        disabled={sidebarFilteredWorkers.length === 0}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          patchGroupUi(activeGroupInfo.id, (cur) => {
                            const next = new Set(cur.selectedKeys);
                            for (const w of sidebarFilteredWorkers) {
                              if (checked) next.add(w.key);
                              else next.delete(w.key);
                            }
                            return { selectedKeys: next, hasInitializedSelection: true };
                          });
                        }}
                        style={{ fontSize: 11.5 }}
                      >
                        <span style={{ fontSize: 11.5, color: token.colorTextSecondary }}>
                          {sidebarCheckedCount > 0
                            ? `已选 ${sidebarCheckedCount}/${sidebarFilteredWorkers.length}`
                            : `全选 (${sidebarFilteredWorkers.length})`}
                        </span>
                      </Checkbox>
                      <Space size={6} style={{ flexShrink: 0 }}>
                        {activeGroupUi.selectedKeys.size > 0 && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() => selectByConditionInGroup(activeGroupInfo, () => false)}
                            style={{ height: 18, padding: 0, fontSize: 11 }}
                          >
                            清空({activeGroupUi.selectedKeys.size})
                          </Button>
                        )}
                        <Tooltip
                          title={
                            sidebarCheckedCount > 0
                              ? `删除已勾选的 ${sidebarCheckedCount} 个成员`
                              : '勾选成员后可批量删除成员（也可直接点每行右侧删除图标）'
                          }
                        >
                          <Button
                            size="small"
                            danger
                            type={sidebarCheckedCount > 0 ? 'default' : 'text'}
                            className="mp-btn-xs"
                            icon={<DeleteOutlined />}
                            onClick={() => openDeleteMembersModal(sidebarCheckedWorkers, activeGroupInfo)}
                            style={{
                              height: 20,
                              paddingInline: sidebarCheckedCount > 0 ? 6 : 4,
                              fontSize: 11,
                              opacity: sidebarCheckedCount > 0 ? 1 : 0.78,
                            }}
                          >
                            {sidebarCheckedCount > 0 ? `删除成员(${sidebarCheckedCount})` : '删除成员'}
                          </Button>
                        </Tooltip>
                      </Space>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      {sidebarFilteredWorkers.map((w) => {
                        const isActive = locatedKey === w.key;
                        const isChecked = activeGroupUi.selectedKeys.has(w.key);
                        const shortName = w.employeeName || (w.email ? w.email.split('@')[0] : '未编号');
                        const isWinOpen = Boolean(w.browserOpen || w.online);
                        const accountGroups = w.accountId ? (w.softwareGroups || []) : null;
                        const keyword = rosterGroupKeyword.trim().toLowerCase();
                        const shownAccountGroups = accountGroups?.filter((group) => !keyword || group.toLowerCase().includes(keyword));
                        const accountGroupText = accountGroups ? (accountGroups.length ? (shownAccountGroups?.join('、') || '无匹配分组') : '未分组') : '未匹配账号';
                        const museGroupText = groupNameById.get(w.groupId || UNGROUPED_ID) || '未分组';
                        return (
                          <div
                            key={w.key}
                            onClick={() => handleQuickLocate(w)}
                            style={{
                              padding: '4px 6px',
                              borderRadius: 6,
                              border: `1px solid ${
                                isActive
                                  ? token.colorPrimary
                                  : w.online
                                    ? token.colorSuccessBorder
                                    : token.colorBorderSecondary
                              }`,
                              background: isActive
                                ? token.colorPrimaryBg
                                : w.online
                                  ? token.colorSuccessBg
                                  : token.colorBgContainer,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 4,
                              cursor: 'pointer',
                              fontSize: 11.5,
                            }}
                          >
                            <Checkbox
                              checked={isChecked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) =>
                                toggleSelectKeyInGroup(activeGroupInfo.id, w.key, e.target.checked)
                              }
                              style={{ flexShrink: 0, marginRight: 2 }}
                            />
                            <div
                              style={{
                                minWidth: 0,
                                flex: 1,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 2,
                              }}
                              title={`${w.employeeName || '未编号'} (${w.email})`}
                            >
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: w.online || isActive ? 600 : 400 }}>
                                {w.manualEmployeeName ? '🔒 ' : ''}{shortName}
                              </span>
                              {(() => {
                                const qd = formatQuotaDisplay(w.quota);
                                if (!qd) return null;
                                return (
                                  <Tooltip title={qd.tip}>
                                    <span
                                      style={{
                                        fontSize: 10.5,
                                        lineHeight: 1.35,
                                        color:
                                          qd.color === 'error'
                                            ? token.colorErrorText
                                            : qd.color === 'warning'
                                              ? token.colorWarningText
                                              : token.colorInfoText,
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      📊 {qd.compactText}
                                    </span>
                                  </Tooltip>
                                );
                              })()}
                              {rosterShowAccountGroups && <span style={{ fontSize: 10.5, lineHeight: 1.4, color: token.colorTextSecondary, overflowWrap: 'anywhere' }} title={accountGroupText}>
                                <strong style={{ color: token.colorPrimaryText }}>账号分组：</strong>{accountGroupText}
                              </span>}
                              {rosterShowMuseGroup && <span style={{ fontSize: 10.5, lineHeight: 1.4, color: token.colorTextSecondary, overflowWrap: 'anywhere' }} title={museGroupText}>
                                <strong style={{ color: token.colorSuccessText }}>Muse分组：</strong>{museGroupText}
                              </span>}
                            </div>
                            <Space size={3} style={{ flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                              <span
                                style={{
                                  fontSize: 10.5,
                                  color: w.approvalHint
                                    ? token.colorWarningText
                                    : w.working
                                      ? token.colorInfoText
                                      : w.online
                                        ? token.colorSuccessText
                                        : token.colorTextTertiary,
                                }}
                              >
                                {w.approvalHint
                                  ? '待批准'
                                  : w.working
                                    ? '回复中'
                                    : w.online
                                      ? '在线'
                                      : w.browserOpen
                                        ? '已开'
                                        : '离线'}
                              </span>
                              {isWinOpen ? (
                                <Button
                                  size="small"
                                  danger
                                  className="mp-btn-xs"
                                  onClick={() => handleCloseSingleWorker(w)}
                                  style={{ height: 20, paddingInline: 6, fontSize: 10.5 }}
                                >
                                  关闭
                                </Button>
                              ) : (
                                <Button
                                  size="small"
                                  className="mp-btn-exec-default mp-btn-xs"
                                  onClick={() => handleOpenSingleWorker(w)}
                                  style={{ height: 20, paddingInline: 6, fontSize: 10.5 }}
                                >
                                  打开
                                </Button>
                              )}
                              <Tooltip title="删除成员">
                                <Button
                                  size="small"
                                  type="text"
                                  danger
                                  className="mp-btn-xs"
                                  icon={<DeleteOutlined />}
                                  onClick={() => openDeleteMembersModal([w], activeGroupInfo)}
                                  style={{ height: 20, width: 20, minWidth: 20, padding: 0, fontSize: 11 }}
                                />
                              </Tooltip>
                            </Space>
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>
            </div>
          </aside>
        )}

        {/* 右侧主工作区：顶部精简控制条 + 中间超大对话卡片区 + 底部极简发送框 */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            overflow: 'hidden',
          }}
        >
      {/* 顶部控制栏：第一行聚焦「显示与视图设置」，第二行聚焦「分组与批量操作」 */}
      <Card size="small" style={{ flexShrink: 0 }} styles={{ body: { padding: '7px 12px' } }}>
        {/* 第一行（显示相关）：展开左栏 + 来源模式 + 排序 / 列数 / 卡片外观 / 视图模式 */}
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Space wrap size={8}>
            {sidebarCollapsed && (
              <Button
                size="small"
                className="mp-btn-modal-subtle"
                onClick={() => setSidebarCollapsed(false)}
              >
                ☰ 展开左栏 ({activeGroupInfo.name} · {globalStats.online}/{globalStats.total}
                {poolState?.autoAssignJob?.running || poolState?.batchSendJob?.running ? ' · 运行中' : ''})
              </Button>
            )}
            <Text strong style={{ fontSize: 14 }}>
              Muse 群控聊天
            </Text>
            <Badge
              status={poolState?.serverListening ? 'success' : 'error'}
              text={
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {poolState?.serverListening
                    ? `:${poolState.serverPort} · 全局在线 ${globalStats.online}/${globalStats.total}`
                    : poolState?.serverError || '通信服务未启动'}
                </Text>
              }
            />
            <Divider type="vertical" style={{ margin: '0 2px' }} />
            <Segmented
              size="small"
              value={settings.sourceMode}
              onChange={(val) => updateSettings({ sourceMode: val as MuseSourceMode })}
              options={[
                {
                  label: (
                    <Tooltip
                      title={
                        settings.sourceMode === 'remembered'
                          ? '点击管理「已记住员工」（可筛选 / 多选批量忘记员工，不删软件原账号）'
                          : '点击切换到「已记住员工」视图；点击右侧「管理▾」可直接批量忘记员工'
                      }
                    >
                      <span
                        onClick={(e) => {
                          if (settings.sourceMode === 'remembered') {
                            e.preventDefault();
                            e.stopPropagation();
                            void openRememberedManageModal();
                          }
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                      >
                        <span>⭐ 已记住员工</span>
                        <span
                          role="button"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void openRememberedManageModal();
                          }}
                          style={{
                            fontSize: 11,
                            lineHeight: '15px',
                            padding: '0 5px',
                            borderRadius: 99,
                            background:
                              settings.sourceMode === 'remembered'
                                ? token.colorPrimaryBg
                                : token.colorFillSecondary,
                            color:
                              settings.sourceMode === 'remembered'
                                ? token.colorPrimaryText
                                : token.colorTextSecondary,
                            border: `1px solid ${
                              settings.sourceMode === 'remembered'
                                ? token.colorPrimaryBorder
                                : token.colorBorderSecondary
                            }`,
                            fontWeight: 500,
                            cursor: 'pointer',
                          }}
                        >
                          {rememberedTotalCount} · 管理▾
                        </span>
                      </span>
                    </Tooltip>
                  ),
                  value: 'remembered',
                },
                { label: '已连 + 软件分类', value: 'merged' },
                { label: '仅当前在线', value: 'live' },
                { label: '仅软件分类', value: 'category' },
              ]}
            />
            {(settings.sourceMode === 'category' || settings.sourceMode === 'merged') && (
              <>
                <Select
                  size="small"
                  showSearch
                  style={{ minWidth: 145 }}
                  placeholder="选择软件账号分类"
                  value={settings.selectedCategory || undefined}
                  onChange={(val) => updateSettings({ selectedCategory: val })}
                  options={categoryOptions}
                />
                <Tooltip title="开启后，该分类下尚未打开浏览器的账号也会显示在列表中，方便一键批量打开进入 muse.ai">
                  <Space size={4}>
                    <Switch
                      size="small"
                      checked={settings.showOfflineInCategory}
                      onChange={(checked) => updateSettings({ showOfflineInCategory: checked })}
                    />
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      含未开窗口
                    </Text>
                  </Space>
                </Tooltip>
              </>
            )}
          </Space>

          <Space wrap size={6}>
            <Select
              size="small"
              className="mp-toolbar-select"
              value={settings.sortBy}
              style={{ minWidth: 142 }}
              popupMatchSelectWidth={false}
              onChange={(val) => updateSettings({ sortBy: val })}
              options={[
                { label: '按员工编号排序', value: 'employee' },
                { label: '按最新回复排序', value: 'updated' },
                { label: '按连接顺序排序', value: 'connected' },
              ]}
            />
            {groupViewMode === 'tabs' && (
              <Select
                size="small"
                className="mp-toolbar-select"
                value={layoutMode === 'cols' ? effectiveCols : 'custom'}
                style={{ minWidth: 102 }}
                popupMatchSelectWidth={false}
                onChange={(val) => {
                  if (val === 'custom') handleWidthChange(cardWidth);
                  else handleColsChange(Number(val));
                }}
                options={[
                  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ label: `一行 ${n} 列`, value: n })),
                  { label: '自由宽度', value: 'custom' },
                ]}
              />
            )}
            <Popover
              trigger="click"
              placement="bottomRight"
              overlayClassName="muse-pool-popover"
              content={sizePopoverContent}
            >
              <Button size="small" className="mp-btn-menu-pop" icon={<SlidersOutlined />}>
                <span>
                  卡片外观 ({groupViewMode === 'tabs'
                    ? `${overallScale}%`
                    : `${layoutMode === 'cols' ? `${effectiveCols}列` : `${cardWidth}w`} · ${overallScale}%`})
                </span>
                <span className="mp-caret-zone">▾</span>
              </Button>
            </Popover>

            <Divider type="vertical" style={{ margin: '0 2px' }} />

            <Segmented
              size="small"
              value={groupViewMode}
              onChange={(val) => {
                const nextMode = val as MuseGroupViewMode;
                if (
                  nextMode === 'split' &&
                  (activeGroupId === ARCHIVED_GROUP_ID || activeGroupId === ALL_GROUPS_ID)
                ) {
                  const fallbackGid =
                    splitVisibleGroups[0]?.id || displayGroups[0]?.id || UNGROUPED_ID;
                  void updateSettings({ groupViewMode: 'split', activeGroupId: fallbackGid });
                  return;
                }
                void updateSettings({ groupViewMode: nextMode });
              }}
              options={[
                {
                  label: (
                    <Tooltip title="顶部标签页切换分组：每次专注查看一个分组的卡片与独立对话框">
                      <Space size={4}>
                        <AppstoreOutlined />
                        <span>标签页切换</span>
                      </Space>
                    </Tooltip>
                  ),
                  value: 'tabs',
                },
                {
                  label: (
                    <Tooltip title="多组同屏分栏：同屏并排显示多个分组，每组各自拥有独立的卡片列表与独立底部信息对话框">
                      <Space size={4}>
                        <SplitCellsOutlined />
                        <span>多组同屏分栏</span>
                      </Space>
                    </Tooltip>
                  ),
                  value: 'split',
                },
              ]}
            />

            {groupViewMode === 'split' && (
              <>
                <Select
                  size="small"
                  className="mp-toolbar-select"
                  value={splitGroupCols}
                  style={{ minWidth: 122 }}
                  popupMatchSelectWidth={false}
                  onChange={(val) => updateSettings({ splitGroupCols: val as 1 | 2 | 3 | 4 })}
                  options={[
                    { label: '同屏 2 组并排', value: 2 },
                    { label: '同屏 3 组并排', value: 3 },
                    { label: '同屏 4 组并排', value: 4 },
                    { label: '上下 1 栏排布', value: 1 },
                  ]}
                />
                <Select
                  size="small"
                  className="mp-toolbar-select"
                  value={splitInnerCols}
                  style={{ minWidth: 122 }}
                  popupMatchSelectWidth={false}
                  onChange={(val) => handleSplitInnerColsChange(Number(val))}
                  options={[
                    { label: '组内自动列宽', value: 0 },
                    { label: '组内 1 列卡片', value: 1 },
                    { label: '组内 2 列卡片', value: 2 },
                    { label: '组内 3 列卡片', value: 3 },
                    { label: '组内 4 列卡片', value: 4 },
                  ]}
                />
                {customGroups.length > 0 && ungroupedTotalCount === 0 && (
                  <Checkbox
                    checked={showEmptyUngroupedInSplit}
                    onChange={(e) => setShowEmptyUngroupedInSplit(e.target.checked)}
                  >
                    <span style={{ fontSize: 12 }}>显示空未分组</span>
                  </Checkbox>
                )}
              </>
            )}
          </Space>
        </div>

        {/* 第二行（操作相关）：当前分组与编排 + 自动审批开关 + 勾选/批处理/群发/定号/扫描 */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            marginTop: 7,
            paddingTop: 7,
            borderTop: `1px solid ${token.colorBorderSecondary}`,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
            {sidebarCollapsed ? (
              <>
                <Text strong style={{ fontSize: 12, flexShrink: 0 }}>
                  📂 账号分组：
                </Text>
                {[allGroupInfo, ...displayGroups, archiveGroupInfo].map((gInfo) => {
                  const isActive = gInfo.id === activeGroupInfo.id;
                  const isRenaming = renamingGroupId === gInfo.id;
                  const gUi = groupUiMap[gInfo.id];
                  const hasDraft = Boolean(
                    !gInfo.isArchive && (groupHasTextDraftMap[gInfo.id] || (gUi?.images?.length || 0) > 0),
                  );
                  const rawGroupObj = customGroups.find((cg) => cg.id === gInfo.id);

                  return (
                    <div
                      key={gInfo.id}
                      onClick={() => {
                        if (isRenaming) return;
                        if ((gInfo.isVirtualAll || gInfo.isArchive) && groupViewMode === 'split') {
                          updateSettings({ activeGroupId: gInfo.id, groupViewMode: 'tabs' });
                          return;
                        }
                        updateSettings({ activeGroupId: gInfo.id });
                        if (groupViewMode === 'split') {
                          if (gInfo.isUngrouped && !showEmptyUngroupedInSplit && gInfo.workers.length === 0) {
                            setShowEmptyUngroupedInSplit(true);
                          }
                          window.requestAnimationFrame(() => {
                            splitGroupDomRefs.current[gInfo.id]?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'nearest',
                            });
                          });
                        }
                      }}
                      onDoubleClick={() => {
                        if (!gInfo.isUngrouped && !gInfo.isVirtualAll) {
                          setRenamingGroupId(gInfo.id);
                          setRenamingGroupName(gInfo.name);
                        }
                      }}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '2px 9px',
                        borderRadius: 16,
                        cursor: 'pointer',
                        userSelect: 'none',
                        fontSize: 12,
                        fontWeight: isActive ? 600 : 400,
                        background: isActive
                          ? gInfo.isArchive
                            ? token.colorErrorBg
                            : token.colorPrimaryBg
                          : token.colorFillAlter,
                        border: `1.5px solid ${isActive ? gInfo.accentColor : token.colorBorderSecondary}`,
                        color: isActive
                          ? gInfo.isArchive
                            ? gInfo.accentColor
                            : token.colorPrimary
                          : token.colorText,
                        boxShadow: isActive ? `0 1px 4px rgba(0, 0, 0, 0.06)` : undefined,
                        transition: 'all 0.18s ease',
                      }}
                    >
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: gInfo.accentColor,
                          flexShrink: 0,
                        }}
                      />
                      {isRenaming ? (
                        <Input
                          size="small"
                          autoFocus
                          value={renamingGroupName}
                          onChange={(e) => setRenamingGroupName(e.target.value)}
                          onClick={(e) => e.stopPropagation()}
                          onBlur={() => handleConfirmInlineRenameGroup(gInfo.id)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') handleConfirmInlineRenameGroup(gInfo.id);
                            if (e.key === 'Escape') setRenamingGroupId(null);
                          }}
                          style={{ width: 105, height: 20, fontSize: 12 }}
                        />
                      ) : (
                        <span>{gInfo.name}</span>
                      )}

                      <span
                        style={{
                          fontSize: 11,
                          padding: '0 5px',
                          borderRadius: 10,
                          background: gInfo.isArchive
                            ? gInfo.stats.total > 0
                              ? token.colorErrorBg
                              : token.colorFillSecondary
                            : gInfo.stats.online > 0
                              ? token.colorSuccessBg
                              : token.colorFillSecondary,
                          color: gInfo.isArchive
                            ? gInfo.stats.total > 0
                              ? token.colorErrorText
                              : token.colorTextSecondary
                            : gInfo.stats.online > 0
                              ? token.colorSuccessText
                              : token.colorTextSecondary,
                          lineHeight: '17px',
                        }}
                        title={
                          gInfo.isArchive
                            ? `归档/离职库共 ${gInfo.stats.total} 个账号（已永久封存工号）`
                            : `本组在线 ${gInfo.stats.online} 个 / 共 ${gInfo.stats.total} 个账号`
                        }
                      >
                        {gInfo.isArchive ? `${gInfo.stats.total}` : `${gInfo.stats.online}/${gInfo.stats.total}`}
                      </span>

                      {gInfo.stats.approval > 0 && (
                        <Tooltip title={`本组有 ${gInfo.stats.approval} 个员工正在等待批准`}>
                          <span
                            className="muse-approval-pulse"
                            style={{
                              fontSize: 11,
                              padding: '0 4px',
                              borderRadius: 8,
                              background: token.colorWarningBg,
                              color: token.colorWarningText,
                              lineHeight: '17px',
                            }}
                          >
                            🖐️{gInfo.stats.approval}
                          </span>
                        </Tooltip>
                      )}

                      {gInfo.activeScheduledCount > 0 && (
                        <Tooltip title={`本组有 ${gInfo.activeScheduledCount} 条定时发送任务运行中`}>
                          <span style={{ fontSize: 11, color: token.colorWarning }}>
                            ⏱️{gInfo.activeScheduledCount}
                          </span>
                        </Tooltip>
                      )}

                      {hasDraft && (
                        <Tooltip title="本组独立对话框内有尚未发送的文字草稿或图片">
                          <span style={{ fontSize: 11 }}>📝</span>
                        </Tooltip>
                      )}

                      {!gInfo.isUngrouped && !isRenaming && (
                        <span
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 1 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Tooltip title="重命名该分组（也可直接双击组名修改）">
                            <EditOutlined
                              style={{ fontSize: 11, opacity: 0.65 }}
                              onClick={() => {
                                setRenamingGroupId(gInfo.id);
                                setRenamingGroupName(gInfo.name);
                              }}
                            />
                          </Tooltip>
                          <Tooltip title="勾选分配该组的成员账号">
                            <TeamOutlined
                              style={{ fontSize: 11.5, opacity: 0.7 }}
                              onClick={() => openEditGroupModal(gInfo.id)}
                            />
                          </Tooltip>
                          {rawGroupObj && (
                            <Popconfirm
                              title={`确定删除分组「${gInfo.name}」吗？`}
                              description="不会删除原账号，组内账号将自动移回「未分组」，本组定时任务也会一并移除。"
                              okText="确认删除"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              onConfirm={() => handleDeleteGroup(rawGroupObj)}
                            >
                              <CloseOutlined style={{ fontSize: 10.5, opacity: 0.6 }} />
                            </Popconfirm>
                          )}
                        </span>
                      )}
                    </div>
                  );
                })}

                <Button
                  size="small"
                  className="mp-btn-modal-dashed"
                  icon={<PlusOutlined />}
                  onClick={() => openCreateGroupModal()}
                  style={{ borderRadius: 14, fontSize: 12 }}
                >
                  新建分组…
                </Button>
              </>
            ) : (
              <Space wrap size={6}>
                <Text strong style={{ fontSize: 12 }}>
                  当前分组：{activeGroupInfo.name}
                </Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  在线 {activeGroupInfo.stats.online}/{activeGroupInfo.stats.total}
                </Text>
                {!activeGroupInfo.isUngrouped && !activeGroupInfo.isVirtualAll && (
                  <Space size={4}>
                    <Tooltip title="重命名当前分组">
                      <Button
                        size="small"
                        type="text"
                        className="mp-btn-xs"
                        icon={<EditOutlined />}
                        onClick={() => {
                          setRenamingGroupId(activeGroupInfo.id);
                          setRenamingGroupName(activeGroupInfo.name);
                        }}
                      >
                        重命名
                      </Button>
                    </Tooltip>
                    {(() => {
                      const rawObj = customGroups.find((cg) => cg.id === activeGroupInfo.id);
                      return rawObj ? (
                        <Popconfirm
                          title={`确定删除分组「${activeGroupInfo.name}」吗？`}
                          description="不会删除原账号，组内账号将自动移回「未分组」，本组定时任务也会一并移除。"
                          okText="确认删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => handleDeleteGroup(rawObj)}
                        >
                          <Button size="small" type="text" danger className="mp-btn-xs" icon={<CloseOutlined />}>
                            删除分组
                          </Button>
                        </Popconfirm>
                      ) : null;
                    })()}
                  </Space>
                )}
              </Space>
            )}

            {sidebarCollapsed && (
              <Tooltip title="批量为分组勾选分配账号（一个账号只能存在一个组里，自动去重互斥）">
                <Button
                  size="small"
                  className="mp-btn-modal-subtle"
                  icon={<TeamOutlined />}
                  onClick={() =>
                    customGroups.length > 0
                      ? openEditGroupModal(
                          activeGroupInfo.isUngrouped ? customGroups[0]?.id : activeGroupInfo.id,
                        )
                      : openCreateGroupModal()
                  }
                >
                  <span>成员编排</span>
                  <span className="mp-badge-modal">弹窗</span>
                </Button>
              </Tooltip>
            )}
          </div>

          <Space wrap size={6}>
            {(groupViewMode === 'tabs' || activeGroupInfo.isArchive) && (
              <>
                <Text style={{ fontSize: 12 }}>
                  已勾选在线 <Text strong>{activeGroupInfo.checkedOnlineWorkers.length}</Text> / {activeGroupInfo.stats.online}
                </Text>
                <div className="mp-compact-seg">
                  <button
                    type="button"
                    className="mp-compact-seg-btn"
                    onClick={() => selectByConditionInGroup(activeGroupInfo, (w) => w.online)}
                  >
                    全选在线
                  </button>
                  <button
                    type="button"
                    className="mp-compact-seg-btn"
                    onClick={() =>
                      selectByConditionInGroup(activeGroupInfo, (w) => w.online && !w.working && !w.approvalHint)
                    }
                  >
                    只选待命
                  </button>
                  <button
                    type="button"
                    className="mp-compact-seg-btn"
                    onClick={() => selectByConditionInGroup(activeGroupInfo, () => true)}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="mp-compact-seg-btn"
                    onClick={() => selectByConditionInGroup(activeGroupInfo, () => false)}
                  >
                    清空
                  </button>
                </div>

                <Popover
                  trigger="click"
                  placement="bottomLeft"
                  overlayClassName="muse-pool-popover"
                  open={tempGroupPopoverOpen}
                  onOpenChange={setTempGroupPopoverOpen}
                  content={(() => {
                    const basePool = activeGroupInfo.workers.filter((w) =>
                      tempGroupOnlyOffline ? !w.online : true,
                    );
                    const checkedPool = activeGroupInfo.checkedWorkers.filter((w) =>
                      tempGroupOnlyOffline ? !w.online : true,
                    );
                    const pastedMatched =
                      parsedTempGroupTargets.total > 0
                        ? activeWorkers.filter(
                            (w) =>
                              workerMatchesParsedTargets(w, parsedTempGroupTargets) &&
                              (tempGroupOnlyOffline ? !w.online : true),
                          )
                        : [];
                    return (
                      <div style={{ width: 410, maxWidth: '80vw', display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <Text strong style={{ fontSize: 13 }}>📌 快速临时分组（不改动原分组）</Text>
                          {tempGroups.length > 0 && (
                            <Button size="small" type="link" danger style={{ padding: 0, height: 'auto' }} onClick={clearAllTempGroups}>
                              清空全部 ({tempGroups.length})
                            </Button>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <Text style={{ fontSize: 12 }}>每组个数：</Text>
                          <InputNumber
                            size="small"
                            min={1}
                            max={500}
                            precision={0}
                            value={tempGroupBatchSize}
                            onChange={(v) =>
                              setTempGroupBatchSize(Math.max(1, Math.min(500, Math.floor(Number(v) || 1))))
                            }
                            style={{ width: 68 }}
                          />
                          {[5, 10, 15, 20].map((preset) => (
                            <Button
                              key={preset}
                              size="small"
                              type={tempGroupBatchSize === preset ? 'primary' : 'default'}
                              onClick={() => setTempGroupBatchSize(preset)}
                            >
                              {preset}
                            </Button>
                          ))}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                          <Checkbox
                            checked={tempGroupOnlyOffline}
                            onChange={(e) => setTempGroupOnlyOffline(e.target.checked)}
                          >
                            <span style={{ fontSize: 12 }}>仅拆未上线账号</span>
                          </Checkbox>
                          <Checkbox
                            checked={tempGroupReplaceExisting}
                            onChange={(e) => setTempGroupReplaceExisting(e.target.checked)}
                          >
                            <span style={{ fontSize: 12 }}>覆盖现有临时组</span>
                          </Checkbox>
                        </div>

                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {checkedPool.length > 0 && (
                            <>
                              <Button
                                size="small"
                                type="primary"
                                onClick={() =>
                                  createTempGroupsFromWorkers(
                                    checkedPool,
                                    tempGroupBatchSize,
                                    activeGroupInfo.id,
                                    tempGroupReplaceExisting,
                                  )
                                }
                              >
                                已勾选按 {tempGroupBatchSize} 个拆组 ({checkedPool.length})
                              </Button>
                              <Button
                                size="small"
                                onClick={() =>
                                  createTempGroupsFromWorkers(
                                    checkedPool,
                                    checkedPool.length,
                                    activeGroupInfo.id,
                                    false,
                                  )
                                }
                              >
                                已勾选存为 1 组
                              </Button>
                            </>
                          )}
                          <Button
                            size="small"
                            disabled={basePool.length === 0}
                            onClick={() =>
                              createTempGroupsFromWorkers(
                                basePool,
                                tempGroupBatchSize,
                                activeGroupInfo.id,
                                tempGroupReplaceExisting,
                              )
                            }
                          >
                            当前「{activeGroupInfo.name}」按 {tempGroupBatchSize} 个拆组 ({basePool.length})
                          </Button>
                        </div>

                        <div style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            或粘贴工号 / 邮箱名单（支持换行、空格、逗号分隔），一键按每 {tempGroupBatchSize} 个拆组：
                          </Text>
                          <Input.TextArea
                            rows={3}
                            value={tempGroupPasteText}
                            onChange={(e) => setTempGroupPasteText(e.target.value)}
                            placeholder="例如粘贴 50 个工号（001 002 ...）或邮箱，一行一个或空格分隔"
                          />
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {parsedTempGroupTargets.total > 0
                                ? `已识别 ${parsedTempGroupTargets.total} 项，匹配到 ${pastedMatched.length} 个账号`
                                : '未粘贴名单'}
                            </Text>
                            <Space size={6}>
                              {tempGroupPasteText && (
                                <Button size="small" onClick={() => setTempGroupPasteText('')}>
                                  清空文本
                                </Button>
                              )}
                              <Button
                                size="small"
                                type="primary"
                                disabled={pastedMatched.length === 0}
                                onClick={() =>
                                  createTempGroupsFromWorkers(
                                    pastedMatched,
                                    tempGroupBatchSize,
                                    activeGroupInfo.id,
                                    tempGroupReplaceExisting,
                                  )
                                }
                              >
                                拆为临时组 ({pastedMatched.length})
                              </Button>
                            </Space>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                >
                  <Tooltip title="把 50 个员工按自定义个数（如每组 10 个）快速拆成快捷临时分组标签，打开看完即关，不改动正式分组">
                    <Button
                      size="small"
                      type={tempGroups.length > 0 ? 'primary' : 'default'}
                      ghost={tempGroups.length > 0}
                    >
                      📌 临时分组{tempGroups.length > 0 ? ` (${tempGroups.length})` : ''}
                    </Button>
                  </Tooltip>
                </Popover>

              </>
            )}

            {(groupViewMode === 'tabs' || activeGroupInfo.isArchive) ? (
              <>
                {activeGroupInfo.checkedWorkers.length > 0 && (
                  <>
                    {activeGroupInfo.isArchive ? (
                      <Button
                        size="small"
                        type="primary"
                        onClick={() =>
                          void handleSetArchiveStatus(
                            activeGroupInfo.checkedWorkers.map((w) => w.key),
                            null,
                          )
                        }
                      >
                        ♻️ 批量恢复在职 ({activeGroupInfo.checkedWorkers.length})
                      </Button>
                    ) : (
                      <Popover
                        trigger="click"
                        placement="bottomRight"
                        overlayClassName="muse-pool-popover"
                        open={movePopoverKey === `toolbar:${activeGroupInfo.id}`}
                        onOpenChange={(open) =>
                          setMovePopoverKey(open ? `toolbar:${activeGroupInfo.id}` : null)
                        }
                        content={renderMoveGroupMenu(
                          activeGroupInfo.checkedWorkers.map((w) => w.key),
                          activeGroupInfo.id,
                        )}
                      >
                        <Button size="small" className="mp-btn-menu-pop" icon={<SwapOutlined />}>
                          <span>移入分组 ({activeGroupInfo.checkedWorkers.length})</span>
                          <span className="mp-caret-zone">▾</span>
                        </Button>
                      </Popover>
                    )}

                    <Popover
                      trigger="click"
                      placement="bottomRight"
                      overlayClassName="muse-pool-popover"
                      open={softGroupPopoverKey === `toolbar:${activeGroupInfo.id}`}
                      onOpenChange={(open) =>
                        setSoftGroupPopoverKey(open ? `toolbar:${activeGroupInfo.id}` : null)
                      }
                      content={
                        softGroupPopoverKey === `toolbar:${activeGroupInfo.id}`
                          ? renderSoftGroupMenu(activeGroupInfo.checkedWorkers.map((w) => w.key))
                          : <span />
                      }
                    >
                      <Button size="small" className="mp-btn-menu-pop">
                        <span>🏷️ 换账号组 ({activeGroupInfo.checkedWorkers.length})</span>
                        <span className="mp-caret-zone">▾</span>
                      </Button>
                    </Popover>

                    <Popover
                      trigger="click"
                      placement="bottomRight"
                      overlayClassName="muse-pool-popover"
                      open={archivePopoverKey === `toolbar:${activeGroupInfo.id}`}
                      onOpenChange={(open) =>
                        setArchivePopoverKey(open ? `toolbar:${activeGroupInfo.id}` : null)
                      }
                      content={
                        archivePopoverKey === `toolbar:${activeGroupInfo.id}`
                          ? renderArchiveMenu(activeGroupInfo.checkedWorkers.map((w) => w.key))
                          : <span />
                      }
                    >
                      <Button size="small" danger className="mp-btn-menu-pop">
                        <span>
                          {activeGroupInfo.isArchive ? '🚫 改归档分类' : '🚫 归档/离职'} (
                          {activeGroupInfo.checkedWorkers.length})
                        </span>
                        <span className="mp-caret-zone">▾</span>
                      </Button>
                    </Popover>

                    <Tooltip title="将所选员工彻底移出「已记住员工」（可选择是否封存或释放其工号，不删软件原账号）">
                      <Button
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() =>
                          openDeleteMembersModal(activeGroupInfo.checkedWorkers, activeGroupInfo)
                        }
                      >
                        忘记员工 ({activeGroupInfo.checkedWorkers.length})
                      </Button>
                    </Tooltip>
                  </>
                )}

                {batchJobByGroup[activeGroupInfo.id] && (
                  <Space size={4}>
                    <Tag
                      color="processing"
                      icon={<LoadingOutlined spin />}
                      style={{ margin: 0, padding: '2px 8px', fontSize: 12, fontWeight: 500 }}
                    >
                      {batchJobByGroup[activeGroupInfo.id].stageText}
                    </Tag>
                    <Tooltip title="立即停止后续还未打开/刷新的批次（已经打开的浏览器保留不关）">
                      <Button
                        size="small"
                        danger
                        type="primary"
                        icon={<StopOutlined />}
                        onClick={() => handleCancelGroupBatchJob(activeGroupInfo.id)}
                      >
                        停止后续
                      </Button>
                    </Tooltip>
                  </Space>
                )}

                {!activeGroupInfo.isArchive && activeGroupInfo.offlineWorkerKeys.length > 0 ? (
                  <div className={`mp-split-wrap${batchJobByGroup[activeGroupInfo.id] ? ' is-disabled' : ''}`}>
                    <button
                      type="button"
                      className="mp-split-left"
                      disabled={Boolean(batchJobByGroup[activeGroupInfo.id]) || (activeGroupInfo.checkedWorkers.length > 0 && activeGroupInfo.checkedOfflineWorkers.length === 0)}
                      onClick={() => handleBatchOpenOfflineInGroup(activeGroupInfo)}
                      title={
                        activeGroupInfo.checkedWorkers.length > 0
                          ? `立即按右侧设定的分批节奏只打开已勾选的 ${activeGroupInfo.checkedOfflineWorkers.length} 个未上线账号`
                          : '立即按右侧设定的分批节奏开始打开本组未上线账号（无弹窗确认）'
                      }
                    >
                      <FolderOpenOutlined />
                      <span>
                        {activeGroupInfo.checkedWorkers.length > 0
                          ? `打开已勾选 (${activeGroupInfo.checkedOfflineWorkers.length})`
                          : activeGroupInfo.offlineRememberedKeys.length > 0
                            ? `批量打开未上线 (${activeGroupInfo.offlineRememberedKeys.length})`
                            : `打开未连账号 (${activeGroupInfo.offlineWorkerKeys.length})`}
                      </span>
                    </button>
                    <Popover
                      trigger="click"
                      placement="bottomRight"
                      overlayClassName="muse-pool-popover"
                      content={batchPacingPopoverContent}
                    >
                      <button
                        type="button"
                        className="mp-split-right"
                        title="仅调整每次打开/刷新几个与等待节奏，点击不会立刻开窗"
                      >
                        <span>
                          ⚙ {batchSize}个/批·{batchWaitMode === 'ready' ? '等就绪' : `${batchIntervalSec}s`} ▾
                        </span>
                      </button>
                    </Popover>
                  </div>
                ) : (
                  <Popover
                    trigger="click"
                    placement="bottomRight"
                    overlayClassName="muse-pool-popover"
                    content={batchPacingPopoverContent}
                  >
                    <Tooltip title="设置刷新选中 / 定时任务每次同时处理几个浏览器（防卡死）">
                      <Button size="small" className="mp-btn-menu-pop" icon={<ThunderboltOutlined />}>
                        <span>
                          批处理节奏 ({batchSize}个/批·{batchWaitMode === 'ready' ? '等就绪' : `${batchIntervalSec}s`})
                        </span>
                        <span className="mp-caret-zone">▾</span>
                      </Button>
                    </Tooltip>
                  </Popover>
                )}

                {activeGroupInfo.checkedOpenBrowserWorkers.length > 0 && (
                  <Tooltip title="按设定的分批节奏逐批刷新本组已勾选浏览器，并自动将标签页切回 muse.ai">
                    <Button
                      size="small"
                      className="mp-btn-exec-default"
                      disabled={Boolean(batchJobByGroup[activeGroupInfo.id])}
                      icon={<ReloadOutlined />}
                      onClick={() => handleBatchReloadSelectedInGroup(activeGroupInfo)}
                    >
                      刷新选中 ({activeGroupInfo.checkedOpenBrowserWorkers.length})
                    </Button>
                  </Tooltip>
                )}
                {activeGroupInfo.checkedOpenBrowserWorkers.length > 0 && (
                  <Popconfirm
                    title={`确认关闭「${activeGroupInfo.name}」选中的 ${activeGroupInfo.checkedOpenBrowserWorkers.length} 个账号浏览器？`}
                    description="关闭后这些账号仍保留在所属分组和记忆列表里，随时可再次一键打开。"
                    okText="确认关闭"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => handleBatchCloseSelectedInGroup(activeGroupInfo)}
                  >
                    <Button
                      size="small"
                      danger
                      disabled={Boolean(batchJobByGroup[activeGroupInfo.id])}
                      icon={<PoweroffOutlined />}
                    >
                      关闭选中 ({activeGroupInfo.checkedOpenBrowserWorkers.length})
                    </Button>
                  </Popconfirm>
                )}
              </>
            ) : (
              <Popover
                trigger="click"
                placement="bottomRight"
                overlayClassName="muse-pool-popover"
                content={batchPacingPopoverContent}
              >
                <Button size="small" className="mp-btn-menu-pop" icon={<ThunderboltOutlined />}>
                  <span>
                    批处理节奏 ({batchSize}个/批·{batchWaitMode === 'ready' ? '等就绪' : `${batchIntervalSec}s`})
                  </span>
                  <span className="mp-caret-zone">▾</span>
                </Button>
              </Popover>
            )}

            <Divider type="vertical" style={{ margin: '0 2px' }} />

            <Space wrap size={6}>
              <Tooltip title="开启后，当任何员工遇到「🖐️ 需要批准」暂停时，自动播放提示音 + 弹系统通知提醒你">
                <Tag
                  color={settings.approvalSoundAlert !== false ? 'gold' : 'default'}
                  style={{
                    margin: 0,
                    padding: '1px 7px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                  onClick={() => updateSettings({ approvalSoundAlert: settings.approvalSoundAlert === false })}
                >
                  <BellOutlined />
                  <span>待批准提醒</span>
                  <Switch
                    size="small"
                    checked={settings.approvalSoundAlert !== false}
                    onChange={(checked) => updateSettings({ approvalSoundAlert: checked })}
                  />
                </Tag>
              </Tooltip>

              <Tooltip title="开启后，后台一旦检测到员工出现「🖐️ 需要批准」请求，自动帮你在网页上点击「允许」按钮，全程无需手动值守！">
                <Tag
                  color={settings.autoApproveRequests ? 'green' : 'default'}
                  style={{
                    margin: 0,
                    padding: '1px 7px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                  onClick={() => updateSettings({ autoApproveRequests: !settings.autoApproveRequests })}
                >
                  <RobotOutlined />
                  <span>自动帮点允许</span>
                  <Switch
                    size="small"
                    checked={Boolean(settings.autoApproveRequests)}
                    onChange={(checked) => updateSettings({ autoApproveRequests: checked })}
                  />
                </Tag>
              </Tooltip>

<AiApiToggle />

              <Tooltip title="巡一遍：逐个在火狐窗口里切到「已打开但还在转圈/没连上群控」的标签页（不抢电脑焦点），等它连上再切下一个；已连上的自动跳过">
                <Button
                  size="small"
                  loading={patrolConnecting}
                  onClick={() =>
                    void runPatrolConnect(
                      (poolState?.workers || []).filter((w) => !w.archiveKind).map((w) => w.key),
                      false,
                      true,
                    )
                  }
                >
                  🔄 巡一遍
                </Button>
              </Tooltip>

              <Tooltip title="依次打开在线账号的 Muse 设置→使用情况，读取免费版和额外使用额度并显示在卡片上（单次最多 30 个，自动间隔防限流）">
                <Button
                  size="small"
                  loading={checkingQuota}
                  onClick={() =>
                    void runCheckQuota(
                      (poolState?.workers || []).filter((w) => !w.archiveKind && w.online).map((w) => w.key),
                    )
                  }
                >
                  📊 查额度
                </Button>
              </Tooltip>

              <Tooltip title="滑动并发群发 & 自动机器人值班轮巡（支持单次滑窗发完即关，或按批次打开15个浏览器驻留满5分钟点允许、到点才关窗）">
                <Button
                  size="small"
                  className="mp-btn-modal-primary"
                  icon={
                    poolState?.batchSendJob?.running ? (
                      <LoadingOutlined spin />
                    ) : (
                      <ThunderboltOutlined />
                    )
                  }
                  onClick={() => openBatchSendModal(undefined, 'batch_send')}
                >
                  <span>
                    {poolState?.batchSendJob?.running
                      ? (poolState.batchSendJob.retryRound || 0) > 0
                        ? `🔄 重试 ${poolState.batchSendJob.retryRound}/${poolState.batchSendJob.maxRetryRounds ?? 3} (${poolState.batchSendJob.roundDone ?? 0}/${poolState.batchSendJob.roundTotal ?? 0})`
                        : `🚀 滑窗群发 (${poolState.batchSendJob.done}/${poolState.batchSendJob.total})`
                      : '🚀 滑窗群发'}
                  </span>
                  <span className="mp-badge-modal">弹窗</span>
                </Button>
              </Tooltip>

              <Tooltip title="自动机器人值班轮巡：按设定批次（如每次15个浏览器）依次打开，自动检查点允许或发消息询问，保持开窗满设定分钟数才统一关窗切下一批，支持按轮数/按小时值班">
                <Button
                  size="small"
                  className="mp-btn-modal-primary"
                  style={
                    poolState?.patrolJob?.running
                      ? {
                          background: poolState.patrolJob.paused ? '#d97706' : '#0f766e',
                          borderColor: poolState.patrolJob.paused ? '#d97706' : '#0f766e',
                        }
                      : undefined
                  }
                  icon={poolState?.patrolJob?.running ? <LoadingOutlined spin={!poolState.patrolJob.paused} /> : <RobotOutlined />}
                  onClick={() => openBatchSendModal(undefined, 'patrol')}
                >
                  <span>
                    {poolState?.patrolJob?.running
                      ? `🤖 值班轮巡中 (第${poolState.patrolJob.currentRound}轮·${poolState.patrolJob.currentWaveIndex}/${poolState.patrolJob.totalWavesPerRound}批)`
                      : '🤖 自动轮巡'}
                  </span>
                  <span className="mp-badge-modal">值班</span>
                </Button>
              </Tooltip>

              <Tooltip title="4槽位滑动并发：自动为未定号员工分配唯一工号、发话术等AI回应后自动锁死并关掉新开窗口（所有超时不关窗且发过信息工号永久防复用，支持总表老号邮箱自动认亲）">
                <Button
                  size="small"
                  className="mp-btn-modal-primary"
                  icon={poolState?.autoAssignJob?.running ? <LoadingOutlined spin /> : <LockOutlined />}
                  onClick={openAutoAssignModal}
                >
                  <span>
                    {poolState?.autoAssignJob?.running
                      ? `🪪 自动定号中 (${poolState.autoAssignJob.done}/${poolState.autoAssignJob.total})`
                      : `🪪 自动定号台${pendingVerifyWorkers.length > 0 ? ` (待核实${pendingVerifyWorkers.length})` : ''}`}
                  </span>
                  <span className="mp-badge-modal">弹窗</span>
                </Button>
              </Tooltip>
            </Space>

            <Divider type="vertical" style={{ margin: '0 2px' }} />

            <Button
              size="small"
              className="mp-btn-exec-default"
              icon={<ReloadOutlined spin={loading} />}
              onClick={handleRefresh}
            >
              刷新扫描
            </Button>

            <Tooltip title="新建一个独立副窗口（双开视图）：当前窗口继续挂机自动轮巡，新窗口可独立去操作账号管理、Flow 批量或其他 Muse 分组（快捷键 Shift+Cmd/Ctrl+N）">
              <Button
                size="small"
                className="mp-btn-exec-default"
                onClick={() => {
                  IPC.send('openSecondaryWindow', { route: 'ACCOUNTS' }).catch(() => {});
                }}
              >
                🪟 双开副窗
              </Button>
            </Tooltip>

            <Tooltip title="Firefox 多容器引擎：同一火狐内开 30~40 个隔离账号省内存，与原独立 Chrome 账号 100% 兼容并存">
              <Button
                size="small"
                className="mp-btn-exec-default"
                style={
                  workers.some((w) => Boolean(w.firefoxInfo))
                    ? { borderColor: '#fa8c16', color: '#d46b08' }
                    : undefined
                }
                onClick={() => setFirefoxModalOpen(true)}
              >
                🦊 火狐容器
                {workers.filter((w) => Boolean(w.firefoxInfo)).length > 0
                  ? ` (${workers.filter((w) => Boolean(w.firefoxInfo)).length})`
                  : ''}
              </Button>
            </Tooltip>
            <Tooltip title="监听 Google 总表「24-授权处理总表」：D列=待授权时只打开对应员工号窗口自动点允许，并配置桌面提醒宠物">
              <Button
                size="small"
                className="mp-btn-exec-default"
                style={
                  (authSheetState?.pendingCount || 0) > 0
                    ? { borderColor: '#ef4444', color: '#dc2626', fontWeight: 600 }
                    : authSheetState?.config?.enabled
                      ? { borderColor: '#16a34a', color: '#15803d' }
                      : undefined
                }
                onClick={() => setAuthSheetModalOpen(true)}
              >
                🛡️ 24表精准授权
                {(authSheetState?.pendingCount || 0) > 0
                  ? ` (${authSheetState?.pendingCount})`
                  : authSheetState?.config?.enabled
                    ? ' · 开'
                    : ''}
              </Button>
            </Tooltip>
            <Tooltip title="桌面悬浮小宠：实时看 17表进度 + 24表待授权弹窗声音提醒">
              <Button
                size="small"
                className="mp-btn-exec-default"
                style={
                  petState?.open
                    ? { borderColor: '#0284c7', color: '#0369a1', fontWeight: 600 }
                    : undefined
                }
                onClick={() => void togglePet()}
              >
                🐾 桌面宠物
                {petState?.open
                  ? (petState?.badgeCount || 0) > 0
                    ? ` (${petState?.badgeCount})`
                    : ' · 开'
                  : ''}
              </Button>
            </Tooltip>
          </Space>
        </div>

        {/* 快捷临时分组标签条：点击即筛选并全选该批账号，方便逐批打开、看完关闭 */}
        {tempGroups.length > 0 && (groupViewMode === 'tabs' || activeGroupInfo.isArchive) && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
              marginTop: 7,
              paddingTop: 7,
              borderTop: `1px dashed ${token.colorBorderSecondary}`,
            }}
          >
            <Text strong style={{ fontSize: 12, flexShrink: 0, color: token.colorPrimaryText }}>
              📌 临时分组：
            </Text>
            {tempGroups.map((tg) => {
              const isSelected = activeTempGroupId === tg.id;
              const tgWorkers = tg.keys
                .map((k) => workerByKey.get(k))
                .filter((w): w is MuseWorkerCard => Boolean(w));
              const onlineCnt = tgWorkers.filter((w) => w.online).length;
              return (
                <div
                  key={tg.id}
                  onClick={() =>
                    activateTempGroup(isSelected ? null : tg, activeGroupInfo.id)
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 12,
                    cursor: 'pointer',
                    userSelect: 'none',
                    border: `1px solid ${
                      isSelected
                        ? token.colorPrimary
                        : tg.done
                          ? '#86efac'
                          : token.colorBorderSecondary
                    }`,
                    background: isSelected
                      ? token.colorPrimaryBg
                      : tg.done
                        ? '#f0fdf4'
                        : token.colorFillAlter,
                    color: isSelected
                      ? token.colorPrimary
                      : tg.done
                        ? '#15803d'
                        : token.colorText,
                    fontWeight: isSelected ? 600 : 400,
                  }}
                >
                  <span>
                    {tg.done ? '✓ ' : ''}
                    {tg.name} ({onlineCnt}/{tgWorkers.length})
                  </span>
                  <Tooltip title={tg.done ? '取消已看标记' : '标记为已看完'}>
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleTempGroupDone(tg.id);
                      }}
                      style={{
                        fontSize: 11,
                        opacity: tg.done ? 1 : 0.55,
                        padding: '0 2px',
                      }}
                    >
                      ✓
                    </span>
                  </Tooltip>
                  <Tooltip title="移除此临时分组">
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        removeTempGroup(tg.id);
                      }}
                      style={{
                        fontSize: 11,
                        opacity: 0.55,
                        padding: '0 2px',
                      }}
                    >
                      ✕
                    </span>
                  </Tooltip>
                </div>
              );
            })}
            {activeTempGroup && (
              <Button
                size="small"
                className="mp-btn-xs"
                onClick={() => activateTempGroup(null, activeGroupInfo.id)}
              >
                显示全部
              </Button>
            )}
            <Button
              size="small"
              type="link"
              danger
              className="mp-btn-xs"
              style={{ paddingInline: 4 }}
              onClick={clearAllTempGroups}
            >
              清空临时组
            </Button>
          </div>
        )}

        {/* 左栏收起时的兜底筛选栏：状态、搜索、批量筛选、未开窗开关 */}
        {sidebarCollapsed && groupViewMode === 'tabs' && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
              marginTop: 7,
              paddingTop: 7,
              borderTop: `1px solid ${token.colorBorderSecondary}`,
            }}
          >
            <Segmented
              size="small"
              value={activeGroupUi.statusFilter}
              onChange={(v) => patchGroupUi(activeGroupInfo.id, { statusFilter: v as StatusFilter })}
              options={[
                { label: `全部 (${activeGroupInfo.stats.total})`, value: 'all' },
                { label: `在线待命 (${activeGroupInfo.stats.onlineIdle})`, value: 'online_idle' },
                { label: `等待回复 (${activeGroupInfo.stats.working})`, value: 'working' },
                ...(activeGroupInfo.stats.approval > 0 || activeGroupUi.statusFilter === 'approval'
                  ? [{ label: `🖐️ 需批准 (${activeGroupInfo.stats.approval})`, value: 'approval' as const }]
                  : []),
                { label: `未连接 (${activeGroupInfo.stats.offline})`, value: 'offline' },
              ]}
            />
            <Input
              size="small"
              allowClear
              placeholder={`搜索「${activeGroupInfo.name}」员工 / 邮箱 / 备注（支持空格分隔多词）`}
              value={activeGroupUi.searchKeyword}
              onChange={(e) => patchGroupUi(activeGroupInfo.id, { searchKeyword: e.target.value })}
              style={{ width: 220 }}
            />
            <Popover
              trigger="click"
              placement="bottomLeft"
              overlayClassName="muse-pool-popover"
              open={bulkFilterPopoverOpen}
              onOpenChange={setBulkFilterPopoverOpen}
              content={
                <div style={{ width: 380, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <Text strong style={{ fontSize: 12.5 }}>
                      📋 批量粘贴工号 / 邮箱筛选卡片
                    </Text>
                    {bulkFilterText && (
                      <Button
                        size="small"
                        type="link"
                        danger
                        style={{ padding: 0, height: 18, fontSize: 11.5 }}
                        onClick={() => setBulkFilterText('')}
                      >
                        清空筛选
                      </Button>
                    )}
                  </div>
                  <TextArea
                    rows={5}
                    value={bulkFilterText}
                    onChange={(e) => setBulkFilterText(e.target.value)}
                    placeholder="直接从表格复制一列工号或邮箱粘贴到这里（支持混合输入，如 员工001、015、15 或 xxx@gmail.com；支持换行、逗号、空格、Tab 分隔，筛选时会自动显示未开窗卡片）。"
                    style={{ fontSize: 12 }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                    <Text type="secondary" style={{ fontSize: 11.5 }}>
                      已识别：工号 <Text strong>{parsedBulkFilterTargets.employeeIds.length}</Text> · 邮箱{' '}
                      <Text strong>{parsedBulkFilterTargets.emails.length}</Text>
                      {parsedBulkFilterTargets.total > 0 && (
                        <>
                          {' · '}本组匹配 <Text strong style={{ color: '#1677ff' }}>{activeGroupInfo.filteredWorkers.length}</Text> 个
                        </>
                      )}
                    </Text>
                    <Space size={6}>
                      {parsedBulkFilterTargets.total > 0 && activeGroupInfo.filteredWorkers.length > 0 && (
                        <Button
                          size="small"
                          type="primary"
                          className="mp-btn-exec-primary mp-btn-xs"
                          onClick={() => {
                            selectByConditionInGroup(activeGroupInfo, () => true);
                            setBulkFilterPopoverOpen(false);
                          }}
                        >
                          全选匹配 ({activeGroupInfo.filteredWorkers.length})
                        </Button>
                      )}
                      <Button size="small" className="mp-btn-xs" onClick={() => setBulkFilterPopoverOpen(false)}>
                        完成
                      </Button>
                    </Space>
                  </div>
                </div>
              }
            >
              <Button
                size="small"
                className={
                  parsedBulkFilterTargets.total > 0
                    ? 'mp-btn-modal-subtle is-active'
                    : 'mp-btn-exec-default'
                }
                title="粘贴一列工号或邮箱，直接把对应卡片筛选出来（含未开窗）"
              >
                {parsedBulkFilterTargets.total > 0
                  ? `📋 批量筛选 (${activeGroupInfo.filteredWorkers.length})`
                  : '📋 批量筛选'}
              </Button>
            </Popover>
            {parsedBulkFilterTargets.total > 0 && (
              <Button
                size="small"
                type="link"
                danger
                className="mp-btn-xs"
                style={{ paddingInline: 2 }}
                onClick={() => setBulkFilterText('')}
              >
                ✕ 清空
              </Button>
            )}
            <Tooltip title="关闭时只显示已打开浏览器/在线的窗口卡片（清爽专注）；打开后显示本组全部账号（含未开窗/离线）">
              <Space size={4} style={{ marginLeft: 2 }}>
                <Switch
                  size="small"
                  checked={showClosedCards}
                  onChange={(checked) => setShowClosedCards(checked)}
                />
                <Text style={{ fontSize: 12 }}>显示未开窗({activeGroupInfo.stats.offline})</Text>
              </Space>
            </Tooltip>
          </div>
        )}

        {/* 最近任务执行状态筛选条（仅左栏收起时在右侧展示），有筛选生效时展示批量重发/复制工号/复制邮箱操作栏 */}
        {(sidebarCollapsed &&
          ((poolState?.taskRuns?.length || 0) > 0 ||
            activeGroupInfo.taskCounts.ok +
              activeGroupInfo.taskCounts.warn +
              activeGroupInfo.taskCounts.err +
              activeGroupInfo.taskCounts.wait >
              0 ||
            taskBucketFilter !== 'all' ||
            Boolean(selectedTaskRun))) ||
        taskBucketFilter !== 'all' ||
        Boolean(selectedTaskRun) ||
        parsedBulkFilterTargets.total > 0 ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              marginTop: 7,
              paddingTop: 7,
              borderTop: `1px solid ${token.colorBorderSecondary}`,
            }}
          >
            {sidebarCollapsed && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Text strong style={{ fontSize: 12 }}>
                最近任务：
              </Text>
              <div
                style={{
                  display: 'inline-flex',
                  flexWrap: 'wrap',
                  background: '#f1f5f9',
                  borderRadius: 8,
                  padding: 2,
                  gap: 2,
                }}
              >
                {(
                  [
                    {
                      key: 'all' as TaskFilterValue,
                      label: '全部',
                      count: activeGroupInfo.taskCounts.all,
                      badgeBg: '#e2e8f0',
                      badgeFg: '#334155',
                    },
                    {
                      key: 'ok' as TaskFilterValue,
                      label: '✅ 已开始执行',
                      count: activeGroupInfo.taskCounts.ok,
                      badgeBg: '#f0fdf4',
                      badgeFg: '#16a34a',
                    },
                    {
                      key: 'warn' as TaskFilterValue,
                      label: '🟡 已发未响应',
                      count: activeGroupInfo.taskCounts.warn,
                      badgeBg: '#fffbeb',
                      badgeFg: '#b45309',
                    },
                    {
                      key: 'err' as TaskFilterValue,
                      label: '❌ 没发出',
                      count: activeGroupInfo.taskCounts.err,
                      badgeBg: '#fef2f2',
                      badgeFg: '#dc2626',
                    },
                    {
                      key: 'wait' as TaskFilterValue,
                      label: '⏳ 未开始',
                      count: activeGroupInfo.taskCounts.wait,
                      badgeBg: '#f1f5f9',
                      badgeFg: '#475569',
                    },
                    {
                      key: 'none' as TaskFilterValue,
                      label: '— 未参与',
                      count: activeGroupInfo.taskCounts.none,
                      badgeBg: '#e2e8f0',
                      badgeFg: '#64748b',
                    },
                  ] as const
                ).map((item) => {
                  const active = taskBucketFilter === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setTaskBucketFilter(item.key)}
                      style={{
                        border: 'none',
                        background: active ? '#ffffff' : 'transparent',
                        color: active ? '#0f172a' : '#334155',
                        fontWeight: active ? 600 : 400,
                        boxShadow: active ? '0 1px 3px rgba(0, 0, 0, 0.1)' : 'none',
                        padding: '3px 9px',
                        borderRadius: 6,
                        fontSize: 12,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        lineHeight: '16px',
                      }}
                    >
                      <span>{item.label}</span>
                      <span
                        style={{
                          fontSize: 11,
                          padding: '0 6px',
                          borderRadius: 9,
                          background: item.badgeBg,
                          color: item.badgeFg,
                          fontWeight: 500,
                          lineHeight: '16px',
                        }}
                      >
                        {item.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedTaskRun ? (
                <Space size={6} style={{ fontSize: 11.5 }}>
                  <Tag color="blue" style={{ margin: 0, fontSize: 11.5 }}>
                    只看「{formatTaskShortTime(selectedTaskRun.startedAt)} {selectedTaskRun.sourceLabel}」
                  </Tag>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTaskRunId(null);
                      setTaskBucketFilter('all');
                    }}
                    style={{
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#0f172a',
                      borderRadius: 5,
                      padding: '1px 7px',
                      fontSize: 11,
                      cursor: 'pointer',
                    }}
                  >
                    ✕ 显示全部任务
                  </button>
                </Space>
              ) : (
                <Tooltip title="发送三步确认标准：① 输入框清空 → ② 对话里出现了这条消息 → ③ Muse 开始思考/执行。三步全过 = ✅ 已开始执行；到②为止 = 🟡 已发未响应；①未过或②没出现 = ❌ 没发出。">
                  <Text type="secondary" style={{ fontSize: 11.5, cursor: 'help' }}>
                    按每个号最近一次任务统计（筛选时自动把未开窗账号也显示出来）ⓘ
                  </Text>
                </Tooltip>
              )}
            </div>
            )}

            {(taskBucketFilter !== 'all' || Boolean(selectedTaskRun) || parsedBulkFilterTargets.total > 0) && (() => {
              const actionTargets =
                activeGroupInfo.checkedWorkers.length > 0
                  ? activeGroupInfo.checkedWorkers
                  : activeGroupInfo.filteredWorkers;
              const resendEligibleTargets = actionTargets.filter((w) =>
                Boolean(selectedTaskRun ? selectedTaskRun.bucketByKey[w.key] : w.lastTask),
              );
              return (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '5px 10px',
                    borderRadius: 7,
                    background: '#eff6ff',
                    border: '1px solid #bfdbfe',
                    fontSize: 12,
                    color: '#1e3a8a',
                  }}
                >
                  <span>
                    已筛选出 <strong>{activeGroupInfo.filteredWorkers.length}</strong> 个账号（含未开窗）
                    {activeGroupInfo.checkedWorkers.length > 0 && (
                      <>
                        {' · '}已勾选 <strong>{activeGroupInfo.checkedWorkers.length}</strong> 个
                      </>
                    )}
                  </span>
                  <Popover
                    trigger="click"
                    placement="bottomLeft"
                    overlayClassName="muse-pool-popover"
                    open={quickBatchOpen}
                    onOpenChange={setQuickBatchOpen}
                    content={(() => {
                      const workers = activeGroupInfo.filteredWorkers;
                      const selected = new Set(activeGroupInfo.checkedWorkers.map((worker) => worker.key));
                      const batches = Array.from({ length: Math.ceil(workers.length / quickBatchSize) }, (_, index) =>
                        workers.slice(index * quickBatchSize, (index + 1) * quickBatchSize),
                      );
                      const updateSelection = (keys: string[]) => patchGroupUi(activeGroupInfo.id, {
                        selectedKeys: new Set(keys),
                        hasInitializedSelection: true,
                      });
                      return (
                        <div style={{ width: 420, maxWidth: '75vw' }}>
                          <Space wrap style={{ marginBottom: 10 }}>
                            <Text strong>按当前筛选结果分批</Text>
                            <Text>每批</Text>
                            <InputNumber min={1} max={500} precision={0} value={quickBatchSize}
                              onChange={(value) => setQuickBatchSize(Math.max(1, Math.min(500, Number(value) || 1)))}
                              style={{ width: 72 }} />
                            <Text>个账号</Text>
                          </Space>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxHeight: 180, overflowY: 'auto', marginBottom: 10 }}>
                            {batches.map((batch, index) => {
                              const selectedCount = batch.filter((worker) => selected.has(worker.key)).length;
                              const allSelected = batch.length > 0 && selectedCount === batch.length;
                              const partialSelected = selectedCount > 0 && selectedCount < batch.length;
                              return (
                                <Button
                                  key={index}
                                  size="small"
                                  type={allSelected ? 'primary' : 'default'}
                                  style={{
                                    background: allSelected
                                      ? '#2563eb'
                                      : partialSelected
                                        ? '#eff6ff'
                                        : '#ffffff',
                                    borderColor: allSelected
                                      ? '#2563eb'
                                      : partialSelected
                                        ? '#60a5fa'
                                        : '#d1d5db',
                                    color: allSelected
                                      ? '#ffffff'
                                      : partialSelected
                                        ? '#1d4ed8'
                                        : '#334155',
                                    fontWeight: allSelected || partialSelected ? 600 : 400,
                                  }}
                                  title={batch.map((worker) => worker.employeeName || worker.email).join('、')}
                                  onClick={() => {
                                    const next = new Set(selected);
                                    batch.forEach((worker) => allSelected ? next.delete(worker.key) : next.add(worker.key));
                                    updateSelection([...next]);
                                  }}>
                                  {allSelected ? '✓ ' : ''}第 {index + 1} 批 ({index * quickBatchSize + 1}–{index * quickBatchSize + batch.length})
                                  {partialSelected ? ` · ${selectedCount}` : ''}
                                </Button>
                              );
                            })}
                          </div>
                          <Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>
                            可点选多个批次，或搜索并逐个选择员工；范围仅限当前筛选结果。
                          </Text>
                          <Select mode="multiple" showSearch allowClear maxTagCount="responsive"
                            placeholder="选择员工工号或邮箱" style={{ width: '100%' }}
                            optionFilterProp="label" value={[...selected]}
                            options={workers.map((worker) => ({ value: worker.key, label: `${worker.employeeName || '未命名'} · ${worker.email}` }))}
                            onChange={(keys: string[]) => updateSelection(keys)} />
                          <Space wrap style={{ marginTop: 10 }}>
                            <Text>已选 {selected.size} 个，其中未上线 {activeGroupInfo.checkedOfflineWorkers.length} 个</Text>
                            <Button size="small" onClick={() => updateSelection([])}>清空选择</Button>
                            <Button size="small" type="primary"
                              disabled={activeGroupInfo.isArchive || activeGroupInfo.checkedOfflineWorkers.length === 0 || Boolean(batchJobByGroup[activeGroupInfo.id])}
                              onClick={() => { setQuickBatchOpen(false); void handleBatchOpenOfflineInGroup(activeGroupInfo); }}>
                              打开已选未上线 ({activeGroupInfo.checkedOfflineWorkers.length})
                            </Button>
                          </Space>
                        </div>
                      );
                    })()}
                  >
                    <Button size="small" className="mp-btn-xs" disabled={!activeGroupInfo.filteredWorkers.length}>
                      分批选择
                    </Button>
                  </Popover>
                  <Tooltip title="逐个在火狐窗口里切到还没连上群控的标签页（不抢电脑焦点），等它连上再切下一个；有勾选只巡勾选的，否则巡当前筛选的全部">
                    <Button
                      size="small"
                      className="mp-btn-xs"
                      loading={patrolConnecting}
                      disabled={!activeGroupInfo.filteredWorkers.length}
                      onClick={() =>
                        void runPatrolConnect(
                          (activeGroupInfo.checkedWorkers.length > 0
                            ? activeGroupInfo.checkedWorkers
                            : activeGroupInfo.filteredWorkers
                          ).map((w) => w.key),
                        )
                      }
                    >
                      🔄 巡一遍
                      {activeGroupInfo.checkedWorkers.length > 0
                        ? ` 已勾选(${activeGroupInfo.checkedWorkers.length})`
                        : ''}
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    className="mp-btn-xs"
                    onClick={() => selectByConditionInGroup(activeGroupInfo, () => true)}
                  >
                    全选 ({activeGroupInfo.filteredWorkers.length})
                  </Button>
                  {activeGroupInfo.checkedWorkers.length > 0 && (
                    <Button
                      size="small"
                      className="mp-btn-xs"
                      onClick={() => selectByConditionInGroup(activeGroupInfo, () => false)}
                    >
                      清空勾选
                    </Button>
                  )}
                  <Button
                    size="small"
                    type="primary"
                    className="mp-btn-exec-primary mp-btn-xs"
                    loading={taskResending}
                    disabled={resendEligibleTargets.length === 0}
                    onClick={() =>
                      void handleResendTasks(
                        resendEligibleTargets.map((w) => w.key),
                        selectedTaskRun?.id,
                      )
                    }
                  >
                    🔄 一键重发
                    {activeGroupInfo.checkedWorkers.length > 0
                      ? `已勾选 (${resendEligibleTargets.length})`
                      : `本筛选 (${resendEligibleTargets.length})`}
                  </Button>
                  {(() => {
                    const warnTargets = resendEligibleTargets.filter(
                      (w) => getWorkerTaskBucket(w, selectedTaskRun) === 'warn',
                    );
                    if (warnTargets.length === 0) return null;
                    return (
                      <Button
                        size="small"
                        className="mp-btn-xs"
                        loading={taskRechecking}
                        title="读取开着的窗口：Muse 已开始的改成 ✅，找不到消息的改成 ❌；窗口没开的需先打开"
                        onClick={() =>
                          void handleRecheckTasks(
                            warnTargets.map((w) => w.key),
                            selectedTaskRun?.id,
                          )
                        }
                      >
                        🔍 复查黄色 ({warnTargets.length})
                      </Button>
                    );
                  })()}
                  <Button
                    size="small"
                    className="mp-btn-xs"
                    disabled={actionTargets.length === 0}
                    onClick={() => handleCopyWorkersField(actionTargets, 'emp')}
                  >
                    📋 复制工号
                  </Button>
                  <Button
                    size="small"
                    className="mp-btn-xs"
                    disabled={actionTargets.length === 0}
                    onClick={() => handleCopyWorkersField(actionTargets, 'email')}
                  >
                    📋 复制邮箱
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    danger
                    className="mp-btn-xs"
                    onClick={() => {
                      setTaskBucketFilter('all');
                      setSelectedTaskRunId(null);
                      setBulkFilterText('');
                    }}
                  >
                    ✕ 清空筛选
                  </Button>
                </div>
              );
            })()}
          </div>
        ) : null}
      </Card>

      {/* 🤖 自动机器人值班轮巡实时监控面板（驻留满间隔才关窗 · 全程自动帮点允许） */}
      {poolState?.patrolJob &&
        (poolState.patrolJob.running ||
          (poolState.patrolJob.finishedAt || 0) > dismissedPatrolFinishAt) && (() => {
          const pj = poolState.patrolJob;
          const waveRemainMs = pj.waveCloseAt ? Math.max(0, pj.waveCloseAt - patrolNowTs) : 0;
          const restRemainMs = pj.nextRoundAt ? Math.max(0, pj.nextRoundAt - patrolNowTs) : 0;
          const totalRemainMs = pj.endDeadlineAt ? Math.max(0, pj.endDeadlineAt - patrolNowTs) : 0;
          const roundLabel =
            pj.stopMode === 'rounds'
              ? `第 ${pj.currentRound}/${pj.maxRounds} 轮`
              : pj.stopMode === 'hours'
                ? `第 ${pj.currentRound} 轮（总值班剩 ${formatDurationClock(totalRemainMs)}）`
                : `第 ${pj.currentRound} 轮（持续值班）`;
          const phaseLabel = !pj.running
            ? '🏁 值班轮巡已结束'
            : pj.stopping
              ? '⏹️ 正在收尾停止…'
              : pj.paused
                ? '⏸️ 已暂停（保持当前窗口不关）'
                : pj.phase === 'opening_wave'
                  ? '🚀 正在依次拉起本批浏览器并初检…'
                  : pj.phase === 'guarding_wave'
                    ? '🛡️ 保持开窗驻留盯梢中（到点才关窗）'
                    : pj.phase === 'closing_wave'
                      ? '🧹 间隔到点，正在统一平滑关窗…'
                      : pj.phase === 'round_rest'
                        ? `☕ 整轮巡完休息中（${formatDurationClock(restRemainMs)} 后进下一轮）`
                        : '运行中';

          return (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                border: `1px solid ${!pj.running ? '#86efac' : pj.paused ? '#fcd34d' : '#5eead4'}`,
                background: !pj.running ? '#f0fdf4' : pj.paused ? '#fffbeb' : '#f0fdfa',
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <Tag
                    color={!pj.running ? 'success' : pj.paused ? 'warning' : 'cyan'}
                    style={{ margin: 0, fontWeight: 700, fontSize: 12 }}
                  >
                    🤖 自动值班轮巡 · {phaseLabel}
                  </Tag>
                  <Text strong style={{ fontSize: 12.5, color: '#0f172a' }}>
                    {roundLabel} · 第 {pj.currentWaveIndex}/{pj.totalWavesPerRound} 批（共 {pj.totalTargets} 人，每批 {pj.waveSize} 窗）
                  </Text>
                  {pj.running && pj.waveCloseAt && (
                    <Tag
                      color="processing"
                      style={{ margin: 0, fontWeight: 700, fontSize: 12, paddingInline: 8 }}
                    >
                      ⏱️ 距本批到点关窗：{formatDurationClock(waveRemainMs)}
                    </Tag>
                  )}
                  <span style={{ fontSize: 12, color: '#334155', display: 'inline-flex', gap: 10 }}>
                    <span>
                      ✅ 帮点允许 <b style={{ color: '#15803d' }}>{pj.totalApprovedClicks}</b> 次（{pj.totalApprovedWorkers} 人）
                    </span>
                    <span>💬 已询问 {pj.totalAskedCount} 人</span>
                    <span>📥 已回复 {pj.totalRepliedCount} 人</span>
                  </span>
                </div>

                <Space size={6} wrap>
                  <Button
                    size="small"
                    className="mp-btn-xs"
                    onClick={() => setPatrolDetailExpanded((v) => !v)}
                  >
                    {patrolDetailExpanded ? '收起明细' : `📋 本批明细与日志 (${pj.recentLogs.length})`}
                  </Button>
                  <Button
                    size="small"
                    className="mp-btn-xs"
                    onClick={() => openBatchSendModal(pj.groupId, 'patrol')}
                  >
                    ⚙️ 轮巡设置
                  </Button>
                  {pj.running ? (
                    <>
                      {pj.paused ? (
                        <Button
                          size="small"
                          type="primary"
                          className="mp-btn-xs"
                          icon={<PlayCircleOutlined />}
                          onClick={() => handleControlPatrol('resume')}
                        >
                          继续值班
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          className="mp-btn-xs"
                          icon={<PauseCircleOutlined />}
                          disabled={pj.stopping}
                          onClick={() => handleControlPatrol('pause')}
                        >
                          暂停
                        </Button>
                      )}
                      <Tooltip title="立即结束当前批次的驻留等待，关闭本批新开窗口并马上开始下一批员工">
                        <Button
                          size="small"
                          className="mp-btn-xs"
                          icon={<StepForwardOutlined />}
                          disabled={pj.stopping || pj.phase === 'closing_wave'}
                          onClick={() => handleControlPatrol('next_wave_now')}
                        >
                          切下一批
                        </Button>
                      </Tooltip>
                      <Popconfirm
                        title="确定停止自动值班轮巡？"
                        description="默认会自动关闭本批由轮巡新打开的浏览器窗口（原本手动打开的窗口会保留）。"
                        okText="停止并关掉本批新开窗"
                        cancelText="取消"
                        onConfirm={() => handleControlPatrol('stop', true)}
                      >
                        <Button
                          size="small"
                          danger
                          className="mp-btn-xs"
                          icon={<StopOutlined />}
                          disabled={pj.stopping}
                        >
                          {pj.stopping ? '停止中…' : '停止并关窗'}
                        </Button>
                      </Popconfirm>
                      <Tooltip title="停止自动轮巡，但保留当前正在打开的这批浏览器不关闭">
                        <Button
                          size="small"
                          danger
                          type="dashed"
                          className="mp-btn-xs"
                          disabled={pj.stopping}
                          onClick={() => handleControlPatrol('stop', false)}
                        >
                          停止但留窗
                        </Button>
                      </Tooltip>
                    </>
                  ) : (
                    <Button
                      size="small"
                      className="mp-btn-xs"
                      onClick={() => setDismissedPatrolFinishAt(pj.finishedAt || Date.now())}
                    >
                      关闭面板
                    </Button>
                  )}
                </Space>
              </div>

              {patrolDetailExpanded && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1.35fr) minmax(0, 1fr)',
                    gap: 10,
                    paddingTop: 4,
                    borderTop: '1px dashed rgba(15, 118, 110, 0.25)',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <Text strong style={{ fontSize: 11.5, color: '#0f766e' }}>
                      当前批次窗口状态（{pj.currentWaveWorkers.length} 个）：
                    </Text>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))',
                        gap: 5,
                        maxHeight: 165,
                        overflowY: 'auto',
                      }}
                    >
                      {pj.currentWaveWorkers.map((cw) => (
                        <div
                          key={cw.key}
                          style={{
                            padding: '4px 7px',
                            borderRadius: 5,
                            background: '#ffffff',
                            border: `1px solid ${cw.approvedCount > 0 ? '#86efac' : cw.phase === 'failed' ? '#fecaca' : '#cbd5e1'}`,
                            fontSize: 11,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 2,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                            <Text strong style={{ fontSize: 11 }} ellipsis>
                              {cw.employeeName || cw.email.split('@')[0]}
                            </Text>
                            {cw.approvedCount > 0 ? (
                              <Tag color="success" style={{ margin: 0, fontSize: 10, lineHeight: '15px', paddingInline: 4 }}>
                                允许×{cw.approvedCount}
                              </Tag>
                            ) : cw.wasOpen ? (
                              <Tag style={{ margin: 0, fontSize: 10, lineHeight: '15px', paddingInline: 4 }}>原已开</Tag>
                            ) : null}
                          </div>
                          <div
                            style={{
                              fontSize: 10.5,
                              color: cw.phase === 'failed' ? '#dc2626' : '#64748b',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                            title={cw.stageText}
                          >
                            {cw.stageText}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <Text strong style={{ fontSize: 11.5, color: '#0f766e' }}>
                      最近值班巡检日志：
                    </Text>
                    <div
                      style={{
                        maxHeight: 165,
                        overflowY: 'auto',
                        background: '#ffffff',
                        border: '1px solid #cbd5e1',
                        borderRadius: 5,
                        padding: '5px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        fontSize: 11,
                      }}
                    >
                      {pj.recentLogs.length === 0 ? (
                        <Text type="secondary" style={{ fontSize: 11 }}>暂无日志</Text>
                      ) : (
                        pj.recentLogs.slice(0, 30).map((lg) => {
                          const d = new Date(lg.at);
                          const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
                          const who = lg.employeeName || (lg.email ? lg.email.split('@')[0] : '');
                          return (
                            <div
                              key={lg.id}
                              style={{
                                color:
                                  lg.kind === 'approved'
                                    ? '#15803d'
                                    : lg.kind === 'failed'
                                      ? '#dc2626'
                                      : '#334155',
                                fontWeight: lg.kind === 'approved' ? 600 : 400,
                                lineHeight: 1.4,
                              }}
                            >
                              <span style={{ color: '#94a3b8', marginRight: 5 }}>[{timeStr}]</span>
                              {who && <span style={{ fontWeight: 600, marginRight: 4 }}>{who}:</span>}
                              <span>{lg.detail}</span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

      {/* 待批准全局醒目提醒横幅：直接在此一键帮点允许 / 一键全部允许，不用再一个个切窗口找！ */}
      {approvalWorkers.length > 0 && (
        <Alert
          type="warning"
          showIcon={false}
          style={{
            padding: '7px 12px',
            borderColor: token.colorWarning,
            background: token.colorWarningBg,
            flexShrink: 0,
          }}
          message={
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, flex: 1 }}>
                <Text strong style={{ fontSize: 12.5, color: token.colorWarningText }}>
                  🖐️ 当前有 {approvalWorkers.length} 个员工等待批准请求（可直接远程帮点允许）：
                </Text>
                {approvalWorkers.map((aw) => {
                  const label = aw.employeeName || aw.email.split('@')[0];
                  const awGroupName = groupNameById.get(aw.groupId || UNGROUPED_ID) || '未分组';
                  const isWorkingApprove = Boolean(approvingMap[aw.key]);
                  return (
                    <div
                      key={aw.key}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '3px 8px',
                        borderRadius: 6,
                        background: token.colorBgContainer,
                        border: `1px solid ${token.colorWarningBorder}`,
                        fontSize: 12,
                      }}
                    >
                      <Text
                        strong
                        style={{ cursor: 'pointer', fontSize: 12 }}
                        onClick={() => handleQuickLocate(aw)}
                      >
                        {customGroups.length > 0 ? `[${awGroupName}] ${label}` : label}
                      </Text>
                      {aw.approvalDetail && (
                        <Tooltip title={aw.approvalDetail}>
                          <Text type="secondary" ellipsis style={{ maxWidth: 180, fontSize: 11 }}>
                            ({aw.approvalDetail})
                          </Text>
                        </Tooltip>
                      )}
                      <Button
                        size="small"
                        type="primary"
                        className="mp-btn-exec-primary mp-btn-xs"
                        icon={<CheckOutlined />}
                        loading={isWorkingApprove}
                        onClick={() => handleRespondApproval([aw.key], 'allow')}
                        style={{ height: 22, paddingInline: 7, fontSize: 11 }}
                      >
                        帮点允许
                      </Button>
                      <Button
                        size="small"
                        danger
                        className="mp-btn-xs"
                        icon={<CloseOutlined />}
                        loading={isWorkingApprove}
                        onClick={() => handleRespondApproval([aw.key], 'reject')}
                        style={{ height: 22, paddingInline: 6, fontSize: 11 }}
                      >
                        拒绝
                      </Button>
                      <Button
                        size="small"
                        type="text"
                        className="mp-btn-xs"
                        icon={<DesktopOutlined />}
                        onClick={() => handleFocusWindow(aw)}
                        style={{ height: 22, paddingInline: 4, fontSize: 11 }}
                        title="切到该浏览器窗口查看"
                      />
                    </div>
                  );
                })}
              </div>
              {approvalWorkers.length > 1 && (
                <Button
                  size="small"
                  type="primary"
                  className="mp-btn-exec-primary"
                  icon={<CheckOutlined />}
                  loading={batchApproving}
                  onClick={() =>
                    handleRespondApproval(
                      approvalWorkers.map((w) => w.key),
                      'allow',
                    )
                  }
                  style={{ fontWeight: 600 }}
                >
                  ✅ 一键全部允许 ({approvalWorkers.length})
                </Button>
              )}
            </div>
          }
        />
      )}

      {/* ⚠️ 待核实工号醒目提示条（消息已发但等回复超时，冻结工号防撞号，人工一键锁死或释放） */}
      {!poolState?.autoAssignJob?.running && pendingVerifyWorkers.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ padding: '6px 12px' }}
          message={
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <Text strong style={{ color: token.colorWarningText }}>
                ⚠️ 待核实工号（共 {pendingVerifyWorkers.length} 个，已发出定号消息但超时未读回，工号已冻结防撞号）：
              </Text>
              {pendingVerifyWorkers.map((pw) => (
                <span
                  key={pw.key}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: token.colorBgContainer,
                    border: `1px solid ${token.colorWarningBorder}`,
                  }}
                >
                  <Tag
                    color="warning"
                    style={{ margin: 0, cursor: 'pointer', fontWeight: 600 }}
                    onClick={() => handleQuickLocate(pw)}
                  >
                    {pw.pendingVerifyEmployeeName} · {pw.email}
                  </Tag>
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: '0 3px', height: 18, fontSize: 11 }}
                    onClick={() => handleResolvePendingVerify(pw.key, 'confirm_lock')}
                  >
                    锁死
                  </Button>
                  <Button
                    size="small"
                    type="link"
                    danger
                    style={{ padding: '0 3px', height: 18, fontSize: 11 }}
                    onClick={() => handleResolvePendingVerify(pw.key, 'release')}
                  >
                    解标(号不复用)
                  </Button>
                </span>
              ))}
            </div>
          }
        />
      )}

      {/* 工号冲突醒目提示条：点击对应账号即可直接定位去修改/固定 */}
      {conflictEntries.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ padding: '6px 12px' }}
          message={
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <Text strong style={{ color: token.colorWarningText }}>
                发现工号冲突（请点击账号定位核对，并点「保存固定」锁定真实工号）：
              </Text>
              {conflictEntries.map(({ empName, list }) => (
                <span key={empName} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Tag color="error" style={{ margin: 0, fontWeight: 600 }}>
                    {empName} ×{list.length}
                  </Tag>
                  {list.map((cw) => (
                    <Tag
                      key={cw.key}
                      style={{ margin: 0, cursor: 'pointer' }}
                      onClick={() => handleQuickLocate(cw)}
                    >
                      {cw.email}
                      {cw.archiveKind
                        ? ` [已封存·${ARCHIVE_KIND_META[cw.archiveKind].short}]`
                        : cw.manualEmployeeName
                          ? ' (已固定)'
                          : ' (网页识别)'}
                    </Tag>
                  ))}
                </span>
              ))}
            </div>
          }
        />
      )}

      {/* 主工作区：支持「🗂️ 标签页切换」与「🪟 多组同屏分栏」两种模式，每组各自拥有独立卡片区与独立信息对话框；归档库始终单页展示 */}
      {(groupViewMode === 'tabs' || activeGroupInfo.isArchive) ? (
        <>
          {activeGroupInfo.isArchive && (() => {
            const wasteCount = archivedWorkers.filter((w) => w.archiveKind === 'waste').length;
            const takenCount = archivedWorkers.filter((w) => w.archiveKind === 'taken_over').length;
            const suspendedCount = archivedWorkers.filter((w) => w.archiveKind === 'suspended').length;
            return (
              <div
                style={{
                  flexShrink: 0,
                  padding: '8px 12px',
                  borderRadius: token.borderRadiusLG,
                  background: token.colorBgContainer,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                  }}
                >
                  <Space wrap size={6}>
                    <Text strong style={{ fontSize: 12.5 }}>
                      🗄️ 归档 / 离职员工库
                    </Text>
                    {(
                      [
                        { key: 'all' as const, label: `全部归档 (${archivedWorkers.length})` },
                        { key: 'waste' as const, label: `🗑️ 废物/淘汰 (${wasteCount})` },
                        { key: 'taken_over' as const, label: `🚫 他人占用·跳槽 (${takenCount})` },
                        { key: 'suspended' as const, label: `⏸️ 停用封存 (${suspendedCount})` },
                      ]
                    ).map((tab) => {
                      const active = archiveKindFilter === tab.key;
                      return (
                        <Button
                          key={tab.key}
                          size="small"
                          type={active ? 'primary' : 'default'}
                          ghost={active}
                          onClick={() => setArchiveKindFilter(tab.key)}
                          style={{ fontSize: 11.5 }}
                        >
                          {tab.label}
                        </Button>
                      );
                    })}
                  </Space>
                  <Text type="secondary" style={{ fontSize: 11.5 }}>
                    点击卡片顶部的「♻️ 恢复在职」或勾选后批量操作，即可还原回原排班组
                  </Text>
                </div>
                <Text type="secondary" style={{ fontSize: 11.5 }}>
                  已归档账号不出现在日常分组，100% 排除出滑窗群发、值班轮巡、定时任务与自动分配；原绑定 / 待核实 / 已用员工工号永久封存保留，绝不重复分配给其他账号。
                </Text>
              </div>
            );
          })()}

          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              padding: 3,
            }}
          >
            {activeGroupInfo.filteredWorkers.length === 0 ? (
              <Card style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Empty
                  description={
                    <Space direction="vertical" size={6}>
                      <Text>
                        {activeGroupInfo.isArchive
                          ? activeGroupInfo.workers.length === 0
                            ? '「归档/离职库」当前暂无已归档账号'
                            : '当前分类或搜索条件下暂无匹配的归档账号'
                          : activeGroupInfo.workers.length === 0
                            ? `分组「${activeGroupInfo.name}」当前还没有分配账号`
                            : `分组「${activeGroupInfo.name}」暂无符合筛选条件的账号`}
                      </Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {activeGroupInfo.isArchive
                          ? '在任意在职员工卡片右侧点击「🚫▾」或勾选后点工具栏「🚫 归档/离职」，即可按废物/他人占用/停用归档'
                          : activeGroupInfo.workers.length === 0
                            ? !activeGroupInfo.isUngrouped
                              ? '点击下方按钮即可勾选账号移入本组（一个账号只能存在一个组里，自动去重）'
                              : '所有账号均已分配到自定义分组，或可在顶部切换软件分类扫描更多账号'
                            : '可切换上方状态筛选或清空搜索关键词查看'}
                      </Text>
                      {!activeGroupInfo.isUngrouped && !activeGroupInfo.isArchive && activeGroupInfo.workers.length === 0 && (
                        <Button
                          size="small"
                          className="mp-btn-modal-subtle"
                          icon={<TeamOutlined />}
                          onClick={() => openEditGroupModal(activeGroupInfo.id)}
                        >
                          <span>为「{activeGroupInfo.name}」分配账号</span>
                          <span className="mp-badge-modal">弹窗</span>
                        </Button>
                      )}
                    </Space>
                  }
                />
              </Card>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns,
                  gap: 8,
                  zoom: overallScale !== 100 ? overallScale / 100 : undefined,
                }}
              >
                {activeGroupInfo.filteredWorkers.map((w) => renderWorkerCard(w, activeGroupInfo))}
              </div>
            )}
          </div>

          {!activeGroupInfo.isArchive && renderGroupComposer(activeGroupInfo, false)}
        </>
      ) : (
        /* 🪟 多组同屏分栏模式：多个分组并排显示，每个分组拥有自己独立的筛选栏、员工卡片区和底部独立信息对话框 */
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: isSingleRowSplit ? 'hidden' : 'auto',
            padding: 2,
          }}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${splitGroupCols}, minmax(0, 1fr))`,
              gridAutoRows: isSingleRowSplit ? '1fr' : undefined,
              gap: 10,
              height: isSingleRowSplit ? '100%' : 'auto',
            }}
          >
            {splitVisibleGroups.map((gInfo) => {
              const gUi = groupUiMap[gInfo.id] || createDefaultGroupUiState();
              const isFocusedGroup = gInfo.id === activeGroupInfo.id;
              const rawGroupObj = customGroups.find((cg) => cg.id === gInfo.id);
              const splitPopId = `split-toolbar:${gInfo.id}`;

              return (
                <div
                  key={gInfo.id}
                  ref={(el) => {
                    splitGroupDomRefs.current[gInfo.id] = el;
                  }}
                  onClick={() => {
                    if (activeGroupInfo.id !== gInfo.id) {
                      updateSettings({ activeGroupId: gInfo.id });
                    }
                  }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: isSingleRowSplit ? '100%' : 'clamp(500px, 70vh, 760px)',
                    minHeight: 0,
                    overflow: 'hidden',
                    borderRadius: token.borderRadiusLG,
                    background: token.colorBgContainer,
                    border: `1.5px solid ${isFocusedGroup ? gInfo.accentColor : token.colorBorderSecondary}`,
                    borderTop: `3px solid ${gInfo.accentColor}`,
                    boxShadow: isFocusedGroup ? '0 2px 8px rgba(0, 0, 0, 0.06)' : undefined,
                  }}
                >
                  {/* 分组面板专属顶部栏 */}
                  <div
                    style={{
                      flexShrink: 0,
                      padding: '7px 10px',
                      borderBottom: `1px solid ${token.colorBorderSecondary}`,
                      background: token.colorFillQuaternary,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                      }}
                    >
                      <Space size={5} wrap>
                        <span
                          style={{
                            width: 9,
                            height: 9,
                            borderRadius: '50%',
                            background: gInfo.accentColor,
                            display: 'inline-block',
                          }}
                        />
                        <Text strong style={{ fontSize: 13.5 }}>
                          {gInfo.name}
                        </Text>
                        <Tag color={gInfo.stats.online > 0 ? 'success' : 'default'} style={{ margin: 0, fontSize: 11 }}>
                          在线 {gInfo.stats.online}/{gInfo.stats.total}
                        </Tag>
                        {gInfo.stats.approval > 0 && (
                          <Tag color="warning" className="muse-approval-pulse" style={{ margin: 0, fontSize: 11 }}>
                            🖐️ 需批准 {gInfo.stats.approval}
                          </Tag>
                        )}
                      </Space>

                      <Space size={4} wrap>
                        {!gInfo.isUngrouped && (
                          <Tooltip title="打开分组管理弹窗分配该组账号成员">
                            <Button
                              size="small"
                              className="mp-btn-modal-subtle mp-btn-xs"
                              icon={<TeamOutlined />}
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditGroupModal(gInfo.id);
                              }}
                            >
                              <span>成员</span>
                              <span className="mp-badge-modal">弹窗</span>
                            </Button>
                          </Tooltip>
                        )}
                        {gInfo.checkedWorkers.length > 0 && (
                          <>
                            <Popover
                              trigger="click"
                              placement="bottomRight"
                              overlayClassName="muse-pool-popover"
                              open={movePopoverKey === splitPopId}
                              onOpenChange={(open) => setMovePopoverKey(open ? splitPopId : null)}
                              content={renderMoveGroupMenu(
                                gInfo.checkedWorkers.map((w) => w.key),
                                gInfo.id,
                              )}
                            >
                              <Button
                                size="small"
                                className="mp-btn-menu-pop mp-btn-xs"
                                icon={<SwapOutlined />}
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span>移组({gInfo.checkedWorkers.length})</span>
                                <span className="mp-caret-zone">▾</span>
                              </Button>
                            </Popover>
                            <Popover
                              trigger="click"
                              placement="bottomRight"
                              overlayClassName="muse-pool-popover"
                              open={softGroupPopoverKey === splitPopId}
                              onOpenChange={(open) => setSoftGroupPopoverKey(open ? splitPopId : null)}
                              content={
                                softGroupPopoverKey === splitPopId
                                  ? renderSoftGroupMenu(gInfo.checkedWorkers.map((w) => w.key))
                                  : <span />
                              }
                            >
                              <Button
                                size="small"
                                className="mp-btn-menu-pop mp-btn-xs"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span>🏷️ 账号组({gInfo.checkedWorkers.length})</span>
                                <span className="mp-caret-zone">▾</span>
                              </Button>
                            </Popover>
                            <Popover
                              trigger="click"
                              placement="bottomRight"
                              overlayClassName="muse-pool-popover"
                              open={archivePopoverKey === splitPopId}
                              onOpenChange={(open) => setArchivePopoverKey(open ? splitPopId : null)}
                              content={
                                archivePopoverKey === splitPopId
                                  ? renderArchiveMenu(gInfo.checkedWorkers.map((w) => w.key))
                                  : <span />
                              }
                            >
                              <Button
                                size="small"
                                danger
                                className="mp-btn-menu-pop mp-btn-xs"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <span>🚫 归档({gInfo.checkedWorkers.length})</span>
                                <span className="mp-caret-zone">▾</span>
                              </Button>
                            </Popover>
                            <Tooltip title="忘记所选员工（移出「已记住员工」，可选是否保留或释放工号）">
                              <Button
                                size="small"
                                danger
                                className="mp-btn-xs"
                                icon={<DeleteOutlined />}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openDeleteMembersModal(gInfo.checkedWorkers, gInfo);
                                }}
                              >
                                忘记({gInfo.checkedWorkers.length})
                              </Button>
                            </Tooltip>
                          </>
                        )}
                        {batchJobByGroup[gInfo.id] && (
                          <Space size={3} onClick={(e) => e.stopPropagation()}>
                            <Tag
                              color="processing"
                              icon={<LoadingOutlined spin />}
                              style={{ margin: 0, fontSize: 11 }}
                            >
                              {batchJobByGroup[gInfo.id].stageText}
                            </Tag>
                            <Tooltip title="立即停止后续批次（已开窗口保留）">
                              <Button
                                size="small"
                                danger
                                type="primary"
                                className="mp-btn-xs"
                                icon={<StopOutlined />}
                                onClick={() => handleCancelGroupBatchJob(gInfo.id)}
                              >
                                停
                              </Button>
                            </Tooltip>
                          </Space>
                        )}
                        {gInfo.offlineWorkerKeys.length > 0 && (
                          <div
                            className={`mp-split-wrap mp-split-compact${batchJobByGroup[gInfo.id] ? ' is-disabled' : ''}`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Tooltip title={`立刻按每批 ${batchSize} 个逐批打开本组未上线账号进入 muse.ai`}>
                              <button
                                type="button"
                                className="mp-split-left"
                                disabled={Boolean(batchJobByGroup[gInfo.id]) || (gInfo.checkedWorkers.length > 0 && gInfo.checkedOfflineWorkers.length === 0)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleBatchOpenOfflineInGroup(gInfo);
                                }}
                              >
                                <FolderOpenOutlined />
                                <span>
                                  {gInfo.checkedWorkers.length > 0
                                    ? `开已选(${gInfo.checkedOfflineWorkers.length})`
                                    : `开未连(${gInfo.offlineRememberedKeys.length || gInfo.offlineWorkerKeys.length})`}
                                </span>
                              </button>
                            </Tooltip>
                            <Popover
                              trigger="click"
                              placement="bottomRight"
                              overlayClassName="muse-pool-popover"
                              content={batchPacingPopoverContent}
                            >
                              <button
                                type="button"
                                className="mp-split-right"
                                onClick={(e) => e.stopPropagation()}
                                title="调整分批节奏（不会立刻开窗）"
                              >
                                ⚙ {batchSize}/批▾
                              </button>
                            </Popover>
                          </div>
                        )}
                        {gInfo.checkedOpenBrowserWorkers.length > 0 && (
                          <Tooltip title={`按每批 ${batchSize} 个逐批刷新本组已勾选浏览器并切回 muse.ai 标签页`}>
                            <Button
                              size="small"
                              className="mp-btn-exec-default mp-btn-xs"
                              disabled={Boolean(batchJobByGroup[gInfo.id])}
                              icon={<ReloadOutlined />}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleBatchReloadSelectedInGroup(gInfo);
                              }}
                            >
                              刷({gInfo.checkedOpenBrowserWorkers.length})
                            </Button>
                          </Tooltip>
                        )}
                        {gInfo.checkedOpenBrowserWorkers.length > 0 && (
                          <Popconfirm
                            title={`确认关闭「${gInfo.name}」选中的 ${gInfo.checkedOpenBrowserWorkers.length} 个浏览器？`}
                            okText="关闭"
                            cancelText="取消"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => handleBatchCloseSelectedInGroup(gInfo)}
                          >
                            <Button
                              size="small"
                              danger
                              className="mp-btn-xs"
                              disabled={Boolean(batchJobByGroup[gInfo.id])}
                              icon={<PoweroffOutlined />}
                              onClick={(e) => e.stopPropagation()}
                            >
                              关({gInfo.checkedOpenBrowserWorkers.length})
                            </Button>
                          </Popconfirm>
                        )}
                        {rawGroupObj && (
                          <Popconfirm
                            title={`确认删除分组「${gInfo.name}」？`}
                            description="组内账号将自动移回「未分组」，不会删除原账号。"
                            okText="删除"
                            cancelText="取消"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => handleDeleteGroup(rawGroupObj)}
                          >
                            <Button
                              size="small"
                              type="text"
                              danger
                              className="mp-btn-xs"
                              icon={<DeleteOutlined />}
                              onClick={(e) => e.stopPropagation()}
                              style={{ height: 22, paddingInline: 4 }}
                            />
                          </Popconfirm>
                        )}
                      </Space>
                    </div>

                    {/* 分栏内紧凑筛选 + 搜索 + 快捷勾选 */}
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 5,
                        marginTop: 5,
                      }}
                    >
                      <Space size={4} wrap>
                        <Segmented
                          size="small"
                          value={gUi.statusFilter}
                          onChange={(v) => patchGroupUi(gInfo.id, { statusFilter: v as StatusFilter })}
                          options={[
                            { label: `全(${gInfo.stats.total})`, value: 'all' },
                            { label: `待命(${gInfo.stats.onlineIdle})`, value: 'online_idle' },
                            { label: `回复中(${gInfo.stats.working})`, value: 'working' },
                            ...(gInfo.stats.approval > 0 || gUi.statusFilter === 'approval'
                              ? [{ label: `🖐️(${gInfo.stats.approval})`, value: 'approval' as const }]
                              : []),
                            { label: `离线(${gInfo.stats.offline})`, value: 'offline' },
                          ]}
                        />
                        <Input
                          size="small"
                          allowClear
                          placeholder="搜本组员工/邮箱"
                          value={gUi.searchKeyword}
                          onChange={(e) => patchGroupUi(gInfo.id, { searchKeyword: e.target.value })}
                          style={{ width: 128, height: 24, fontSize: 12 }}
                        />
                      </Space>

                      <Space size={4}>
                        <Text type="secondary" style={{ fontSize: 11.5 }}>
                          已选 {gInfo.checkedOnlineWorkers.length}/{gInfo.stats.online}
                        </Text>
                        <div className="mp-compact-seg" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="mp-compact-seg-btn is-xs"
                            onClick={() => selectByConditionInGroup(gInfo, (w) => w.online)}
                          >
                            全选在线
                          </button>
                          <button
                            type="button"
                            className="mp-compact-seg-btn is-xs"
                            onClick={() =>
                              selectByConditionInGroup(gInfo, (w) => w.online && !w.working && !w.approvalHint)
                            }
                          >
                            待命
                          </button>
                          <button
                            type="button"
                            className="mp-compact-seg-btn is-xs"
                            onClick={() => selectByConditionInGroup(gInfo, () => false)}
                          >
                            清空
                          </button>
                        </div>
                      </Space>
                    </div>

                    {renderGroupOverviewTags(gInfo, true)}
                  </div>

                  {/* 分组面板内部独立滚动的员工卡片区 */}
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflowY: 'auto',
                      padding: 6,
                      background: token.colorBgLayout,
                    }}
                  >
                    {gInfo.filteredWorkers.length === 0 ? (
                      <div
                        style={{
                          height: '100%',
                          minHeight: 160,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Empty
                          image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={
                            <Space direction="vertical" size={4}>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                {gInfo.workers.length === 0
                                  ? `「${gInfo.name}」暂未分配账号`
                                  : '本组暂无匹配筛选条件的账号'}
                              </Text>
                              {!gInfo.isUngrouped && gInfo.workers.length === 0 && (
                                <Button
                                  size="small"
                                  className="mp-btn-modal-subtle"
                                  icon={<TeamOutlined />}
                                  onClick={() => openEditGroupModal(gInfo.id)}
                                >
                                  <span>分配账号到本组</span>
                                  <span className="mp-badge-modal">弹窗</span>
                                </Button>
                              )}
                            </Space>
                          }
                        />
                      </div>
                    ) : (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: splitPanelCardGridColumns,
                          gap: 8,
                          zoom: overallScale !== 100 ? overallScale / 100 : undefined,
                        }}
                      >
                        {gInfo.filteredWorkers.map((w) => renderWorkerCard(w, gInfo))}
                      </div>
                    )}
                  </div>

                  {/* 分组面板底部固定专属独立信息对话框 */}
                  {renderGroupComposer(gInfo, true)}
                </div>
              );
            })}
            {splitGroupCols >= 2 && splitVisibleGroups.length === 1 && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 10,
                  padding: 24,
                  height: isSingleRowSplit ? '100%' : 'clamp(500px, 70vh, 760px)',
                  minHeight: 0,
                  borderRadius: token.borderRadiusLG,
                  background: token.colorFillQuaternary,
                  border: `1.5px dashed ${token.colorBorder}`,
                  textAlign: 'center',
                }}
              >
                <SplitCellsOutlined style={{ fontSize: 28, color: token.colorTextTertiary }} />
                <Text strong style={{ fontSize: 13.5 }}>
                  当前仅有 1 个可见分组面板
                </Text>
                <Text type="secondary" style={{ fontSize: 12, maxWidth: 320 }}>
                  新建第 2 个 Muse 分组后，即可在左右两栏同时独立筛选账号、各自派发对话任务；如需浏览/操作两套不同页面，也可点击左上「🪟 双开副窗」。
                </Text>
                <Space wrap size={8}>
                  <Button
                    type="primary"
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={() => openCreateGroupModal()}
                  >
                    新建第 2 组（开启双栏并排）
                  </Button>
                  {customGroups.length >= 1 && !showEmptyUngroupedInSplit && (
                    <Button
                      size="small"
                      onClick={() => setShowEmptyUngroupedInSplit(true)}
                    >
                      显示空「未分组」分栏
                    </Button>
                  )}
                </Space>
              </div>
            )}
          </div>
        </div>
      )}
        </div>
      </div>

      {/* 放大独立单聊窗口（实时同步该员工完整对话 + 对话输入框） */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          expandedWorker ? (
            <Space size={8} wrap>
              <Text strong>{expandedWorker.employeeName || '未命名员工'}</Text>
              <Tag color="blue" style={{ margin: 0 }}>
                📂 {groupNameById.get(expandedWorker.groupId || UNGROUPED_ID) || '未分组'}
              </Tag>
              <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
                {expandedWorker.email}
              </Text>
              {expandedWorker.approvalHint ? (
                <Tag color="warning">🖐️ 待网页批准</Tag>
              ) : expandedWorker.working ? (
                <Tag color="processing" icon={<LoadingOutlined spin />}>
                  等待回复中 <LiveWaitDuration workingSince={expandedWorker.workingSince} />
                </Tag>
              ) : (
                <Tag color="success">✅ 在线待命</Tag>
              )}
            </Space>
          ) : (
            '单独聊天窗口'
          )
        }
        open={Boolean(expandedWorker)}
        onCancel={() => {
          if (expandedWorkerKey) {
            setCardDraftSyncMap((prev) => ({
              ...prev,
              [expandedWorkerKey]: (prev[expandedWorkerKey] || 0) + 1,
            }));
          }
          setExpandedWorkerKey(null);
        }}
        footer={null}
        width={760}
        destroyOnClose
      >
        {expandedWorker && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              ref={expandedScrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
                expandedPinnedBottomRef.current = distFromBottom <= 36;
              }}
              style={{
                height: '62vh',
                overflowY: 'auto',
                background: token.colorFillAlter,
                borderRadius: token.borderRadius,
                border: `1px solid ${token.colorBorderSecondary}`,
                padding: 14,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              {expandedWorker.messages.length === 0 && !expandedWorker.working && !expandedWorker.approvalHint ? (
                <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Text type="secondary">暂无聊天记录，在下方输入框直接发送消息即可</Text>
                </div>
              ) : (
                <>
                  {expandedWorker.messages.map((m, idx) => {
                    const isUser = m.role === 'user';
                    return (
                      <div
                        key={m.id || idx}
                        style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start' }}
                      >
                        <div
                          style={{
                            maxWidth: isUser ? '82%' : '94%',
                            padding: '8px 12px',
                            borderRadius: 10,
                            fontSize: 13.5,
                            lineHeight: 1.65,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            userSelect: 'text',
                            background: isUser ? token.colorPrimary : token.colorBgContainer,
                            color: isUser ? token.colorTextLightSolid : token.colorText,
                            border: isUser ? 'none' : `1px solid ${token.colorBorderSecondary}`,
                          }}
                        >
                          <div>{m.text}</div>
                          {!isUser && m.links && m.links.length > 0 && (
                            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                              {m.links.map((lk, lIdx) => (
                                <Tag
                                  key={lIdx}
                                  color="blue"
                                  icon={<LinkOutlined />}
                                  style={{ cursor: 'pointer', margin: 0 }}
                                  onClick={() => IPC.send('musePoolOpenExternalUrl', lk.url)}
                                >
                                  {lk.text}
                                </Tag>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {expandedWorker.working && (
                    <div style={{ display: 'flex', justifyContent: 'flex-start', marginTop: 4 }}>
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 10,
                          padding: '9px 14px',
                          borderRadius: 16,
                          background: token.colorBgContainer,
                          border: `1px solid ${token.colorPrimaryBorder}`,
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            padding: '5px 9px',
                            borderRadius: 12,
                            background: token.colorFillSecondary,
                            color: token.colorPrimary,
                          }}
                        >
                          <span className="muse-typing-dot" />
                          <span className="muse-typing-dot" />
                          <span className="muse-typing-dot" />
                        </span>
                        <Text style={{ fontSize: 13, color: token.colorPrimaryText }}>
                          Muse 正在思考/执行中，等待回复…{' '}
                          <LiveWaitDuration workingSince={expandedWorker.workingSince} paren />
                        </Text>
                      </div>
                    </div>
                  )}

                  {expandedWorker.approvalHint && (
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '8px 12px',
                        borderRadius: 8,
                        background: token.colorWarningBg,
                        border: `1px solid ${token.colorWarningBorder}`,
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 220 }}>
                        <Text style={{ fontSize: 13, color: token.colorWarningText, fontWeight: 500 }}>
                          🖐️ {expandedWorker.approvalHint}
                        </Text>
                        {expandedWorker.approvalDetail && (
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            请求内容：{expandedWorker.approvalDetail}
                          </Text>
                        )}
                      </div>
                      <Space size={6}>
                        <Button
                          size="small"
                          type="primary"
                          icon={<CheckOutlined />}
                          loading={Boolean(approvingMap[expandedWorker.key])}
                          onClick={() => handleRespondApproval([expandedWorker.key], 'allow')}
                        >
                          帮点允许
                        </Button>
                        <Button
                          size="small"
                          danger
                          icon={<CloseOutlined />}
                          loading={Boolean(approvingMap[expandedWorker.key])}
                          onClick={() => handleRespondApproval([expandedWorker.key], 'reject')}
                        >
                          拒绝
                        </Button>
                        <Button size="small" icon={<DesktopOutlined />} onClick={() => handleFocusWindow(expandedWorker)}>
                          切浏览器
                        </Button>
                      </Space>
                    </div>
                  )}
                </>
              )}
            </div>

            <ImageAttachmentStrip
              target={expandedWorker.key}
              list={cardImagesMap[expandedWorker.key] || EMPTY_IMAGES}
              compact={false}
              onPreviewImage={setPreviewImageItem}
              onRemoveImage={removeImageFromTarget}
              onClearImages={clearImagesForTarget}
            />

            <div
              style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}
              onDragOver={(e) => {
                if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
              }}
              onDrop={(e) => handleDropImages(e, expandedWorker.key)}
            >
              <TextArea
                autoFocus
                autoSize={{ minRows: 2, maxRows: 5 }}
                value={expandedDraft}
                onPaste={(e) => handlePasteImages(e, expandedWorker.key)}
                onChange={(e) => {
                  const val = e.target.value;
                  cardDraftRef.current[expandedWorker.key] = val;
                  setExpandedDraft(val);
                }}
                onKeyDown={async (e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault();
                    const ok = await handleCardSend(expandedWorker, expandedDraft);
                    if (ok) {
                      setExpandedDraft('');
                      setCardDraftSyncMap((prev) => ({
                        ...prev,
                        [expandedWorker.key]: (prev[expandedWorker.key] || 0) + 1,
                      }));
                    }
                  }
                }}
                placeholder={`发消息或粘贴截图给 ${expandedWorker.employeeName || expandedWorker.email}…（回车发送，Shift+回车换行）`}
                style={{ flex: 1 }}
              />
              <Space direction="vertical" size={4}>
                <Button
                  type="primary"
                  icon={<SendOutlined />}
                  loading={Boolean(cardSendingMap[expandedWorker.key])}
                  onClick={async () => {
                    const ok = await handleCardSend(expandedWorker, expandedDraft);
                    if (ok) {
                      setExpandedDraft('');
                      setCardDraftSyncMap((prev) => ({
                        ...prev,
                        [expandedWorker.key]: (prev[expandedWorker.key] || 0) + 1,
                      }));
                    }
                  }}
                >
                  {(cardImagesMap[expandedWorker.key]?.length || 0) > 0
                    ? `发送 (含${cardImagesMap[expandedWorker.key].length}图)`
                    : '发送消息'}
                </Button>
                <Button
                  size="small"
                  icon={<PictureOutlined />}
                  onClick={() => handlePickImages(expandedWorker.key)}
                >
                  选择图片
                </Button>
                {expandedWorker.working && (
                  <Tooltip title="中止 Muse 当前正在流式生成的本条对话回复（不影响右侧定时任务）">
                    <Button
                      size="small"
                      danger
                      icon={<StopOutlined />}
                      onClick={() => handleStopWorker(expandedWorker)}
                    >
                      停止生成
                    </Button>
                  </Tooltip>
                )}
                <Button size="small" icon={<DesktopOutlined />} onClick={() => handleFocusWindow(expandedWorker)}>
                  切浏览器
                </Button>
                {(expandedWorker.browserOpen || expandedWorker.online) && (
                  <Popconfirm
                    title={`确认关闭 ${expandedWorker.employeeName || expandedWorker.email} 的浏览器？`}
                    okText="关闭"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => handleCloseSingleWorker(expandedWorker)}
                  >
                    <Button size="small" danger icon={<PoweroffOutlined />}>
                      关闭浏览器
                    </Button>
                  </Popconfirm>
                )}
              </Space>
            </div>
          </div>
        )}
      </Modal>

      {/* 管理常用快捷话术弹窗（支持逐条卡片编辑、多行文本、排序、搜索与批量导入） */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>💬 管理常用快捷话术</span>
            <Tag color="blue" style={{ margin: 0, fontWeight: 500 }}>
              共 {templateBulkMode ? templateDraft.split('\n').filter((s) => s.trim()).length : templateItems.filter((s) => s.trim()).length} 条
            </Tag>
          </div>
        }
        width={700}
        open={templateModalOpen}
        onCancel={() => setTemplateModalOpen(false)}
        onOk={saveTemplateManager}
        okText="保存话术"
        cancelText="取消"
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            {!templateBulkMode ? (
              <Input
                allowClear
                size="small"
                prefix={<span style={{ color: '#94a3b8', fontSize: 12 }}>🔍</span>}
                value={templateSearch}
                onChange={(e) => setTemplateSearch(e.target.value)}
                placeholder="搜索话术关键词..."
                style={{ width: 240 }}
              />
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                批量模式：每行一条，适合一次性从外部粘贴多条短句
              </Text>
            )}
            <Space size={6}>
              {!templateBulkMode && (
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<PlusOutlined />}
                  onClick={() => {
                    setTemplateSearch('');
                    setTemplateItems((prev) => ['', ...prev]);
                  }}
                >
                  新增一条话术
                </Button>
              )}
              <Button size="small" onClick={toggleTemplateBulkMode}>
                {templateBulkMode ? '🗂️ 切回逐条卡片编辑' : '📝 批量粘贴模式(每行一条)'}
              </Button>
            </Space>
          </div>

          {templateBulkMode ? (
            <TextArea
              rows={10}
              value={templateDraft}
              onChange={(e) => setTemplateDraft(e.target.value)}
              placeholder="每行输入一条常用话术，保存后将作为快捷按钮显示在发送栏上方"
              style={{ fontSize: 12.5, lineHeight: 1.6 }}
            />
          ) : (
            <div
              style={{
                maxHeight: '55vh',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                paddingRight: 4,
              }}
            >
              {templateItems.length === 0 ? (
                <div
                  style={{
                    padding: '28px 16px',
                    textAlign: 'center',
                    borderRadius: 8,
                    border: `1px dashed ${token.colorBorderSecondary}`,
                    color: token.colorTextSecondary,
                    fontSize: 12.5,
                  }}
                >
                  暂无常用话术，点击右上角「新增一条话术」开始添加
                </div>
              ) : (
                templateItems
                  .map((item, idx) => ({ item, idx }))
                  .filter(
                    ({ item }) =>
                      !templateSearch.trim() ||
                      item.toLowerCase().includes(templateSearch.trim().toLowerCase()),
                  )
                  .map(({ item, idx }) => (
                    <div
                      key={idx}
                      style={{
                        border: `1px solid ${token.colorBorderSecondary}`,
                        borderRadius: 8,
                        padding: '8px 10px',
                        background: token.colorFillAlter,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <Space size={6}>
                          <Tag color="geekblue" style={{ margin: 0, fontWeight: 600 }}>
                            #{idx + 1}
                          </Tag>
                          <Text type="secondary" style={{ fontSize: 11 }}>
                            {item.trim().length} 字
                            {item.includes('\n') ? ` · ${item.split('\n').length} 行` : ''}
                          </Text>
                        </Space>
                        <Space size={4}>
                          <Button
                            size="small"
                            disabled={idx === 0}
                            onClick={() =>
                              setTemplateItems((prev) => {
                                const next = [...prev];
                                [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                                return next;
                              })
                            }
                          >
                            ↑ 上移
                          </Button>
                          <Button
                            size="small"
                            disabled={idx === templateItems.length - 1}
                            onClick={() =>
                              setTemplateItems((prev) => {
                                const next = [...prev];
                                [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                                return next;
                              })
                            }
                          >
                            ↓ 下移
                          </Button>
                          <Button
                            size="small"
                            disabled={!item.trim()}
                            onClick={() => {
                              void navigator.clipboard?.writeText(item);
                              message.success('已复制该条话术');
                            }}
                          >
                            复制
                          </Button>
                          <Button
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            onClick={() =>
                              setTemplateItems((prev) => prev.filter((_, i) => i !== idx))
                            }
                          />
                        </Space>
                      </div>
                      <TextArea
                        autoSize={{ minRows: 2, maxRows: 6 }}
                        value={item}
                        onChange={(e) => {
                          const val = e.target.value;
                          setTemplateItems((prev) => prev.map((v, i) => (i === idx ? val : v)));
                        }}
                        placeholder="输入话术内容（支持多行分段，保存后将作为一条快捷话术显示在发送栏上方）"
                        style={{ fontSize: 12.5, lineHeight: 1.55, background: '#fff' }}
                      />
                    </div>
                  ))
              )}
            </div>
          )}
          <Text type="secondary" style={{ fontSize: 11.5 }}>
            💡 每张卡片对应一条独立话术，内部可自由换行分段；所有分组共享，点击「保存话术」后生效。
          </Text>
        </div>
      </Modal>

      {/* 定时自动化任务配置与管理弹窗（按分组严格隔离：支持定时开号、刷新网页、发消息、关浏览器） */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          <Space size={8} wrap>
            <ClockCircleOutlined style={{ color: token.colorPrimary }} />
            <span>{editingScheduleId ? '编辑本组定时自动化任务' : '设置本组定时自动化任务'}</span>
            <Tag
              color={scheduleModalGroupInfo.isUngrouped ? 'default' : scheduleModalGroupInfo.tagColor}
              style={{ margin: 0, fontWeight: 600 }}
            >
              📂 所属分组：{scheduleModalGroupInfo.name}
            </Tag>
            <Tag color="purple" style={{ margin: 0, fontWeight: 500 }}>
              本组已建 {scheduleModalGroupInfo.scheduledTasks.length} 条（仅对本组账号生效）
            </Tag>
          </Space>
        }
        open={scheduleModalOpen}
        onCancel={() => setScheduleModalOpen(false)}
        footer={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              💡 定时开号 / 刷新 / 发消息 / 关浏览器均按分组独立运行，绝不影响其他分组账号
            </Text>
            <Space size={8}>
              <Button onClick={() => setScheduleModalOpen(false)}>关闭</Button>
              <Button
                icon={<PlusOutlined />}
                onClick={() => handleSaveScheduleTask(true)}
                title="保存并启动当前定时任务，同时保留弹窗以便继续在本组添加下一条定时任务（例如一条早9点开号发消息、一条晚23点关窗）"
              >
                {editingScheduleId ? '保存并继续新建下一条' : '添加并继续建下一条'}
              </Button>
              <Button type="primary" onClick={() => handleSaveScheduleTask(false)}>
                {editingScheduleId ? '保存修改并重启计时' : `启动「${scheduleModalGroupInfo.name}」定时任务`}
              </Button>
            </Space>
          </div>
        }
        width={780}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* 多分组时支持直接切换当前配置的目标分组 */}
          {displayGroups.length > 1 && !editingScheduleId && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                padding: '6px 10px',
                borderRadius: 6,
                background: token.colorFillAlter,
                border: `1px solid ${token.colorBorderSecondary}`,
              }}
            >
              <Text strong style={{ fontSize: 12.5 }}>
                📂 定时任务所属分组：
              </Text>
              <Segmented
                size="small"
                value={scheduleModalGroupInfo.id}
                onChange={(gid) => {
                  const nextGrp = displayGroups.find((g) => g.id === gid);
                  setScheduleModalGroupId(String(gid));
                  setScheduleTargetMode('all');
                  setScheduleTargetKeys(
                    new Set((nextGrp?.workers || []).map((w) => w.key)),
                  );
                }}
                options={displayGroups.map((g) => ({
                  label: `${g.name} (${g.stats.online}/${g.stats.total})`,
                  value: g.id,
                }))}
              />
            </div>
          )}

          {/* 快捷场景一键预设栏 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              padding: '6px 10px',
              borderRadius: 6,
              background: token.colorPrimaryBg,
              border: `1px dashed ${token.colorPrimaryBorder}`,
            }}
          >
            <Text strong style={{ fontSize: 12, color: token.colorPrimary }}>
              ⚡ 快捷组合预设：
            </Text>
            <Button
              size="small"
              type={
                !scheduleAutoOpenOffline &&
                scheduleRefreshMode === 'none' &&
                scheduleCloseMode === 'none'
                  ? 'primary'
                  : 'default'
              }
              onClick={() => {
                setScheduleAutoOpenOffline(false);
                setScheduleRefreshMode('none');
                setScheduleCloseMode('none');
              }}
            >
              💬 纯定时发消息
            </Button>
            <Button
              size="small"
              type={
                scheduleAutoOpenOffline &&
                scheduleRefreshMode === 'all' &&
                scheduleCloseMode === 'none' &&
                Boolean(scheduleText.trim())
                  ? 'primary'
                  : 'default'
              }
              onClick={() => {
                setScheduleAutoOpenOffline(true);
                setScheduleRefreshMode('all');
                setScheduleCloseMode('none');
              }}
            >
              🚀 定时开号 + 刷新 + 发消息
            </Button>
            <Button
              size="small"
              type={
                scheduleAutoOpenOffline &&
                scheduleCloseMode === 'after_reply'
                  ? 'primary'
                  : 'default'
              }
              onClick={() => {
                setScheduleAutoOpenOffline(true);
                setScheduleRefreshMode('abnormal');
                setScheduleCloseMode('after_reply');
                setScheduleClosePolicy('force');
              }}
            >
              ♻️ 开号 + 发消息 + 回完自动关窗
            </Button>
            <Button
              size="small"
              type={
                scheduleAutoOpenOffline &&
                scheduleRefreshMode === 'all' &&
                scheduleCloseMode === 'none' &&
                !scheduleText.trim()
                  ? 'primary'
                  : 'default'
              }
              onClick={() => {
                setScheduleAutoOpenOffline(true);
                setScheduleRefreshMode('all');
                setScheduleCloseMode('none');
                setScheduleText('');
              }}
            >
              🔄 纯定时开号/刷新保活
            </Button>
            <Button
              size="small"
              danger={scheduleCloseMode === 'only_close'}
              type={scheduleCloseMode === 'only_close' ? 'primary' : 'default'}
              onClick={() => {
                setScheduleCloseMode('only_close');
                setScheduleClosePolicy('force');
                if (!editingScheduleId && scheduleRepeatMode === 'loop') {
                  setScheduleRepeatMode('daily');
                  setScheduleDailyTime('23:00');
                }
              }}
            >
              🔌 纯定时关闭浏览器
            </Button>
          </div>

          {/* 1. 触发时间方式：循环间隔 vs 每天固定时间点 vs 单次倒计时 */}
          <div>
            <div style={{ marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <Text strong style={{ fontSize: 13 }}>
                1. 触发时间设置
              </Text>
              <Segmented
                size="small"
                value={scheduleRepeatMode}
                onChange={(v) => setScheduleRepeatMode(v as MuseScheduleRepeatMode)}
                options={[
                  { label: '🔁 循环间隔（每隔 N 分钟）', value: 'loop' },
                  { label: '🕒 每天固定时间点（如 09:00 / 23:00）', value: 'daily' },
                  { label: '⏳ 单次倒计时（只执行一次）', value: 'once' },
                ]}
              />
            </div>

            {scheduleRepeatMode === 'daily' ? (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                  {SCHEDULE_DAILY_TIME_PRESETS.map((tStr) => {
                    const active = scheduleDailyTime === tStr;
                    return (
                      <Button
                        key={tStr}
                        size="small"
                        type={active ? 'primary' : 'default'}
                        onClick={() => setScheduleDailyTime(tStr)}
                      >
                        {tStr}
                      </Button>
                    );
                  })}
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: token.colorFillAlter,
                    border: `1px solid ${token.colorBorderSecondary}`,
                  }}
                >
                  <Text style={{ fontSize: 12.5 }}>自定义每日执行时间（24小时制）：</Text>
                  <Input
                    type="time"
                    size="small"
                    value={scheduleDailyTime}
                    onChange={(e) => setScheduleDailyTime(e.target.value)}
                    style={{ width: 120 }}
                  />
                  <Tag color="blue" style={{ marginLeft: 'auto', marginRight: 0 }}>
                    当前设定：每天 {scheduleDailyTime || '09:00'} 自动执行（今日已过则排至明天）
                  </Tag>
                </div>
              </>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                  {SCHEDULE_INTERVAL_PRESETS.map((preset) => {
                    const active = scheduleIntervalMin === preset.minutes;
                    return (
                      <Button
                        key={preset.minutes}
                        size="small"
                        type={active ? 'primary' : 'default'}
                        onClick={() => setScheduleIntervalMin(preset.minutes)}
                      >
                        {preset.label}
                      </Button>
                    );
                  })}
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: token.colorFillAlter,
                    border: `1px solid ${token.colorBorderSecondary}`,
                  }}
                >
                  <Text style={{ fontSize: 12.5 }}>自定义时长（最低 1 分钟）：</Text>
                  <InputNumber
                    size="small"
                    min={1}
                    max={10080}
                    step={1}
                    value={scheduleIntervalMin}
                    onChange={(val) => setScheduleIntervalMin(Math.max(1, Math.round(Number(val) || 1)))}
                    style={{ width: 96 }}
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    分钟
                  </Text>
                  <Tag color="blue" style={{ marginLeft: 'auto', marginRight: 0 }}>
                    当前设定：{scheduleRepeatMode === 'loop' ? '每隔 ' : ''}
                    {formatIntervalLabel(scheduleIntervalMin)} 执行一次
                  </Tag>
                </div>
              </>
            )}
          </div>

          {/* 2. 作用目标账号（仅限所属分组内部员工） */}
          <div>
            <div style={{ marginBottom: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <Text strong style={{ fontSize: 13 }}>
                2. 作用于「{scheduleModalGroupInfo.name}」内的哪些账号
              </Text>
              <Segmented
                size="small"
                value={scheduleTargetMode}
                onChange={(v) => setScheduleTargetMode(v as 'all' | 'custom')}
                options={[
                  {
                    label:
                      scheduleAutoOpenOffline ||
                      scheduleCloseMode !== 'none' ||
                      scheduleRefreshMode !== 'none'
                        ? `🌐 本组全部账号 (在线 ${scheduleModalGroupInfo.stats.online}/${scheduleModalGroupInfo.stats.total})`
                        : `🌐 本组全部在线员工 (当前 ${scheduleModalGroupInfo.stats.online} 个)`,
                    value: 'all',
                  },
                  { label: `🎯 指定本组几个账号 (已选 ${scheduleTargetKeys.size} 个)`, value: 'custom' },
                ]}
              />
            </div>

            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                background: token.colorFillAlter,
                border: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {scheduleTargetMode === 'all' ? (
                    scheduleAutoOpenOffline ||
                    scheduleCloseMode !== 'none' ||
                    scheduleRefreshMode !== 'none' ? (
                      <>
                        当前覆盖 <strong>「{scheduleModalGroupInfo.name}」全部账号（共 {scheduleModalGroupInfo.stats.total} 个，含离线账号）</strong>；点击下方标签可改为指定账号：
                      </>
                    ) : (
                      <>
                        当前发给 <strong>「{scheduleModalGroupInfo.name}」全部在线员工（{scheduleModalGroupInfo.stats.online} 人）</strong>；点击下方标签可改为指定员工：
                      </>
                    )
                  ) : (
                    <>
                      已选本组目标账号 <strong style={{ color: token.colorPrimary }}>{scheduleTargetKeys.size}</strong> 个（单击勾选/取消，双击仅选 1 个，离线账号也可提前勾好）：
                    </>
                  )}
                </Text>
                <Space size={4} wrap>
                  <Button
                    size="small"
                    type={scheduleTargetMode === 'all' ? 'primary' : 'default'}
                    onClick={() => setScheduleTargetMode('all')}
                  >
                    🌐 本组全部 ({scheduleModalGroupInfo.stats.total})
                  </Button>
                  {scheduleModalGroupInfo.mentionedWorkers.length > 0 && (
                    <Button
                      size="small"
                      onClick={() => {
                        setScheduleTargetMode('custom');
                        setScheduleTargetKeys(new Set(scheduleModalGroupInfo.mentionedWorkers.map((w) => w.key)));
                      }}
                    >
                      🎯 用本组@员工 ({scheduleModalGroupInfo.mentionedWorkers.length})
                    </Button>
                  )}
                  <Button
                    size="small"
                    onClick={() => {
                      setScheduleTargetMode('custom');
                      setScheduleTargetKeys(
                        new Set(scheduleModalGroupInfo.checkedWorkers.map((w) => w.key)),
                      );
                    }}
                  >
                    用本组勾选 ({scheduleModalGroupInfo.checkedWorkers.length})
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setScheduleTargetMode('custom');
                      setScheduleTargetKeys(
                        new Set(scheduleModalGroupInfo.workers.map((w) => w.key)),
                      );
                    }}
                  >
                    全选本组含离线 ({scheduleModalGroupInfo.stats.total})
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setScheduleTargetMode('custom');
                      setScheduleTargetKeys(
                        new Set(scheduleModalGroupInfo.workers.filter((w) => w.online).map((w) => w.key)),
                      );
                    }}
                  >
                    仅选在线 ({scheduleModalGroupInfo.stats.online})
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      setScheduleTargetMode('custom');
                      setScheduleTargetKeys(new Set());
                    }}
                  >
                    清空
                  </Button>
                </Space>
              </div>

              {scheduleModalGroupInfo.workers.length === 0 ? (
                <Text type="secondary" style={{ fontSize: 12, padding: '6px 0' }}>
                  分组「{scheduleModalGroupInfo.name}」当前暂无账号，可先在分组分配中移入账号。
                </Text>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 6,
                    maxHeight: 135,
                    overflowY: 'auto',
                    padding: '2px 0',
                  }}
                >
                  {[...scheduleModalGroupInfo.workers]
                    .sort((a, b) => {
                      if (a.employeeName && b.employeeName) {
                        return a.employeeName.localeCompare(b.employeeName, 'zh-CN', { numeric: true });
                      }
                      if (a.employeeName) return -1;
                      if (b.employeeName) return 1;
                      if (a.online !== b.online) return a.online ? -1 : 1;
                      return a.email.localeCompare(b.email);
                    })
                    .map((w) => {
                    const isCustomSelected =
                      scheduleTargetMode === 'custom' && scheduleTargetKeys.has(w.key);
                    const isAllCovered =
                      scheduleTargetMode === 'all' &&
                      (w.online ||
                        scheduleAutoOpenOffline ||
                        scheduleCloseMode !== 'none' ||
                        scheduleRefreshMode !== 'none');
                    const shortLabel =
                      w.employeeName ||
                      (w.email ? w.email.split('@')[0].slice(0, 9) : '未编号');
                    const emailShort = w.email ? w.email.split('@')[0].slice(0, 10) : '';
                    const dotColor = !w.online
                      ? token.colorTextQuaternary
                      : w.working
                        ? token.colorInfo
                        : token.colorSuccess;

                    return (
                      <Tooltip
                        key={w.key}
                        title={`${w.employeeName || '未编号'} (${w.email})${!w.online ? ' [当前离线]' : ' [当前在线]'} — 单击勾选/取消该账号，双击仅选该账号 1 个`}
                      >
                        <Tag
                          color={
                            isCustomSelected
                              ? 'blue'
                              : isAllCovered
                                ? 'green'
                                : 'default'
                          }
                          onClick={() => {
                            if (scheduleTargetMode === 'all') {
                              setScheduleTargetMode('custom');
                              setScheduleTargetKeys(new Set([w.key]));
                              return;
                            }
                            setScheduleTargetKeys((prev) => {
                              const next = new Set(prev);
                              if (next.has(w.key)) next.delete(w.key);
                              else next.add(w.key);
                              return next;
                            });
                          }}
                          onDoubleClick={() => {
                            setScheduleTargetMode('custom');
                            setScheduleTargetKeys(new Set([w.key]));
                          }}
                          style={{
                            margin: 0,
                            cursor: 'pointer',
                            userSelect: 'none',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            padding: '3px 9px',
                            fontSize: 12,
                            fontWeight: isCustomSelected ? 700 : 400,
                            borderColor: isCustomSelected ? token.colorPrimary : undefined,
                            boxShadow: isCustomSelected
                              ? `0 0 0 1px ${token.colorPrimary}`
                              : undefined,
                          }}
                        >
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              background: dotColor,
                              display: 'inline-block',
                            }}
                          />
                          <span>@{shortLabel}</span>
                          {w.employeeName && emailShort && (
                            <span style={{ opacity: 0.65, fontSize: 11 }}>({emailShort})</span>
                          )}
                          {!w.online && <span style={{ opacity: 0.65, fontSize: 11 }}>(离线)</span>}
                          {isCustomSelected && <span>✓</span>}
                        </Tag>
                      </Tooltip>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 3. 浏览器自动化动作：自动打开账号 / 刷新网页 / 定时关闭浏览器 */}
          <div>
            <div style={{ marginBottom: 6 }}>
              <Text strong style={{ fontSize: 13 }}>
                3. 浏览器自动化动作（开号 / 刷新网页 / 关闭浏览器）
              </Text>
            </div>
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                background: token.colorFillAlter,
                border: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              {/* 关闭浏览器时机选择 */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                <Text style={{ fontSize: 12.5, fontWeight: 500 }}>🔌 关闭浏览器时机：</Text>
                <Segmented
                  size="small"
                  value={scheduleCloseMode}
                  onChange={(v) => setScheduleCloseMode(v as MuseScheduleCloseMode)}
                  options={[
                    { label: '不关闭浏览器', value: 'none' },
                    { label: '💬 发完等回复完自动关窗', value: 'after_reply' },
                    { label: '⏱️ 执行后延迟关窗', value: 'after_delay' },
                    { label: '🔌 仅定时关浏览器(不发消息)', value: 'only_close' },
                  ]}
                />
              </div>

              {/* 非「仅关闭」模式下展示：自动打开未上线账号 + 发送前刷新网页 */}
              {scheduleCloseMode !== 'only_close' && (
                <>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                      paddingTop: 6,
                      borderTop: `1px dashed ${token.colorBorderSecondary}`,
                    }}
                  >
                    <Space size={8} wrap>
                      <Switch
                        size="small"
                        checked={scheduleAutoOpenOffline}
                        onChange={(checked) => setScheduleAutoOpenOffline(checked)}
                      />
                      <Text style={{ fontSize: 12.5, fontWeight: 500 }}>
                        📂 执行前自动打开本组未上线的目标账号
                      </Text>
                      <Text type="secondary" style={{ fontSize: 11.5 }}>
                        （按下方分批节奏逐批稳开进入 muse.ai，防同时全开卡死）
                      </Text>
                    </Space>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <Space size={6} wrap>
                      <Text style={{ fontSize: 12.5, fontWeight: 500 }}>🔄 发送前刷新网页：</Text>
                      <Text type="secondary" style={{ fontSize: 11.5 }}>
                        （自动切回 muse.ai 标签页原位刷新，不丢对话）
                      </Text>
                    </Space>
                    <Segmented
                      size="small"
                      value={scheduleRefreshMode}
                      onChange={(v) => setScheduleRefreshMode(v as MuseScheduleRefreshMode)}
                      options={[
                        { label: '不刷新', value: 'none' },
                        { label: '仅异常/未就绪窗口刷新', value: 'abnormal' },
                        { label: '全部已开窗口强制刷新', value: 'all' },
                      ]}
                    />
                  </div>

                  {(scheduleAutoOpenOffline || scheduleRefreshMode !== 'none') && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: token.colorBgContainer,
                        border: `1px solid ${token.colorBorderSecondary}`,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                        <Text style={{ fontSize: 12, fontWeight: 500 }}>
                          ⚡ 分批防卡死节奏（手动按钮同步生效）：每批同时几个
                        </Text>
                        <Segmented
                          size="small"
                          value={batchSize}
                          onChange={(v) => updateSettings({ batchSize: Number(v) as 1 | 2 | 3 | 4 })}
                          options={[
                            { label: '1个 (逐个单开)', value: 1 },
                            { label: '2个 (推荐)', value: 2 },
                            { label: '3个', value: 3 },
                            { label: '4个', value: 4 },
                          ]}
                        />
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                        <Segmented
                          size="small"
                          value={batchWaitMode}
                          onChange={(v) => updateSettings({ batchWaitMode: v as MuseBatchWaitMode })}
                          options={[
                            { label: '⏳ 等上一批加载好再开下一批', value: 'ready' },
                            { label: '⏱️ 按固定秒数间隔开下一批', value: 'interval' },
                          ]}
                        />
                        {batchWaitMode === 'ready' ? (
                          <Space size={4}>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              单批最长等
                            </Text>
                            <InputNumber
                              size="small"
                              min={5}
                              max={120}
                              step={1}
                              value={batchTimeoutSec}
                              onChange={(v) =>
                                v != null &&
                                updateSettings({
                                  batchTimeoutSec: Math.min(120, Math.max(5, Math.round(Number(v) || 15))),
                                })
                              }
                              style={{ width: 64 }}
                            />
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              秒跳过(不关窗)
                            </Text>
                          </Space>
                        ) : (
                          <Space size={4}>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              每批间隔
                            </Text>
                            <InputNumber
                              size="small"
                              min={1}
                              max={60}
                              step={1}
                              value={batchIntervalSec}
                              onChange={(v) =>
                                v != null &&
                                updateSettings({
                                  batchIntervalSec: Math.min(60, Math.max(1, Math.round(Number(v) || 4))),
                                })
                              }
                              style={{ width: 64 }}
                            />
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              秒
                            </Text>
                          </Space>
                        )}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                          fontSize: 12,
                        }}
                      >
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          ⏳ 全部批次完成后，发消息前最终等待输入框就绪超时：
                        </Text>
                        <InputNumber
                          size="small"
                          min={10}
                          max={180}
                          step={5}
                          value={scheduleReadyTimeoutSec}
                          onChange={(v) => setScheduleReadyTimeoutSec(Math.max(10, Math.round(Number(v) || 45)))}
                          style={{ width: 70 }}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          秒
                        </Text>
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* 开启了关闭浏览器时展示：延迟分钟数 + 关窗策略（默认强制关闭，可选等回复完再关） */}
              {scheduleCloseMode !== 'none' && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    paddingTop: 6,
                    borderTop: `1px dashed ${token.colorBorderSecondary}`,
                  }}
                >
                  {scheduleCloseMode === 'after_delay' && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text style={{ fontSize: 12.5 }}>⏱️ 执行完成后延迟多久关闭浏览器：</Text>
                      <InputNumber
                        size="small"
                        min={1}
                        max={1440}
                        step={1}
                        value={scheduleCloseDelayMin}
                        onChange={(v) => setScheduleCloseDelayMin(Math.max(1, Math.round(Number(v) || 5)))}
                        style={{ width: 84 }}
                      />
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        分钟后自动关闭本组目标浏览器
                      </Text>
                    </div>
                  )}

                  {(scheduleCloseMode === 'only_close' || scheduleCloseMode === 'after_delay') && (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: 500 }}>⚡ 关窗防误杀策略：</Text>
                      <Segmented
                        size="small"
                        value={scheduleClosePolicy}
                        onChange={(v) => setScheduleClosePolicy(v as MuseScheduleClosePolicy)}
                        options={[
                          { label: '⚡ 直接强制关闭（默认 · 干脆释放内存）', value: 'force' },
                          { label: '🛡️ 若正在回复中则等回复完再关', value: 'wait_working' },
                        ]}
                      />
                    </div>
                  )}

                  {(scheduleCloseMode === 'after_reply' || scheduleClosePolicy === 'wait_working') && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        🛡️ 等待 Muse 回复完成的最长兜底时间：
                      </Text>
                      <InputNumber
                        size="small"
                        min={1}
                        max={60}
                        step={1}
                        value={scheduleCloseWaitMaxMin}
                        onChange={(v) => setScheduleCloseWaitMaxMin(Math.max(1, Math.round(Number(v) || 5)))}
                        style={{ width: 76 }}
                      />
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        分钟（超时仍卡住则自动强制关闭，防死等）
                      </Text>
                    </div>
                  )}

                  <Text type="secondary" style={{ fontSize: 11.5, color: token.colorSuccess }}>
                    🛡️ 防误关保护：正在干别的事（未开 muse.ai）的浏览器自动跳过不关；同窗口若还开了其他网页，仅关闭 muse.ai 标签页并保留其他网页。
                  </Text>
                </div>
              )}
            </div>
          </div>

          {/* 4. 定时发送的信息内容（仅关窗模式自动隐藏，开启开号/刷新时允许留空） */}
          {scheduleCloseMode === 'only_close' ? (
            <Alert
              type="info"
              showIcon
              message={`当前为「仅定时关闭浏览器」模式（${
                scheduleClosePolicy === 'wait_working'
                  ? `若正在回复中最多等 ${scheduleCloseWaitMaxMin} 分钟再关`
                  : '到点直接强制关闭本组目标浏览器，释放内存'
              }），不会发送消息。`}
              style={{ fontSize: 12, padding: '6px 10px' }}
            />
          ) : (
            <div>
              <div
                style={{
                  marginBottom: 6,
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <Space size={6} wrap>
                  <Text strong style={{ fontSize: 13 }}>
                    4. 定时发送的信息内容
                  </Text>
                  {(scheduleAutoOpenOffline ||
                    scheduleRefreshMode !== 'none' ||
                    scheduleCloseMode !== 'none') && (
                    <Tag color="cyan" style={{ margin: 0, fontSize: 11 }}>
                      可选填：留空则仅执行上方开号/刷新/关窗动作，不发消息
                    </Tag>
                  )}
                </Space>
                <Space size={4} wrap>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    快捷填入话术：
                  </Text>
                  {(poolState?.quickTemplates || []).map((tpl, idx) => (
                    <Tooltip
                      key={idx}
                      placement="top"
                      title={
                        <div style={{ whiteSpace: 'pre-wrap', maxWidth: 380, fontSize: 12, lineHeight: 1.55 }}>
                          {tpl}
                        </div>
                      }
                    >
                      <Tag
                        color={scheduleText.trim() === tpl.trim() ? 'blue' : 'default'}
                        onClick={() => setScheduleText(tpl)}
                        style={{
                          margin: 0,
                          cursor: 'pointer',
                          userSelect: 'none',
                          fontSize: 11,
                          lineHeight: '19px',
                          paddingInline: 6,
                          maxWidth: 108,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {tpl}
                      </Tag>
                    </Tooltip>
                  ))}
                </Space>
              </div>
              <TextArea
                rows={3}
                value={scheduleText}
                onChange={(e) => setScheduleText(e.target.value)}
                placeholder={
                  scheduleAutoOpenOffline || scheduleRefreshMode !== 'none'
                    ? `输入就绪后自动发给「${scheduleModalGroupInfo.name}」的信息（若只需定时开号或刷新网页保活，此处可直接留空）…`
                    : `输入要定时自动发送给「${scheduleModalGroupInfo.name}」员工的信息内容…`
                }
              />
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <Checkbox
              checked={scheduleRunImmediately}
              onChange={(e) => setScheduleRunImmediately(e.target.checked)}
            >
              <span style={{ fontSize: 12 }}>
                保存并启动时立即先对本组执行一次（随后进入下一周期倒计时）
              </span>
            </Checkbox>
            {editingScheduleId && (
              <Button
                size="small"
                type="link"
                icon={<PlusOutlined />}
                onClick={() => setEditingScheduleId(undefined)}
              >
                切换为新建另一条定时任务
              </Button>
            )}
          </div>

          {/* 5. 本组已存在的定时任务列表 */}
          {scheduleModalGroupInfo.scheduledTasks.length > 0 && (
            <div
              style={{
                borderTop: `1px solid ${token.colorBorderSecondary}`,
                paddingTop: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  「{scheduleModalGroupInfo.name}」当前已创建的定时任务（共 <strong>{scheduleModalGroupInfo.scheduledTasks.length}</strong> 条）：
                </Text>
                {editingScheduleId && (
                  <Button size="small" type="link" onClick={() => setEditingScheduleId(undefined)}>
                    + 新建另一条
                  </Button>
                )}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 165, overflowY: 'auto' }}>
                {scheduleModalGroupInfo.scheduledTasks.map((task, idx) => (
                  <div
                    key={task.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '6px 8px',
                      borderRadius: 6,
                      background:
                        editingScheduleId === task.id ? token.colorPrimaryBg : token.colorFillAlter,
                      border: `1px solid ${
                        editingScheduleId === task.id
                          ? token.colorPrimary
                          : token.colorBorderSecondary
                      }`,
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
                      <Tag style={{ margin: 0 }}>#{idx + 1}</Tag>
                      <Switch
                        size="small"
                        checked={task.enabled}
                        onChange={(checked) => handleToggleScheduleTask(task.id, checked)}
                      />
                      <Tag color={task.enabled ? 'processing' : 'default'} style={{ margin: 0 }}>
                        {formatScheduleTriggerTag(task)}
                      </Tag>
                      <Tag color={task.targetMode === 'all' ? 'green' : 'blue'} style={{ margin: 0 }}>
                        {formatTaskTargetSummary(task, scheduleModalGroupInfo)}
                      </Tag>
                      {renderScheduleActionTags(task)}
                      {task.runningStage ? (
                        <Tag color="processing" icon={<LoadingOutlined spin />} style={{ margin: 0 }}>
                          {task.runningStage}
                        </Tag>
                      ) : (
                        task.enabled && (
                          <Tag color="gold" style={{ margin: 0 }}>
                            <LiveScheduleCountdown nextRunAt={task.nextRunAt} />后
                          </Tag>
                        )
                      )}
                      <Text ellipsis style={{ fontSize: 12, flex: 1, minWidth: 100 }}>
                        {formatTaskActionSummaryText(task)}
                      </Text>
                    </div>
                    <Space size={4}>
                      <Button
                        size="small"
                        type="link"
                        loading={scheduleRunningId === task.id || Boolean(task.runningStage)}
                        onClick={() => handleRunScheduleNow(task)}
                        style={{ paddingInline: 4 }}
                      >
                        立执
                      </Button>
                      <Button
                        size="small"
                        type="link"
                        onClick={() => openEditScheduleTask(task)}
                        style={{ paddingInline: 4 }}
                      >
                        编辑
                      </Button>
                      <Popconfirm
                        title="确定删除这条定时任务？"
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => handleDeleteScheduleTask(task.id)}
                      >
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </Space>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* 新建分组 & 批量分配组内账号弹窗（严格保证一个账号只能存在一个组里） */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          <Space size={8} wrap>
            <TeamOutlined style={{ color: token.colorPrimary }} />
            <span>{groupModalMode === 'edit' ? '管理账号分组与成员分配' : '新建账号分组'}</span>
            <Tag color="blue" style={{ margin: 0 }}>
              一个账号只能存在一个组里 · 自动互斥去重
            </Tag>
          </Space>
        }
        open={groupModalOpen}
        onCancel={() => setGroupModalOpen(false)}
        width={760}
        footer={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Text style={{ fontSize: 12.5 }}>
                已勾选归入本组：<Text strong style={{ color: token.colorPrimary }}>{groupModalMemberKeys.size}</Text> 个账号
              </Text>
              {movingFromOtherGroupCount > 0 && (
                <Tag color="volcano" style={{ margin: 0, fontSize: 11.5 }}>
                  ⚡ 其中 {movingFromOtherGroupCount} 个将从其他分组自动移入本组
                </Tag>
              )}
            </div>
            <Space size={8}>
              <Button onClick={() => setGroupModalOpen(false)}>取消</Button>
              {groupModalMode === 'create' && (
                <Button
                  icon={<PlusOutlined />}
                  loading={groupModalSaving}
                  onClick={() => handleSaveGroupModal(true)}
                >
                  创建并继续建下一组
                </Button>
              )}
              <Button
                type="primary"
                loading={groupModalSaving}
                onClick={() => handleSaveGroupModal(false)}
              >
                {groupModalMode === 'edit' ? '保存分组与成员' : '创建分组'}
              </Button>
            </Space>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* 编辑模式下可在弹窗顶部一键切换要编辑的分组，或直接切到新建分组 */}
          {customGroups.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
                padding: '6px 10px',
                borderRadius: 6,
                background: token.colorFillAlter,
                border: `1px solid ${token.colorBorderSecondary}`,
              }}
            >
              <Text type="secondary" style={{ fontSize: 12 }}>
                切换分组：
              </Text>
              {displayGroups
                .filter((g) => !g.isUngrouped)
                .map((g) => {
                  const isCurrentEdit = groupModalMode === 'edit' && editingGroupId === g.id;
                  return (
                    <Tag
                      key={g.id}
                      color={isCurrentEdit ? 'blue' : 'default'}
                      onClick={() => openEditGroupModal(g.id)}
                      style={{
                        margin: 0,
                        cursor: 'pointer',
                        userSelect: 'none',
                        fontWeight: isCurrentEdit ? 600 : 400,
                        paddingInline: 8,
                      }}
                    >
                      {g.name} ({g.stats.total})
                    </Tag>
                  );
                })}
              <Button
                size="small"
                type={groupModalMode === 'create' ? 'primary' : 'dashed'}
                icon={<PlusOutlined />}
                onClick={() => openCreateGroupModal()}
                style={{ marginLeft: 'auto', fontSize: 12, height: 22 }}
              >
                新建另一组
              </Button>
            </div>
          )}

          {/* 1. 分组名称输入 + 快捷命名 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
              <Text strong style={{ fontSize: 13 }}>
                1. 分组名称
              </Text>
              <Space size={4} wrap>
                <Text type="secondary" style={{ fontSize: 11.5 }}>
                  快捷命名：
                </Text>
                {['第1组', '第2组', '第3组', '主力组', '备用组', '测试组'].map((preset) => (
                  <Tag
                    key={preset}
                    color={groupModalName.trim() === preset ? 'blue' : 'default'}
                    style={{ margin: 0, cursor: 'pointer', fontSize: 11 }}
                    onClick={() => setGroupModalName(preset)}
                  >
                    {preset}
                  </Tag>
                ))}
              </Space>
            </div>
            <Input
              value={groupModalName}
              onChange={(e) => setGroupModalName(e.target.value)}
              placeholder="输入分组名称，例如：第1组 / 视频A组 / 客服组"
              maxLength={32}
            />
          </div>

          {/* 2. 选择归属本组的账号列表 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
              <Text strong style={{ fontSize: 13 }}>
                2. 勾选归入本组的员工账号（支持按住 Shift 键连续多选）
              </Text>
              <Text type="secondary" style={{ fontSize: 11.5 }}>
                勾选其他组账号将在保存时自动移入本组；取消勾选本组账号将移回「未分组」
              </Text>
            </div>

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                marginBottom: 8,
              }}
            >
              <Space size={6} wrap>
                <Segmented
                  size="small"
                  value={groupModalFilter}
                  onChange={(v) => setGroupModalFilter(v as 'all' | 'ungrouped' | 'selected')}
                  options={[
                    { label: `全部账号 (${modalSortedWorkers.length})`, value: 'all' },
                    { label: `仅未分组 (${ungroupedTotalCount})`, value: 'ungrouped' },
                    { label: `已勾选 (${groupModalMemberKeys.size})`, value: 'selected' },
                  ]}
                />
                <Input
                  size="small"
                  allowClear
                  placeholder="搜索工号 / 邮箱 / 备注 / 所在组"
                  value={groupModalSearch}
                  onChange={(e) => setGroupModalSearch(e.target.value)}
                  style={{ width: 195 }}
                />
              </Space>

              <Space size={4} wrap>
                {activeGroupInfo.checkedWorkers.length > 0 && (
                  <Button
                    size="small"
                    onClick={() =>
                      setGroupModalMemberKeys((prev) => {
                        const next = new Set(prev);
                        for (const w of activeGroupInfo.checkedWorkers) next.add(w.key);
                        return next;
                      })
                    }
                  >
                    + 带入当前页勾选 ({activeGroupInfo.checkedWorkers.length})
                  </Button>
                )}
                <Button
                  size="small"
                  onClick={() =>
                    setGroupModalMemberKeys((prev) => {
                      const next = new Set(prev);
                      for (const w of modalSortedWorkers) {
                        if ((w.groupId || UNGROUPED_ID) === UNGROUPED_ID) next.add(w.key);
                      }
                      return next;
                    })
                  }
                >
                  全选未分组 ({ungroupedTotalCount})
                </Button>
                <Button
                  size="small"
                  onClick={() =>
                    setGroupModalMemberKeys((prev) => {
                      const next = new Set(prev);
                      for (const w of modalFilteredWorkers) next.add(w.key);
                      return next;
                    })
                  }
                >
                  全选当前列表
                </Button>
                <Button size="small" onClick={() => setGroupModalMemberKeys(new Set())}>
                  清空
                </Button>
              </Space>
            </div>

            <div
              style={{
                maxHeight: 340,
                overflowY: 'auto',
                padding: 8,
                borderRadius: 6,
                background: token.colorFillAlter,
                border: `1px solid ${token.colorBorderSecondary}`,
              }}
            >
              {modalFilteredWorkers.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无符合筛选条件的账号" />
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
                  {modalFilteredWorkers.map((w, idx) => {
                    const isSelected = groupModalMemberKeys.has(w.key);
                    const wGid = w.groupId || UNGROUPED_ID;
                    const isCurrentEditingMember = groupModalMode === 'edit' && wGid === editingGroupId;
                    const isOtherCustomGroup = wGid !== UNGROUPED_ID && !isCurrentEditingMember;
                    const curGrpName = groupNameById.get(wGid) || '未分组';

                    return (
                      <div
                        key={w.key}
                        onClick={(e) => {
                          const targetVal = !isSelected;
                          if (
                            e.shiftKey &&
                            lastClickedModalMemberIdxRef.current !== null &&
                            lastClickedModalMemberIdxRef.current !== idx
                          ) {
                            const start = Math.min(lastClickedModalMemberIdxRef.current, idx);
                            const end = Math.max(lastClickedModalMemberIdxRef.current, idx);
                            setGroupModalMemberKeys((prev) => {
                              const next = new Set(prev);
                              for (let i = start; i <= end; i++) {
                                const item = modalFilteredWorkers[i];
                                if (!item) continue;
                                if (targetVal) next.add(item.key);
                                else next.delete(item.key);
                              }
                              return next;
                            });
                          } else {
                            setGroupModalMemberKeys((prev) => {
                              const next = new Set(prev);
                              if (targetVal) next.add(w.key);
                              else next.delete(w.key);
                              return next;
                            });
                          }
                          lastClickedModalMemberIdxRef.current = idx;
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          padding: '6px 9px',
                          borderRadius: 6,
                          cursor: 'pointer',
                          userSelect: 'none',
                          background: isSelected ? token.colorPrimaryBg : token.colorBgContainer,
                          border: `1px solid ${isSelected ? token.colorPrimary : token.colorBorderSecondary}`,
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                          <Checkbox checked={isSelected} style={{ pointerEvents: 'none' }} />
                          <span
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: '50%',
                              background: w.online ? token.colorSuccess : token.colorTextQuaternary,
                              flexShrink: 0,
                            }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                              <Text strong style={{ fontSize: 12.5 }}>
                                {w.employeeName || '未编号'}
                              </Text>
                              <Text type="secondary" ellipsis style={{ fontSize: 11.5 }}>
                                {w.email}
                              </Text>
                            </div>
                          </div>
                        </div>

                        <div style={{ flexShrink: 0 }}>
                          {isCurrentEditingMember ? (
                            isSelected ? (
                              <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                                本组现有
                              </Tag>
                            ) : (
                              <Tag color="warning" style={{ margin: 0, fontSize: 11 }}>
                                移回未分组
                              </Tag>
                            )
                          ) : isOtherCustomGroup ? (
                            isSelected ? (
                              <Tag color="volcano" style={{ margin: 0, fontSize: 11 }}>
                                ⚡ 从「{curGrpName}」移入
                              </Tag>
                            ) : (
                              <Tag color="purple" style={{ margin: 0, fontSize: 11 }}>
                                已在「{curGrpName}」
                              </Tag>
                            )
                          ) : (
                            <Tag style={{ margin: 0, fontSize: 11 }}>未分组</Tag>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </Modal>

      {/* 🆔 一键自动分配并绑定固定工号配置弹窗 */}
      <Modal
        rootClassName="muse-pool-modal"
        title="🆔 一键自动分配并锁定固定工号（滑动并发 + 防撞号三态锁）"
        open={autoAssignModalOpen}
        onCancel={() => setAutoAssignModalOpen(false)}
        width={720}
        okText={
          poolState?.autoAssignJob?.running
            ? '队列运行中'
            : `🚀 开始并发分配 (本次 ${selectedAutoAssignCandidates.length}${
                scopeAllAutoAssignCandidates.length > selectedAutoAssignCandidates.length
                  ? ` / 共 ${scopeAllAutoAssignCandidates.length}`
                  : ''
              } 个)`
        }
        cancelText="关闭"
        onOk={handleStartAutoAssign}
        okButtonProps={{
          disabled: Boolean(poolState?.autoAssignJob?.running) || selectedAutoAssignCandidates.length === 0,
          loading: autoAssignSubmitting,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
          {/* 1. 目标账号范围 */}
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              background: token.colorFillAlter,
              border: `1px solid ${token.colorBorderSecondary}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <Text strong>1. 选择本次分配范围（已点🔒固定的账号自动跳过绝不改动）：</Text>
              <Segmented
                size="small"
                value={autoAssignScope}
                onChange={(val) =>
                  setAutoAssignScope(val as 'all_unassigned' | 'active_group' | 'checked')
                }
                options={[
                  {
                    label: `当前列表全部未定号 (${autoAssignCandidatesMap.all_unassigned.length})`,
                    value: 'all_unassigned',
                  },
                  {
                    label: `当前分组未定号 (${autoAssignCandidatesMap.active_group.length})`,
                    value: 'active_group',
                  },
                  {
                    label: `当前已勾选未定号 (${autoAssignCandidatesMap.checked.length})`,
                    value: 'checked',
                  },
                ]}
              />
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 6,
                padding: '5px 8px',
                borderRadius: 6,
                background: token.colorBgContainer,
                border: `1px dashed ${token.colorBorderSecondary}`,
              }}
            >
              <Text strong style={{ fontSize: 12 }}>
                单次运行上限：
              </Text>
              <Segmented
                size="small"
                value={
                  [5, 10, 15, 20, 30, 0].includes(Number(autoAssignDraft.maxAssignCount ?? 10))
                    ? Number(autoAssignDraft.maxAssignCount ?? 10)
                    : -1
                }
                onChange={(val) => {
                  const n = Number(val);
                  if (n >= 0) {
                    setAutoAssignDraft((prev) => ({ ...prev, maxAssignCount: n }));
                  }
                }}
                options={[
                  { label: '前 5 个', value: 5 },
                  { label: '前 10 个', value: 10 },
                  { label: '前 15 个', value: 15 },
                  { label: '前 20 个', value: 20 },
                  { label: '前 30 个', value: 30 },
                  { label: `全部 (${scopeAllAutoAssignCandidates.length})`, value: 0 },
                  ...([5, 10, 15, 20, 30, 0].includes(Number(autoAssignDraft.maxAssignCount ?? 10))
                    ? []
                    : [{ label: `自定义 (${autoAssignDraft.maxAssignCount})`, value: -1 }]),
                ]}
              />
              <Space size={4}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  自定义个:
                </Text>
                <InputNumber
                  size="small"
                  min={1}
                  max={500}
                  placeholder="不限"
                  value={autoAssignDraft.maxAssignCount > 0 ? autoAssignDraft.maxAssignCount : null}
                  onChange={(v) =>
                    setAutoAssignDraft((prev) => ({
                      ...prev,
                      maxAssignCount: v && Number(v) > 0 ? Math.round(Number(v)) : 0,
                    }))
                  }
                  style={{ width: 68 }}
                />
              </Space>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                范围内共 {scopeAllAutoAssignCandidates.length} 个，本次取前{' '}
                <Text strong>{selectedAutoAssignCandidates.length}</Text> 个执行（优先已开窗）：原本已开{' '}
                <Text strong style={{ color: '#16a34a' }}>{selectedAutoAssignOpenCount}</Text> 个（定完保留不关），未开{' '}
                <Text strong style={{ color: '#1677ff' }}>{selectedAutoAssignClosedCount}</Text> 个（滑窗打开、定完自动关）。
                {scopeAllAutoAssignCandidates.length > selectedAutoAssignCandidates.length
                  ? ` 其余 ${scopeAllAutoAssignCandidates.length - selectedAutoAssignCandidates.length} 个下次继续接力。`
                  : ''}
              </Text>
              <Checkbox
                checked={autoAssignDraft.includeUnlockedDetected !== false}
                onChange={(e) =>
                  setAutoAssignDraft((prev) => ({
                    ...prev,
                    includeUnlockedDetected: e.target.checked,
                  }))
                }
              >
                <span style={{ fontSize: 12 }}>含「网页暂识但未点固定」的账号</span>
              </Checkbox>
            </div>
          </div>

          {/* 2. 在线工作总表双端防撞号与老号自动认亲 */}
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              background: token.colorFillAlter,
              border: `1px solid ${token.colorBorderSecondary}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Space size={6}>
                <Text strong>2. 在线工作总表（01-员工名单）双端防撞号 + 老号邮箱认亲：</Text>
                <Switch
                  size="small"
                  checked={autoAssignDraft.syncOnlineSheet !== false}
                  onChange={(checked) =>
                    setAutoAssignDraft((prev) => ({ ...prev, syncOnlineSheet: checked }))
                  }
                />
              </Space>
              <Button
                size="small"
                icon={<ReloadOutlined spin={sheetSyncLoading} />}
                loading={sheetSyncLoading}
                onClick={() => handlePreviewSheetSync(autoAssignDraft.onlineSheetUrl, false)}
              >
                同步检测在线总表
              </Button>
            </div>
            {autoAssignDraft.syncOnlineSheet !== false && (
              <>
                <Input
                  size="small"
                  value={autoAssignDraft.onlineSheetUrl}
                  onChange={(e) =>
                    setAutoAssignDraft((prev) => ({ ...prev, onlineSheetUrl: e.target.value }))
                  }
                  placeholder={DEFAULT_ONLINE_SHEET_URL}
                />
                {sheetSyncPreview && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    <Tag color={sheetSyncPreview.ok ? 'success' : 'warning'} style={{ margin: 0 }}>
                      {sheetSyncPreview.message}
                    </Tag>
                    <Tag color="blue" style={{ margin: 0 }}>
                      总表已占 {sheetSyncPreview.sheetOccupiedEmployees.length} 个
                    </Tag>
                    <Tag color="geekblue" style={{ margin: 0 }}>
                      本地已锁 {sheetSyncPreview.localLockedEmployees.length} 个
                    </Tag>
                    {sheetSyncPreview.matchedUnboundCount > 0 && (
                      <Tag color="cyan" style={{ margin: 0 }}>
                        🎯 可直接按邮箱认亲老号 {sheetSyncPreview.matchedUnboundCount} 个（免开窗直接锁死）
                      </Tag>
                    )}
                    <Tag color="purple" style={{ margin: 0 }}>
                      建议下一新号：{sheetSyncPreview.suggestedNextEmployee}
                    </Tag>
                  </div>
                )}
              </>
            )}
          </div>

          {/* 3. 取号规则与并发/关窗参数 */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                border: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <Text strong>3. 工号起编策略（零跳号回收池）：</Text>
              <Select
                size="small"
                value={autoAssignDraft.numberMode}
                onChange={(val) =>
                  setAutoAssignDraft((prev) => ({
                    ...prev,
                    numberMode: val as 'from_start' | 'fill_gaps',
                  }))
                }
                options={[
                  { label: '从起始工号顺延（自动跳过本地+总表已占）', value: 'from_start' },
                  { label: '从 员工001 起自动补齐中间空缺工号', value: 'fill_gaps' },
                ]}
              />
              {autoAssignDraft.numberMode === 'from_start' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                    指定起始工号：
                  </Text>
                  <Input
                    size="small"
                    value={autoAssignDraft.startFromEmployee}
                    onChange={(e) =>
                      setAutoAssignDraft((prev) => ({
                        ...prev,
                        startFromEmployee: e.target.value,
                      }))
                    }
                    placeholder={
                      sheetSyncPreview?.suggestedNextEmployee
                        ? `留空自动从 ${sheetSyncPreview.suggestedNextEmployee} 起编`
                        : '留空自动从最大已占+1起编（如 员工022）'
                    }
                  />
                </div>
              )}
              <Text type="secondary" style={{ fontSize: 11.5 }}>
                注：所有超时均不关窗；凡已分配并发出定号信息的工号永久防复用（哪怕超时没回复也不再给别人）；只有确定根本没发进对话框才会退号。
              </Text>
            </div>

            <div
              style={{
                padding: '8px 10px',
                borderRadius: 6,
                border: `1px solid ${token.colorBorderSecondary}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <Text strong>4. 滑动并发与窗口策略：</Text>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <Space size={4}>
                  <Text style={{ fontSize: 12 }}>同时并发槽位:</Text>
                  <InputNumber
                    size="small"
                    min={1}
                    max={6}
                    value={autoAssignDraft.concurrency}
                    onChange={(v) =>
                      setAutoAssignDraft((prev) => ({
                        ...prev,
                        concurrency: Number(v) || 4,
                      }))
                    }
                    style={{ width: 58 }}
                  />
                </Space>
                <Space size={4}>
                  <Text style={{ fontSize: 12 }}>回复超时(秒):</Text>
                  <InputNumber
                    size="small"
                    min={20}
                    max={300}
                    value={autoAssignDraft.replyTimeoutSec}
                    onChange={(v) =>
                      setAutoAssignDraft((prev) => ({
                        ...prev,
                        replyTimeoutSec: Number(v) || 60,
                      }))
                    }
                    style={{ width: 64 }}
                  />
                </Space>
                <Tooltip title="因为超时不关窗，若连续太多新开窗口卡住未回复，达到上限会自动暂停队列防止开窗过多（0 = 不限制）">
                  <Space size={4}>
                    <Text style={{ fontSize: 12 }}>超时留窗暂停:</Text>
                    <InputNumber
                      size="small"
                      min={0}
                      max={50}
                      value={autoAssignDraft.maxTimeoutOpenLimit ?? 6}
                      onChange={(v) =>
                        setAutoAssignDraft((prev) => ({
                          ...prev,
                          maxTimeoutOpenLimit: v != null ? Math.max(0, Math.round(Number(v))) : 6,
                        }))
                      }
                      style={{ width: 56 }}
                    />
                  </Space>
                </Tooltip>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <Checkbox
                  checked={autoAssignDraft.reloadAndFollowupOnTimeout !== false}
                  onChange={(e) =>
                    setAutoAssignDraft((prev) => ({
                      ...prev,
                      reloadAndFollowupOnTimeout: e.target.checked,
                    }))
                  }
                >
                  <span style={{ fontSize: 12 }}>
                    首轮超时未回自动刷新网页并追问是否收到（再等
                  </span>
                </Checkbox>
                <InputNumber
                  size="small"
                  min={20}
                  max={300}
                  disabled={autoAssignDraft.reloadAndFollowupOnTimeout === false}
                  value={autoAssignDraft.followupWaitSec ?? 120}
                  onChange={(v) =>
                    setAutoAssignDraft((prev) => ({
                      ...prev,
                      followupWaitSec: Number(v) || 120,
                    }))
                  }
                  style={{ width: 64 }}
                />
                <Text type="secondary" style={{ fontSize: 11.5 }}>
                  秒，仍无回复则保留窗口不关并标为待核实）
                </Text>
              </div>
              <Checkbox
                checked={autoAssignDraft.backgroundOpen !== false}
                onChange={(e) =>
                  setAutoAssignDraft((prev) => ({ ...prev, backgroundOpen: e.target.checked }))
                }
              >
                <span style={{ fontSize: 12 }}>后台静默打开未开窗口（不抢焦点）</span>
              </Checkbox>
              <Checkbox
                checked={Boolean(autoAssignDraft.keepWindowOpen)}
                onChange={(e) =>
                  setAutoAssignDraft((prev) => ({ ...prev, keepWindowOpen: e.target.checked }))
                }
              >
                <span style={{ fontSize: 12 }}>定号后保持新开窗口不关闭（不勾则自动关窗）</span>
              </Checkbox>
            </div>
          </div>

          {/* 4. 发送给 Muse 的定号话术模板 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <Text strong>
                5. 定号发送话术（自动将 <Tag style={{ margin: 0 }}>{'{{工号}}'}</Tag> 替换为分配到的如「员工022」）：
              </Text>
              <Space size={6}>
                <Button
                  size="small"
                  type={autoAssignDraft.promptTemplate === AUTO_ASSIGN_FAST_TEMPLATE ? 'primary' : 'default'}
                  ghost={autoAssignDraft.promptTemplate === AUTO_ASSIGN_FAST_TEMPLATE}
                  onClick={() =>
                    setAutoAssignDraft((prev) => ({
                      ...prev,
                      promptTemplate: AUTO_ASSIGN_FAST_TEMPLATE,
                    }))
                  }
                >
                  ⚡ 极速秒回定号版（推荐·暂不填表）
                </Button>
                <Button
                  size="small"
                  type={autoAssignDraft.promptTemplate === AUTO_ASSIGN_SHEET_TEMPLATE ? 'primary' : 'default'}
                  ghost={autoAssignDraft.promptTemplate === AUTO_ASSIGN_SHEET_TEMPLATE}
                  onClick={() =>
                    setAutoAssignDraft((prev) => ({
                      ...prev,
                      replyTimeoutSec: Math.max(prev.replyTimeoutSec, 120),
                      promptTemplate: AUTO_ASSIGN_SHEET_TEMPLATE,
                    }))
                  }
                >
                  📋 填表签到入职版
                </Button>
              </Space>
            </div>
            <TextArea
              rows={4}
              value={autoAssignDraft.promptTemplate}
              onChange={(e) =>
                setAutoAssignDraft((prev) => ({ ...prev, promptTemplate: e.target.value }))
              }
              style={{ fontSize: 12 }}
            />
          </div>
        </div>
      </Modal>

      {/* 🚀 滑动并发控窗群发 & 🤖 自动机器人值班轮巡 配置弹窗 */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          batchModalMode === 'patrol'
            ? '🤖 自动机器人值班轮巡（分批打开 · 驻留盯梢点允许 · 到时间间隔结束才关窗）'
            : '🚀 滑动并发控窗群发（限流开窗 · 有回复即关 · 卡住刷新追问 · 超时自动关）'
        }
        open={batchSendModalOpen}
        onCancel={() => setBatchSendModalOpen(false)}
        width={760}
        okText={
          batchModalMode === 'patrol'
            ? poolState?.patrolJob?.running
              ? '💾 保存配置（运行中实时生效）'
              : `🤖 启动值班轮巡 (共 ${scopeAllBatchSendCount} 人 · 每批 ${patrolDraft.waveSize} 窗驻留 ${patrolDraft.stayMinutes} 分钟)`
            : poolState?.batchSendJob?.running
              ? '队列运行中'
              : `🚀 开始滑动群发 (本次 ${effectiveBatchSendCount}${
                  scopeAllBatchSendCount > effectiveBatchSendCount
                    ? ` / 共 ${scopeAllBatchSendCount}`
                    : ''
                } 个)`
        }
        cancelText="关闭"
        onOk={
          batchModalMode === 'patrol'
            ? poolState?.patrolJob?.running
              ? handleSavePatrolConfigLive
              : handleStartPatrol
            : handleStartBatchSend
        }
        okButtonProps={{
          disabled:
            batchModalMode === 'patrol'
              ? !poolState?.patrolJob?.running &&
                (scopeAllBatchSendCount === 0 ||
                  (patrolDraft.autoAskEnabled && !patrolDraft.askPrompt.trim()))
              : Boolean(poolState?.batchSendJob?.running) ||
                effectiveBatchSendCount === 0 ||
                (!batchSendText.trim() && batchSendImages.length === 0),
          loading: batchModalMode === 'patrol' ? patrolSubmitting : batchSendSubmitting,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 12.5 }}>
          {/* 顶部模式切换器 */}
          <div
            style={{
              padding: 4,
              borderRadius: 8,
              background: '#e2e8f0',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <Segmented
              block
              style={{ flex: 1, fontWeight: 600 }}
              value={batchModalMode}
              onChange={(v) => setBatchModalMode(v as 'batch_send' | 'patrol')}
              options={[
                {
                  value: 'batch_send',
                  label: '🚀 单次滑窗群发（发完/回完立即关窗）',
                },
                {
                  value: 'patrol',
                  label: `🤖 自动机器人值班轮巡（驻留满间隔才关窗）${poolState?.patrolJob?.running ? ' · 运行中' : ''}`,
                },
              ]}
            />
          </div>

          {/* 1. 发送/轮巡范围与数量 */}
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 6,
              background: token.colorFillAlter,
              border: `1px solid ${token.colorBorderSecondary}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <Text strong>
                {batchModalMode === 'patrol'
                  ? `1. 选择值班轮巡的员工范围（当前分组：${batchSendGroupInfo.name}）：`
                  : `1. 选择发送范围（当前分组：${batchSendGroupInfo.name}）：`}
              </Text>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 4,
                  padding: 3,
                  borderRadius: 7,
                  background: '#e2e8f0',
                }}
              >
                {(
                  [
                    {
                      label: `按Muse分组多选 (${batchSendCandidatesMap.group_all.length})`,
                      value: 'group_all',
                    },
                    {
                      label: `本组未上线 (${batchSendCandidatesMap.group_offline.length})`,
                      value: 'group_offline',
                    },
                    {
                      label: `本组已勾选 (${batchSendCandidatesMap.group_checked.length})`,
                      value: 'group_checked',
                    },
                    {
                      label: `已读取全部 (${batchSendCandidatesMap.all_accounts.length})`,
                      value: 'all_accounts',
                    },
                    {
                      label: '按软件分类多选(含未读取)',
                      value: 'software_category',
                    },
                    {
                      label: `📋 批量粘贴邮箱/工号${parsedBatchSendTargets.total > 0 ? ` (${parsedBatchSendTargets.total})` : ''}`,
                      value: 'paste_emails',
                    },
                  ] as const
                ).map((opt) => {
                  const active = batchSendScope === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setBatchSendScope(opt.value)}
                      style={{
                        border: active ? '1px solid #93c5fd' : '1px solid transparent',
                        background: active ? '#ffffff' : 'transparent',
                        color: active ? '#1d4ed8' : '#334155',
                        fontWeight: active ? 600 : 500,
                        borderRadius: 5,
                        padding: '3px 9px',
                        fontSize: 12,
                        lineHeight: '20px',
                        cursor: 'pointer',
                        boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.08)' : 'none',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {batchSendScope === 'paste_emails' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                <Input.TextArea
                  rows={4}
                  value={batchSendPasteEmailsText}
                  onChange={(e) => setBatchSendPasteEmailsText(e.target.value)}
                  placeholder="可直接从 Google 表格复制邮箱列或员工编号列粘贴到这里（支持混合输入，如 员工001、015、15 或 xxx@gmail.com；支持换行、逗号、空格、Tab 分隔，自动去重）。"
                  style={{ fontSize: 12 }}
                />
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <Text type="secondary" style={{ fontSize: 11.5 }}>
                    已识别：邮箱 <Text strong>{parsedBatchSendTargets.emails.length}</Text> 个 · 员工编号{' '}
                    <Text strong>{parsedBatchSendTargets.employeeIds.length}</Text> 个
                    {parsedBatchSendTargets.total > 0 && (
                      <>
                        {' · '}当前已加载列表匹配：<Text strong style={{ color: '#0369a1' }}>{matchedLoadedTargetCount}</Text> 个（发送时会自动匹配软件内全部账号）
                      </>
                    )}
                  </Text>
                  {batchSendPasteEmailsText && (
                    <Button size="small" onClick={() => setBatchSendPasteEmailsText('')}>
                      清空列表
                    </Button>
                  )}
                </div>
              </div>
            )}
            {batchSendScope === 'group_all' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                <Text strong style={{ color: '#0369a1' }}>多选Muse分组：</Text>
                <Select
                  mode="multiple"
                  size="small"
                  allowClear
                  value={batchSendSelectedGroupIds}
                  onChange={(vals) => setBatchSendSelectedGroupIds(vals as string[])}
                  placeholder="可同时选择多个 Muse 分组"
                  style={{ minWidth: 320, flex: 1 }}
                  options={displayGroups.map((g) => ({
                    value: g.id,
                    label: `${g.name} (${g.workers.length}个 · 在线${g.workers.filter((w) => w.online).length})`,
                  }))}
                />
                <Button
                  size="small"
                  onClick={() => setBatchSendSelectedGroupIds(displayGroups.map((g) => g.id))}
                >
                  全选分组
                </Button>
                <Button
                  size="small"
                  onClick={() => setBatchSendSelectedGroupIds([batchSendGroupInfo.id])}
                >
                  仅当前组
                </Button>
              </div>
            )}
            {batchSendScope === 'software_category' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                <Text strong style={{ color: '#0369a1' }}>多选软件账号分类/分组：</Text>
                <Select
                  mode="multiple"
                  size="small"
                  showSearch
                  allowClear
                  value={batchSendSoftwareCategories}
                  onChange={(vals) => setBatchSendSoftwareCategories((vals as string[]) || [])}
                  placeholder="可同时多选多个软件账号分类（即使还没被Muse读取到也能直发）"
                  style={{ minWidth: 340, flex: 1 }}
                  options={(poolState?.softwareCategoryStats || []).map((c) => ({
                    value: c.name,
                    label:
                      c.name === '__ALL__'
                        ? `全部软件账号 (共 ${c.total} 个 · 当前在线 ${c.online})`
                        : `${c.name} (共 ${c.total} 个 · 当前在线 ${c.online})`,
                  }))}
                />
                <Text type="secondary" style={{ fontSize: 11.5 }}>
                  支持多选并自动去重，无需先打开或记住
                </Text>
              </div>
            )}
            {batchModalMode === 'batch_send' ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                <Text type="secondary">本次最多发送数：</Text>
                <InputNumber
                  size="small"
                  min={0}
                  max={2000}
                  value={batchSendDraft.maxSendCount}
                  onChange={(v) =>
                    setBatchSendDraft((prev) => ({
                      ...prev,
                      maxSendCount: Math.max(0, Number(v) || 0),
                    }))
                  }
                  style={{ width: 82 }}
                />
                <Text type="secondary" style={{ fontSize: 11.5 }}>
                  （0 = 全部，例如 200 个全部依次发送）
                </Text>
                {[0, 20, 50, 100, 200].map((n) => (
                  <Tag
                    key={n}
                    color={batchSendDraft.maxSendCount === n ? 'blue' : 'default'}
                    style={{ cursor: 'pointer', margin: 0, fontSize: 11 }}
                    onClick={() => setBatchSendDraft((prev) => ({ ...prev, maxSendCount: n }))}
                  >
                    {n === 0 ? '全部' : `前${n}个`}
                  </Tag>
                ))}
              </div>
            ) : (
              <div
                style={{
                  padding: '5px 9px',
                  borderRadius: 5,
                  background: '#ecfeff',
                  border: '1px solid #a5f3fc',
                  color: '#0e7490',
                  fontSize: 12,
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <span>
                  📊 已选定 <b>{scopeAllBatchSendCount}</b> 名员工 → 按每批{' '}
                  <b>{patrolDraft.waveSize}</b> 个浏览器，每轮分{' '}
                  <b>{Math.max(1, Math.ceil(scopeAllBatchSendCount / Math.max(1, patrolDraft.waveSize)))}</b>{' '}
                  批依次执行，跑完 1 整轮约需{' '}
                  <b>
                    {Math.round(
                      (Math.max(1, Math.ceil(scopeAllBatchSendCount / Math.max(1, patrolDraft.waveSize))) *
                        patrolDraft.stayMinutes +
                        (patrolDraft.roundRestMinutes || 0)) *
                        10,
                    ) / 10}
                  </b>{' '}
                  分钟
                </span>
              </div>
            )}
          </div>

          {batchModalMode === 'batch_send' ? (
            <>
              {/* 2. 并发与卡住刷新追问自动关窗策略 */}
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: '#f8fafc',
                  border: `1px solid ${token.colorBorderSecondary}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <Text strong>2. 并发控窗与卡住重试/关窗策略：</Text>

                <div
                  style={{
                    padding: '7px 10px',
                    borderRadius: 6,
                    background: batchSendDraft.noWaitReply ? '#f0fdf4' : '#ffffff',
                    border: `1px solid ${batchSendDraft.noWaitReply ? '#86efac' : '#e2e8f0'}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <Checkbox
                    checked={Boolean(batchSendDraft.noWaitReply)}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({ ...prev, noWaitReply: e.target.checked }))
                    }
                  >
                    <span style={{ fontWeight: 600, color: '#0f172a', fontSize: 12.5 }}>
                      ⚡ 发完就走 / 不等 AI 回复（三步确认后驻留复核真送达，遇「重试」自动点重试补发，无误再关窗换下一个）
                    </span>
                  </Checkbox>
                  {batchSendDraft.noWaitReply && (
                    <div style={{ fontSize: 11.5, color: '#15803d', paddingLeft: 24 }}>
                      已开启发完就走：发送后插件会继续驻留 {batchSendDraft.closeDelaySec ?? 6}s 抓取确认消息真正发出且未出现「未确认送达 / 重试」失败按钮；若遇到失败重试按钮会自动点重试并补发，遇到「一项任务需要审核」锁定绝不误报成功。
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
                  <Space size={6}>
                    <Text>同时并发窗口数：</Text>
                    <InputNumber
                      size="small"
                      min={1}
                      max={20}
                      value={batchSendDraft.concurrency}
                      onChange={(v) =>
                        setBatchSendDraft((prev) => ({
                          ...prev,
                          concurrency: Math.min(20, Math.max(1, Number(v) || 10)),
                        }))
                      }
                      style={{ width: 64 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>
                      {batchSendDraft.pipelineSend === true
                        ? '个（发出1个就补开1个，后台窗口另算）'
                        : '个（严格控窗：最多开这么多，关1个才补开1个）'}
                    </Text>
                  </Space>

                  <Space size={6}>
                    <Text>发送后关窗前驻留复核：</Text>
                    <InputNumber
                      size="small"
                      min={2}
                      max={60}
                      value={batchSendDraft.closeDelaySec ?? 6}
                      onChange={(v) =>
                        setBatchSendDraft((prev) => ({
                          ...prev,
                          closeDelaySec: Math.min(60, Math.max(2, Number(v) || 6)),
                        }))
                      }
                      style={{ width: 64 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>秒（插件抓实送达，遇重试自动点重试再发）</Text>
                  </Space>

                  <Space size={6} style={{ opacity: batchSendDraft.noWaitReply ? 0.45 : 1 }}>
                    <Text>首次等回复：</Text>
                    <InputNumber
                      size="small"
                      min={20}
                      max={300}
                      disabled={Boolean(batchSendDraft.noWaitReply)}
                      value={batchSendDraft.firstReplyWaitSec}
                      onChange={(v) =>
                        setBatchSendDraft((prev) => ({
                          ...prev,
                          firstReplyWaitSec: Math.min(300, Math.max(20, Number(v) || 60)),
                        }))
                      }
                      style={{ width: 68 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>秒未回则刷新追问</Text>
                  </Space>

                  <Space size={6} style={{ opacity: batchSendDraft.noWaitReply ? 0.45 : 1 }}>
                    <Text>刷新追问后再等：</Text>
                    <InputNumber
                      size="small"
                      min={20}
                      max={300}
                      disabled={Boolean(batchSendDraft.noWaitReply)}
                      value={batchSendDraft.followupWaitSec}
                      onChange={(v) =>
                        setBatchSendDraft((prev) => ({
                          ...prev,
                          followupWaitSec: Math.min(300, Math.max(20, Number(v) || 120)),
                        }))
                      }
                      style={{ width: 68 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>秒仍不回自动关闭</Text>
                  </Space>
                </div>

                <div
                  style={{
                    padding: '7px 10px',
                    borderRadius: 6,
                    background: batchSendDraft.pipelineSend === true ? '#fff7ed' : '#ffffff',
                    border: `1px solid ${batchSendDraft.pipelineSend === true ? '#fdba74' : '#e2e8f0'}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <Checkbox
                    checked={batchSendDraft.pipelineSend === true}
                    onChange={(e) => setBatchSendDraft((prev) => ({ ...prev, pipelineSend: e.target.checked }))}
                  >
                    <span style={{ fontWeight: 600, color: '#0f172a', fontSize: 12.5 }}>
                      🚀 流水线模式（会额外暂存未关窗口，如需严格限制总窗口数请勿勾选）
                    </span>
                  </Checkbox>
                  {batchSendDraft.pipelineSend === true && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', paddingLeft: 24 }}>
                      <Space size={6}>
                        <Text>同时开着的窗口最多：</Text>
                        <InputNumber
                          size="small"
                          min={5}
                          max={100}
                          value={batchSendDraft.maxOpenWindows ?? batchSendDraft.concurrency}
                          onChange={(v) =>
                            setBatchSendDraft((prev) => ({
                              ...prev,
                              maxOpenWindows: Math.min(100, Math.max(prev.concurrency || 5, Number(v) || 10)),
                            }))
                          }
                          style={{ width: 64 }}
                        />
                        <Text type="secondary" style={{ fontSize: 11.5 }}>个（含后台等确认的）</Text>
                      </Space>
                      <Space size={6} style={{ opacity: batchSendDraft.noWaitReply ? 1 : 0.45 }}>
                        <Text>等确认最长：</Text>
                        <InputNumber
                          size="small"
                          min={30}
                          max={900}
                          disabled={!batchSendDraft.noWaitReply}
                          value={batchSendDraft.confirmTimeoutSec ?? 300}
                          onChange={(v) =>
                            setBatchSendDraft((prev) => ({
                              ...prev,
                              confirmTimeoutSec: Math.min(900, Math.max(30, Number(v) || 300)),
                            }))
                          }
                          style={{ width: 68 }}
                        />
                        <Text type="secondary" style={{ fontSize: 11.5 }}>
                          秒（到时间还没确认就算没发出）
                        </Text>
                      </Space>
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                  <Checkbox
                    disabled={Boolean(batchSendDraft.noWaitReply)}
                    checked={batchSendDraft.closeOnReply}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({ ...prev, closeOnReply: e.target.checked }))
                    }
                  >
                    收到回复后立即自动关闭窗口
                  </Checkbox>
                  <Checkbox
                    disabled={Boolean(batchSendDraft.noWaitReply)}
                    checked={batchSendDraft.closeOnFinalTimeout}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({ ...prev, closeOnFinalTimeout: e.target.checked }))
                    }
                  >
                    刷新追问超时后自动关闭窗口
                  </Checkbox>
                  <Checkbox
                    checked={batchSendDraft.keepAlreadyOpenWindows}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({
                        ...prev,
                        keepAlreadyOpenWindows: e.target.checked,
                      }))
                    }
                  >
                    保留启动前原本已开的窗口不关
                  </Checkbox>
                  <Checkbox
                    checked={batchSendDraft.backgroundOpen}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({ ...prev, backgroundOpen: e.target.checked }))
                    }
                  >
                    后台静默开窗不抢焦点
                  </Checkbox>
                </div>

                <div
                  style={{
                    padding: '6px 9px',
                    borderRadius: 6,
                    background: '#fffbeb',
                    border: '1px solid #fde68a',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                    fontSize: 12,
                  }}
                >
                  <Space size={6} wrap>
                    <Text strong style={{ color: '#92400e' }}>🔁 失败自动重试：</Text>
                    <InputNumber
                      size="small"
                      min={0}
                      max={10}
                      value={batchSendDraft.autoRetryRounds ?? 3}
                      onChange={(v) =>
                        setBatchSendDraft((prev) => ({
                          ...prev,
                          autoRetryRounds:
                            v === null || v === undefined
                              ? 3
                              : Math.min(10, Math.max(0, Math.round(Number(v)))),
                        }))
                      }
                      style={{ width: 60 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>
                      轮（一轮结束后失败号自动重试，默认 3 轮；0=不自动重试）
                    </Text>
                  </Space>
                  <Checkbox
                    disabled={(batchSendDraft.autoRetryRounds ?? 3) <= 0}
                    checked={batchSendDraft.keepFailedOpenAfterFinalRetry === true}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({
                        ...prev,
                        keepFailedOpenAfterFinalRetry: e.target.checked,
                      }))
                    }
                  >
                    重试满 {batchSendDraft.autoRetryRounds ?? 3} 轮后仍失败，保留最后一组失败账号窗口不关闭
                  </Checkbox>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    opacity: batchSendDraft.noWaitReply ? 0.45 : 1,
                  }}
                >
                  <Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                    卡住刷新后追问话术：
                  </Text>
                  <Input
                    size="small"
                    disabled={Boolean(batchSendDraft.noWaitReply)}
                    value={batchSendDraft.followUpPrompt}
                    onChange={(e) =>
                      setBatchSendDraft((prev) => ({ ...prev, followUpPrompt: e.target.value }))
                    }
                  />
                </div>
              </div>

              {/* 3. 发送内容 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <Text strong>3. 本次群发消息内容：</Text>
                  {(poolState?.quickTemplates || []).length > 0 && (
                    <Space size={4} wrap>
                      <Text type="secondary" style={{ fontSize: 11.5 }}>快捷话术：</Text>
                      {(poolState?.quickTemplates || []).slice(0, 5).map((tpl, idx) => (
                        <Tag
                          key={idx}
                          color="green"
                          style={{
                            cursor: 'pointer',
                            margin: 0,
                            fontSize: 11,
                            maxWidth: 150,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          onClick={() => setBatchSendText(tpl)}
                        >
                          {tpl}
                        </Tag>
                      ))}
                    </Space>
                  )}
                </div>
                <TextArea
                  rows={3}
                  value={batchSendText}
                  onChange={(e) => setBatchSendText(e.target.value)}
                  placeholder="输入要批量发送给这批账号的消息（将按滑窗队列依次发完）…"
                  style={{ fontSize: 12.5 }}
                />
                {batchSendImages.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Text type="secondary" style={{ fontSize: 11.5 }}>
                      已同步本组待发图片 ({batchSendImages.length}张)
                    </Text>
                    <Button size="small" type="link" danger onClick={() => setBatchSendImages([])}>
                      清空图片
                    </Button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {/* 🤖 轮巡模式 2：每批开窗数、时间间隔（到点才关窗）与值班轮数/时长 */}
              <div
                style={{
                  padding: '9px 11px',
                  borderRadius: 6,
                  background: '#f0fdfa',
                  border: '1px solid #99f6e4',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <Text strong style={{ color: '#0f766e' }}>
                    2. 每次开窗数量、驻留间隔（到时间结束才关窗）与值班时长：
                  </Text>
                  {poolState?.patrolJob?.running && (
                    <Space size={6}>
                      <Tag color="cyan" style={{ margin: 0 }}>
                        运行中：第 {poolState.patrolJob.currentRound} 轮 · 第 {poolState.patrolJob.currentWaveIndex}/{poolState.patrolJob.totalWavesPerRound} 批
                      </Tag>
                      <Button
                        size="small"
                        danger
                        onClick={() => handleControlPatrol('stop', true)}
                      >
                        ⏹️ 停止值班轮巡
                      </Button>
                    </Space>
                  )}
                </div>

                <div
                  style={{
                    padding: '6px 9px',
                    borderRadius: 5,
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    fontSize: 11.5,
                    color: '#334155',
                    lineHeight: 1.5,
                  }}
                >
                  💡 <b>与普通滑窗群发不同：</b>本批打开浏览器后<b>不会</b>一收到回复就立刻关窗，而是保持开启满设定的<b>时间间隔</b>（期间每 2 秒自动盯梢帮点「允许」，包括连续多次工具授权），直到<b>时间间隔结束</b>才统一关闭本批窗口并依次打开下一批！
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                  <Text strong>每次打开浏览器数：</Text>
                  <InputNumber
                    size="small"
                    min={1}
                    max={50}
                    value={patrolDraft.waveSize}
                    onChange={(v) =>
                      setPatrolDraft((prev) => ({
                        ...prev,
                        waveSize: Math.min(50, Math.max(1, Math.round(Number(v) || 15))),
                      }))
                    }
                    style={{ width: 68 }}
                  />
                  <Text type="secondary" style={{ fontSize: 11.5 }}>个依次分批</Text>
                  {[5, 10, 15, 20, 25, 30].map((n) => (
                    <Tag
                      key={n}
                      color={patrolDraft.waveSize === n ? 'cyan' : 'default'}
                      style={{ cursor: 'pointer', margin: 0, fontSize: 11 }}
                      onClick={() => setPatrolDraft((prev) => ({ ...prev, waveSize: n }))}
                    >
                      {n}个
                    </Tag>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                  <Text strong>每批保持开启时间间隔：</Text>
                  <InputNumber
                    size="small"
                    min={0.5}
                    max={120}
                    step={1}
                    value={patrolDraft.stayMinutes}
                    onChange={(v) =>
                      setPatrolDraft((prev) => ({
                        ...prev,
                        stayMinutes: Math.min(120, Math.max(0.5, Number(v) || 5)),
                      }))
                    }
                    style={{ width: 72 }}
                  />
                  <Text type="secondary" style={{ fontSize: 11.5 }}>分钟（到点才统一关窗切下一批）</Text>
                  {[2, 3, 5, 8, 10, 15].map((m) => (
                    <Tag
                      key={m}
                      color={patrolDraft.stayMinutes === m ? 'cyan' : 'default'}
                      style={{ cursor: 'pointer', margin: 0, fontSize: 11 }}
                      onClick={() => setPatrolDraft((prev) => ({ ...prev, stayMinutes: m }))}
                    >
                      {m}分钟
                    </Tag>
                  ))}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                  <Text strong>值班轮巡结束条件：</Text>
                  <Segmented
                    size="small"
                    value={patrolDraft.stopMode}
                    onChange={(v) =>
                      setPatrolDraft((prev) => ({
                        ...prev,
                        stopMode: v as 'rounds' | 'hours' | 'infinite',
                      }))
                    }
                    options={[
                      { value: 'rounds', label: '🔁 按轮数值班' },
                      { value: 'hours', label: '⏰ 按小时值班' },
                      { value: 'infinite', label: '♾️ 持续值班(手动停)' },
                    ]}
                  />
                  {patrolDraft.stopMode === 'rounds' && (
                    <>
                      <InputNumber
                        size="small"
                        min={1}
                        max={999}
                        value={patrolDraft.maxRounds}
                        onChange={(v) =>
                          setPatrolDraft((prev) => ({
                            ...prev,
                            maxRounds: Math.min(999, Math.max(1, Math.round(Number(v) || 6))),
                          }))
                        }
                        style={{ width: 68 }}
                      />
                      <Text type="secondary" style={{ fontSize: 11.5 }}>轮</Text>
                      {[1, 3, 6, 12, 24].map((r) => (
                        <Tag
                          key={r}
                          color={patrolDraft.maxRounds === r ? 'blue' : 'default'}
                          style={{ cursor: 'pointer', margin: 0, fontSize: 11 }}
                          onClick={() => setPatrolDraft((prev) => ({ ...prev, maxRounds: r }))}
                        >
                          {r}轮
                        </Tag>
                      ))}
                    </>
                  )}
                  {patrolDraft.stopMode === 'hours' && (
                    <>
                      <InputNumber
                        size="small"
                        min={0.5}
                        max={168}
                        step={0.5}
                        value={patrolDraft.maxHours}
                        onChange={(v) =>
                          setPatrolDraft((prev) => ({
                            ...prev,
                            maxHours: Math.min(168, Math.max(0.5, Number(v) || 4)),
                          }))
                        }
                        style={{ width: 72 }}
                      />
                      <Text type="secondary" style={{ fontSize: 11.5 }}>小时</Text>
                      {[1, 2, 4, 8, 12, 24].map((h) => (
                        <Tag
                          key={h}
                          color={patrolDraft.maxHours === h ? 'blue' : 'default'}
                          style={{ cursor: 'pointer', margin: 0, fontSize: 11 }}
                          onClick={() => setPatrolDraft((prev) => ({ ...prev, maxHours: h }))}
                        >
                          {h}小时
                        </Tag>
                      ))}
                    </>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                  <Space size={6}>
                    <Text type="secondary">整轮全部巡完后额外休息：</Text>
                    <InputNumber
                      size="small"
                      min={0}
                      max={120}
                      value={patrolDraft.roundRestMinutes}
                      onChange={(v) =>
                        setPatrolDraft((prev) => ({
                          ...prev,
                          roundRestMinutes: Math.min(120, Math.max(0, Number(v) || 0)),
                        }))
                      }
                      style={{ width: 64 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>分钟（0 = 无缝进下一轮）</Text>
                  </Space>

                  <Space size={6}>
                    <Text type="secondary">拉起浏览器步长：</Text>
                    <InputNumber
                      size="small"
                      min={1}
                      max={10}
                      value={patrolDraft.openConcurrency}
                      onChange={(v) =>
                        setPatrolDraft((prev) => ({
                          ...prev,
                          openConcurrency: Math.min(10, Math.max(1, Math.round(Number(v) || 4))),
                        }))
                      }
                      style={{ width: 58 }}
                    />
                    <Text type="secondary" style={{ fontSize: 11.5 }}>个并发启动(防瞬间卡顿)</Text>
                  </Space>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                  <Checkbox
                    checked={patrolDraft.preferAlwaysAllow}
                    onChange={(e) =>
                      setPatrolDraft((prev) => ({ ...prev, preferAlwaysAllow: e.target.checked }))
                    }
                  >
                    优先点击「始终允许」(减少后续重复弹窗)
                  </Checkbox>
                  <Checkbox
                    checked={patrolDraft.keepAlreadyOpenWindows}
                    onChange={(e) =>
                      setPatrolDraft((prev) => ({
                        ...prev,
                        keepAlreadyOpenWindows: e.target.checked,
                      }))
                    }
                  >
                    保留启动前原本已手动打开的窗口不关
                  </Checkbox>
                  <Checkbox
                    checked={patrolDraft.backgroundOpen}
                    onChange={(e) =>
                      setPatrolDraft((prev) => ({ ...prev, backgroundOpen: e.target.checked }))
                    }
                  >
                    后台静默开窗不抢鼠标键盘焦点
                  </Checkbox>
                </div>
              </div>

              {/* 🤖 轮巡模式 3：自动询问话术与免打扰设置 */}
              <div
                style={{
                  padding: '9px 11px',
                  borderRadius: 6,
                  background: '#f8fafc',
                  border: `1px solid ${token.colorBorderSecondary}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <Checkbox
                    checked={patrolDraft.autoAskEnabled}
                    onChange={(e) =>
                      setPatrolDraft((prev) => ({ ...prev, autoAskEnabled: e.target.checked }))
                    }
                  >
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>
                      3. 打开浏览器后若没有现成「待点允许」，自动发消息询问员工是否需要授权
                    </span>
                  </Checkbox>
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: 0, height: 20, fontSize: 11.5 }}
                    onClick={() =>
                      setPatrolDraft((prev) => ({
                        ...prev,
                        askPrompt: DEFAULT_UI_PATROL_ASK_PROMPT,
                      }))
                    }
                  >
                    恢复默认询问话术
                  </Button>
                </div>

                {patrolDraft.autoAskEnabled && (
                  <>
                    <Checkbox
                      checked={patrolDraft.skipAskWhenWorking}
                      onChange={(e) =>
                        setPatrolDraft((prev) => ({
                          ...prev,
                          skipAskWhenWorking: e.target.checked,
                        }))
                      }
                      style={{ fontSize: 12 }}
                    >
                      员工正在思考/输出干活中时免打扰（不发询问消息打断，仅静默驻留盯梢帮点允许）
                    </Checkbox>
                    <TextArea
                      rows={3}
                      value={patrolDraft.askPrompt}
                      onChange={(e) =>
                        setPatrolDraft((prev) => ({ ...prev, askPrompt: e.target.value }))
                      }
                      placeholder="例如：是否有需要我允许的？如果有，可以现在再次发送请求，我马上帮你点允许授权；如果你自己可以处理则不用发给我授权。"
                      style={{ fontSize: 12.5 }}
                    />
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </Modal>

      {/* 左栏 / 卡片「忘记 / 移除成员」确认弹窗 */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          <Space size={8}>
            <DeleteOutlined style={{ color: '#ef4444' }} />
            <span>
              忘记 / 移除成员 ({deleteMembersTarget?.workers.length || 0} 个)
            </span>
          </Space>
        }
        open={Boolean(deleteMembersTarget)}
        onCancel={() => {
          if (!deleteMembersLoading) setDeleteMembersTarget(null);
        }}
        width={500}
        centered
        footer={
          deleteMembersTarget ? (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <Button disabled={deleteMembersLoading} onClick={() => setDeleteMembersTarget(null)}>
                取消
              </Button>
              {deleteMembersTarget.isCustomGroup && (
                <Button
                  loading={deleteMembersLoading}
                  onClick={() => handleConfirmDeleteMembers('group_only')}
                >
                  仅移出「{deleteMembersTarget.groupName}」
                </Button>
              )}
              <Button
                type="primary"
                danger
                loading={deleteMembersLoading}
                onClick={() => handleConfirmDeleteMembers('forget_member')}
              >
                {deleteMembersTarget.isCustomGroup ? '彻底忘记（移出已记住）' : '确认忘记员工'}
              </Button>
            </div>
          ) : null
        }
      >
        {deleteMembersTarget && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12.5 }}>
            <Text type="secondary">
              {deleteMembersTarget.isCustomGroup
                ? `可选择仅将以下成员移出分组「${deleteMembersTarget.groupName}」（移回「未分组」并保留工号与常驻记忆），或彻底忘记这些员工（清除常驻记忆、工号绑定与分组归属）。均不会删除软件原账号库中的账号。`
                : '确认彻底忘记以下员工？将清除其「已记住员工」记录、工号绑定、待核实锁与 Muse 分组归属，不会删除软件原账号库中的账号。'}
            </Text>

            {(() => {
              const openCount = deleteMembersTarget.workers.filter((w) => w.online || w.browserOpen).length;
              if (!openCount) return null;
              return (
                <Alert
                  type="warning"
                  showIcon
                  message={`其中 ${openCount} 个成员当前已打开浏览器，彻底忘记时将同时关闭对应 muse.ai 窗口。`}
                />
              );
            })()}

            {(settings.sourceMode === 'category' ||
              (settings.sourceMode === 'merged' && settings.showOfflineInCategory)) && (
              <Alert
                type="info"
                showIcon
                message="当前来源模式包含「软件分类」，若该账号仍属于所选软件分类，忘记后仍可能按分类展示（可切至「已记住员工」模式）。"
              />
            )}

            <div
              style={{
                padding: '7px 10px',
                borderRadius: 6,
                border: `1px solid ${forgetReleaseEmpId ? token.colorWarningBorder : token.colorInfoBorder}`,
                background: forgetReleaseEmpId ? token.colorWarningBg : token.colorInfoBg,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              <Checkbox
                checked={forgetReleaseEmpId}
                onChange={(e) => handleChangeForgetReleaseEmpId(e.target.checked)}
                style={{ fontSize: 12.5, fontWeight: 500 }}
              >
                同时释放其绑定的工号供新账号重用{deleteMembersTarget.isCustomGroup ? '（仅彻底忘记时生效）' : ''}
              </Checkbox>
              {(() => {
                const empList = Array.from(
                  new Set(
                    deleteMembersTarget.workers
                      .map((w) => w.employeeName || w.manualEmployeeName || w.pendingVerifyEmployeeName || '')
                      .filter(Boolean),
                  ),
                );
                if (empList.length === 0) {
                  return (
                    <Text type="secondary" style={{ fontSize: 11.5 }}>
                      所选员工当前未绑定固定工号，忘记后将直接清空记忆记录。
                    </Text>
                  );
                }
                const previewEmps = empList.slice(0, 6).join('、') + (empList.length > 6 ? ` 等 ${empList.length} 个工号` : '');
                return (
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: forgetReleaseEmpId ? token.colorWarningText : token.colorInfoText,
                    }}
                  >
                    {forgetReleaseEmpId
                      ? `♻️ 将同时释放：${previewEmps}（后续自动分配/手动选号可重新使用这些工号）`
                      : `🔒 默认封存保留：${previewEmps}（自动编号将永久跳过不复用给新账号，防止撞号）`}
                  </Text>
                );
              })()}
            </div>

            <div
              style={{
                maxHeight: 168,
                overflowY: 'auto',
                padding: 8,
                borderRadius: 6,
                border: `1px solid ${token.colorBorderSecondary}`,
                background: token.colorFillAlter,
                display: 'flex',
                flexWrap: 'wrap',
                gap: 5,
              }}
            >
              {deleteMembersTarget.workers.map((w) => (
                <Tag key={w.key} style={{ margin: 0, fontSize: 11.5 }}>
                  {w.manualEmployeeName ? '🔒 ' : ''}
                  {w.employeeName || '未编号'}
                  {w.email ? ` (${w.email})` : ''}
                </Tag>
              ))}
            </div>
          </div>
        )}
      </Modal>

      {/* ⭐ 已记住员工管理 · 批量忘记弹窗 */}
      <Modal
        rootClassName="muse-pool-modal"
        title={
          <Space size={8}>
            <span>⭐ 已记住员工管理 · 批量忘记</span>
            <Tag color="blue" style={{ margin: 0 }}>
              在职 {rememberedModalCounts.all} 位
            </Tag>
            {rememberedModalCounts.archived > 0 && (
              <Tag color="red" style={{ margin: 0 }}>
                已归档 {rememberedModalCounts.archived} 位
              </Tag>
            )}
          </Space>
        }
        open={rememberedModalOpen}
        onCancel={() => {
          if (!rememberedModalSubmitting) setRememberedModalOpen(false);
        }}
        width={760}
        centered
        footer={
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
              <Checkbox
                checked={forgetReleaseEmpId}
                onChange={(e) => handleChangeForgetReleaseEmpId(e.target.checked)}
                style={{ fontSize: 12.5, fontWeight: 500 }}
              >
                同时释放被忘记员工的工号供新号重用
              </Checkbox>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {forgetReleaseEmpId
                  ? '♻️ 勾选后：忘记员工时会同步放回其历史工号到空闲池（绝不删原账号）'
                  : '🔒 默认保护：忘记员工后保留其工号永久封存不复用（绝不删原账号）'}
              </Text>
            </div>
            <Space size={8}>
              <Button
                size="small"
                icon={<ReloadOutlined />}
                loading={rememberedModalLoading}
                disabled={rememberedModalSubmitting}
                onClick={() => void openRememberedManageModal()}
              >
                刷新列表
              </Button>
              <Button
                disabled={rememberedModalSubmitting}
                onClick={() => setRememberedModalOpen(false)}
              >
                关闭
              </Button>
              {(() => {
                const checkedList = rememberedModalWorkers.filter((w) => rememberedCheckedKeys.has(w.key));
                const checkedOpenCount = checkedList.filter((w) => w.online || w.browserOpen).length;
                const keys = checkedList.map((w) => w.key);
                const btn = (
                  <Button
                    type="primary"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={keys.length === 0 || rememberedModalLoading}
                    loading={rememberedModalSubmitting}
                    onClick={
                      checkedOpenCount > 0
                        ? undefined
                        : () => void handleBatchForgetFromRememberedModal(keys)
                    }
                  >
                    忘记所选员工 ({keys.length})
                  </Button>
                );
                if (checkedOpenCount > 0 && keys.length > 0) {
                  return (
                    <Popconfirm
                      title={`所选员工中有 ${checkedOpenCount} 个正在运行浏览器，忘记时将同时关闭对应 muse.ai 窗口，确定继续？`}
                      okText="确认忘记"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void handleBatchForgetFromRememberedModal(keys)}
                    >
                      {btn}
                    </Popconfirm>
                  );
                }
                return btn;
              })()}
            </Space>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <Input
              size="small"
              allowClear
              prefix={<SearchOutlined />}
              placeholder="搜索工号 / 邮箱 / 账号组 / 标签，或直接粘贴多行邮箱·工号批量筛选…"
              value={rememberedSearch}
              onChange={(e) => setRememberedSearch(e.target.value)}
              style={{ flex: 1, minWidth: 240 }}
            />
            <Button
              size="small"
              disabled={rememberedModalFiltered.length === 0}
              onClick={() => {
                setRememberedCheckedKeys((prev) => {
                  const next = new Set(prev);
                  for (const w of rememberedModalFiltered) next.add(w.key);
                  return next;
                });
              }}
            >
              全选当前 ({rememberedModalFiltered.length})
            </Button>
            <Button
              size="small"
              disabled={rememberedModalFiltered.length === 0}
              onClick={() => {
                setRememberedCheckedKeys((prev) => {
                  const next = new Set(prev);
                  for (const w of rememberedModalFiltered) {
                    if (next.has(w.key)) next.delete(w.key);
                    else next.add(w.key);
                  }
                  return next;
                });
              }}
            >
              反选当前
            </Button>
            <Button
              size="small"
              disabled={rememberedCheckedKeys.size === 0}
              onClick={() => setRememberedCheckedKeys(new Set())}
            >
              清空已选 ({rememberedCheckedKeys.size})
            </Button>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
            {(
              [
                { id: 'all', label: `在职已记住 (${rememberedModalCounts.all})` },
                { id: 'ungrouped', label: `未分排班组 (${rememberedModalCounts.ungrouped})` },
                { id: 'unassigned', label: `未绑工号 (${rememberedModalCounts.unassigned})` },
                { id: 'offline', label: `当前未上线 (${rememberedModalCounts.offline})` },
                { id: 'anomaly', label: `🚨 异常标签 (${rememberedModalCounts.anomaly})` },
                ...(rememberedModalCounts.archived > 0
                  ? [{ id: 'archived' as const, label: `🗄️ 已归档 (${rememberedModalCounts.archived})` }]
                  : []),
                { id: 'checked', label: `已勾选 (${rememberedModalCounts.checked})` },
              ] as Array<{ id: typeof rememberedFilter; label: string }>
            ).map((pill) => {
              const active = rememberedFilter === pill.id;
              return (
                <Tag
                  key={pill.id}
                  color={active ? 'blue' : undefined}
                  onClick={() => setRememberedFilter(pill.id)}
                  style={{
                    margin: 0,
                    cursor: 'pointer',
                    userSelect: 'none',
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  {pill.label}
                </Tag>
              );
            })}
            <Text type="secondary" style={{ fontSize: 11, marginLeft: 'auto' }}>
              提示：按住 Shift 点击可连续区间多选
            </Text>
          </div>

          <div
            style={{
              maxHeight: 360,
              minHeight: 160,
              overflowY: 'auto',
              borderRadius: 6,
              border: `1px solid ${token.colorBorderSecondary}`,
              background: token.colorFillAlter,
              padding: 6,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            {rememberedModalLoading ? (
              <div style={{ padding: '44px 0', textAlign: 'center', color: token.colorTextSecondary }}>
                <LoadingOutlined spin style={{ marginRight: 6 }} />
                正在加载已记住员工列表…
              </div>
            ) : rememberedModalFiltered.length === 0 ? (
              <div style={{ padding: '24px 0' }}>
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={
                    rememberedSearch.trim()
                      ? '没有匹配的已记住员工'
                      : '当前筛选下没有已记住员工'
                  }
                />
              </div>
            ) : (
              rememberedModalFiltered.map((w, idx) => {
                const checked = rememberedCheckedKeys.has(w.key);
                const gName = groupNameByIdMap.get(w.groupId || UNGROUPED_ID) || '未分组';
                const hasAnomaly = (w.tags || []).some((t) => t.includes('异常'));
                return (
                  <div
                    key={w.key}
                    onClick={(e) => {
                      const target = e.target as HTMLElement | null;
                      if (target?.closest('button')) return;
                      handleToggleRememberedRow(idx, w.key, e.shiftKey);
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '5px 8px',
                      borderRadius: 6,
                      background: checked ? token.colorPrimaryBg : token.colorBgContainer,
                      border: `1px solid ${checked ? token.colorPrimaryBorder : token.colorBorderSecondary}`,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                      <Checkbox checked={checked} />
                      <Tag
                        color={w.manualEmployeeName ? 'blue' : w.employeeName ? 'default' : 'orange'}
                        style={{ margin: 0, fontSize: 11, flexShrink: 0 }}
                      >
                        {w.manualEmployeeName ? '🔒 ' : ''}
                        {w.employeeName || '未编号'}
                      </Tag>
                      <Text
                        ellipsis
                        style={{ fontSize: 12, fontWeight: 500, minWidth: 110, maxWidth: 210 }}
                        title={w.email}
                      >
                        {w.email}
                      </Text>
                      <Space size={4} wrap style={{ flex: 1, minWidth: 0 }}>
                        {w.online ? (
                          <Tag color="success" style={{ margin: 0, fontSize: 10.5 }}>
                            在线
                          </Tag>
                        ) : (
                          <Tag style={{ margin: 0, fontSize: 10.5 }}>
                            {w.lastOnlineAt ? `上次:${formatLastOnline(w.lastOnlineAt)}` : '未上线'}
                          </Tag>
                        )}
                        {hasAnomaly && (
                          <Tag color="error" style={{ margin: 0, fontSize: 10.5 }}>
                            🚨异常
                          </Tag>
                        )}
                        {(w.softwareGroups || []).map((sg) => (
                          <Tag key={sg} color="cyan" style={{ margin: 0, fontSize: 10.5 }}>
                            🏷️ {sg}
                          </Tag>
                        ))}
                        {w.archiveKind ? (
                          <Tag
                            color={ARCHIVE_KIND_META[w.archiveKind].tagColor}
                            style={{ margin: 0, fontSize: 10.5 }}
                          >
                            {ARCHIVE_KIND_META[w.archiveKind].label}
                          </Tag>
                        ) : (
                          <Tag style={{ margin: 0, fontSize: 10.5 }}>📁 {gName}</Tag>
                        )}
                      </Space>
                    </div>
                    {w.online || w.browserOpen ? (
                      <Popconfirm
                        title="此员工浏览器当前已打开，忘记时将同时关闭 muse.ai 窗口，确定忘记？"
                        okText="确认忘记"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void handleBatchForgetFromRememberedModal([w.key])}
                      >
                        <Button
                          size="small"
                          type="link"
                          danger
                          loading={rememberedModalSubmitting}
                          style={{ paddingInline: 4, fontSize: 11.5, flexShrink: 0 }}
                        >
                          忘记
                        </Button>
                      </Popconfirm>
                    ) : (
                      <Button
                        size="small"
                        type="link"
                        danger
                        loading={rememberedModalSubmitting}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleBatchForgetFromRememberedModal([w.key]);
                        }}
                        style={{ paddingInline: 4, fontSize: 11.5, flexShrink: 0 }}
                      >
                        忘记
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Modal>

      {/* 待发送图片放大预览弹窗 */}
      <Modal
        title={previewImageItem?.name || '图片预览'}
        open={Boolean(previewImageItem)}
        onCancel={() => setPreviewImageItem(null)}
        footer={null}
        width={680}
        centered
      >
        {previewImageItem && (
          <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', maxHeight: '72vh', overflow: 'auto' }}>
            <img
              src={previewImageItem.previewUrl}
              alt={previewImageItem.name}
              style={{ maxWidth: '100%', maxHeight: '70vh', objectFit: 'contain', borderRadius: 6 }}
            />
          </div>
        )}
      </Modal>

      <FirefoxPoolModal
        open={firefoxModalOpen}
        onClose={() => setFirefoxModalOpen(false)}
        workers={workers}
        activeGroupName={activeGroupInfo?.name}
        activeGroupAccountIds={
          activeGroupInfo?.workers
            ?.map((w) => w.accountId)
            .filter((id): id is number => Boolean(id)) || []
        }
        onPoolChanged={handleRefresh}
      />
      <AuthSheetMonitorModal
        open={authSheetModalOpen}
        onClose={() => setAuthSheetModalOpen(false)}
      />
    </div>
  );
}
