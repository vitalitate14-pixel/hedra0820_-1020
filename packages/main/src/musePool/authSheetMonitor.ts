import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { IPC } from '@main/IPC';
import { getMusePoolDir, DEFAULT_ONLINE_SHEET_URL } from './store';
import { musePoolManager } from './manager';
import type {
  AuthSheetLogEntry,
  AuthSheetMonitorConfig,
  AuthSheetMonitorState,
  AuthSheetRowItem,
  AuthSheetRowLocalState,
  SupervisorReportItem,
  TaskBatchOptionItem,
  TaskEmployeeFilterKey,
  TaskEmployeeStatItem,
  TaskSheet17Summary,
  TaskStatusBucket,
  TaskTabOptionItem,
} from './authSheetTypes';

export const ALL_TASK_TABS_KEY = '__ALL_TASKS__';
export const ALL_PROGRESS_TABS_KEY = '__ALL_TABS__';
export const ALL_BATCHES_KEY = '__ALL__';

const EMPTY_EMP_MAP = (): Record<TaskEmployeeFilterKey, TaskEmployeeStatItem[]> => ({
  all: [],
  done: [],
  making: [],
  problem: [],
  modified: [],
  pending: [],
});

const EMPTY_UNASSIGNED_MAP = (): Record<TaskEmployeeFilterKey, number> => ({
  all: 0,
  done: 0,
  making: 0,
  problem: 0,
  modified: 0,
  pending: 0,
});

interface ParsedTaskRow {
  tabName: string;
  taskId: string;
  batchId: string;
  bucket: TaskStatusBucket;
  employeeIds: string[];
}

interface CachedTabRows {
  fetchedAt: number;
  kind: 'task' | 'result';
  rows: ParsedTaskRow[];
}

interface PersistedRowLedgerEntry {
  localState: 'approved' | 'failed';
  approvedCount: number;
  attempts: number;
  lastTriedAt: number;
  sheetWritebackDone?: boolean;
  localDetail?: string;
  matchedWorkerKey?: string;
  matchedEmail?: string;
}

interface PersistedAuthMonitorStore {
  config: AuthSheetMonitorConfig;
  ledger: Record<string, PersistedRowLedgerEntry>;
  totalApprovedClicks: number;
  totalApprovedRows: number;
  recentLogs: AuthSheetLogEntry[];
  readReportKeys?: string[];
}

export interface AuthSheetChangeEvent {
  state: AuthSheetMonitorState;
  newlyPendingRows: AuthSheetRowItem[];
  newlyApprovedRows: AuthSheetRowItem[];
  newlyFailedRows: AuthSheetRowItem[];
  manuallyHandledRows?: AuthSheetRowItem[];
  newlyArrivedReports?: SupervisorReportItem[];
  readReportKeysUpdated?: string[];
}

type ChangeListener = (ev: AuthSheetChangeEvent) => void;

export const DEFAULT_AUTH_SHEET_CONFIG: AuthSheetMonitorConfig = {
  enabled: false,
  sheetUrl: DEFAULT_ONLINE_SHEET_URL,
  authTabName: '24-授权处理总表',
  taskTabName: '17-短口播任务表',
  reportTabName: '25-总管汇报给负责人',
  selectedTaskTab: '17-短口播任务表',
  selectedBatch: ALL_BATCHES_KEY,
  pollIntervalSec: 30,
  concurrency: 2,
  readyTimeoutSec: 45,
  guardAfterPromptSec: 90,
  preferAlwaysAllow: true,
  backgroundOpen: true,
  autoCloseOpenedWindow: true,
  workerWritebackEnabled: true,
  writebackWebhookUrl: '',
};

const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_AUTO_ATTEMPTS = 2;

export function sanitizeAuthSheetConfig(
  raw?: Partial<AuthSheetMonitorConfig>,
): AuthSheetMonitorConfig {
  const merged = {
    ...DEFAULT_AUTH_SHEET_CONFIG,
    ...(raw || {}),
  };
  const poll = Number(merged.pollIntervalSec);
  const conc = Number(merged.concurrency);
  const ready = Number(merged.readyTimeoutSec);
  const guard = Number(merged.guardAfterPromptSec);
  const taskTabName = String(merged.taskTabName || '17-短口播任务表').trim() || '17-短口播任务表';
  const reportTabName =
    String(merged.reportTabName || '25-总管汇报给负责人').trim() || '25-总管汇报给负责人';
  const selectedTaskTab = String(merged.selectedTaskTab || taskTabName).trim() || taskTabName;
  const selectedBatch = String(merged.selectedBatch || ALL_BATCHES_KEY).trim() || ALL_BATCHES_KEY;

  return {
    enabled: Boolean(merged.enabled),
    sheetUrl: String(merged.sheetUrl || DEFAULT_ONLINE_SHEET_URL).trim() || DEFAULT_ONLINE_SHEET_URL,
    authTabName: String(merged.authTabName || '24-授权处理总表').trim() || '24-授权处理总表',
    taskTabName,
    reportTabName,
    selectedTaskTab,
    selectedBatch,
    pollIntervalSec: Number.isFinite(poll) ? Math.min(600, Math.max(10, Math.round(poll))) : 30,
    concurrency: Number.isFinite(conc) ? Math.min(5, Math.max(1, Math.round(conc))) : 2,
    readyTimeoutSec: Number.isFinite(ready) ? Math.min(180, Math.max(15, Math.round(ready))) : 45,
    guardAfterPromptSec: Number.isFinite(guard) ? Math.min(300, Math.max(20, Math.round(guard))) : 90,
    preferAlwaysAllow: merged.preferAlwaysAllow !== false,
    backgroundOpen: merged.backgroundOpen !== false,
    autoCloseOpenedWindow: merged.autoCloseOpenedWindow !== false,
    workerWritebackEnabled: merged.workerWritebackEnabled !== false,
    writebackWebhookUrl: String(merged.writebackWebhookUrl || '').trim(),
  };
}

function getMonitorStorePath(): string {
  const dir = getMusePoolDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return join(dir, 'auth-sheet-monitor.json');
}

function loadPersistedStore(): PersistedAuthMonitorStore {
  const file = getMonitorStorePath();
  if (!existsSync(file)) {
    return {
      config: { ...DEFAULT_AUTH_SHEET_CONFIG },
      ledger: {},
      totalApprovedClicks: 0,
      totalApprovedRows: 0,
      recentLogs: [],
      readReportKeys: [],
    };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const readReportKeys = Array.isArray(raw?.readReportKeys)
      ? raw.readReportKeys
          .map((item: unknown) => String(item || '').trim())
          .filter(Boolean)
          .slice(-300)
      : [];
    return {
      config: sanitizeAuthSheetConfig(raw?.config),
      ledger: raw?.ledger && typeof raw.ledger === 'object' ? raw.ledger : {},
      totalApprovedClicks: Math.max(0, Number(raw?.totalApprovedClicks) || 0),
      totalApprovedRows: Math.max(0, Number(raw?.totalApprovedRows) || 0),
      recentLogs: Array.isArray(raw?.recentLogs) ? raw.recentLogs.slice(0, 80) : [],
      readReportKeys,
    };
  } catch {
    return {
      config: { ...DEFAULT_AUTH_SHEET_CONFIG },
      ledger: {},
      totalApprovedClicks: 0,
      totalApprovedRows: 0,
      recentLogs: [],
      readReportKeys: [],
    };
  }
}

function savePersistedStore(data: PersistedAuthMonitorStore): void {
  try {
    const file = getMonitorStorePath();
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (err) {
    console.error('[AuthSheetMonitor] save error:', err);
  }
}

export function normalizeEmployeeToken(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/员工\s*0*(\d{1,5})/) || s.match(/^0*(\d{1,4})$/);
  if (!m) return '';
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n <= 0) return '';
  return n < 1000 ? `员工${String(n).padStart(3, '0')}` : `员工${n}`;
}

export function parseAuthSheetRows(
  csvRows: string[][],
  sheetId: string,
): Array<{
  rowKey: string;
  rowNumber: number;
  dateTime: string;
  employeeId: string;
  issue: string;
  sheetStatus: string;
  wakePrompt: string;
  note: string;
}> {
  const out: Array<{
    rowKey: string;
    rowNumber: number;
    dateTime: string;
    employeeId: string;
    issue: string;
    sheetStatus: string;
    wakePrompt: string;
    note: string;
  }> = [];

  for (let i = 0; i < csvRows.length; i++) {
    const r = csvRows[i] || [];
    const colA = String(r[0] || '').trim();
    const colB = String(r[1] || '').trim();
    const colC = String(r[2] || '').trim();
    const colD = String(r[3] || '').trim();
    const colE = String(r[4] || '').trim();
    const colF = String(r[5] || '').trim();

    if (i === 0 && (/日期|时间/.test(colA) || /员工/.test(colB) || /需要授权/.test(colD))) {
      continue;
    }
    if (!colB && !colC && !colD) continue;
    if (/^【?\s*(?:范例|示例|样例)/.test(colA) || /^【?\s*(?:范例|示例|样例)/.test(colB)) {
      continue;
    }

    const emp = normalizeEmployeeToken(colB) || colB;
    const rowNumber = i + 1;
    const keySeed = `${colA}::${emp}::${colC.replace(/\s+/g, ' ').slice(0, 60)}`;
    const rowKey = `${sheetId || 'sheet'}:r${rowNumber}:${keySeed}`;

    out.push({
      rowKey,
      rowNumber,
      dateTime: colA,
      employeeId: emp,
      issue: colC,
      sheetStatus: colD,
      wakePrompt: colE,
      note: colF,
    });
  }
  return out;
}

export function classifyProgressTab(title: string): 'task' | 'result' | null {
  const clean = String(title || '').trim();
  if (!clean) return null;
  if (
    /^(?:00|01|02|03|04|05|06|07|08|10|13|16|22|24|25)[-_]|^工作表\d+$/i.test(clean) ||
    /总管汇报/.test(clean)
  ) {
    return null;
  }
  if (/结果/.test(clean)) return 'result';
  if (/(?:任务|成品.*总表)/.test(clean)) return 'task';
  return null;
}

export function parseSupervisorReportRows(
  csvRows: string[][],
): Array<Omit<SupervisorReportItem, 'read'>> {
  const out: Array<Omit<SupervisorReportItem, 'read'>> = [];
  for (let i = 0; i < csvRows.length; i++) {
    const r = csvRows[i] || [];
    const colA = String(r[0] || '').trim();
    const colB = String(r[1] || '').trim();
    const colC = String(r[2] || '').trim();
    const colD = String(r[3] || '').trim();
    const colE = String(r[4] || '').trim();
    const colF = String(r[5] || '').trim();
    const colG = String(r[6] || '').trim();

    if (!colA && !colB && !colC && !colD) continue;
    if (
      i === 0 &&
      (/汇报编号|编号/.test(colA) || /汇报时间|时间/.test(colB) || /汇报标题|标题/.test(colC))
    ) {
      continue;
    }

    const rowIndex = i + 1;
    const reportId = colA || `R-${rowIndex}`;
    const reportKey = colA
      ? `${colA}:${colB || rowIndex}`
      : `row${rowIndex}:${colB}:${colC.slice(0, 20)}`;

    out.push({
      reportKey,
      rowIndex,
      reportId,
      reportedAt: colB,
      title: colC || (colD ? colD.split(/\r?\n/)[0].slice(0, 48) : reportId),
      fullContent: colD || colC || '',
      progressSummary: colE,
      actionItems: colF,
      ownerReply: colG,
    });
  }
  return out;
}

export function extractBatchName(rawId: string): string {
  const clean = String(rawId || '').trim();
  if (!clean) return '';
  const parts = clean.split('-');
  if (parts.length >= 3 && /^(?:V?\d{1,5})$/i.test(parts[parts.length - 1].trim())) {
    return parts.slice(0, -1).join('-');
  }
  return clean;
}

function parseEmpTokens(rawText: string): string[] {
  const clean = String(rawText || '').trim();
  if (!clean) return [];
  const out = new Set<string>();

  if (/^0*\d{1,4}$/.test(clean)) {
    const single = normalizeEmployeeToken(clean);
    if (single) out.add(single);
    return [...out];
  }

  const rangeRe = /员工\s*0*(\d{1,3})\s*[–~—\-－至到]\s*(?:员工)?\s*0*(\d{1,3})/g;
  let rm: RegExpExecArray | null;
  while ((rm = rangeRe.exec(clean)) !== null) {
    const start = Number(rm[1]);
    const end = Number(rm[2]);
    if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 50) {
      for (let n = start; n <= end; n++) {
        const norm = normalizeEmployeeToken(`员工${n}`);
        if (norm) out.add(norm);
      }
    }
  }

  const singleRe = /员工\s*0*(\d{1,5})/g;
  let sm: RegExpExecArray | null;
  while ((sm = singleRe.exec(clean)) !== null) {
    const norm = normalizeEmployeeToken(`员工${sm[1]}`);
    if (norm) out.add(norm);
  }

  return [...out];
}

function extractEmployeeIdsFromCells(
  makerTexts: string[],
  assignTexts: string[],
  rawId: string,
): string[] {
  const fromMaker = new Set<string>();
  for (const t of makerTexts) {
    for (const id of parseEmpTokens(t)) fromMaker.add(id);
  }
  if (fromMaker.size > 0) return [...fromMaker];

  const fromAssign = new Set<string>();
  for (const t of assignTexts) {
    for (const id of parseEmpTokens(t)) fromAssign.add(id);
  }
  if (fromAssign.size > 0) return [...fromAssign];

  return parseEmpTokens(rawId);
}

function compareEmployeeIds(a: string, b: string): number {
  const na = Number((a.match(/(\d+)/) || [])[1] || 0);
  const nb = Number((b.match(/(\d+)/) || [])[1] || 0);
  if (na !== nb) return na - nb;
  return a.localeCompare(b, 'zh-CN');
}

function compareBatchOptions(a: TaskBatchOptionItem, b: TaskBatchOptionItem): number {
  const da = Number((a.batchId.match(/(\d{8})/) || [])[1] || 0);
  const db = Number((b.batchId.match(/(\d{8})/) || [])[1] || 0);
  if (da !== db) return db - da;
  const ba = Number((a.batchId.match(/批次\s*0*(\d+)/) || [])[1] || 0);
  const bb = Number((b.batchId.match(/批次\s*0*(\d+)/) || [])[1] || 0);
  if (ba !== bb) return bb - ba;
  return a.batchId.localeCompare(b.batchId, 'zh-CN');
}

export function parseUniversalTaskRows(
  csvRows: string[][],
  kind: 'task' | 'result',
  tabName = '',
): ParsedTaskRow[] {
  if (!Array.isArray(csvRows) || csvRows.length === 0) return [];

  let headerIdx = 0;
  const row0NonEmpty = (csvRows[0] || []).filter((c) => String(c || '').trim().length > 0).length;
  if (row0NonEmpty < 3 && csvRows.length > 1) {
    headerIdx = 1;
  }
  const header = (csvRows[headerIdx] || []).map((c) => String(c || '').trim());

  let idCol = header.findIndex((h) => /^(?:任务编号|批次编号|批次号)$/.test(h));
  if (idCol < 0) idCol = kind === 'result' && header.length > 1 && /日期/.test(header[0]) ? 1 : 0;

  const subIdCol = header.findIndex((h) => /^(?:视频编号)$/.test(h));
  const statusCol = header.findIndex((h) => /^(?:状态|进度|生成状态)$/.test(h));
  let linkCol = header.findIndex((h) => /^(?:成品链接|成品云端链接|片段链接)$/.test(h));
  if (linkCol < 0) {
    linkCol = header.findIndex((h) => /^(?:成品批次链接|成品总链接)$/.test(h));
  }

  const makerCols: number[] = [];
  const assignCols: number[] = [];
  header.forEach((h, idx) => {
    if (/^(?:制作人|负责员工)$/.test(h)) makerCols.push(idx);
    else if (/^(?:分配员工|员工号|员工编号)$/.test(h)) assignCols.push(idx);
  });

  // Fallback for older 17-style sheets without recognized header names
  if (makerCols.length === 0 && assignCols.length === 0 && statusCol === -1 && kind === 'task') {
    if (header.length > 14) assignCols.push(14);
    if (header.length > 15) makerCols.push(15);
  }

  const out: ParsedTaskRow[] = [];
  for (let i = headerIdx + 1; i < csvRows.length; i++) {
    const r = csvRows[i] || [];
    const rawId = String(r[idCol] || '').trim();
    if (!rawId) continue;
    const rawStatus = statusCol >= 0 ? String(r[statusCol] || '').trim() : '';
    if (/范例|示例|样例/.test(rawId) || /范例|示例|样例/.test(rawStatus)) continue;
    if (/^(?:任务编号|批次编号|批次号)$/.test(rawId)) continue;

    const subId = subIdCol >= 0 ? String(r[subIdCol] || '').trim() : '';
    const taskId = subId && !rawId.endsWith(subId) ? `${rawId}-${subId}` : rawId;
    const batchId = extractBatchName(rawId) || rawId;
    const rawLink = linkCol >= 0 ? String(r[linkCol] || '').trim() : '';
    const hasHttpLink = /^https?:\/\//i.test(rawLink);

    let bucket: TaskStatusBucket;
    if (statusCol >= 0) {
      if (/^(?:已完成|合格|返工完成)/.test(rawStatus)) {
        bucket = 'done';
      } else if (/^已修改/.test(rawStatus)) {
        bucket = 'modified';
      } else if (/^(?:有问题|有問題|异常|失败|挂起|作废|撞单|驳回|不合格)/.test(rawStatus)) {
        bucket = 'problem';
      } else if (/^(?:制作中|製作中|进行中|生成中|已分配)/.test(rawStatus)) {
        bucket = 'making';
      } else if (/^(?:待制作|待製作|待处理|预留)$/.test(rawStatus)) {
        bucket = 'pending';
      } else if (!rawStatus) {
        bucket = hasHttpLink ? 'done' : 'pending';
      } else {
        bucket = 'making';
      }
    } else {
      bucket = hasHttpLink ? 'done' : 'pending';
    }

    const makerTexts = makerCols.map((c) => String(r[c] || '').trim()).filter(Boolean);
    const assignTexts = assignCols.map((c) => String(r[c] || '').trim()).filter(Boolean);
    const employeeIds = extractEmployeeIdsFromCells(makerTexts, assignTexts, rawId);

    out.push({
      tabName,
      taskId,
      batchId,
      bucket,
      employeeIds,
    });
  }

  return out;
}

function buildSummaryFromParsedRows(params: {
  rowsForTab: ParsedTaskRow[];
  selectedTab: string;
  selectedBatch: string;
  availableTabs: TaskTabOptionItem[];
  fetchedAt?: number;
}): TaskSheet17Summary {
  const { rowsForTab, selectedTab, availableTabs, fetchedAt = Date.now() } = params;

  // Build available batches from all rows of the selected tab(s)
  const batchAcc = new Map<
    string,
    {
      totalValid: number;
      doneCount: number;
      makingCount: number;
      problemCount: number;
      modifiedCount: number;
      pendingMakeCount: number;
    }
  >();

  for (const row of rowsForTab) {
    const b = row.batchId || '未分批';
    let item = batchAcc.get(b);
    if (!item) {
      item = {
        totalValid: 0,
        doneCount: 0,
        makingCount: 0,
        problemCount: 0,
        modifiedCount: 0,
        pendingMakeCount: 0,
      };
      batchAcc.set(b, item);
    }
    item.totalValid += 1;
    if (row.bucket === 'done') item.doneCount += 1;
    else if (row.bucket === 'making') item.makingCount += 1;
    else if (row.bucket === 'problem') item.problemCount += 1;
    else if (row.bucket === 'modified') item.modifiedCount += 1;
    else if (row.bucket === 'pending') item.pendingMakeCount += 1;
  }

  const availableBatches: TaskBatchOptionItem[] = Array.from(batchAcc.entries())
    .map(([batchId, st]) => ({ batchId, ...st }))
    .sort(compareBatchOptions);

  const requestedBatch = String(params.selectedBatch || ALL_BATCHES_KEY).trim() || ALL_BATCHES_KEY;
  const selectedBatch =
    requestedBatch !== ALL_BATCHES_KEY && batchAcc.has(requestedBatch)
      ? requestedBatch
      : ALL_BATCHES_KEY;

  const filteredRows =
    selectedBatch === ALL_BATCHES_KEY
      ? rowsForTab
      : rowsForTab.filter((r) => (r.batchId || '未分批') === selectedBatch);

  let totalValid = 0;
  let doneCount = 0;
  let makingCount = 0;
  let problemCount = 0;
  let modifiedCount = 0;
  let pendingMakeCount = 0;
  const otherCount = 0;

  const empMaps: Record<TaskEmployeeFilterKey, Map<string, { count: number; samples: string[] }>> = {
    all: new Map(),
    done: new Map(),
    making: new Map(),
    problem: new Map(),
    modified: new Map(),
    pending: new Map(),
  };
  const unassignedCountByStatus = EMPTY_UNASSIGNED_MAP();

  const recordEmp = (bucketKey: TaskEmployeeFilterKey, empId: string, taskId: string) => {
    const m = empMaps[bucketKey];
    let entry = m.get(empId);
    if (!entry) {
      entry = { count: 0, samples: [] };
      m.set(empId, entry);
    }
    entry.count += 1;
    if (taskId && entry.samples.length < 5 && !entry.samples.includes(taskId)) {
      entry.samples.push(taskId);
    }
  };

  for (const row of filteredRows) {
    totalValid += 1;
    if (row.bucket === 'done') doneCount += 1;
    else if (row.bucket === 'making') makingCount += 1;
    else if (row.bucket === 'problem') problemCount += 1;
    else if (row.bucket === 'modified') modifiedCount += 1;
    else if (row.bucket === 'pending') pendingMakeCount += 1;

    if (row.employeeIds.length === 0) {
      unassignedCountByStatus.all += 1;
      unassignedCountByStatus[row.bucket] += 1;
    } else {
      for (const empId of row.employeeIds) {
        recordEmp('all', empId, row.taskId);
        recordEmp(row.bucket, empId, row.taskId);
      }
    }
  }

  const employeesByStatus = EMPTY_EMP_MAP();
  (['all', 'done', 'making', 'problem', 'modified', 'pending'] as TaskEmployeeFilterKey[]).forEach(
    (k) => {
      employeesByStatus[k] = Array.from(empMaps[k].entries())
        .map(([employeeId, val]) => ({
          employeeId,
          count: val.count,
          sampleTaskIds: val.samples,
        }))
        .sort((a, b) => compareEmployeeIds(a.employeeId, b.employeeId));
    },
  );

  return {
    fetchedAt,
    totalValid,
    doneCount,
    makingCount,
    problemCount,
    modifiedCount,
    pendingMakeCount,
    otherCount,
    selectedTab,
    selectedBatch,
    availableTabs,
    availableBatches,
    employeesByStatus,
    unassignedCountByStatus,
  };
}

export function summarizeTask17Rows(
  csvRows: string[][],
  fetchedAt = Date.now(),
  tabName = '17-短口播任务表',
): TaskSheet17Summary {
  const rows = parseUniversalTaskRows(csvRows, 'task', tabName);
  return buildSummaryFromParsedRows({
    rowsForTab: rows,
    selectedTab: tabName,
    selectedBatch: ALL_BATCHES_KEY,
    availableTabs: [{ key: tabName, label: tabName, kind: 'task', totalValid: rows.length }],
    fetchedAt,
  });
}

class AuthSheetMonitorService {
  private store: PersistedAuthMonitorStore = loadPersistedStore();
  private pollTimer: NodeJS.Timeout | null = null;
  private scanningNow = false;
  private lastPollAt?: number;
  private lastPollError?: string;
  private lastTask17Summary: TaskSheet17Summary | null = null;
  private lastTask17FetchAt = 0;
  private discoveredTabs: Array<{ title: string; kind: 'task' | 'result' }> = [];
  private tabRowsCache = new Map<string, CachedTabRows>();

  private rawRows: ReturnType<typeof parseAuthSheetRows> = [];
  private rawReports: ReturnType<typeof parseSupervisorReportRows> = [];
  private inFlightByRowKey = new Map<
    string,
    {
      localState: AuthSheetRowLocalState;
      localDetail: string;
      approvedCount: number;
      matchedWorkerKey?: string;
      matchedEmail?: string;
      cancelled?: boolean;
    }
  >();

  private seenPendingKeys = new Set<string>();
  private initializedPendingBaseline = false;
  private seenReportKeys = new Set<string>();
  private initializedReportBaseline = false;
  private petWatching = false;
  private listeners = new Set<ChangeListener>();

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(extra?: {
    newlyPendingRows?: AuthSheetRowItem[];
    newlyApprovedRows?: AuthSheetRowItem[];
    newlyFailedRows?: AuthSheetRowItem[];
    manuallyHandledRows?: AuthSheetRowItem[];
    newlyArrivedReports?: SupervisorReportItem[];
    readReportKeysUpdated?: string[];
  }): AuthSheetMonitorState {
    const state = this.getState();
    try {
      IPC.send('authSheetStateChange', state);
    } catch {}
    const ev: AuthSheetChangeEvent = {
      state,
      newlyPendingRows: extra?.newlyPendingRows || [],
      newlyApprovedRows: extra?.newlyApprovedRows || [],
      newlyFailedRows: extra?.newlyFailedRows || [],
      manuallyHandledRows: extra?.manuallyHandledRows || [],
      newlyArrivedReports: extra?.newlyArrivedReports || [],
      readReportKeysUpdated: extra?.readReportKeysUpdated || [],
    };
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {}
    }
    return state;
  }

  private pushLog(entry: Omit<AuthSheetLogEntry, 'id' | 'at'>) {
    const item: AuthSheetLogEntry = {
      ...entry,
      id: `asl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
    };
    this.store.recentLogs = [item, ...(this.store.recentLogs || [])].slice(0, 80);
    savePersistedStore(this.store);
  }

  private buildRowViews(): AuthSheetRowItem[] {
    return this.rawRows.map((raw) => {
      const active = this.inFlightByRowKey.get(raw.rowKey);
      const ledger = this.store.ledger[raw.rowKey];
      const sheetApproved = /^已授权$/.test(raw.sheetStatus);

      let localState: AuthSheetRowLocalState = 'idle';
      let localDetail = '';
      let approvedCount = ledger?.approvedCount || 0;
      const attempts = ledger?.attempts || 0;
      const lastTriedAt = ledger?.lastTriedAt;
      let sheetWritebackDone = Boolean(sheetApproved || ledger?.sheetWritebackDone);
      let matchedWorkerKey = ledger?.matchedWorkerKey;
      let matchedEmail = ledger?.matchedEmail;

      if (active) {
        localState = active.localState;
        localDetail = active.localDetail;
        approvedCount = Math.max(approvedCount, active.approvedCount);
        if (active.matchedWorkerKey) matchedWorkerKey = active.matchedWorkerKey;
        if (active.matchedEmail) matchedEmail = active.matchedEmail;
      } else if (sheetApproved) {
        localState = 'approved';
        localDetail = '表内已更新为「已授权」';
        sheetWritebackDone = true;
      } else if (ledger) {
        localState = ledger.localState;
        localDetail = ledger.localDetail || '';
      }

      return {
        ...raw,
        localState,
        localDetail,
        approvedCount,
        attempts,
        lastTriedAt,
        sheetWritebackDone,
        matchedWorkerKey,
        matchedEmail,
      };
    });
  }

  private buildReportViews(): SupervisorReportItem[] {
    const readSet = new Set(this.store.readReportKeys || []);
    return [...this.rawReports].reverse().map((r) => ({
      ...r,
      read: readSet.has(r.reportKey),
    }));
  }

  getState(): AuthSheetMonitorState {
    const rows = this.buildRowViews();
    const pendingCount = rows.filter(
      (r) => r.sheetStatus === '待授权' && r.localState !== 'approved',
    ).length;
    const activeCount = this.inFlightByRowKey.size;
    const reports = this.buildReportViews();
    const unreadReportCount = reports.filter((r) => !r.read).length;

    return {
      config: { ...this.store.config },
      polling: Boolean(this.pollTimer),
      scanningNow: this.scanningNow,
      lastPollAt: this.lastPollAt,
      lastPollError: this.lastPollError,
      pendingCount,
      activeCount,
      totalApprovedClicks: this.store.totalApprovedClicks || 0,
      totalApprovedRows: this.store.totalApprovedRows || 0,
      rows: [...rows].reverse(), // 新提交的授权申请优先显示在最前面
      task17: this.lastTask17Summary,
      reports,
      unreadReportCount,
      recentLogs: [...(this.store.recentLogs || [])],
    };
  }

  startIfNeeded(): void {
    const shouldPoll = Boolean(this.store.config.enabled || this.petWatching);
    if (!shouldPoll) {
      this.stopTimer();
      return;
    }
    this.restartTimer();
  }

  setPetWatching(watching: boolean): void {
    const next = Boolean(watching);
    if (this.petWatching === next) return;
    this.petWatching = next;
    this.startIfNeeded();
    if (next && !this.scanningNow) {
      void this.scanNow({ executePending: this.store.config.enabled }).catch(() => {});
    }
  }

  private stopTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private restartTimer(): void {
    this.stopTimer();
    const intervalMs = Math.max(10, this.store.config.pollIntervalSec || 30) * 1000;
    this.pollTimer = setInterval(() => {
      void this.scanNow({ executePending: this.store.config.enabled }).catch(() => {});
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  async updateConfig(patch: Partial<AuthSheetMonitorConfig>): Promise<AuthSheetMonitorState> {
    const prevEnabled = this.store.config.enabled;
    const prevInterval = this.store.config.pollIntervalSec;
    const prevTaskTabName = this.store.config.taskTabName;
    const nextPatch: Partial<AuthSheetMonitorConfig> = { ...(patch || {}) };
    if (
      typeof nextPatch.taskTabName === 'string' &&
      nextPatch.taskTabName.trim() &&
      nextPatch.taskTabName.trim() !== prevTaskTabName &&
      nextPatch.selectedTaskTab === undefined
    ) {
      nextPatch.selectedTaskTab = nextPatch.taskTabName.trim();
      nextPatch.selectedBatch = ALL_BATCHES_KEY;
    }

    this.store.config = sanitizeAuthSheetConfig({
      ...this.store.config,
      ...nextPatch,
    });
    savePersistedStore(this.store);

    if (this.store.config.enabled && !prevEnabled) {
      this.pushLog({
        kind: 'info',
        detail: `✅ 已开启「${this.store.config.authTabName}」后台监控（每 ${this.store.config.pollIntervalSec}s 扫描，最大并发 ${this.store.config.concurrency} 窗）`,
      });
    } else if (!this.store.config.enabled && prevEnabled) {
      this.pushLog({
        kind: 'info',
        detail: '⏸️ 已暂停「24-授权处理总表」自动开窗点允许（桌面宠物仍保留只读进度监控）',
      });
    }

    if (this.store.config.enabled || this.petWatching) {
      if (!this.pollTimer || prevInterval !== this.store.config.pollIntervalSec) {
        this.restartTimer();
      }
      if (this.store.config.enabled && !prevEnabled) {
        void this.scanNow({ executePending: true }).catch(() => {});
      }
    } else {
      this.stopTimer();
    }

    if (prevTaskTabName !== this.store.config.taskTabName) {
      await this.refreshProgressTabs(true).catch(() => {});
    }

    return this.emitState();
  }

  async clearLogs(): Promise<AuthSheetMonitorState> {
    this.store.recentLogs = [];
    savePersistedStore(this.store);
    return this.emitState();
  }

  private async ensureDiscoveredProgressTabs(forceRefresh = false): Promise<void> {
    const cfg = this.store.config;
    const disc = await musePoolManager
      .discoverPublicSheetTabs(cfg.sheetUrl, 6500, forceRefresh)
      .catch(() => null);
    if (!disc || disc.tabs.length === 0) return;

    const list: Array<{ title: string; kind: 'task' | 'result' }> = [];
    const seen = new Set<string>();
    for (const t of disc.tabs) {
      const kind = classifyProgressTab(t.title);
      if (kind && !seen.has(t.title)) {
        seen.add(t.title);
        list.push({ title: t.title, kind });
      }
    }
    if (cfg.taskTabName && !seen.has(cfg.taskTabName)) {
      seen.add(cfg.taskTabName);
      list.push({
        title: cfg.taskTabName,
        kind: classifyProgressTab(cfg.taskTabName) || 'task',
      });
    }
    this.discoveredTabs = list;
  }

  private async fetchAndCacheProgressTab(
    tabTitle: string,
    kind: 'task' | 'result',
    timeoutMs = 10000,
  ): Promise<void> {
    const cfg = this.store.config;
    const res = await musePoolManager
      .fetchPublicSheetTabCsv(cfg.sheetUrl, tabTitle, timeoutMs)
      .catch(() => null);
    if (!res?.ok) return;
    const rows = parseUniversalTaskRows(res.rows, kind, tabTitle);
    this.tabRowsCache.set(tabTitle, {
      fetchedAt: Date.now(),
      kind,
      rows,
    });
  }

  private async refreshProgressTabs(forceActive = false): Promise<void> {
    await this.ensureDiscoveredProgressTabs(forceActive);
    const cfg = this.store.config;
    const selectedTab = cfg.selectedTaskTab || cfg.taskTabName || '17-短口播任务表';
    const knownByTitle = new Map(this.discoveredTabs.map((t) => [t.title, t.kind]));
    const now = Date.now();

    const targets: Array<{ title: string; kind: 'task' | 'result' }> = [];
    const addTarget = (title: string, kind: 'task' | 'result', maxAgeMs: number) => {
      const cached = this.tabRowsCache.get(title);
      if (!cached || now - cached.fetchedAt >= maxAgeMs || (forceActive && title === selectedTab)) {
        if (!targets.some((x) => x.title === title)) {
          targets.push({ title, kind });
        }
      }
    };

    if (selectedTab === ALL_TASK_TABS_KEY) {
      for (const t of this.discoveredTabs) {
        if (t.kind === 'task') {
          addTarget(t.title, t.kind, forceActive ? 0 : 25_000);
        }
      }
    } else if (selectedTab === ALL_PROGRESS_TABS_KEY) {
      for (const t of this.discoveredTabs) {
        addTarget(t.title, t.kind, forceActive ? 0 : 45_000);
      }
    } else {
      const activeKind = knownByTitle.get(selectedTab) || classifyProgressTab(selectedTab) || 'task';
      addTarget(selectedTab, activeKind, forceActive ? 0 : 25_000);
      // 顺带错峰预刷所有成片主任务表（90s TTL），让下拉切换零等待且带各表总计数字
      for (const t of this.discoveredTabs) {
        if (t.kind === 'task' && t.title !== selectedTab) {
          addTarget(t.title, t.kind, 90_000);
        }
      }
    }

    if (targets.length > 0) {
      const concurrency = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < targets.length) {
          const item = targets[cursor++];
          await this.fetchAndCacheProgressTab(item.title, item.kind, 11000).catch(() => {});
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, targets.length) }, () => runWorker()),
      );
    }

    this.lastTask17FetchAt = Date.now();
    this.lastTask17Summary = this.computeTaskProgressSummary();
  }

  private computeTaskProgressSummary(): TaskSheet17Summary {
    const cfg = this.store.config;
    const selectedTab = cfg.selectedTaskTab || cfg.taskTabName || '17-短口播任务表';
    const selectedBatch = cfg.selectedBatch || ALL_BATCHES_KEY;

    const allTasksRows: ParsedTaskRow[] = [];
    const allTabsRows: ParsedTaskRow[] = [];

    for (const t of this.discoveredTabs) {
      const cached = this.tabRowsCache.get(t.title);
      if (!cached) continue;
      if (t.kind === 'task') allTasksRows.push(...cached.rows);
      allTabsRows.push(...cached.rows);
    }

    const summarizeCounts = (rows: ParsedTaskRow[]) => {
      let done = 0;
      let prob = 0;
      for (const r of rows) {
        if (r.bucket === 'done') done += 1;
        else if (r.bucket === 'problem') prob += 1;
      }
      return { totalValid: rows.length, doneCount: done, problemCount: prob };
    };

    const availableTabs: TaskTabOptionItem[] = [
      {
        key: ALL_TASK_TABS_KEY,
        label: '📑 全部成片主任务汇总',
        kind: 'summary',
        ...summarizeCounts(allTasksRows),
      },
      {
        key: ALL_PROGRESS_TABS_KEY,
        label: '📚 全部任务+片段结果汇总',
        kind: 'summary',
        ...summarizeCounts(allTabsRows),
      },
    ];

    for (const t of this.discoveredTabs) {
      const cached = this.tabRowsCache.get(t.title);
      availableTabs.push({
        key: t.title,
        label: t.title,
        kind: t.kind,
        ...(cached ? summarizeCounts(cached.rows) : {}),
      });
    }

    if (
      selectedTab !== ALL_TASK_TABS_KEY &&
      selectedTab !== ALL_PROGRESS_TABS_KEY &&
      !this.discoveredTabs.some((t) => t.title === selectedTab)
    ) {
      const cached = this.tabRowsCache.get(selectedTab);
      availableTabs.push({
        key: selectedTab,
        label: selectedTab,
        kind: classifyProgressTab(selectedTab) || 'task',
        ...(cached ? summarizeCounts(cached.rows) : {}),
      });
    }

    let rowsForTab: ParsedTaskRow[];
    if (selectedTab === ALL_TASK_TABS_KEY) {
      rowsForTab = allTasksRows;
    } else if (selectedTab === ALL_PROGRESS_TABS_KEY) {
      rowsForTab = allTabsRows;
    } else {
      rowsForTab = this.tabRowsCache.get(selectedTab)?.rows || [];
    }

    const summary = buildSummaryFromParsedRows({
      rowsForTab,
      selectedTab,
      selectedBatch,
      availableTabs,
      fetchedAt: Date.now(),
    });

    if (summary.selectedBatch !== cfg.selectedBatch) {
      this.store.config.selectedBatch = summary.selectedBatch;
      savePersistedStore(this.store);
    }

    return summary;
  }

  async selectTaskFilter(payload: { tab?: string; batch?: string }): Promise<AuthSheetMonitorState> {
    const prevTab = this.store.config.selectedTaskTab || this.store.config.taskTabName;
    const nextTab =
      typeof payload?.tab === 'string' && payload.tab.trim() ? payload.tab.trim() : prevTab;
    const tabChanged = nextTab !== prevTab;

    const nextBatch =
      typeof payload?.batch === 'string' && payload.batch.trim()
        ? payload.batch.trim()
        : tabChanged
          ? ALL_BATCHES_KEY
          : this.store.config.selectedBatch || ALL_BATCHES_KEY;

    const patch: Partial<AuthSheetMonitorConfig> = {
      selectedTaskTab: nextTab,
      selectedBatch: nextBatch,
    };
    if (nextTab !== ALL_TASK_TABS_KEY && nextTab !== ALL_PROGRESS_TABS_KEY) {
      patch.taskTabName = nextTab;
    }

    this.store.config = sanitizeAuthSheetConfig({
      ...this.store.config,
      ...patch,
    });
    savePersistedStore(this.store);

    await this.ensureDiscoveredProgressTabs(false).catch(() => {});
    const knownByTitle = new Map(this.discoveredTabs.map((t) => [t.title, t.kind]));
    const now = Date.now();
    const needFetch: Array<{ title: string; kind: 'task' | 'result' }> = [];

    if (nextTab === ALL_TASK_TABS_KEY) {
      for (const t of this.discoveredTabs) {
        if (t.kind === 'task') {
          const cached = this.tabRowsCache.get(t.title);
          if (!cached || now - cached.fetchedAt > 60_000) needFetch.push(t);
        }
      }
    } else if (nextTab === ALL_PROGRESS_TABS_KEY) {
      for (const t of this.discoveredTabs) {
        const cached = this.tabRowsCache.get(t.title);
        if (!cached || now - cached.fetchedAt > 60_000) needFetch.push(t);
      }
    } else {
      const cached = this.tabRowsCache.get(nextTab);
      if (!cached || now - cached.fetchedAt > 60_000) {
        needFetch.push({
          title: nextTab,
          kind: knownByTitle.get(nextTab) || classifyProgressTab(nextTab) || 'task',
        });
      }
    }

    if (needFetch.length > 0) {
      const concurrency = 4;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < needFetch.length) {
          const item = needFetch[cursor++];
          await this.fetchAndCacheProgressTab(item.title, item.kind, 11000).catch(() => {});
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(concurrency, needFetch.length) }, () => runWorker()),
      );
    }

    this.lastTask17Summary = this.computeTaskProgressSummary();
    return this.emitState();
  }

  async scanNow(opts?: { executePending?: boolean }): Promise<AuthSheetMonitorState> {
    if (this.scanningNow) {
      return this.getState();
    }
    this.scanningNow = true;
    this.emitState();

    const newlyPendingRows: AuthSheetRowItem[] = [];
    const newlyArrivedReports: SupervisorReportItem[] = [];
    try {
      const cfg = this.store.config;
      const authRes = await musePoolManager.fetchPublicSheetTabCsv(
        cfg.sheetUrl,
        cfg.authTabName,
        9000,
      );
      this.lastPollAt = Date.now();

      if (!authRes.ok) {
        this.lastPollError = authRes.error || '读取 24-授权处理总表 失败';
      } else {
        this.lastPollError = undefined;
        this.rawRows = parseAuthSheetRows(authRes.rows, authRes.sheetId);

        // 若表格已由人工或员工改为「已授权」，同步刷新本地台账状态
        let ledgerDirty = false;
        for (const r of this.rawRows) {
          const prev = this.store.ledger[r.rowKey];
          if (/^已授权$/.test(r.sheetStatus) && prev && !prev.sheetWritebackDone) {
            prev.sheetWritebackDone = true;
            prev.localState = 'approved';
            prev.localDetail = '表内已更新为「已授权」';
            ledgerDirty = true;
          }
        }
        if (ledgerDirty) {
          savePersistedStore(this.store);
        }

        const currentViews = this.buildRowViews();
        const currentPending = currentViews.filter(
          (r) => r.sheetStatus === '待授权' && r.localState !== 'approved',
        );

        if (!this.initializedPendingBaseline) {
          this.initializedPendingBaseline = true;
          for (const item of currentPending) {
            this.seenPendingKeys.add(item.rowKey);
            newlyPendingRows.push(item);
          }
        } else {
          for (const item of currentPending) {
            if (!this.seenPendingKeys.has(item.rowKey)) {
              this.seenPendingKeys.add(item.rowKey);
              newlyPendingRows.push(item);
            }
          }
        }
      }

      // 同步「25-总管汇报给负责人」分页（新增未读汇报自动弹窗提醒）
      const reportTab = cfg.reportTabName || '25-总管汇报给负责人';
      const reportRes = await musePoolManager
        .fetchPublicSheetTabCsv(cfg.sheetUrl, reportTab, 9000)
        .catch(() => null);
      if (reportRes?.ok) {
        this.rawReports = parseSupervisorReportRows(reportRes.rows);
        const viewsDesc = this.buildReportViews();
        const viewsAsc = [...viewsDesc].reverse();
        if (!this.initializedReportBaseline) {
          this.initializedReportBaseline = true;
          for (const item of viewsAsc) {
            this.seenReportKeys.add(item.reportKey);
          }
          const unreadAsc = viewsAsc.filter((r) => !r.read);
          if (unreadAsc.length > 0) {
            newlyArrivedReports.push(unreadAsc[unreadAsc.length - 1]);
          }
        } else {
          for (const item of viewsAsc) {
            if (!this.seenReportKeys.has(item.reportKey)) {
              this.seenReportKeys.add(item.reportKey);
              if (!item.read) {
                newlyArrivedReports.push(item);
              }
            }
          }
        }
      }

      // 同步任务与成品分页进度（支持多分页与按批次筛选）
      const shouldFetchProgress =
        !this.lastTask17Summary ||
        Date.now() - this.lastTask17FetchAt >= 25_000 ||
        Boolean(opts?.executePending === false);
      if (shouldFetchProgress) {
        await this.refreshProgressTabs(opts?.executePending === false).catch(() => {});
      }

      const executePending =
        opts?.executePending !== undefined ? opts.executePending : cfg.enabled;
      if (executePending) {
        this.dispatchEligiblePendingRows();
      }
    } catch (err: any) {
      this.lastPollError = String(err?.message || err || '扫描异常');
    } finally {
      this.scanningNow = false;
    }

    return this.emitState({ newlyPendingRows, newlyArrivedReports });
  }

  private dispatchEligiblePendingRows(): void {
    const cfg = this.store.config;
    const views = this.buildRowViews();
    const freeSlots = Math.max(0, cfg.concurrency - this.inFlightByRowKey.size);
    if (freeSlots <= 0) return;

    const now = Date.now();
    const candidates = views.filter((row) => {
      if (row.sheetStatus !== '待授权') return false;
      if (this.inFlightByRowKey.has(row.rowKey)) return false;
      const ledger = this.store.ledger[row.rowKey];
      if (ledger?.localState === 'approved') return false;
      if (!ledger) return true;
      if (ledger.attempts >= MAX_AUTO_ATTEMPTS) return false;
      return now - (ledger.lastTriedAt || 0) >= RETRY_COOLDOWN_MS;
    });

    for (const row of candidates.slice(0, freeSlots)) {
      void this.runRowAuthorization(row, false);
    }
  }

  async triggerRow(
    rowKey: string,
    force = true,
  ): Promise<{ ok: boolean; message: string; state: AuthSheetMonitorState }> {
    let views = this.buildRowViews();
    let row = views.find((r) => r.rowKey === rowKey);
    if (!row) {
      await this.scanNow({ executePending: false }).catch(() => {});
      views = this.buildRowViews();
      row = views.find((r) => r.rowKey === rowKey);
      if (!row) {
        const rowMatch = rowKey.match(/:r(\d+):/);
        if (rowMatch) {
          const targetNum = Number(rowMatch[1]);
          row = views.find((r) => r.rowNumber === targetNum && r.sheetStatus === '待授权');
        }
      }
    }
    if (!row) {
      return {
        ok: false,
        message: '未在最新表格缓存中找到该授权行，请先刷新扫描',
        state: this.getState(),
      };
    }
    if (this.inFlightByRowKey.has(row.rowKey)) {
      return {
        ok: false,
        message: `${row.employeeId} 正在处理授权中，请稍候…`,
        state: this.getState(),
      };
    }
    if (!force && this.store.ledger[row.rowKey]?.localState === 'approved') {
      return {
        ok: false,
        message: `${row.employeeId} 该行已点过允许`,
        state: this.getState(),
      };
    }

    void this.runRowAuthorization(row, true);
    return {
      ok: true,
      message: `已立即派发 ${row.employeeId} 精准开窗授权`,
      state: this.getState(),
    };
  }

  async markRowManualHandled(
    rowKey: string,
  ): Promise<{ ok: boolean; message: string; state: AuthSheetMonitorState }> {
    let views = this.buildRowViews();
    let row = views.find((r) => r.rowKey === rowKey);
    if (!row) {
      await this.scanNow({ executePending: false }).catch(() => {});
      views = this.buildRowViews();
      row = views.find((r) => r.rowKey === rowKey);
      if (!row) {
        const rowMatch = rowKey.match(/:r(\d+):/);
        if (rowMatch) {
          const targetNum = Number(rowMatch[1]);
          row = views.find((r) => r.rowNumber === targetNum && r.sheetStatus === '待授权');
        }
      }
    }
    if (!row) {
      return {
        ok: false,
        message: '未找到该授权行，请先刷新扫描',
        state: this.getState(),
      };
    }

    const active = this.inFlightByRowKey.get(row.rowKey);
    if (active) {
      active.cancelled = true;
      this.inFlightByRowKey.delete(row.rowKey);
    }

    const prevLedger = this.store.ledger[row.rowKey];
    if (prevLedger?.localState !== 'approved') {
      this.store.totalApprovedRows = (this.store.totalApprovedRows || 0) + 1;
    }

    const sheetApproved = /^已授权$/.test(row.sheetStatus);
    this.store.ledger[row.rowKey] = {
      localState: 'approved',
      approvedCount: Math.max(1, prevLedger?.approvedCount || 0),
      attempts: prevLedger?.attempts || 0,
      lastTriedAt: Date.now(),
      sheetWritebackDone: Boolean(prevLedger?.sheetWritebackDone || sheetApproved),
      localDetail: '✓ 已手动处理（本地已归档）',
      matchedWorkerKey: prevLedger?.matchedWorkerKey || row.matchedWorkerKey,
      matchedEmail: prevLedger?.matchedEmail || row.matchedEmail,
    };
    savePersistedStore(this.store);

    this.pushLog({
      rowNumber: row.rowNumber,
      employeeId: row.employeeId,
      kind: 'approved',
      detail: `✓ 第 ${row.rowNumber} 行（${row.employeeId}）已标记为「已手动处理」，本地归档不再提醒`,
    });

    if (!sheetApproved && !this.store.ledger[row.rowKey]?.sheetWritebackDone) {
      void this.tryDirectSheetWriteback(row).then((ok) => {
        if (!ok) return;
        if (this.store.ledger[row.rowKey]) {
          this.store.ledger[row.rowKey].sheetWritebackDone = true;
          savePersistedStore(this.store);
          this.emitState();
        }
      });
    }

    const updatedView = this.buildRowViews().find((r) => r.rowKey === row.rowKey);
    const state = this.emitState({ manuallyHandledRows: updatedView ? [updatedView] : [] });
    return {
      ok: true,
      message: `已将 ${row.employeeId}（第${row.rowNumber}行）标记为已手动处理`,
      state,
    };
  }

  async markReportsRead(reportKey?: string): Promise<AuthSheetMonitorState> {
    const currentKeys = new Set(this.store.readReportKeys || []);
    const updated: string[] = [];
    if (reportKey) {
      if (!currentKeys.has(reportKey)) {
        currentKeys.add(reportKey);
        updated.push(reportKey);
      }
    } else {
      for (const r of this.rawReports) {
        if (!currentKeys.has(r.reportKey)) {
          currentKeys.add(r.reportKey);
          updated.push(r.reportKey);
        }
      }
    }
    if (updated.length > 0) {
      this.store.readReportKeys = [...currentKeys].slice(-1000);
      savePersistedStore(this.store);
      return this.emitState({ readReportKeysUpdated: updated });
    }
    return this.getState();
  }

  private buildWakePrompt(row: AuthSheetRowItem): string {
    const cfg = this.store.config;
    const base =
      row.wakePrompt.trim() ||
      `请立即重新发起「${row.issue || '刚才申请授权的工具操作'}」对应的操作以触发权限审批弹窗，我现在在窗口旁帮你点击允许。`;
    if (!cfg.workerWritebackEnabled) return base;

    return `${base}\n\n【系统自动授权联动要求】我已在浏览器窗口旁为你自动点击「允许」。待你本次工具授权通过并完成当前操作后，请立即顺手将共享工作总表「${cfg.authTabName}」第 ${row.rowNumber} 行（日期时间：${row.dateTime || '-'}，员工号：${row.employeeId}）的 D列更新为「已授权」（仅修改 D${row.rowNumber} 这 1 个单元格，严禁改动其他行或列）。`;
  }

  private async tryDirectSheetWriteback(row: AuthSheetRowItem): Promise<boolean> {
    const cfg = this.store.config;
    const idMatch = cfg.sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    const sheetId = idMatch?.[1] || '';
    if (!sheetId) return false;

    let anySuccess = false;

    // 通道 1：可选 Apps Script / 外部回写 Webhook
    if (/^https:\/\//i.test(cfg.writebackWebhookUrl)) {
      const webhookOk = await new Promise<boolean>((resolveDone) => {
        try {
          const payload = JSON.stringify({
            sheetId,
            tabName: cfg.authTabName,
            rowNumber: row.rowNumber,
            col: 'D',
            value: '已授权',
            employeeId: row.employeeId,
            dateTime: row.dateTime,
          });
          const u = new URL(cfg.writebackWebhookUrl);
          const req = httpsRequest(
            {
              hostname: u.hostname,
              port: u.port || 443,
              path: `${u.pathname}${u.search}`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              res.resume();
              resolveDone((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300);
            },
          );
          req.setTimeout(6000, () => {
            try {
              req.destroy();
            } catch {}
            resolveDone(false);
          });
          req.on('error', () => resolveDone(false));
          req.write(payload);
          req.end();
        } catch {
          resolveDone(false);
        }
      });
      if (webhookOk) {
        anySuccess = true;
        this.pushLog({
          rowNumber: row.rowNumber,
          employeeId: row.employeeId,
          kind: 'writeback',
          detail: `✅ 已通过 Webhook 自动将「${cfg.authTabName}!D${row.rowNumber}」写回「已授权」`,
        });
      }
    }

    // 通道 2：若本机 PATH 配有已授权的 gsheets CLI，直接写回（无此 CLI 时静默跳过）
    const cliOk = await new Promise<boolean>((resolveDone) => {
      try {
        const range = `'${cfg.authTabName}'!D${row.rowNumber}`;
        const isWin = process.platform === 'win32';
        const extraPath = isWin ? '' : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
        const mergedPath = extraPath
          ? (process.env.PATH ? `${process.env.PATH}:${extraPath}` : extraPath)
          : (process.env.PATH || '');
        execFile(
          isWin ? 'gsheets.exe' : 'gsheets',
          ['mutate', 'write', sheetId, range, '已授权'],
          { timeout: 8000, env: { ...process.env, PATH: mergedPath }, windowsHide: true },
          (err) => {
            if (!err) {
              resolveDone(true);
              return;
            }
            if (isWin) {
              execFile(
                'cmd.exe',
                ['/c', 'gsheets', 'mutate', 'write', sheetId, range, '已授权'],
                { timeout: 8000, env: { ...process.env, PATH: mergedPath }, windowsHide: true },
                (err2) => resolveDone(!err2),
              );
              return;
            }
            resolveDone(false);
          },
        );
      } catch {
        resolveDone(false);
      }
    });

    if (cliOk) {
      anySuccess = true;
      this.pushLog({
        rowNumber: row.rowNumber,
        employeeId: row.employeeId,
        kind: 'writeback',
        detail: `✅ 已通过 gsheets CLI 将「${cfg.authTabName}!D${row.rowNumber}」自动写回「已授权」`,
      });
    }

    return anySuccess;
  }

  private async runRowAuthorization(row: AuthSheetRowItem, manualTrigger: boolean): Promise<void> {
    const cfg = this.store.config;
    const prevLedger = this.store.ledger[row.rowKey];
    const attempts = (prevLedger?.attempts || 0) + 1;

    this.inFlightByRowKey.set(row.rowKey, {
      localState: 'opening',
      localDetail: `准备定位 ${row.employeeId} 并拉起浏览器…`,
      approvedCount: prevLedger?.approvedCount || 0,
    });
    this.pushLog({
      rowNumber: row.rowNumber,
      employeeId: row.employeeId,
      kind: 'opening',
      detail: `第 ${row.rowNumber} 行触发精准授权（${row.employeeId}）：${row.issue.slice(0, 60) || '等待弹窗'}`,
    });
    this.emitState();

    let triggeredWriteback = false;
    let directWritebackOk = false;

    const result = await musePoolManager.executeTargetedEmployeeAuth({
      employeeId: row.employeeId,
      sheetUrl: cfg.sheetUrl,
      wakePrompt: this.buildWakePrompt(row),
      readyTimeoutSec: cfg.readyTimeoutSec,
      guardAfterPromptSec: cfg.guardAfterPromptSec,
      preferAlwaysAllow: cfg.preferAlwaysAllow,
      backgroundOpen: manualTrigger ? false : cfg.backgroundOpen,
      autoCloseOpenedWindow: cfg.autoCloseOpenedWindow,
      isCancelled: () => Boolean(this.inFlightByRowKey.get(row.rowKey)?.cancelled),
      onStage: (phase, detail, meta) => {
        const cur = this.inFlightByRowKey.get(row.rowKey);
        if (!cur) return;
        cur.localState = phase;
        cur.localDetail = detail;
        if (meta?.workerKey) cur.matchedWorkerKey = meta.workerKey;
        if (meta?.email) cur.matchedEmail = meta.email;
        if (phase === 'guarding' && detail.includes('已发送唤醒消息')) {
          this.pushLog({
            rowNumber: row.rowNumber,
            employeeId: row.employeeId,
            kind: 'prompt_sent',
            detail: `💬 已向 ${row.employeeId} 发送唤醒指令，等待权限卡片弹出…`,
          });
        }
        this.emitState();
      },
      onApproved: ({ approvedCount, buttonText, manualDetected }) => {
        const cur = this.inFlightByRowKey.get(row.rowKey);
        if (cur) {
          cur.approvedCount = Math.max(cur.approvedCount, approvedCount);
          cur.localDetail = manualDetected
            ? '✅ 检测到已手动点允许，员工已开始干活'
            : `✅ 已点击「${buttonText}」×${approvedCount}`;
        }
        if (!manualDetected) {
          this.store.totalApprovedClicks = (this.store.totalApprovedClicks || 0) + 1;
          savePersistedStore(this.store);
        }
        this.pushLog({
          rowNumber: row.rowNumber,
          employeeId: row.employeeId,
          kind: 'approved',
          detail: manualDetected
            ? `✅ 检测到你已手动点击允许且 ${row.employeeId} 已开始执行（自动记为授权成功）`
            : `✅ 已自动点击「${buttonText}」（第 ${approvedCount} 次）`,
        });
        if (!triggeredWriteback) {
          triggeredWriteback = true;
          void this.tryDirectSheetWriteback(row).then((ok) => {
            if (!ok) return;
            directWritebackOk = true;
            if (this.store.ledger[row.rowKey]) {
              this.store.ledger[row.rowKey].sheetWritebackDone = true;
              savePersistedStore(this.store);
              this.emitState();
            }
          });
        }
        this.emitState();
      },
    });

    const flightSnapshot = this.inFlightByRowKey.get(row.rowKey);
    this.inFlightByRowKey.delete(row.rowKey);
    if (!flightSnapshot || flightSnapshot.cancelled) {
      return;
    }

    const prevApproved = prevLedger?.localState === 'approved';
    const nextApprovedCount = (prevLedger?.approvedCount || 0) + result.approvedCount;

    if (result.ok) {
      if (!prevApproved) {
        this.store.totalApprovedRows = (this.store.totalApprovedRows || 0) + 1;
      }
      this.store.ledger[row.rowKey] = {
        localState: 'approved',
        approvedCount: nextApprovedCount,
        attempts,
        lastTriedAt: Date.now(),
        sheetWritebackDone: Boolean(prevLedger?.sheetWritebackDone || directWritebackOk),
        localDetail: result.manualApproved
          ? `✅ 已完成授权（含手动点允许识别）${result.closedWindow ? '（已自动关窗）' : ''}`
          : `✅ 已点允许×${result.approvedCount}${result.closedWindow ? '（已自动关窗）' : ''}`,
        matchedWorkerKey: result.workerKey || flightSnapshot?.matchedWorkerKey,
        matchedEmail: result.email || flightSnapshot?.matchedEmail,
      };
      savePersistedStore(this.store);
      if (result.closedWindow) {
        this.pushLog({
          rowNumber: row.rowNumber,
          employeeId: row.employeeId,
          kind: 'closed',
          detail: `🪟 ${row.employeeId} 授权及收尾完成，已自动关闭临时打开的浏览器释放内存`,
        });
      }
      const updatedView = this.buildRowViews().find((r) => r.rowKey === row.rowKey);
      this.emitState({ newlyApprovedRows: updatedView ? [updatedView] : [] });
    } else {
      this.store.ledger[row.rowKey] = {
        localState: 'failed',
        approvedCount: prevLedger?.approvedCount || 0,
        attempts,
        lastTriedAt: Date.now(),
        sheetWritebackDone: Boolean(prevLedger?.sheetWritebackDone),
        localDetail: result.error || '未成功授权',
        matchedWorkerKey: result.workerKey || flightSnapshot?.matchedWorkerKey,
        matchedEmail: result.email || flightSnapshot?.matchedEmail,
      };
      savePersistedStore(this.store);
      this.pushLog({
        rowNumber: row.rowNumber,
        employeeId: row.employeeId,
        kind: 'failed',
        detail: `⚠️ ${row.employeeId} 第 ${attempts} 次尝试未完成：${result.error || '未知原因'}`,
      });
      const updatedView = this.buildRowViews().find((r) => r.rowKey === row.rowKey);
      this.emitState({ newlyFailedRows: updatedView ? [updatedView] : [] });
    }
  }
}

export const authSheetMonitor = new AuthSheetMonitorService();
