import { app } from 'electron';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import type {
  MuseTaskBucket,
  MuseTaskRecord,
  MuseTaskRunSummary,
  MuseTaskSource,
  MuseTaskStatus,
} from './types';

/**
 * 员工卡片执行记录：每个账号各自保存最近 20 条批量任务结果（滑窗群发 / 定时任务 / 同步群发 / 手动发送 / 重发）。
 * 单独存一个文件，避免拖慢主配置的保存；软件重启时把未完成的记录标记为「中断，未执行」。
 */

const MAX_PER_KEY = 20;
const MAX_RUNS = 60;

interface TaskRun {
  id: string;
  source: MuseTaskSource;
  sourceLabel: string;
  text: string;
  startedAt: number;
  finishedAt?: number;
  keys: string[];
}

interface TaskStoreFile {
  version: 1;
  runs: TaskRun[];
  recordsByKey: Record<string, MuseTaskRecord[]>;
}

export function taskBucketOf(status: MuseTaskStatus): MuseTaskBucket {
  switch (status) {
    case 'started':
    case 'replied':
      return 'ok';
    case 'sent_no_response':
      return 'warn';
    case 'queued':
    case 'running':
    case 'busy_wait':
      return 'wait';
    default:
      return 'err';
  }
}

export const TASK_SOURCE_LABEL: Record<MuseTaskSource, string> = {
  batch_send: '滑窗群发',
  scheduled: '定时任务',
  broadcast: '同步群发',
  manual: '手动发送',
  auto_assign: '自动分配',
  resend: '重发',
  patrol: '值班轮巡',
  ai: '🤖 AI 发送',
};

class TaskRecordStore {
  private data: TaskStoreFile = { version: 1, runs: [], recordsByKey: {} };
  private loaded = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private onChange: (() => void) | null = null;

  private filePath() {
    return join(app.getPath('userData'), 'muse-task-records.json');
  }

  setOnChange(fn: () => void) {
    this.onChange = fn;
  }

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const file = this.filePath();
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        if (raw && Array.isArray(raw.runs) && raw.recordsByKey && typeof raw.recordsByKey === 'object') {
          this.data = { version: 1, runs: raw.runs, recordsByKey: raw.recordsByKey };
        }
      }
    } catch (e) {
      console.error('[TaskRecords] 读取失败：', e);
    }
    // 上次软件退出时还没跑完的记录：标记为中断
    let dirty = false;
    const now = Date.now();
    for (const list of Object.values(this.data.recordsByKey)) {
      for (const r of list) {
        if (r.status === 'queued' || r.status === 'running' || r.status === 'busy_wait') {
          const wasQueued = r.status === 'queued';
          r.status = 'interrupted';
          r.reason = wasQueued ? '软件重启，任务中断，未执行' : '软件重启，任务中断';
          r.stage = undefined;
          r.updatedAt = now;
          dirty = true;
        }
      }
    }
    for (const run of this.data.runs) {
      if (!run.finishedAt) {
        run.finishedAt = now;
        dirty = true;
      }
    }
    if (dirty) this.scheduleSave();
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1500);
  }

  flush() {
    // 本次运行还没读过记录文件时绝不写盘：否则软件刚启动就退出/重启（开发模式改代码时很常见）
    // 会用内存里的空数据把整份任务记录覆盖清空
    if (!this.loaded) return;
    try {
      const file = this.filePath();
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data));
      renameSync(tmp, file);
    } catch (e) {
      console.error('[TaskRecords] 保存失败：', e);
    }
  }

  private changed() {
    this.scheduleSave();
    try {
      this.onChange?.();
    } catch {
      /* ignore */
    }
  }

  /** 开始一次批量任务：为每个账号写入一条「排队中」记录，返回 runId */
  startRun(params: {
    source: MuseTaskSource;
    text: string;
    keys: string[];
    sourceLabel?: string;
    initialStatus?: MuseTaskStatus;
    /** 每个账号内容不同时（按序派单）单独保存 */
    textByKey?: Record<string, string>;
  }): string {
    this.ensureLoaded();
    const id = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();
    const keys = Array.from(new Set(params.keys.filter(Boolean)));
    const sourceLabel = params.sourceLabel || TASK_SOURCE_LABEL[params.source];
    const preview = String(params.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    this.data.runs.unshift({ id, source: params.source, sourceLabel, text: String(params.text || '').slice(0, 8000), startedAt: now, keys });
    if (this.data.runs.length > MAX_RUNS) this.data.runs.length = MAX_RUNS;
    keys.forEach((key, idx) => {
      const rec: MuseTaskRecord = {
        id: `${id}_${idx}`,
        runId: id,
        key,
        source: params.source,
        sourceLabel,
        textPreview: params.textByKey?.[key]
          ? params.textByKey[key].replace(/\s+/g, ' ').trim().slice(0, 120)
          : preview,
        text: params.textByKey?.[key] ? params.textByKey[key].slice(0, 8000) : undefined,
        status: params.initialStatus || 'queued',
        queuePos: idx + 1,
        createdAt: now,
        updatedAt: now,
      };
      const list = this.data.recordsByKey[key] || [];
      list.unshift(rec);
      if (list.length > MAX_PER_KEY) list.length = MAX_PER_KEY;
      this.data.recordsByKey[key] = list;
    });
    this.changed();
    return id;
  }

  /** 更新某账号在某次任务里的记录 */
  update(runId: string | undefined, key: string, patch: Partial<Omit<MuseTaskRecord, 'id' | 'runId' | 'key'>>) {
    if (!runId) return;
    this.ensureLoaded();
    const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
    if (!rec) return;
    Object.assign(rec, patch, { updatedAt: Date.now() });
    if (patch.status && patch.status !== 'queued') rec.queuePos = undefined;
    if (patch.status && taskBucketOf(patch.status) !== 'wait') rec.stage = patch.stage;
    this.changed();
  }

  /** 只更新进行中的阶段说明；排队中的会变成进行中，已有结果的只改说明不改状态 */
  setStage(runId: string | undefined, key: string, stage: string) {
    if (!runId) return;
    this.ensureLoaded();
    const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
    if (!rec) return;
    if (rec.status === 'queued') {
      rec.status = 'running';
      rec.queuePos = undefined;
    }
    if (rec.stage === stage) return;
    rec.stage = stage;
    rec.updatedAt = Date.now();
    this.changed();
  }

  /** 任务结束：仍在排队 / 进行中的账号标记为中断未执行 */
  finishRun(runId: string | undefined, leftoverReason = '任务已停止，未执行') {
    if (!runId) return;
    this.ensureLoaded();
    const run = this.data.runs.find((r) => r.id === runId);
    if (run) run.finishedAt = Date.now();
    for (const key of run?.keys || []) {
      const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
      if (rec && taskBucketOf(rec.status) === 'wait') {
        rec.status = 'interrupted';
        rec.reason = leftoverReason;
        rec.stage = undefined;
        rec.queuePos = undefined;
        rec.updatedAt = Date.now();
      }
    }
    this.changed();
  }

  /** 更新排队位置（滑窗队列每取走一个就刷新一次） */
  refreshQueuePositions(runId: string | undefined, queuedKeys: string[]) {
    if (!runId) return;
    this.ensureLoaded();
    queuedKeys.forEach((key, idx) => {
      const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
      if (rec && rec.status === 'queued') rec.queuePos = idx + 1;
    });
    this.changed();
  }

  /** 重试轮次：将上一轮未成功的账号在当前批次中的记录重新置为排队中 */
  requeueForRetry(runId: string | undefined, keys: string[], retryRound: number, maxRetryRounds: number) {
    if (!runId || !keys.length) return;
    this.ensureLoaded();
    const now = Date.now();
    keys.forEach((key, idx) => {
      const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
      if (!rec) return;
      rec.status = 'queued';
      rec.queuePos = idx + 1;
      rec.stage = `等待第 ${retryRound}/${maxRetryRounds} 轮自动重试…`;
      rec.reason = undefined;
      rec.steps = undefined;
      rec.updatedAt = now;
    });
    this.changed();
  }

  getLatest(key: string): MuseTaskRecord | undefined {
    this.ensureLoaded();
    return this.data.recordsByKey[key]?.[0];
  }

  getHistory(key: string): Array<MuseTaskRecord & { fullText?: string }> {
    this.ensureLoaded();
    const runText = new Map(this.data.runs.map((r) => [r.id, r.text]));
    return (this.data.recordsByKey[key] || []).map((r) => ({ ...r, fullText: r.text || runText.get(r.runId) }));
  }

  getRunText(runId: string): string | undefined {
    this.ensureLoaded();
    return this.data.runs.find((r) => r.id === runId)?.text;
  }

  /** 某账号在某次任务里的记录 */
  getRecordFor(key: string, runId: string): MuseTaskRecord | undefined {
    this.ensureLoaded();
    return (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
  }

  /** 某账号在某次任务里实际发送的完整内容 */
  getTextFor(key: string, runId: string): string | undefined {
    this.ensureLoaded();
    const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === runId);
    return rec?.text || this.getRunText(runId);
  }

  /** 有记录的账号 key（用于让最近参与过任务的离线账号也能在卡片列表里显示） */
  keysWithRecentRecords(withinMs: number): string[] {
    this.ensureLoaded();
    const since = Date.now() - withinMs;
    return Object.entries(this.data.recordsByKey)
      .filter(([, list]) => (list[0]?.updatedAt || 0) >= since)
      .map(([k]) => k);
  }

  /** 移除指定账号的任务记录缓存，避免被删除成员因近期记录在列表里复活 */
  removeKeys(keys: string[]) {
    this.ensureLoaded();
    let dirty = false;
    for (const k of keys) {
      if (k && k in this.data.recordsByKey) {
        delete this.data.recordsByKey[k];
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  getRunSummaries(limit = 8): MuseTaskRunSummary[] {
    this.ensureLoaded();
    return this.data.runs.slice(0, limit).map((run) => {
      const counts: Record<MuseTaskBucket, number> = { ok: 0, warn: 0, err: 0, wait: 0 };
      const bucketByKey: Record<string, MuseTaskBucket> = {};
      for (const key of run.keys) {
        const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === run.id);
        if (!rec) continue;
        const b = taskBucketOf(rec.status);
        counts[b]++;
        bucketByKey[key] = b;
      }
      return {
        id: run.id,
        source: run.source,
        sourceLabel: run.sourceLabel,
        textPreview: run.text.replace(/\s+/g, ' ').trim().slice(0, 80),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        total: run.keys.length,
        counts,
        bucketByKey,
      };
    });
  }

  /** 某次任务里每个账号的记录（AI 操作接口查询用） */
  getRunRecords(runId: string): { run: { id: string; sourceLabel: string; text: string; startedAt: number; finishedAt?: number } | null; records: MuseTaskRecord[] } {
    this.ensureLoaded();
    const run = this.data.runs.find((r) => r.id === runId);
    if (!run) return { run: null, records: [] };
    const records: MuseTaskRecord[] = [];
    for (const key of run.keys) {
      const rec = (this.data.recordsByKey[key] || []).find((r) => r.runId === run.id);
      if (rec) records.push(rec);
    }
    return {
      run: { id: run.id, sourceLabel: run.sourceLabel, text: run.text, startedAt: run.startedAt, finishedAt: run.finishedAt },
      records,
    };
  }
}

export const taskRecords = new TaskRecordStore();

app.on('will-quit', () => {
  try {
    taskRecords.flush();
  } catch {
    /* ignore */
  }
});
