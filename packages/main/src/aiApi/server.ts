/**
 * AI 操作接口（只读查询 + 两步确认发消息 + 处理审核）
 *
 * 只在本机 127.0.0.1 开放，必须带口令（Authorization: Bearer <token>）。
 * 配置与口令保存在 <userData>/ai-api.json，所有调用记录追加到 <userData>/ai-api-log.jsonl。
 * 对应的 AI 工具桥（MCP）见 scripts/hedra-ai-mcp.cjs。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { app } from 'electron';
import { musePoolManager, doesMuseUserBubbleMatchPrompt } from '@main/musePool/manager';
import { taskRecords, taskBucketOf } from '@main/musePool/taskRecords';
import type { MuseWorkerCard } from '@main/musePool/types';
import { createExtraHandlers } from './extraHandlers';
import { createFlowHandlers } from './flowHandlers';
import { createAccountHandlers } from './accountHandlers';

interface AiApiConfig {
  enabled: boolean;
  port: number;
  token: string;
  /** 单次最多操作的账号数（第 2 步发消息时生效） */
  maxTargetsPerCall: number;
}

const DEFAULT_PORT = 18210;

function configPath() {
  return join(app.getPath('userData'), 'ai-api.json');
}
function logPath() {
  return join(app.getPath('userData'), 'ai-api-log.jsonl');
}

export function loadAiApiConfig(): AiApiConfig {
  let cfg: Partial<AiApiConfig> = {};
  try {
    if (existsSync(configPath())) cfg = JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch {
    cfg = {};
  }
  const merged: AiApiConfig = {
    enabled: cfg.enabled !== false,
    port: Number(cfg.port) > 0 ? Number(cfg.port) : DEFAULT_PORT,
    token: typeof cfg.token === 'string' && cfg.token.length >= 16 ? cfg.token : randomBytes(24).toString('hex'),
    maxTargetsPerCall: Number(cfg.maxTargetsPerCall) > 0 ? Number(cfg.maxTargetsPerCall) : 300,
  };
  if (JSON.stringify(cfg) !== JSON.stringify(merged)) {
    try {
      writeFileSync(configPath(), JSON.stringify(merged, null, 2), 'utf8');
    } catch {}
  }
  return merged;
}

function audit(entry: Record<string, unknown>) {
  try {
    appendFileSync(logPath(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch {}
}

// ---------- 账号筛选 ----------

function empNumber(w: MuseWorkerCard): number | null {
  const m = String(w.employeeName || '').match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * 解析账号选择：支持「001-050」「1~50」「员工001-员工050」「员工012」「12」「邮箱」「acc:123」。
 * 返回 null 表示不限。
 */
function buildSelector(items?: unknown): ((w: MuseWorkerCard) => boolean) | null {
  const list = (Array.isArray(items) ? items : typeof items === 'string' ? String(items).split(/[,，、\s]+/) : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (!list.length) return null;
  const ranges: Array<[number, number]> = [];
  const nums = new Set<number>();
  const emails = new Set<string>();
  const keys = new Set<string>();
  for (const raw of list) {
    const s = raw.replace(/员工/g, '');
    const r = s.match(/^(\d+)\s*[-~～—到至]\s*(\d+)$/);
    if (r) {
      const a = Number(r[1]);
      const b = Number(r[2]);
      ranges.push([Math.min(a, b), Math.max(a, b)]);
    } else if (/^\d+$/.test(s)) nums.add(Number(s));
    else if (raw.includes('@')) emails.add(raw.toLowerCase());
    else if (/^acc:\d+$/.test(raw)) keys.add(raw);
  }
  return (w) => {
    if (keys.has(w.key)) return true;
    if (emails.has(String(w.email || '').toLowerCase())) return true;
    const n = empNumber(w);
    if (n == null) return false;
    return nums.has(n) || ranges.some(([a, b]) => n >= a && n <= b);
  };
}

function lastAssistantText(w: MuseWorkerCard): string {
  const msgs = Array.isArray(w.messages) ? w.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === 'assistant') return String(msgs[i].text || '');
  }
  return '';
}

function stageLabel(w: MuseWorkerCard): string {
  if (!w.online) return w.browserOpen ? '窗口开着但没连上' : '未打开';
  if (w.approvalHint) return '需要审核';
  if (w.museStatus) return w.museStatus;
  if (w.working) return '正在工作';
  return '在线';
}

function summarizeWorker(w: MuseWorkerCard, groupName: (id: string) => string) {
  const lt = w.lastTask;
  return {
    emp: w.employeeName || '',
    email: w.email,
    key: w.key,
    group: groupName(w.groupId),
    online: w.online,
    status: stageLabel(w),
    museStage: w.museStage || null,
    working: Boolean(w.working),
    approval: w.approvalHint || null,
    quota: w.quota
      ? {
          freeUsedPct: w.quota.freeUsedPct,
          extraUsedPct: w.quota.extraUsedPct,
          extraRemaining: w.quota.extraRemainingText || null,
          checkedAt: new Date(w.quota.checkedAt).toISOString(),
        }
      : null,
    lastTask: lt
      ? {
          source: lt.sourceLabel,
          status: lt.status,
          bucket: taskBucketOf(lt.status),
          reason: lt.reason || null,
          text: lt.textPreview,
          at: new Date(lt.updatedAt).toISOString(),
        }
      : null,
    lastReply: lastAssistantText(w).replace(/\s+/g, ' ').slice(0, 160) || null,
  };
}

async function loadWorkers(includeArchived = false) {
  const st = await musePoolManager.getState({ includeAllAccounts: true });
  const groupMap = new Map((st.groups || []).map((g: any) => [g.id, g.name]));
  const groupName = (id: string) => String(groupMap.get(id) || (id === '__UNGROUPED__' ? '未分组' : id || ''));
  const workers = includeArchived ? st.workers || [] : (st.workers || []).filter((w) => !w.archiveKind);
  return { st, workers, groupName };
}

function filterWorkers(
  workers: MuseWorkerCard[],
  groupName: (id: string) => string,
  q: { employees?: unknown; group?: string; online?: boolean; status?: string },
) {
  const sel = buildSelector(q.employees);
  return workers.filter((w) => {
    if (sel && !sel(w)) return false;
    if (q.group && !groupName(w.groupId).includes(String(q.group))) return false;
    if (typeof q.online === 'boolean' && w.online !== q.online) return false;
    if (q.status) {
      const s = String(q.status);
      const label = stageLabel(w);
      if (s === 'ready' && !(w.online && (!w.museStage || ['ready', 'unknown'].includes(w.museStage)) && !w.working && !w.approvalHint)) return false;
      if (s === 'working' && !w.working) return false;
      if (s === 'approval' && !w.approvalHint) return false;
      if (s === 'not_ready' && !(w.online && w.museStage && ['loading', 'warming', 'connecting'].includes(w.museStage))) return false;
      if (s === 'problem' && !(w.museStage && ['disconnected', 'error', 'out_of_credits'].includes(w.museStage))) return false;
      if (!['ready', 'working', 'approval', 'not_ready', 'problem'].includes(s) && !label.includes(s)) return false;
    }
    return true;
  });
}

// ---------- 发消息：两步确认 ----------

interface PendingSend {
  token: string;
  kind: 'send' | 'resend';
  keys: string[];
  text: string;
  imagePaths?: string[];
  config?: Record<string, any>;
  runId?: string;
  createdAt: number;
  summary: string;
}

// ---------- 后台长任务（打开账号、巡一遍等，可能要几分钟） ----------
interface BgJob {
  id: string;
  kind: string;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  result?: any;
  error?: string;
}
const bgJobs = new Map<string, BgJob>();
function startBgJob(kind: string, fn: () => Promise<any>): BgJob {
  const job: BgJob = { id: randomBytes(6).toString('hex'), kind, status: 'running', startedAt: Date.now() };
  bgJobs.set(job.id, job);
  fn()
    .then((r) => {
      job.status = 'done';
      job.result = r;
    })
    .catch((e) => {
      job.status = 'failed';
      job.error = String(e?.message || e);
    })
    .finally(() => {
      job.finishedAt = Date.now();
      audit({ action: `job:${kind}`, jobId: job.id, status: job.status, error: job.error });
    });
  // 只保留最近 30 个
  const ids = Array.from(bgJobs.keys());
  while (ids.length > 30) bgJobs.delete(ids.shift()!);
  return job;
}

async function resolveKeys(
  body: any,
  opts?: { includeArchived?: boolean; online?: boolean },
): Promise<{ keys: string[]; emps: string[]; workers: MuseWorkerCard[] }> {
  if (!body?.employees && !body?.group) throw new Error('请指定账号（employees 工号范围 或 group 分组）');
  const { workers, groupName } = await loadWorkers(Boolean(opts?.includeArchived));
  const list = filterWorkers(workers, groupName, {
    employees: body?.employees,
    group: body?.group,
    online: typeof opts?.online === 'boolean' ? opts.online : typeof body?.online === 'boolean' ? body.online : undefined,
  });
  if (!list.length) throw new Error('没有匹配到任何账号');
  const cfg = loadAiApiConfig();
  if (list.length > cfg.maxTargetsPerCall) throw new Error(`匹配到 ${list.length} 个账号，超过单次上限 ${cfg.maxTargetsPerCall} 个`);
  list.sort((a, b) => (empNumber(a) ?? 1e9) - (empNumber(b) ?? 1e9));
  return { keys: list.map((w) => w.key), emps: list.map((w) => w.employeeName || w.email), workers: list };
}
const pendingSends = new Map<string, PendingSend>();
const sendHistory: number[] = [];
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const MAX_SENDS_PER_HOUR = 20;

function cleanupPending() {
  const now = Date.now();
  for (const [t, p] of pendingSends) if (now - p.createdAt > CONFIRM_TTL_MS) pendingSends.delete(t);
}

/** 回复汇总用的宽松匹配：完全匹配，或去掉空白后互相包含（允许只写原消息的一部分） */
function bubbleMatches(bubble: string, text: string): boolean {
  if (doesMuseUserBubbleMatchPrompt(bubble, text)) return true;
  const b = bubble.replace(/\s+/g, '');
  const t = text.replace(/\s+/g, '');
  if (!b || !t) return false;
  if (t.length >= 6 && b.includes(t)) return true;
  if (b.length >= 6 && t.includes(b)) return true;
  return false;
}

// ---------- 各接口 ----------

type Handler = (body: any) => Promise<any>;

const handlers: Record<string, Handler> = {
  /** 总览 */
  async overview() {
    const { st, workers } = await loadWorkers();
    const online = workers.filter((w) => w.online);
    const count = (fn: (w: MuseWorkerCard) => boolean) => online.filter(fn).length;
    const listEmp = (fn: (w: MuseWorkerCard) => boolean) =>
      workers.filter(fn).map((w) => w.employeeName || w.email).slice(0, 50);
    const job = st.batchSendJob;
    return {
      totalAccounts: workers.length,
      museAccounts: workers.filter((w) => w.everConnected || w.online).length,
      online: online.length,
      working: count((w) => Boolean(w.working)),
      approval: listEmp((w) => w.online && Boolean(w.approvalHint)),
      notReady: listEmp((w) => w.online && Boolean(w.museStage && ['loading', 'warming', 'connecting'].includes(w.museStage))),
      problem: workers
        .filter((w) => w.museStage && ['disconnected', 'error', 'out_of_credits'].includes(w.museStage))
        .map((w) => ({ emp: w.employeeName || w.email, status: w.museStatus || w.museStage })),
      batchSend: job
        ? {
            running: job.running,
            done: job.done,
            total: job.total,
            started: job.startedCount || 0,
            noResponse: job.noResponseCount,
            failed: job.failedCount + job.skippedCount,
          }
        : null,
    };
  },

  /** 账号列表 */
  async workers(body) {
    const { workers, groupName } = await loadWorkers();
    const list = filterWorkers(workers, groupName, body || {});
    const limit = Math.min(500, Math.max(1, Number(body?.limit) || 200));
    list.sort((a, b) => (empNumber(a) ?? 1e9) - (empNumber(b) ?? 1e9));
    return {
      matched: list.length,
      returned: Math.min(limit, list.length),
      workers: list.slice(0, limit).map((w) => summarizeWorker(w, groupName)),
    };
  },

  /** 某个账号的最近对话 */
  async chat(body) {
    const { workers, groupName } = await loadWorkers();
    const sel = buildSelector(body?.employee ?? body?.employees);
    if (!sel) throw new Error('请指定 employee（工号 / 邮箱 / acc:编号）');
    const hits = workers.filter(sel);
    if (!hits.length) throw new Error('没有找到这个账号');
    const lastN = Math.min(50, Math.max(1, Number(body?.last) || 10));
    return hits.slice(0, 5).map((w) => ({
      ...summarizeWorker(w, groupName),
      note: w.online ? undefined : '账号未在线，下面是软件最后一次看到的对话（可能不是最新）',
      messages: (Array.isArray(w.messages) ? w.messages : []).slice(-lastN).map((m: any) => ({
        role: m.role === 'assistant' ? 'Muse' : '我方',
        text: String(m.text || '').slice(0, 3000),
        links: Array.isArray(m.links) && m.links.length ? m.links : undefined,
        failed: m.deliveryFailed || undefined,
        sending: m.pending || undefined,
      })),
    }));
  },

  /**
   * 发消息第一步：只预览，不发送。返回名单、在线/离线数量和确认口令（10 分钟内有效）。
   */
  async prepare_send(body) {
    cleanupPending();
    const text = String(body?.text || '').trim();
    const imagePaths = Array.isArray(body?.imagePaths)
      ? body.imagePaths.map((p: any) => String(p || '').trim()).filter(Boolean)
      : [];
    for (const ip of imagePaths) {
      if (!existsSync(ip)) throw new Error(`找不到图片文件：${ip}`);
    }
    if (!text && !imagePaths.length) throw new Error('消息内容和图片不能同时为空');
    if (!body?.employees && !body?.group) throw new Error('请指定发给谁（employees 工号范围 或 group 分组）');
    const { workers, groupName } = await loadWorkers();
    const targets = filterWorkers(workers, groupName, { employees: body?.employees, group: body?.group, online: body?.onlyOnline ? true : undefined });
    if (!targets.length) throw new Error('没有匹配到任何账号');
    const cfg = loadAiApiConfig();
    if (targets.length > cfg.maxTargetsPerCall) {
      throw new Error(`匹配到 ${targets.length} 个账号，超过单次上限 ${cfg.maxTargetsPerCall} 个，请缩小范围`);
    }
    targets.sort((a, b) => (empNumber(a) ?? 1e9) - (empNumber(b) ?? 1e9));
    const problem = targets.filter((w) => w.museStage && ['disconnected', 'error', 'out_of_credits'].includes(w.museStage));
    const online = targets.filter((w) => w.online);
    const token = randomBytes(8).toString('hex');
    const emps = targets.map((w) => w.employeeName || w.email);
    const summary = `${targets.length} 个账号（在线 ${online.length}，未打开 ${targets.length - online.length}）`;
    const config = body?.config && typeof body.config === 'object' ? body.config : undefined;
    pendingSends.set(token, {
      token,
      kind: 'send',
      keys: targets.map((w) => w.key),
      text,
      imagePaths: imagePaths.length ? imagePaths : undefined,
      config,
      createdAt: Date.now(),
      summary,
    });
    return {
      confirmToken: token,
      expiresInMinutes: CONFIRM_TTL_MS / 60000,
      text,
      imagePaths: imagePaths.length ? imagePaths : undefined,
      total: targets.length,
      online: online.length,
      offline: targets.length - online.length,
      employees: emps,
      warnings: problem.length
        ? problem.map((w) => `${w.employeeName || w.email}：${w.museStatus || w.museStage}（可能发不出去）`)
        : [],
      howItWorks: '确认后走软件的滑窗群发：已开着的直接后台发，没开的自动打开再发；结果进任务记录（来源「🤖 AI 发送」）。',
      nextStep: '把名单和内容给用户确认，用户同意后调用 confirm_send 并带上 confirmToken。',
    };
  },

  /** 发消息第二步：凭确认口令正式发送 */
  async confirm_send(body) {
    cleanupPending();
    const token = String(body?.confirmToken || '');
    const p = pendingSends.get(token);
    if (!p) throw new Error('确认口令无效或已过期，请重新预览（prepare_send）');
    const now = Date.now();
    while (sendHistory.length && now - sendHistory[0] > 3600_000) sendHistory.shift();
    if (sendHistory.length >= MAX_SENDS_PER_HOUR) throw new Error(`一小时内已发起 ${MAX_SENDS_PER_HOUR} 次群发，已达上限，请稍后再试`);
    if (p.kind === 'resend') {
      const rr = await musePoolManager.resendTasks({ keys: p.keys, runId: p.runId });
      if (!rr.started) throw new Error(rr.message || '重发没有启动');
      pendingSends.delete(token);
      sendHistory.push(now);
      return { started: true, message: rr.message, tip: '重发结果会写进新的任务记录（来源「重发」），用 tasks / task 查看。' };
    }
    const images = p.imagePaths?.length ? p.imagePaths.map((pItem) => ({ path: pItem, name: basename(pItem) || 'image.png' })) : undefined;
    const res = await musePoolManager.startBatchSend({
      targetKeys: p.keys,
      text: p.text,
      images,
      config: p.config,
      source: 'ai',
    });
    if (!res.started) throw new Error(res.message || '群发没有启动');
    pendingSends.delete(token);
    sendHistory.push(now);
    const runId = (res.state as any)?.batchSendJob?.runId || taskRecords.getRunSummaries(1)[0]?.id || null;
    return {
      started: true,
      runId,
      message: res.message || `已开始发送：${p.summary}`,
      tip: '用 task（runId）或 overview 查看进度；发完会自动确认 Muse 是否开始执行。',
    };
  },

  /** 重发第一步（预览）：某次任务里没发出去（默认 ❌）的账号，用原来的内容重发 */
  async prepare_resend(body) {
    cleanupPending();
    const runId = String(body?.runId || '') || taskRecords.getRunSummaries(1)[0]?.id || '';
    if (!runId) throw new Error('还没有任何任务记录');
    const { run, records } = taskRecords.getRunRecords(runId);
    if (!run) throw new Error('找不到这次任务');
    const bucket = String(body?.bucket || 'err');
    const sel = buildSelector(body?.employees);
    const { workers } = await loadWorkers();
    const byKey = new Map(workers.map((w) => [w.key, w]));
    const picked = records.filter((r) => taskBucketOf(r.status) === bucket && (!sel || (byKey.get(r.key) && sel(byKey.get(r.key)!))));
    if (!picked.length) throw new Error(`这次任务里没有「${bucket}」类的账号`);
    const token = randomBytes(8).toString('hex');
    const emps = picked.map((r) => byKey.get(r.key)?.employeeName || r.key);
    pendingSends.set(token, {
      token,
      kind: 'resend',
      keys: picked.map((r) => r.key),
      text: run.text,
      runId,
      createdAt: Date.now(),
      summary: `重发 ${picked.length} 个账号`,
    });
    return {
      confirmToken: token,
      expiresInMinutes: CONFIRM_TTL_MS / 60000,
      runId,
      text: run.text,
      total: picked.length,
      employees: emps,
      nextStep: '把名单和内容给用户确认，用户同意后调用 confirm_send 并带上 confirmToken。',
    };
  },

  /** 打开账号窗口（后台进行，立即返回 jobId；打开完自动巡一遍确保连上） */
  async open_accounts(body) {
    const { keys, emps } = await resolveKeys({ ...body, online: false });
    const job = startBgJob('open_accounts', async () => {
      const r = await musePoolManager.openWorkersToMuse(keys);
      const patrol = body?.patrol === false ? null : await musePoolManager.patrolConnectTabs({ keys });
      return { opened: r.opened, stopped: Boolean(r.stopped), patrol };
    });
    return { jobId: job.id, willOpen: keys.length, employees: emps, tip: '在后台打开中，用 job（jobId）查看进度和结果。' };
  },

  /** 关闭账号窗口（释放内存） */
  async close_accounts(body) {
    const { keys, emps } = await resolveKeys(body);
    const job = startBgJob('close_accounts', () => musePoolManager.closeWorkersBrowsers(keys, { protectOtherWork: true }));
    return { jobId: job.id, willClose: keys.length, employees: emps, tip: '正在执行其他任务（群发/值班）的窗口会被保护不关。' };
  },

  /** 巡一遍：让已打开但没连上/还没准备好的标签页连上 */
  async patrol(body) {
    const { keys } = await resolveKeys(body);
    const job = startBgJob('patrol', () => musePoolManager.patrolConnectTabs({ keys }));
    return { jobId: job.id, total: keys.length };
  },

  /** 复查某次任务里 🟡 未响应的账号 */
  async recheck(body) {
    const runId = String(body?.runId || '') || taskRecords.getRunSummaries(1)[0]?.id || '';
    if (!runId) throw new Error('还没有任何任务记录');
    const { records } = taskRecords.getRunRecords(runId);
    const keys = records.filter((r) => r.status === 'sent_no_response').map((r) => r.key);
    if (!keys.length) return { message: '这次任务里没有 🟡 未响应的账号' };
    return musePoolManager.recheckTasks({ keys, runId });
  },

  /** 批量查询在线账号的使用额度（免费版 + 额外额度），并保存到 Hedra 卡片上显示 */
  async check_quota(body) {
    const { keys } = await resolveKeys({ ...body, online: true });
    const limit = Math.min(30, Math.max(1, Number(body?.limit) || 15));
    const picked = keys.slice(0, limit);
    return musePoolManager.checkWorkersQuota({ keys: picked, delayMs: body?.delayMs });
  },

  /** 查看后台任务进度 / 结果 */
  async job(body) {
    const job = bgJobs.get(String(body?.jobId || ''));
    if (!job) throw new Error('找不到这个后台任务（可能软件重启过）');
    return { ...job, seconds: Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000) };
  },

  /**
   * 汇总回复：找出每个账号对某条消息（默认最近一次任务的内容）的回复。
   * 只能看到开着的账号；没开的会列在 notOpen 里。
   */
  async replies(body) {
    let text = String(body?.text || '').trim();
    let scopeKeys: Set<string> | null = null;
    if (!text) {
      const runId = String(body?.runId || '') || taskRecords.getRunSummaries(1)[0]?.id || '';
      const rr = runId ? taskRecords.getRunRecords(runId) : null;
      if (!rr?.run) throw new Error('请给出消息内容 text，或指定 runId');
      text = rr.run.text;
      scopeKeys = new Set(rr.records.map((r) => r.key));
    }
    const { workers, groupName } = await loadWorkers();
    let list = filterWorkers(workers, groupName, { employees: body?.employees, group: body?.group });
    if (scopeKeys && !body?.employees && !body?.group) list = list.filter((w) => scopeKeys!.has(w.key));
    if (!body?.employees && !body?.group && !scopeKeys) list = list.filter((w) => w.online);
    list.sort((a, b) => (empNumber(a) ?? 1e9) - (empNumber(b) ?? 1e9));
    const replied: any[] = [];
    const noReply: string[] = [];
    const notFound: string[] = [];
    const notOpen: string[] = [];
    for (const w of list) {
      const name = w.employeeName || w.email;
      if (!w.online) {
        notOpen.push(name);
        continue;
      }
      const msgs = Array.isArray(w.messages) ? w.messages : [];
      let idx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === 'user' && bubbleMatches(String(msgs[i].text || ''), text)) {
          idx = i;
          break;
        }
      }
      if (idx < 0) {
        notFound.push(name);
        continue;
      }
      const after: any[] = [];
      for (let i = idx + 1; i < msgs.length; i++) {
        if (msgs[i]?.role === 'user') break;
        if (msgs[i]?.role === 'assistant') after.push(msgs[i]);
      }
      if (!after.length) {
        noReply.push(name + (w.working ? '（正在处理中）' : ''));
        continue;
      }
      const links = after.flatMap((m: any) => (Array.isArray(m.links) ? m.links : []));
      replied.push({
        emp: name,
        reply: after.map((m: any) => String(m.text || '')).join('\n').slice(0, 1500),
        links: links.length ? links : undefined,
      });
    }
    return {
      text,
      counts: { replied: replied.length, noReply: noReply.length, messageNotFound: notFound.length, notOpen: notOpen.length },
      replied,
      noReply,
      messageNotFound: notFound,
      notOpen,
      tip: notOpen.length ? '没打开的账号看不到回复，可以先用 open_accounts 打开再查。' : undefined,
    };
  },

  /** 停止正在进行的群发 */
  async stop_send() {
    await musePoolManager.stopBatchSend();
    return { stopped: true, message: '已通知停止后续排队，当前窗口收尾后结束' };
  },

  /**
   * 通用页面查看/操作（仅在当前在线的账号标签页里执行）：
   * - 逐个串行执行，每两个账号之间强制间隔 >= 500ms（默认 800ms），模拟真人节奏，防风控限流
   * - 单次最多 50 个账号
   * - 若页面返回包含限流字样（如「请求次数过多」），立即停止后续账号
   */
  async page_action(body) {
    const code = String(body?.code || '').trim();
    if (!code) throw new Error('请提供要在页面里执行的脚本 code');
    const { workers, groupName } = await loadWorkers();
    if (!body?.employees && !body?.group) throw new Error('请指定账号（employees 工号范围 或 group 分组）');
    const list = filterWorkers(workers, groupName, {
      employees: body?.employees,
      group: body?.group,
      online: true,
    });
    if (!list.length) throw new Error('指定的账号里没有在线（已打开）的');
    list.sort((a, b) => (empNumber(a) ?? 1e9) - (empNumber(b) ?? 1e9));
    const limit = Math.min(50, Math.max(1, Number(body?.limit) || 20));
    const targets = list.slice(0, limit);
    const delayMs = Math.min(5000, Math.max(500, Number(body?.delayMs) || 800));
    const timeoutMs = Math.min(30_000, Math.max(2000, Number(body?.timeoutMs) || 15_000));
    const rateLimitRe = /请求次数过多|尝试次数过多|Too many requests|rate limit/i;

    const results: Array<{ emp: string; key: string; ok: boolean; data?: any; error?: string }> = [];
    let rateLimited = false;

    for (let i = 0; i < targets.length; i++) {
      const w = targets[i];
      if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
      try {
        const data = await musePoolManager.runScriptInWorkerTab(w.key, code, timeoutMs);
        const text = typeof data === 'string' ? data : JSON.stringify(data || '');
        if (rateLimitRe.test(text)) {
          results.push({ emp: w.employeeName || w.email, key: w.key, ok: false, data, error: '检测到限流提示，已自动停止后续账号' });
          rateLimited = true;
          break;
        }
        results.push({ emp: w.employeeName || w.email, key: w.key, ok: true, data });
      } catch (e: any) {
        results.push({ emp: w.employeeName || w.email, key: w.key, ok: false, error: String(e?.message || e) });
      }
    }

    return {
      matchedOnline: list.length,
      executed: results.length,
      rateLimited,
      delayMs,
      results,
    };
  },

  /** 等审核的账号及请求内容 */
  async approvals(body) {
    const { workers, groupName } = await loadWorkers();
    const list = filterWorkers(workers, groupName, { employees: body?.employees, group: body?.group }).filter(
      (w) => w.online && w.approvalHint,
    );
    return list.map((w) => ({
      emp: w.employeeName || w.email,
      key: w.key,
      hint: w.approvalHint,
      detail: w.approvalDetail || null,
    }));
  },

  /** 处理审核：allow（允许）/ reject（拒绝） */
  async respond_approval(body) {
    const decision = String(body?.decision || 'allow') === 'reject' ? 'reject' : 'allow';
    const { workers, groupName } = await loadWorkers();
    if (!body?.employees) throw new Error('请指定要处理哪些账号（employees）');
    const list = filterWorkers(workers, groupName, { employees: body?.employees }).filter((w) => w.online && w.approvalHint);
    if (!list.length) return { okCount: 0, message: '指定的账号里没有等审核的' };
    const res = await musePoolManager.respondToApproval(
      list.map((w) => w.key),
      decision,
    );
    return {
      decision,
      okCount: res.okCount,
      results: res.results.map((r) => ({ emp: r.employeeName, ok: r.ok, button: r.buttonText || null, error: r.error || null })),
    };
  },

  /** 最近的批量任务 */
  async tasks(body) {
    const limit = Math.min(30, Math.max(1, Number(body?.limit) || 10));
    return taskRecords.getRunSummaries(limit).map((r) => ({
      runId: r.id,
      source: r.sourceLabel,
      text: r.textPreview,
      startedAt: new Date(r.startedAt).toISOString(),
      finishedAt: r.finishedAt ? new Date(r.finishedAt).toISOString() : null,
      total: r.total,
      ok: r.counts.ok,
      noResponse: r.counts.warn,
      failed: r.counts.err,
      waiting: r.counts.wait,
    }));
  },

  /** 某次任务的明细 */
  async task(body) {
    const runId = String(body?.runId || '') || taskRecords.getRunSummaries(1)[0]?.id || '';
    if (!runId) throw new Error('还没有任何任务记录');
    const { run, records } = taskRecords.getRunRecords(runId);
    if (!run) throw new Error('找不到这次任务');
    const { workers } = await loadWorkers();
    const empOf = new Map(workers.map((w) => [w.key, w.employeeName || w.email]));
    const want = body?.bucket ? String(body.bucket) : '';
    const rows = records
      .map((r) => ({
        emp: empOf.get(r.key) || r.key,
        key: r.key,
        bucket: taskBucketOf(r.status),
        status: r.status,
        reason: r.reason || r.stage || null,
        reply: r.reply ? r.reply.slice(0, 160) : null,
      }))
      .filter((r) => !want || r.bucket === want);
    return {
      runId: run.id,
      source: run.sourceLabel,
      text: run.text,
      startedAt: new Date(run.startedAt).toISOString(),
      finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
      rows,
    };
  },
  ...createExtraHandlers({ loadWorkers, filterWorkers, resolveKeys, startBgJob }),
  ...createFlowHandlers(),
  ...createAccountHandlers(),
};

// ---------- HTTP 服务 ----------

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function send(res: ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

let started = false;

export function startAiApiServer() {
  if (started) return;
  started = true;
  const cfg = loadAiApiConfig();
  // 始终监听；每次请求时再检查开关，这样在软件里随时开关都能立即生效
  const server = createServer(async (req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) return send(res, 403, { ok: false, error: '只允许本机访问' });
    // 禁止网页跨站调用（浏览器请求会带 Origin）
    if (req.headers.origin) return send(res, 403, { ok: false, error: '不允许网页调用' });
    const auth = String(req.headers.authorization || '');
    const current = loadAiApiConfig();
    if (!current.enabled) return send(res, 503, { ok: false, error: 'AI 操作接口已关闭' });
    if (auth !== `Bearer ${current.token}`) return send(res, 401, { ok: false, error: '口令不对' });
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const name = url.pathname.replace(/^\/api\//, '');
    if (name === 'health') return send(res, 200, { ok: true, version: 2 });
    const handler = handlers[name];
    if (!handler) return send(res, 404, { ok: false, error: `没有这个接口：${name}` });
    const body = req.method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams.entries());
    const t0 = Date.now();
    try {
      const result = await handler(body);
      audit({ action: name, params: body, ok: true, ms: Date.now() - t0 });
      send(res, 200, { ok: true, result });
    } catch (e: any) {
      audit({ action: name, params: body, ok: false, error: String(e?.message || e), ms: Date.now() - t0 });
      send(res, 200, { ok: false, error: String(e?.message || e) });
    }
  });
  server.on('error', (e) => console.error('[AiApi] 启动失败：', e));
  server.listen(cfg.port, '127.0.0.1', () => console.log(`[AiApi] 已在 127.0.0.1:${cfg.port} 开放`));
}

// ---------- 给软件界面用：开关 / 重置口令 / 查看日志 ----------

export function setAiApiEnabled(enabled: boolean) {
  const cfg = loadAiApiConfig();
  cfg.enabled = Boolean(enabled);
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
  audit({ action: 'ui:set_enabled', enabled: cfg.enabled });
  return { enabled: cfg.enabled, port: cfg.port };
}

export function resetAiApiToken() {
  const cfg = loadAiApiConfig();
  cfg.token = randomBytes(24).toString('hex');
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2), 'utf8');
  audit({ action: 'ui:reset_token' });
  return { ok: true };
}

export function getAiApiStatus() {
  const cfg = loadAiApiConfig();
  return { enabled: cfg.enabled, port: cfg.port, maxTargetsPerCall: cfg.maxTargetsPerCall };
}

export function readAiApiLog(limit = 100): Array<Record<string, unknown>> {
  try {
    if (!existsSync(logPath())) return [];
    const lines = readFileSync(logPath(), 'utf8').trim().split('\n');
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l };
        }
      });
  } catch {
    return [];
  }
}
