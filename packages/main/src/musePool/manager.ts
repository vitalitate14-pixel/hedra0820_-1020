import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { dialog } from 'electron';
import WebSocket from 'ws';
import { IPC } from '@main/IPC';
import { getMainWindowActivity } from '@main/IPC/IPCMain';
import { db } from '@main/db/DBServer';
import { lowDb } from '@main/lowdb';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { ensureBaseDataPath, getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { closeChromeProcess, emailToPidMap, guessChromeExecutablePath, isPidAlive, spawnFallbackOpen } from '@main/helpers/chromeOperator';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import { isBrowserPidProtected, protectBrowserPid, unprotectBrowserPid } from '@main/helpers/focusGuard';
import {
  extractUserDataDirFromCommand,
  listWindowsProcesses,
  listWindowsTcpClientPidsForServerPort,
} from '@main/helpers/win32ProcessHelper';
import { isBackgroundLoginEnabled } from '@main/helpers/bringToFrontHelper';
import { autoOpenBrowserSwitcher, refreshBrowserSwitcherDocks } from '@main/helpers/browserSwitcherManager';
import { taskManager } from '@main/modules/taskManager';
import { listPages, evaluate, cdpSend, dismissChromeSigninModals } from '@main/flowPool/cdp';
import { MusePluginServer, MUSE_PLUGIN_PORT, type MusePluginClient } from './pluginServer';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import { MUSE_BRIDGE_SCRIPT, MUSE_BRIDGE_HOTPATCH_SCRIPT } from './museBridgeScript';
import { taskRecords } from './taskRecords';
import {
  DEFAULT_AUTO_ASSIGN_CONFIG,
  DEFAULT_BATCH_SEND_CONFIG,
  DEFAULT_PATROL_CONFIG,
  buildDefaultEmployeeOptions,
  computeNextTaskRunAt,
  loadMusePoolStore,
  normalizeDailyTime,
  sanitizeAutoAssignConfig,
  sanitizeBatchSendConfig,
  sanitizePatrolConfig,
  saveMusePoolStore,
  type MusePendingVerifyRecord,
  type MusePoolPersisted,
} from './store';
import {
  MUSE_ARCHIVE_GROUP_ID,
  type MuseWorkerQuota,
  MUSE_UNGROUPED_ID,
  type MuseAccountGroup,
  type MuseArchiveKind,
  type MuseArchivedWorkerRecord,
  type MuseAutoAssignConfig,
  type MuseAutoAssignJobStatus,
  type MuseAutoAssignLogEntry,
  type MuseAutoAssignSlotStatus,
  type MuseBatchJobStatus,
  type MuseBatchSendConfig,
  type MuseBatchSendJobStatus,
  type MuseBatchSendLogEntry,
  type MuseBatchSendSlotStatus,
  type MuseBatchWaitMode,
  type MuseGroupSentLogItem,
  type MuseImageAttachment,
  type MusePatrolConfig,
  type MusePatrolJobStatus,
  type MusePatrolLogEntry,
  type MusePatrolWorkerState,
  type MusePickedImageItem,
  type MusePoolSettings,
  type MusePoolState,
  type MuseScheduleCloseMode,
  type MuseScheduleClosePolicy,
  type MuseScheduleRefreshMode,
  type MuseScheduleRepeatMode,
  type MuseScheduledTask,
  type MuseScheduledTaskInput,
  type MuseSendResultItem,
  type MuseSheetSyncPreview,
  type MuseSourceMode,
  type MuseTaskSource,
  type MuseWorkerCard,
} from './types';

function execText(cmd: string, args: string[], timeout = 8000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? String(stdout || '') : String(stdout || ''));
    });
  });
}

/**
 * 一次性批量查询连接到 MUSE_PLUGIN_PORT (18198) 的所有客户端远端端口对应的本地进程 PID，
 * 避免 15+ 浏览器同时连入时并发启动十几个 lsof 子进程触发杀毒软件高占用与超时。
 */
async function listClientPidsOnMusePort(): Promise<Map<number, number>> {
  if (process.platform === 'win32') {
    return listWindowsTcpClientPidsForServerPort(MUSE_PLUGIN_PORT);
  }
  const map = new Map<number, number>();
  const out = await execText(
    '/usr/sbin/lsof',
    ['-nP', `-iTCP:${MUSE_PLUGIN_PORT}`, '-sTCP:ESTABLISHED', '-Fpn'],
    10_000,
  );
  let curPid: number | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) {
      curPid = Number(line.slice(1)) || null;
    } else if (line.startsWith('n') && curPid && curPid !== process.pid) {
      const local = line.slice(1).split('->')[0] || '';
      const colonIdx = local.lastIndexOf(':');
      if (colonIdx > 0) {
        const port = Number(local.slice(colonIdx + 1));
        if (port > 0 && port !== MUSE_PLUGIN_PORT) {
          map.set(port, curPid);
        }
      }
    }
  }
  return map;
}

function cleanHtmlNote(raw?: string): string {
  if (!raw) return '';
  return String(raw)
    .replace(/<img[^>]*>/gi, '[图片]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function isHiddenOrderTag(tag: string): boolean {
  return /^[\s\u200B]*ord:/i.test(tag) || tag.startsWith('__ord_');
}

function normalizeSoftwareGroupList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || ['全部', '未分组', '__ALL__', MUSE_ARCHIVE_GROUP_ID].includes(clean)) continue;
    if (isHiddenOrderTag(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function stripHiddenTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.filter((t) => t && typeof t === 'string' && !isHiddenOrderTag(t));
}

function employeeSortRank(name: string): number {
  if (!name) return 999999;
  const m = name.match(/(\d+)/);
  if (m) return parseInt(m[1], 10);
  return 500000;
}

interface ChromeRunningInfo {
  pid: number;
  userDataDir: string;
  folderName: string;
  debugPort: number | null;
}

interface ClientBindingInfo {
  pid?: number;
  userDataDir?: string;
  accountId?: number;
  email?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isMusePageUrl(url?: string): boolean {
  const u = String(url || '').trim();
  if (!u) return false;
  if (/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(u)) return true;
  if (/^https?:\/\/accounts\.google\.com\//i.test(u) && (/muse\.ai/i.test(u) || /muse%2eai/i.test(u))) {
    return true;
  }
  return false;
}

function isBlankOrInternalStartupUrl(url?: string): boolean {
  const u = String(url || '').trim();
  if (!u || u === 'about:blank') return true;
  return /^(chrome:\/\/(newtab|new-tab-page|new-tab-page-third-party|welcome|whats-new)(\/|$|\?)|chrome-search:\/\/|devtools:\/\/|chrome-error:\/\/)/i.test(
    u,
  );
}

function canonicalDirPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function isDedicatedAppProfileDir(userDataDir?: string): boolean {
  const raw = String(userDataDir || '').trim();
  if (!raw) return false;
  try {
    const baseRoot = canonicalDirPath(ensureBaseDataPath());
    const target = canonicalDirPath(raw);
    return target !== baseRoot && target.startsWith(baseRoot + sep);
  } catch {
    return false;
  }
}

function closeCdpPageTarget(port: number, pageId: string, wsUrl?: string, timeoutMs = 2500): Promise<boolean> {
  return new Promise((resolveDone) => {
    if (!port || !pageId) {
      resolveDone(false);
      return;
    }
    const fallbackWsClose = () => {
      if (wsUrl) {
        cdpSend(wsUrl, 'Target.closeTarget', { targetId: pageId }, 2000)
          .then(() => resolveDone(true))
          .catch(() => resolveDone(false));
      } else {
        resolveDone(false);
      }
    };
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: `/json/close/${encodeURIComponent(pageId)}`,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolveDone(true);
          } else {
            fallbackWsClose();
          }
        });
      },
    );
    req.on('error', () => fallbackWsClose());
    req.on('timeout', () => {
      req.destroy();
      fallbackWsClose();
    });
    req.end();
  });
}

function mimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    default:
      return 'image/png';
  }
}

function extFromMime(mime: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('bmp')) return '.bmp';
  return '.png';
}

interface PreparedMuseImage {
  localPath: string;
  name: string;
  mimeType: string;
  base64: string;
}

const MUSE_DELIVERY_FAILED_SUFFIX_RE =
  /(?:^|\n)\s*(?:未确认送达|未確認送達|未确认传送|未確認傳送|未能送达|未能送達|未能传送|未能傳送|无法传送|無法傳送|消息未送达|消息未送達|訊息未送達|訊息未傳送|发送失败|發送失敗|传送失败|傳送失敗|Delivery not confirmed|Not delivered|Unconfirmed delivery|Delivery unconfirmed|Failed to send|Couldn['’]t send(?:\s+message)?)\s*(?:[↻🔄!！]|\s*重试|\s*重試|\s*重新发送|\s*重新發送|\s*重新传送|\s*重新傳送|\s*Retry|\s*Resend)?\s*$/i;

const LEADING_IMAGE_TAG_RE = /^\[🖼️ 图片(?:×\d+)?\]\s*/;

export function isMuseMessageDeliveryFailed(rawMsgText: string, expectedSentText?: string): boolean {
  const trimmedRaw = String(rawMsgText || '').trim();
  if (!trimmedRaw || !MUSE_DELIVERY_FAILED_SUFFIX_RE.test(trimmedRaw)) {
    return false;
  }
  const cleanExpected = String(expectedSentText || '').trim();
  if (cleanExpected && MUSE_DELIVERY_FAILED_SUFFIX_RE.test(cleanExpected)) {
    const rawWithoutSuffix = trimmedRaw
      .replace(LEADING_IMAGE_TAG_RE, '')
      .replace(MUSE_DELIVERY_FAILED_SUFFIX_RE, '')
      .replace(/\s+/g, '');
    const normExpected = cleanExpected.replace(LEADING_IMAGE_TAG_RE, '').replace(/\s+/g, '');
    return rawWithoutSuffix === normExpected;
  }
  return true;
}

export function extractCleanPromptFromFailedBubble(rawMsgText: string): {
  text: string;
  hadImageTag: boolean;
} {
  const raw = String(rawMsgText || '').trim();
  const hadImageTag = LEADING_IMAGE_TAG_RE.test(raw);
  const text = raw
    .replace(LEADING_IMAGE_TAG_RE, '')
    .replace(MUSE_DELIVERY_FAILED_SUFFIX_RE, '')
    .trim();
  return { text, hadImageTag };
}

const MUSE_TRANSIENT_SEND_STATUS_RE =
  /(?:^|\n)\s*(?:发送中[….]*|發送中[….]*|传送中[….]*|傳送中[….]*|正在发送[….]*|正在發送[….]*|正在传送[….]*|正在傳送[….]*|已发送|已發送|已传送|已傳送|已送达|已送達|Sending[….]*|Delivered)\s*$/i;

export function doesMuseUserBubbleMatchPrompt(
  rawMsgText: string,
  expectedText: string,
  hasImages = false,
): boolean {
  const { text: withoutFail, hadImageTag } = extractCleanPromptFromFailedBubble(rawMsgText);
  const cleanBubble = withoutFail.replace(MUSE_TRANSIENT_SEND_STATUS_RE, '').trim();
  const bNorm = cleanBubble.replace(/\s+/g, '');
  const eNorm = String(expectedText || '').trim().replace(/\s+/g, '');

  if (!eNorm) {
    return Boolean(hasImages && hadImageTag);
  }
  if (!bNorm) {
    return false;
  }
  if (bNorm === eNorm) {
    return true;
  }

  const hasUrl = /https?:\/\//i.test(expectedText);
  if (hasUrl || eNorm.length >= 24) {
    const prefixLen = Math.min(eNorm.length, 24);
    if (
      bNorm.startsWith(eNorm.slice(0, prefixLen)) &&
      bNorm.length >= Math.floor(Math.min(eNorm.length, 3800) * 0.75)
    ) {
      return true;
    }
    if (hasUrl) {
      const bNoProto = bNorm.replace(/https?:\/\//gi, '');
      const eNoProto = eNorm.replace(/https?:\/\//gi, '');
      const protoPrefixLen = Math.min(eNoProto.length, 24);
      if (
        eNoProto &&
        bNoProto.startsWith(eNoProto.slice(0, protoPrefixLen)) &&
        bNoProto.length >= Math.floor(Math.min(eNoProto.length, 3800) * 0.75)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isMuseAssistantErrorReply(rawMsgText: string): boolean {
  const txt = String(rawMsgText || '').replace(/\s+/g, ' ').trim();
  if (!txt || txt.length > 220) return false;
  return /^(?:出了点问题|出了點問題|发生错误|發生錯誤|出错了|出錯了|生成失败|生成失敗|产生失败|無法回覆|无法回复|请求失败|請求失敗|请求过于频繁|請求過於頻繁|网络错误|網路錯誤|连接中断|連線中斷|服务器错误|伺服器錯誤|请稍后再试|請稍後再試|Something went wrong|Failed to generate|Unable to respond|Unable to generate|Network error|Rate limit(?:ed)?|Too many requests|Please try again(?:\s+later)?)[.。!！…\s]*(?:重试|重試|Retry|Try again)?[.。!！\s]*$/i.test(
    txt,
  );
}

export function findMatchingNewUserBubble(params: {
  messages: Array<{ id: string; role: string; text: string; pending?: boolean; deliveryFailed?: boolean }>;
  expectedText: string;
  hasImages?: boolean;
  baselineMsgIds: Set<string>;
  baselineCount: number;
}): {
  index: number;
  msg: { id: string; role: string; text: string; pending?: boolean; deliveryFailed?: boolean };
  pending: boolean;
  deliveryFailed: boolean;
  hasAssistantAfter: boolean;
} | null {
  const msgs = Array.isArray(params.messages) ? params.messages : [];
  const startBound = Math.max(0, msgs.length - 8);
  for (let idx = msgs.length - 1; idx >= startBound; idx--) {
    const m = msgs[idx];
    if (!m) continue;
    if (m.id && params.baselineMsgIds.has(m.id)) {
      break;
    }
    if (params.baselineMsgIds.size === 0 && msgs.length - 1 - idx > 3) {
      continue;
    }
    if (m.role !== 'user') continue;
    const isNew = m.id
      ? !params.baselineMsgIds.has(m.id)
      : msgs.length > params.baselineCount && idx >= params.baselineCount;
    if (!isNew) continue;
    if (msgs.slice(idx + 1).some((after) => Boolean(after.id && params.baselineMsgIds.has(after.id)))) {
      continue;
    }
    if (!doesMuseUserBubbleMatchPrompt(m.text, params.expectedText, Boolean(params.hasImages))) {
      continue;
    }
    const deliveryFailed =
      Boolean(m.deliveryFailed) || isMuseMessageDeliveryFailed(m.text, params.expectedText);
    return {
      index: idx,
      msg: m,
      pending: !deliveryFailed && Boolean(m.pending),
      deliveryFailed,
      hasAssistantAfter: msgs
        .slice(idx + 1)
        .some((after) => after.role === 'assistant' && (!after.id || !params.baselineMsgIds.has(after.id))),
    };
  }
  return null;
}

function prepareMuseAttachments(images?: MuseImageAttachment[]): PreparedMuseImage[] {
  if (!Array.isArray(images) || images.length === 0) return [];
  const uploadDir = join(tmpdir(), 'hedra-muse-uploads');
  try {
    mkdirSync(uploadDir, { recursive: true });
  } catch {}

  const out: PreparedMuseImage[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img) continue;
    try {
      if (img.path && existsSync(img.path)) {
        const buf = readFileSync(img.path);
        const ext = extname(img.path) || '.png';
        const mimeType = img.mimeType || mimeFromExt(ext);
        const name = img.name || basename(img.path) || `image_${i + 1}${ext}`;
        out.push({
          localPath: img.path,
          name,
          mimeType,
          base64: buf.toString('base64'),
        });
        continue;
      }
      if (img.dataUrl) {
        const raw = String(img.dataUrl).trim();
        const match = raw.match(/^data:([^;,]+)?(?:;base64)?,(.*)$/i);
        const mimeType = (match?.[1] || img.mimeType || 'image/png').trim();
        const base64 = (match ? match[2] : raw).trim();
        if (!base64) continue;
        const buf = Buffer.from(base64, 'base64');
        const ext = extname(img.name || '') || extFromMime(mimeType);
        const safeBase = (img.name || `paste_${i + 1}${ext}`).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_');
        const finalName = safeBase.endsWith(ext) ? safeBase : `${safeBase}${ext}`;
        const localPath = join(
          uploadDir,
          `muse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${finalName}`,
        );
        writeFileSync(localPath, buf);
        out.push({
          localPath,
          name: finalName,
          mimeType,
          base64,
        });
      }
    } catch {}
  }
  return out;
}

function buildRespondApprovalExpr(decision: 'allow' | 'reject', preferAlwaysAllow = false): string {
  const mode = decision === 'reject' ? 'reject' : 'allow';
  const preferAlways = Boolean(preferAlwaysAllow);
  return `(async () => {
    const mode = ${JSON.stringify(mode)};
    const preferAlways = ${JSON.stringify(preferAlways)};
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const collectCandidates = () => {
      const scopes = [
        document.querySelector('[data-hatch-chat-content="true"]'),
        document.querySelector('[data-hatch-composer-root="true"]'),
        document.querySelector('[role="dialog"]'),
        document.body,
      ].filter(Boolean);
      const seen = new Set();
      const candidates = [];
      for (const sc of scopes) {
        const list = Array.from(sc.querySelectorAll('button, [role="button"]')).reverse();
        for (const b of list) {
          if (seen.has(b)) continue;
          seen.add(b);
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (!txt || txt.length > 48) continue;
          candidates.push({ btn: b, txt });
        }
      }
      return candidates;
    };
    const negRe = /(不允许|不允許|不核准|不准许|不准許|不同意|拒绝|拒絕|驳回|駁回|禁止|disallow|don't allow|deny|reject|decline)/i;
    const pickDecisionBtn = (candidates) => {
      if (mode === 'allow') {
        const primaryRe = /^(允许|允許|核准|批准|准许|准許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|核准一次|同意|确认|確認|Allow|Allow once|Approve|Confirm)$/i;
        const alwaysRe = /^(始终允许|始終允許|总是允许|總是允許|一律允许|一律允許|永远允许|永遠允許|始终核准|始終核准|Always allow)/i;
        const containsAllowRe = /(允许|允許|核准|准许|准許|\\ballow\\b|\\bapprove\\b)/i;
        return preferAlways
          ? (candidates.find((c) => alwaysRe.test(c.txt) && !negRe.test(c.txt)) ||
             candidates.find((c) => primaryRe.test(c.txt)) ||
             candidates.find((c) => containsAllowRe.test(c.txt) && !negRe.test(c.txt)))
          : (candidates.find((c) => primaryRe.test(c.txt)) ||
             candidates.find((c) => alwaysRe.test(c.txt) && !negRe.test(c.txt)) ||
             candidates.find((c) => containsAllowRe.test(c.txt) && !negRe.test(c.txt)));
      }
      const rejectRe = /^(拒绝|拒絕|不允许|不允許|不核准|不同意|驳回|駁回|Deny|Reject|Decline|Don't allow)$/i;
      return candidates.find((c) => rejectRe.test(c.txt)) || candidates.find((c) => negRe.test(c.txt));
    };

    let hit = pickDecisionBtn(collectCandidates());
    if (!hit) {
      const reviewRe = /^(审核|審核|检阅|檢閱|审阅|審閱|查看审核|查看審核|查看检阅|查看檢閱|去审核|去檢閱|Review|Review task|Review work)$/i;
      const reviewScopes = [
        document.querySelector('[data-hatch-composer-root="true"]'),
        document.querySelector('[data-hatch-composer-chrome="true"]'),
        document.querySelector('[data-hatch-composer-lock-status]'),
        document.querySelector('[data-hatch-chat-content="true"]'),
        document.body,
      ].filter(Boolean);
      let reviewBtn = null;
      for (const sc of reviewScopes) {
        const btns = Array.from(sc.querySelectorAll('button, [role="button"], a'));
        for (const b of btns) {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (reviewRe.test(txt)) {
            reviewBtn = b;
            break;
          }
        }
        if (reviewBtn) break;
      }
      if (reviewBtn) {
        reviewBtn.click();
        for (let w = 0; w < 8; w++) {
          await sleepMs(120);
          hit = pickDecisionBtn(collectCandidates());
          if (hit) break;
        }
      }
    }

    if (hit) {
      hit.btn.click();
      return { ok: true, buttonText: hit.txt };
    }
    return {
      ok: false,
      error: mode === 'allow' ? '页面上未找到可点击的「允许」按钮（可能已处理）' : '页面上未找到可点击的「拒绝」按钮（可能已处理）',
    };
  })()`;
}

function buildProbeSendHealthExpr(): string {
  return `(() => {
    let composerLocked = false;
    let approvalHint = '';
    const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
    if (lockEl) {
      const r = lockEl.getBoundingClientRect();
      const t = (lockEl.innerText || lockEl.textContent || '').replace(/\\s+/g, ' ').trim();
      if (r.width > 0 && r.height > 0 && t) {
        composerLocked = true;
        approvalHint = t.slice(0, 80);
      }
    }
    const composerRoot =
      document.querySelector('[data-hatch-composer-root="true"]') ||
      document.querySelector('[data-hatch-composer-chrome="true"]');
    if (composerRoot) {
      const rootTxt = (composerRoot.innerText || composerRoot.textContent || '').replace(/\\s+/g, ' ').trim();
      const lockMatch = rootTxt.match(
        /((?:\\d+|一|两|兩|二|三|多)\\s*[项項]?(?:任务|任務|工作|操作|请求|請求)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准|确认|確認)|(?:任务|任務|工作)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|等待(?:审核|審核|检阅|檢閱|批准|核准|您批准|您核准)|(?:请求|請求)(?:权限|權限)|(?:tasks?|items?|jobs?)\\s+needs?\\s+(?:review|approval)|needs?\\s+(?:review|approval)|approval\\s+required)/i,
      );
      if (lockMatch) {
        composerLocked = true;
        if (!approvalHint) approvalHint = lockMatch[0];
      }
      if (!composerLocked) {
        const btns = composerRoot.querySelectorAll('button, [role="button"], a');
        for (const b of btns) {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
          const br = b.getBoundingClientRect();
          if (br.width <= 0 || br.height <= 0) continue;
          const bt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
          if (/^(审核|審核|检阅|檢閱|审阅|審閱|查看审核|查看審核|查看检阅|查看檢閱|Review|Review task|Review work)$/i.test(bt)) {
            composerLocked = true;
            if (!approvalHint) approvalHint = rootTxt.slice(0, 60) || (bt === '檢閱' ? '一項工作需要檢閱' : '一项任务需要审核');
            break;
          }
        }
      }
    }

    let hasRetryButton = false;
    let retryHint = '';
    const chatScope =
      document.querySelector('[data-hatch-chat-content="true"]') ||
      document.querySelector('main') ||
      document.body;
    if (chatScope) {
      const explicitTextRe = /^(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|再试一次|再試一次|Retry|Try again|Resend)$/i;
      const attrRetryRe = /(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|\\bretry\\b|\\bresend\\b|try again)/i;
      const regenExcludeRe = /(重新生成|重新產生|换个回答|換個回答|regenerate)/i;
      const errCtxRe =
        /(未确认送达|未確認送達|未確認傳送|未送达|未送達|未能傳送|無法傳送|发送失败|發送失敗|傳送失敗|消息未发送|訊息未送達|訊息未傳送|出错|錯誤|發生錯誤|出了点问题|出了點問題|生成失败|生成失敗|產生失敗|响应失败|回應失敗|请求失败|請求失敗|网络错误|網路錯誤|连接中断|連線中斷|Delivery not confirmed|Not delivered|Unconfirmed delivery|Something went wrong|Failed to send|Message failed|Network error|Error occurred)/i;
      const btns = Array.from(chatScope.querySelectorAll('button, [role="button"]')).reverse();
      for (const b of btns) {
        if (composerRoot && composerRoot.contains(b)) continue;
        if (b.closest && b.closest('nav, aside, [data-hatch-composer-root="true"], [data-hatch-composer-chrome="true"]')) {
          continue;
        }
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const visTxt = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
        const attrTxt = (
          (b.getAttribute('aria-label') || '') + ' ' +
          (b.getAttribute('title') || '') + ' ' +
          (b.getAttribute('data-testid') || '') + ' ' +
          (b.getAttribute('data-pel-click') || '')
        ).replace(/\\s+/g, ' ').trim();
        if (visTxt && explicitTextRe.test(visTxt)) {
          hasRetryButton = true;
          retryHint = visTxt;
          break;
        }
        if (!visTxt && attrTxt && attrRetryRe.test(attrTxt) && !regenExcludeRe.test(attrTxt)) {
          const inUserRow = Boolean(b.closest && b.closest('[data-message-author-role="user"]'));
          const rowEl =
            (b.closest && (b.closest('[data-message-id]') || b.closest('article') || b.parentElement?.parentElement)) ||
            b.parentElement;
          const rowTxt = rowEl ? (rowEl.innerText || rowEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
          if (inUserRow || errCtxRe.test(rowTxt)) {
            hasRetryButton = true;
            retryHint = attrTxt.slice(0, 32);
            break;
          }
        }
      }
      if (!hasRetryButton) {
        const msgAlerts = Array.from(chatScope.querySelectorAll('[role="alert"]')).slice(-4);
        for (const al of msgAlerts) {
          const ar = al.getBoundingClientRect();
          if (ar.width <= 0 || ar.height <= 0) continue;
          const at = (al.innerText || al.textContent || '').replace(/\\s+/g, ' ').trim();
          if (at && /(未确认送达|未確認送達|Delivery not confirmed|Not delivered|Unconfirmed delivery|Failed to send)/i.test(at)) {
            hasRetryButton = true;
            retryHint = at.slice(0, 40);
            break;
          }
        }
      }
    }
    return { composerLocked, approvalHint, hasRetryButton, retryHint };
  })()`;
}

function buildClickRetryExpr(): string {
  return `(() => {
    const composerRoot =
      document.querySelector('[data-hatch-composer-root="true"]') ||
      document.querySelector('[data-hatch-composer-chrome="true"]');
    const chatScope =
      document.querySelector('[data-hatch-chat-content="true"]') ||
      document.querySelector('main') ||
      document.body;
    if (!chatScope) return { ok: false, error: '未找到聊天内容区域' };
    const explicitTextRe = /^(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|再试一次|再試一次|Retry|Try again|Resend)$/i;
    const attrRetryRe = /(重试|重試|重新发送|重新發送|重新传送|重新傳送|重发|重發|\\bretry\\b|\\bresend\\b|try again)/i;
    const regenExcludeRe = /(重新生成|重新產生|换个回答|換個回答|regenerate)/i;
    const errCtxRe =
      /(未确认送达|未確認送達|未確認傳送|未送达|未送達|未能傳送|無法傳送|发送失败|發送失敗|傳送失敗|消息未发送|訊息未送達|訊息未傳送|出错|錯誤|發生錯誤|出了点问题|出了點問題|生成失败|生成失敗|產生失敗|响应失败|回應失敗|请求失败|請求失敗|网络错误|網路錯誤|连接中断|連線中斷|Something went wrong|Failed to send|Message failed|Network error|Error occurred)/i;
    const btns = Array.from(chatScope.querySelectorAll('button, [role="button"]')).reverse();
    for (const b of btns) {
      if (composerRoot && composerRoot.contains(b)) continue;
      if (b.closest && b.closest('nav, aside, [data-hatch-composer-root="true"], [data-hatch-composer-chrome="true"]')) {
        continue;
      }
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
      const r = b.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const visTxt = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
      const attrTxt = (
        (b.getAttribute('aria-label') || '') + ' ' +
        (b.getAttribute('title') || '') + ' ' +
        (b.getAttribute('data-testid') || '') + ' ' +
        (b.getAttribute('data-pel-click') || '')
      ).replace(/\\s+/g, ' ').trim();
      let matchedLabel = '';
      if (visTxt && explicitTextRe.test(visTxt)) {
        matchedLabel = visTxt;
      } else if (!visTxt && attrTxt && attrRetryRe.test(attrTxt) && !regenExcludeRe.test(attrTxt)) {
        const inUserRow = Boolean(b.closest && b.closest('[data-message-author-role="user"]'));
        const rowEl =
          (b.closest && (b.closest('[data-message-id]') || b.closest('article') || b.parentElement?.parentElement)) ||
          b.parentElement;
        const rowTxt = rowEl ? (rowEl.innerText || rowEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
        if (inUserRow || errCtxRe.test(rowTxt)) {
          matchedLabel = attrTxt.slice(0, 32) || '重试';
        }
      }
      if (matchedLabel) {
        try {
          b.scrollIntoView({ block: 'nearest' });
        } catch {}
        b.click();
        return { ok: true, buttonText: matchedLabel };
      }
    }
    return { ok: false, error: '未找到可点击的重试按钮' };
  })()`;
}

async function cdpUploadAndSendToMuse(
  wsUrl: string,
  localFiles: string[],
  text: string,
  timeoutMs = 24_000,
): Promise<{ ok: boolean; error?: string; composerLocked?: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const finish = (res: { ok: boolean; error?: string; composerLocked?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const p of pending.values()) {
        p.reject(new Error('CDP session closed'));
      }
      pending.clear();
      try {
        ws.close();
      } catch {}
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: '上传图片并发送超时（请检查网络或网页状态）' });
    }, timeoutMs);

    const callCdp = (method: string, params: Record<string, any> = {}): Promise<any> => {
      return new Promise((res, rej) => {
        if (settled || ws.readyState !== WebSocket.OPEN) {
          rej(new Error('CDP WebSocket 未连接'));
          return;
        }
        const id = ++seq;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {}
    });

    ws.on('error', (err) => {
      finish({ ok: false, error: `CDP 连接错误: ${err?.message || err}` });
    });

    ws.on('open', async () => {
      try {
        const preHealthRes = await callCdp('Runtime.evaluate', {
          expression: buildProbeSendHealthExpr(),
          returnByValue: true,
        }).catch(() => null);
        const preHealth = preHealthRes?.result?.value;
        if (preHealth?.composerLocked) {
          finish({
            ok: false,
            composerLocked: true,
            error: `当前窗口处于「${preHealth.approvalHint || '一项任务需要审核'}」锁定状态，无法发送图片/消息`,
          });
          return;
        }

        let doc = await callCdp('DOM.getDocument', { depth: 1 });
        let rootNodeId = doc?.root?.nodeId;
        if (!rootNodeId) {
          finish({ ok: false, error: '无法读取页面 DOM 根节点' });
          return;
        }

        const fileSelector =
          '[data-hatch-composer-chrome="true"] input[type="file"], [data-hatch-composer-root="true"] input[type="file"], input[type="file"]';
        let qRes = await callCdp('DOM.querySelector', { nodeId: rootNodeId, selector: fileSelector });
        let fileNodeId = qRes?.nodeId || 0;

        if (!fileNodeId) {
          await callCdp('Runtime.evaluate', {
            expression: `(() => {
              const btn = document.querySelector('[data-pel-click="chat_tap_attachment"], button[aria-label*="附加"], button[aria-label*="Attach"]');
              if (btn) btn.click();
            })()`,
            returnByValue: true,
          }).catch(() => {});
          await sleep(260);
          doc = await callCdp('DOM.getDocument', { depth: 1 });
          rootNodeId = doc?.root?.nodeId;
          qRes = await callCdp('DOM.querySelector', { nodeId: rootNodeId, selector: fileSelector });
          fileNodeId = qRes?.nodeId || 0;
        }

        if (!fileNodeId) {
          finish({ ok: false, error: '未在 muse.ai 输入栏找到图片上传控件 input[type="file"]' });
          return;
        }

        await callCdp('DOM.setFileInputFiles', {
          nodeId: fileNodeId,
          files: localFiles,
        });

        const evalRes = await callCdp('Runtime.evaluate', {
          awaitPromise: true,
          returnByValue: true,
          expression: `(async () => {
            const cleanText = ${JSON.stringify(text || '')};
            const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
            const fileInput = document.querySelector(${JSON.stringify(fileSelector)});
            if (fileInput) {
              fileInput.dispatchEvent(new Event('input', { bubbles: true }));
              fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            }
            await sleepMs(380);

            const findComposer = (allowPrehydration) => {
              const hydratedRoot = document.querySelector(
                '[data-hatch-composer-chrome="true"] textarea:not([data-hatch-composer-prehydration-input])',
              );
              if (hydratedRoot) {
                const rr = hydratedRoot.getBoundingClientRect();
                if (rr.width > 40 && rr.height > 12) return hydratedRoot;
              }
              const sels = [
                '[data-hatch-composer-chrome="true"] textarea',
                '[data-hatch-composer-chrome="true"] [contenteditable="true"]',
                'textarea',
                '[role="textbox"][contenteditable="true"]',
                ...(allowPrehydration ? ['textarea[data-hatch-composer-prehydration-input="true"]'] : []),
              ];
              for (const s of sels) {
                const list = document.querySelectorAll(s);
                for (const el of list) {
                  if (!allowPrehydration && el.hasAttribute && el.hasAttribute('data-hatch-composer-prehydration-input')) {
                    continue;
                  }
                  const r = el.getBoundingClientRect();
                  if (r.width > 40 && r.height > 12) return el;
                }
              }
              return null;
            };

            let input = findComposer(false);
            for (let ci = 0; !input && ci < 20; ci++) {
              await sleepMs(200);
              input = findComposer(false);
            }
            if (!input) input = findComposer(true);
            if (cleanText && input) {
              input.focus();
              if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
                const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                if (desc && desc.set) desc.set.call(input, cleanText);
                else input.value = cleanText;
                input.dispatchEvent(new InputEvent('input', { bubbles: true, data: cleanText, inputType: 'insertText' }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
              } else {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(input);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand('insertText', false, cleanText);
                input.dispatchEvent(new InputEvent('input', { bubbles: true, data: cleanText, inputType: 'insertText' }));
              }
              await sleepMs(180);
            }

            const findReadySendBtn = (allowRightmostFallback) => {
              const root =
                document.querySelector('[data-hatch-composer-chrome="true"]') ||
                (input && (input.closest('form') || input.parentElement?.parentElement)) ||
                document.body;
              const btns = Array.from(root.querySelectorAll('button, [role="button"]'));
              const valid = [];
              for (const b of btns) {
                if (b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
                const r = b.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const pel = (b.getAttribute('data-pel-click') || '').trim();
                const label = (
                  (b.getAttribute('aria-label') || '') + ' ' +
                  (b.getAttribute('title') || '') + ' ' +
                  (b.getAttribute('data-testid') || '') + ' ' +
                  (b.innerText || '')
                ).trim();
                if (
                  pel === 'chat_tap_attachment' ||
                  pel === 'chat_stop_response' ||
                  /附加|上传|上傳|添加文件|新增檔案|图片|圖片|语音|語音|麦克风|麥克風|录音|錄音|停止|移除|删除|刪除|关闭|關閉|取消|审核|審核|检阅|檢閱|审阅|審閱|查看|批准|核准|准许|准許|允许|允許|拒绝|拒絕|同意|确认|確認|重试|重試|重发|重發|重新传送|重新傳送|Attach|Upload|Voice|Mic|Stop|Remove|Delete|Close|Cancel|Review|Approve|Allow|Deny|Reject|Retry/i.test(label)
                ) {
                  continue;
                }
                if (pel === 'chat_tap_send' || b.type === 'submit' || /发送|發送|传送|傳送|送出|Send|Submit/i.test(label)) {
                  return b;
                }
                if (r.width >= 26 && r.height >= 26) {
                  valid.push({ btn: b, right: r.right, bottom: r.bottom });
                }
              }
              if (allowRightmostFallback && valid.length > 0) {
                valid.sort((a, b) => (Math.abs(b.bottom - a.bottom) > 14 ? b.bottom - a.bottom : b.right - a.right));
                return valid[0].btn;
              }
              return null;
            };

            const checkLocked = () => {
              const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
              if (lockEl) {
                const lr = lockEl.getBoundingClientRect();
                const lt = (lockEl.innerText || lockEl.textContent || '').replace(/\\s+/g, ' ').trim();
                if (lr.width > 0 && lr.height > 0 && lt) return lt.slice(0, 60);
              }
              const cRoot =
                document.querySelector('[data-hatch-composer-root="true"]') ||
                document.querySelector('[data-hatch-composer-chrome="true"]');
              if (cRoot) {
                const ct = (cRoot.innerText || cRoot.textContent || '').replace(/\\s+/g, ' ').trim();
                const m = ct.match(/((?:\\d+|一|两|兩|二|三|多)\\s*[项項]?(?:任务|任務|工作|操作|请求|請求)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|(?:任务|任務|工作)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|等待(?:审核|審核|检阅|檢閱|批准|核准)|(?:tasks?|items?|jobs?)\\s+needs?\\s+(?:review|approval)|approval\\s+required)/i);
                if (m) return m[0];
              }
              return '';
            };

            const lockedNow = checkLocked();
            if (lockedNow) {
              return {
                ok: false,
                composerLocked: true,
                error: '当前窗口处于「' + lockedNow + '」锁定状态，无法发送图片/消息',
              };
            }

            let sendBtn = null;
            for (let attempt = 0; attempt < 65; attempt++) {
              const lk = checkLocked();
              if (lk) {
                return {
                  ok: false,
                  composerLocked: true,
                  error: '当前窗口处于「' + lk + '」锁定状态，无法发送图片/消息',
                };
              }
              sendBtn = findReadySendBtn(attempt >= 4);
              if (sendBtn) break;
              await sleepMs(200);
            }

            if (!sendBtn) {
              const lk = checkLocked();
              if (lk) {
                return {
                  ok: false,
                  composerLocked: true,
                  error: '当前窗口处于「' + lk + '」锁定状态，无法发送图片/消息',
                };
              }
              return { ok: false, error: '图片已填入，但等待发送按钮解锁超时（可切窗口查看）' };
            }

            const preMsgCount = document.querySelectorAll('[data-message-id]').length;
            sendBtn.click();
            await sleepMs(260);
            if (cleanText && input && (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') && input.value.trim() === cleanText.trim()) {
              const evInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
              input.dispatchEvent(new KeyboardEvent('keydown', evInit));
              input.dispatchEvent(new KeyboardEvent('keyup', evInit));
            }
            let submitted = false;
            for (let si = 0; si < 12; si++) {
              await sleepMs(120);
              const curInput = findComposer(true) || input;
              const cleared =
                curInput && (curInput.tagName === 'TEXTAREA' || curInput.tagName === 'INPUT')
                  ? curInput.value.trim() === ''
                  : true;
              const grew = document.querySelectorAll('[data-message-id]').length > preMsgCount;
              const stopBtnVisible = Boolean(
                document.querySelector('[data-hatch-composer-chrome="true"] button[data-pel-click="chat_stop_response"]'),
              );
              const sendGone = !findReadySendBtn(false);
              if (cleared && (grew || sendGone || stopBtnVisible)) {
                submitted = true;
                break;
              }
            }
            if (!submitted) {
              const curInput = findComposer(true) || input;
              if (curInput && (curInput.tagName === 'TEXTAREA' || curInput.tagName === 'INPUT') && curInput.value.trim()) {
                try {
                  const proto =
                    curInput.tagName === 'TEXTAREA'
                      ? window.HTMLTextAreaElement.prototype
                      : window.HTMLInputElement.prototype;
                  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                  if (desc && desc.set) desc.set.call(curInput, '');
                  else curInput.value = '';
                  curInput.dispatchEvent(
                    new InputEvent('input', { bubbles: true, data: '', inputType: 'deleteContentBackward' }),
                  );
                  curInput.dispatchEvent(new Event('change', { bubbles: true }));
                } catch {}
              }
              return { ok: false, error: '图片或消息未成功提交，请重试' };
            }
            return { ok: true };
          })()`,
        });

        const val = evalRes?.result?.value;
        if (val?.ok) {
          finish({ ok: true });
        } else {
          finish({
            ok: false,
            composerLocked: Boolean(val?.composerLocked),
            error: val?.error || evalRes?.exceptionDetails?.text || '图片发送未确认',
          });
        }
      } catch (e: any) {
        finish({ ok: false, error: String(e?.message || e || '图片上传失败') });
      }
    });
  });
}

/** Muse 状态是否已准备好可以发消息（旧插件/Chrome 没有状态字段时视为就绪，保持原行为） */
export function isMuseStageReady(stage?: string): boolean {
  if (!stage) return true;
  return stage === 'ready' || stage === 'unknown' || stage === 'approval';
}

const MUSE_STAGE_LABEL: Record<string, string> = {
  loading: '页面加载中',
  warming: '正在预热',
  connecting: '正在连接',
  disconnected: '已断开连接',
  error: '连接错误',
  out_of_credits: '已用完使用额度',
};

class MusePoolManager {
  private server = new MusePluginServer();
  private firefoxSendQueues = new Map<string, Promise<void>>();

  /** 同一火狐窗口内逐个激活目标标签并完成发送，避免后台页面冻结或互相抢占。 */
  private async sendPromptViaPlugin(clientId: string, params: any, timeoutMs: number): Promise<any> {
    const client = this.server.clients.get(clientId);
    // 新版插件（1.4.0+）带后台保活补丁并上报 Muse 状态：状态已就绪时直接在后台发送，不切标签、不排队；
    // 直接发送失败（或状态未就绪）再回退到「切到前台 → 等就绪 → 发送」的老流程。
    if (client?.ffInstanceId && typeof client.museStage === 'string' && isMuseStageReady(client.museStage)) {
      const direct = await this.server.call(clientId, 'send_prompt', params, timeoutMs).catch((e: any) => ({
        ok: false,
        error: String(e?.message || e),
      }));
      // 成功、审核锁、或超时（可能其实已发出）都不再回退重发，避免重复发送
      if (direct?.ok || direct?.composerLocked || /超时|timeout/i.test(String(direct?.error || ''))) return direct;
    }
    return this.sendPromptViaPluginWithActivate(clientId, params, timeoutMs);
  }

  /** 老流程：同一火狐窗口内逐个激活目标标签，等 Muse 状态就绪后再发送 */
  private async sendPromptViaPluginWithActivate(clientId: string, params: any, timeoutMs: number): Promise<any> {
    const client = this.server.clients.get(clientId);
    let ffInstanceId = client?.ffInstanceId;
    let ffTabId = client?.ffTabId;
    if (!ffInstanceId || !ffTabId) {
      const meta = this.clientMeta.get(clientId);
      const ffAccId =
        meta?.accountId ??
        (client?.ffInstanceId
          ? firefoxPoolManager.findAccountIdByContainer(
              client.ffInstanceId,
              client.ffCookieStoreId,
              client.ffContainerName,
            )
          : undefined);
      if (ffAccId && firefoxPoolManager.isFirefoxAccount(ffAccId)) {
        const ffLive = firefoxPoolManager.findLiveTabForAccount(ffAccId);
        if (ffLive?.tab?.tabId) {
          ffInstanceId = ffLive.ffInstanceId;
          ffTabId = ffLive.tab.tabId;
        }
      }
    }
    if (!ffInstanceId || !ffTabId) {
      return this.server.call(clientId, 'send_prompt', params, timeoutMs);
    }
    const instanceId = ffInstanceId;
    const previous = this.firefoxSendQueues.get(instanceId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.firefoxSendQueues.set(instanceId, current);
    await previous;
    try {
      const latest = this.server.clients.get(clientId);
      const targetTabId = (latest?.ffInstanceId === instanceId && latest?.ffTabId) || ffTabId;
      if (!targetTabId) {
        throw new Error('火狐页面连接已变化，请重新打开后重试');
      }
      const activated = await firefoxPoolManager.pulseTabInInstance(instanceId, targetTabId);
      if (!activated) throw new Error('无法激活火狐标签页，消息未发送');
      await sleep(850);
      // 新版插件会上报 Muse 状态：还在加载/预热/连接中时继续等（最多 30 秒），而不是固定 0.85 秒就发
      const stageDeadline = Date.now() + 30_000;
      while (Date.now() < stageDeadline) {
        const cur = this.server.clients.get(clientId);
        if (!cur || typeof cur.museStage !== 'string' || isMuseStageReady(cur.museStage)) break;
        await sleep(500);
      }
      return await this.server.call(clientId, 'send_prompt', params, timeoutMs);
    } finally {
      release();
      if (this.firefoxSendQueues.get(instanceId) === current) this.firefoxSendQueues.delete(instanceId);
    }
  }
  private store: MusePoolPersisted = loadMusePoolStore();
  private serverError = '';
  private started = false;
  private scanTimer: NodeJS.Timeout | null = null;
  private scheduleTickTimer: NodeJS.Timeout | null = null;
  private runningScheduledIds = new Set<string>();
  private runningStageById = new Map<string, string>();
  private cancelledRunTokenById = new Map<string, number>();
  private batchJobsByGroup = new Map<string, MuseBatchJobStatus>();
  private batchCancelTokenByGroup = new Map<string, number>();
  private scanning = false;
  private emitTimer: NodeJS.Timeout | null = null;

  private clientMeta = new Map<string, ClientBindingInfo>();
  private resolvingClients = new Set<string>();
  private batchResolveTimer: NodeJS.Timeout | null = null;
  private batchResolvingPromise: Promise<void> | null = null;
  private injectedPages = new Map<string, number>();
  private hotPatchedPids = new Set<number>();
  private chromesCache: { at: number; list: ChromeRunningInfo[] } | null = null;
  private chromesPending: Promise<ChromeRunningInfo[]> | null = null;
  private accountLookupCache: {
    at: number;
    data: {
      accounts: any[];
      metaMap: Record<number, { tags: string[]; note: string }>;
      categories: string[];
      softwareGroups: string[];
      dirToAcc: Map<string, { id: number; email: string }>;
      dirLowerToAcc: Map<string, { id: number; email: string }>;
      folderToAcc: Map<string, { id: number; email: string }>;
      emailToAcc: Map<string, { id: number; email: string }>;
    };
  } | null = null;
  private accountLookupPending: Promise<NonNullable<MusePoolManager['accountLookupCache']>['data']> | null = null;
  private cdpActivityByPid = new Map<
    number,
    { working: boolean; typingBubble: boolean; approvalHint: string; approvalDetail: string }
  >();
  private lastAutoApproveAtByPid = new Map<number, number>();
  private lastAutoApproveAtByClient = new Map<string, number>();
  private lastSigninModalSweepByPid = new Map<number, number>();
  private workingSinceByKey = new Map<string, number>();
  private optimisticWorkingUntilByKey = new Map<string, number>();
  private lastRememberSaveAt = 0;
  private sendStatusMap = new Map<string, { lastSendError?: string; lastSentText?: string; lastSentAt?: number }>();
  private autoAssignJob: MuseAutoAssignJobStatus | null = null;
  private autoAssignAbort = false;
  private autoAssignSkipKeys = new Set<string>();
  private autoAssignStageByKey = new Map<string, string>();
  private lastAutoAssignBridgeScanAt = 0;
  private batchSendJob: MuseBatchSendJobStatus | null = null;
  private batchSendAbort = false;
  private batchSendSkipKeys = new Set<string>();
  private batchSendStageByKey = new Map<string, string>();
  private lastBatchSendImages: MuseImageAttachment[] = [];
  private pendingAutoLockKeys = new Set<string>();
  private patrolJob: MusePatrolJobStatus | null = null;
  private patrolAbort = false;
  private patrolCloseOnStop = true;
  private patrolSkipWaveNow = false;
  private patrolStageByKey = new Map<string, string>();
  private lastSentPayloadByKey = new Map<
    string,
    { text: string; preparedImages: PreparedMuseImage[]; runId?: string; sentAt: number }
  >();
  private activeSendConfirmKeys = new Set<string>();
  private autoRecoverInFlightByKey = new Set<string>();
  private ignoredInitialUndeliveredMsgKeys = new Set<string>();
  private autoRecoveredSignatures = new Map<string, number>();
  private sheetTabGidCache = new Map<
    string,
    { fetchedAt: number; tabs: Array<{ title: string; gid: string }> }
  >();

  constructor() {
    taskRecords.setOnChange(() => this.scheduleEmit());
    this.hydrateInstanceMapFromBindings();
    this.server.on('connect', (c: MusePluginClient) => {
      if (c.clientRole === 'firefox_controller') return;
      this.resolvingClients.add(c.id);
      this.scheduleBatchResolveClients();
      this.scheduleEmit();
    });
    this.server.on('update', (c: MusePluginClient, eventType?: string) => {
      if (c.clientRole === 'firefox_controller') {
        this.scheduleEmit();
        return;
      }
      if (c.ffInstanceId && (c.hasComposer || c.loginRequired)) {
        const accountId = firefoxPoolManager.findAccountIdByContainer(c.ffInstanceId, c.ffCookieStoreId, c.ffContainerName);
        if (accountId && c.loginRequired && firefoxPoolManager.getBinding(accountId)?.museLoginStatus !== 'login_required') {
          firefoxPoolManager.markAccountMuseSynced(accountId, false);
        } else if (accountId && c.hasComposer && !c.loginRequired && !firefoxPoolManager.getBinding(accountId)?.museSyncedAt) {
          firefoxPoolManager.markAccountMuseSynced(accountId, true);
        }
      }
      const meta = this.clientMeta.get(c.id);
      if (!meta || (!meta.accountId && !meta.userDataDir)) {
        this.tryFastBindClient(c);
        if (!this.clientMeta.get(c.id)?.pid && !c.ffInstanceId) {
          this.scheduleBatchResolveClients();
        }
      }
      this.syncSavedEmployeeToClient(c);
      void this.tryAutoConfirmPendingVerifyForClient(c);
      this.maybeAutoRecoverUndeliveredFromSnapshot(c, eventType);
      if (
        c.approvalHint &&
        (c.ffInstanceId || !this.clientMeta.get(c.id)?.pid) &&
        this.store.settings.autoApproveRequests &&
        !(this.patrolJob?.running && !this.patrolJob.paused) &&
        !taskManager.isBrowserBusyInTask({
          accountId: meta?.accountId,
          pid: meta?.pid,
          email: meta?.email,
        })
      ) {
        const now = Date.now();
        if (now - (this.lastAutoApproveAtByClient.get(c.id) || 0) >= 4500) {
          this.lastAutoApproveAtByClient.set(c.id, now);
          void this.server
            .call(c.id, 'respond_approval', { decision: 'allow' }, 4500)
            .then((res) => {
              if (res?.ok) {
                c.approvalHint = '';
                c.working = true;
                this.scheduleEmit();
              }
            })
            .catch(() => {});
        }
      }
      this.scheduleEmit();
    });
    this.server.on('disconnect', (c: MusePluginClient) => {
      this.resolvingClients.delete(c.id);
      this.clientMeta.delete(c.id);
      this.lastAutoApproveAtByClient.delete(c.id);
      this.scheduleEmit();
    });
  }

  /**
   * 从已有的 employeeBindings / rememberedWorkers 中恢复唯一的 instanceId -> accountId 映射，
   * 并清理曾因并发超时误存的「外部浏览器 (M*)」冲突脏记录。
   */
  private hydrateInstanceMapFromBindings() {
    if (!this.store.instanceAccountMap) this.store.instanceAccountMap = {};
    const bindings = this.store.employeeBindings || {};
    const empToAccIds = new Map<string, number[]>();

    for (const [k, emp] of Object.entries(bindings)) {
      if (!emp || !k.startsWith('acc:')) continue;
      const accId = Number(k.slice(4));
      if (!Number.isInteger(accId) || accId <= 0) continue;
      const arr = empToAccIds.get(emp) || [];
      if (!arr.includes(accId)) arr.push(accId);
      empToAccIds.set(emp, arr);
    }
    for (const rem of Object.values(this.store.rememberedWorkers || {})) {
      if (rem?.accountId && rem.instanceId) {
        this.store.instanceAccountMap[rem.instanceId] = rem.accountId;
      }
    }
    let dirty = false;
    for (const [k, emp] of Object.entries(bindings)) {
      if (!emp || !k.startsWith('inst:')) continue;
      const instId = k.slice(5);
      if (!instId || this.store.instanceAccountMap[instId]) continue;
      const owners = empToAccIds.get(emp);
      if (owners && owners.length === 1) {
        this.store.instanceAccountMap[instId] = owners[0];
        dirty = true;
      }
    }
    if (this.store.rememberedWorkers) {
      for (const [k, rem] of Object.entries(this.store.rememberedWorkers)) {
        if (!k.startsWith('inst:')) continue;
        const instId = k.slice(5);
        if (
          this.store.instanceAccountMap[instId] != null ||
          (!rem.userDataDir && /^外部浏览器\s*\(/i.test(rem.email || ''))
        ) {
          delete this.store.rememberedWorkers[k];
          dirty = true;
        }
      }
    }
    if (dirty) {
      saveMusePoolStore(this.store);
    }
  }

  private tryFastBindClient(c: MusePluginClient) {
    if (c.clientRole === 'firefox_controller') return;
    if (c.ffInstanceId) {
      const ffAccId = firefoxPoolManager.findAccountIdByContainer(
        c.ffInstanceId,
        c.ffCookieStoreId,
        c.ffContainerName,
      );
      if (ffAccId != null) {
        const prev = this.clientMeta.get(c.id);
        if (prev?.accountId !== ffAccId) {
          const rem = this.store.rememberedWorkers?.[`acc:${ffAccId}`];
          this.clientMeta.set(c.id, {
            pid: prev?.pid,
            userDataDir: prev?.userDataDir || rem?.userDataDir || '',
            accountId: ffAccId,
            email: prev?.email || rem?.email,
          });
        }
        return;
      }
    }
    if (!c.instanceId) return;
    const knownAccId = this.store.instanceAccountMap?.[c.instanceId];
    if (!knownAccId) return;
    const prev = this.clientMeta.get(c.id);
    if (prev?.accountId === knownAccId) return;
    const rem = this.store.rememberedWorkers?.[`acc:${knownAccId}`];
    this.clientMeta.set(c.id, {
      pid: prev?.pid,
      userDataDir: prev?.userDataDir || rem?.userDataDir || '',
      accountId: knownAccId,
      email: prev?.email || rem?.email,
    });
  }

  private scheduleBatchResolveClients(delayMs = 80) {
    if (this.batchResolveTimer) return;
    this.batchResolveTimer = setTimeout(() => {
      this.batchResolveTimer = null;
      this.resolvePendingClientsBatch().catch(() => {});
    }, delayMs);
  }

  private startPromise: Promise<void> | null = null;

  async ensureStarted(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = (async () => {
        this.started = true;
        const res = await this.server.start();
        this.serverError = res.ok ? '' : (res.error || '启动失败');
        firefoxPoolManager.init(this.server, () => this.scheduleEmit());
        if (!this.scanTimer) {
          this.scanTimer = setInterval(() => {
            this.scanAndBridgeOpenBrowsers().catch(() => {});
          }, 5000);
        }
        if (!this.scheduleTickTimer) {
          this.scheduleTickTimer = setInterval(() => {
            this.tickScheduledTasks().catch(() => {});
          }, 1000);
        }
      })();
    }
    await this.startPromise;
    await this.scanAndBridgeOpenBrowsers().catch(() => {});
  }

  private scheduleEmit() {
    if (this.emitTimer) return;
    const act = getMainWindowActivity();
    if (!act.hasLive) return;
    const delayMs = act.hasVisible ? 900 : 2500;
    this.emitTimer = setTimeout(async () => {
      this.emitTimer = null;
      const liveNow = getMainWindowActivity();
      if (!liveNow.hasLive) return;
      try {
        const st = await this.getState();
        IPC.send('musePoolStateChange', st);
      } catch {}
    }, delayMs);
  }

  private parseChromesFromPsLines(lines: string[]): ChromeRunningInfo[] {
    const list: ChromeRunningInfo[] = [];
    for (const line of lines) {
      if (!line.includes('Chrome') || line.includes(' --type=')) continue;
      const m = line.match(/^\s*(\d+)\s+(?:\d+\s+)?(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const cmd = m[2] || '';
      if (!pid || cmd.includes('chrome_crashpad_handler')) continue;
      const dirMatch = cmd.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|$))/);
      const userDataDir = (dirMatch?.[1] || dirMatch?.[2] || dirMatch?.[3] || '').trim().replace(/\/+$/, '');
      const portMatch = cmd.match(/--remote-debugging-port=(\d+)/);
      const debugPort = portMatch ? Number(portMatch[1]) || null : null;
      if (userDataDir || debugPort) {
        list.push({
          pid,
          userDataDir,
          folderName: userDataDir ? basename(userDataDir).toLowerCase() : '',
          debugPort,
        });
      }
    }
    return list;
  }

  private async listRunningChromes(forceRefresh = false): Promise<ChromeRunningInfo[]> {
    const now = Date.now();
    if (!forceRefresh && this.chromesCache && now - this.chromesCache.at < 3000) {
      return this.chromesCache.list;
    }
    if (this.chromesPending) return this.chromesPending;

    this.chromesPending = (async () => {
      try {
        let list: ChromeRunningInfo[];
        if (process.platform === 'win32') {
          const procs = await listWindowsProcesses(forceRefresh);
          list = [];
          for (const p of procs) {
            if (!/^chrome(\.exe)?$/i.test(p.name)) continue;
            const cmd = p.commandLine || '';
            if (/\s--type=/i.test(cmd) || /chrome_crashpad_handler/i.test(cmd)) continue;
            const userDataDir = extractUserDataDirFromCommand(cmd);
            const portMatch = cmd.match(/--remote-debugging-port=(\d+)/i);
            const debugPort = portMatch ? Number(portMatch[1]) || null : null;
            if (userDataDir || debugPort) {
              list.push({
                pid: p.pid,
                userDataDir,
                folderName: userDataDir ? basename(userDataDir).toLowerCase() : '',
                debugPort,
              });
            }
          }
        } else {
          const out = await execText('/bin/ps', ['-ax', '-o', 'pid=,command='], 6000);
          list = this.parseChromesFromPsLines(out.split('\n'));
        }
        this.chromesCache = { at: Date.now(), list };
        return list;
      } finally {
        this.chromesPending = null;
      }
    })();
    return this.chromesPending;
  }

  /**
   * 扫描本机已打开且带调试端口的 Chrome 窗口：
   * - 对尚未连入 WebSocket 插件通道的窗口，自动热注入 MUSE_BRIDGE_SCRIPT；
   * - 对已连入 WebSocket 的窗口，仅做一次性热补丁（消除旧版胶囊重排死循环），不再每 2 秒轮询 CDP，大幅降低 15+ 窗口时的 CPU 占用！
   */
  async scanAndBridgeOpenBrowsers(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const hasUnresolvedClient = Array.from(this.server.clients.values()).some((c) => {
        const m = this.clientMeta.get(c.id);
        return !m || !m.pid || (!m.accountId && !m.userDataDir);
      });
      if (hasUnresolvedClient) {
        await this.resolvePendingClientsBatch();
      }

      const chromes = await this.listRunningChromes();
      const alivePidSet = new Set(chromes.map((c) => c.pid));
      for (const pid of this.hotPatchedPids) {
        if (!alivePidSet.has(pid)) this.hotPatchedPids.delete(pid);
      }
      for (const pid of this.lastSigninModalSweepByPid.keys()) {
        if (!alivePidSet.has(pid)) this.lastSigninModalSweepByPid.delete(pid);
      }

      const clientsByPid = new Map<number, MusePluginClient[]>();
      const clientsByDirLower = new Map<string, MusePluginClient[]>();
      for (const c of this.server.clients.values()) {
        const m = this.clientMeta.get(c.id);
        if (m?.pid) {
          const arr = clientsByPid.get(m.pid) || [];
          arr.push(c);
          clientsByPid.set(m.pid, arr);
        }
        if (m?.userDataDir) {
          const dk = m.userDataDir.toLowerCase();
          const arr = clientsByDirLower.get(dk) || [];
          arr.push(c);
          clientsByDirLower.set(dk, arr);
        }
      }

      const now = Date.now();
      let workingChanged = false;

      for (const ch of chromes) {
        if (!ch.debugPort) continue;

        // 正在由 TaskManager（如 Chrome 自动注册 Muse / 兑码 / 关联云盘 / Google 登录）操控的浏览器，完全跳过群控后台 CDP 扫描与注入，防止争抢调试端口或误点弹窗
        let mappedEmail = '';
        for (const [em, p] of emailToPidMap.entries()) {
          if (p === ch.pid) {
            mappedEmail = em;
            break;
          }
        }
        if (taskManager.isBrowserBusyInTask({ pid: ch.pid, email: mappedEmail || undefined })) {
          continue;
        }

        // 低频兜底清理（每 8 秒 1 次）：若浏览器因误点「以 XX 的身份继续」弹出了 Chrome 原生空白同步子框（448×392），自动将其销毁而不影响任何正常网页
        if (now - (this.lastSigninModalSweepByPid.get(ch.pid) || 0) >= 8000) {
          this.lastSigninModalSweepByPid.set(ch.pid, now);
          void dismissChromeSigninModals(ch.debugPort, 1200).catch(() => {});
        }

        const boundClients =
          clientsByPid.get(ch.pid) ||
          (ch.userDataDir ? clientsByDirLower.get(ch.userDataDir.toLowerCase()) : undefined) ||
          [];
        const isWsConnected = boundClients.length > 0;
        const hasPendingApproval = boundClients.some((c) => Boolean(c.approvalHint));
        const needsOneTimeHotPatch = isWsConnected && !this.hotPatchedPids.has(ch.pid);

        // 已连上实时 WebSocket 且没有权限审批弹窗、且已完成热补丁的浏览器：直接跳过 CDP 轮询！
        if (isWsConnected && !hasPendingApproval && !needsOneTimeHotPatch) {
          if (this.cdpActivityByPid.has(ch.pid)) {
            this.cdpActivityByPid.delete(ch.pid);
            workingChanged = true;
          }
          continue;
        }

        const pages = await listPages(ch.debugPort, 1500);
        if (needsOneTimeHotPatch && !hasPendingApproval) {
          let allPatched = true;
          for (const p of pages) {
            if (!p.webSocketDebuggerUrl) continue;
            if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(String(p.url || ''))) continue;
            const patchRes = await evaluate(p.webSocketDebuggerUrl, MUSE_BRIDGE_HOTPATCH_SCRIPT, 2000).catch(() => null);
            if (!patchRes || patchRes.status === 'no_pill_yet') {
              allPatched = false;
            } else if (patchRes.status === 'not_loaded') {
              await evaluate(p.webSocketDebuggerUrl, MUSE_BRIDGE_SCRIPT, 4000).catch(() => {});
            }
          }
          if (allPatched) {
            this.hotPatchedPids.add(ch.pid);
          }
          if (this.cdpActivityByPid.has(ch.pid)) {
            this.cdpActivityByPid.delete(ch.pid);
            workingChanged = true;
          }
          continue;
        }

        let anyTabWorking = false;
        let anyTabTypingBubble = false;
        let tabApprovalHint = '';
        let tabApprovalDetail = '';

        for (const p of pages) {
          if (!p.webSocketDebuggerUrl) continue;
          const url = String(p.url || '');
          if (!/^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(url)) continue;

          try {
            if (needsOneTimeHotPatch) {
              await evaluate(p.webSocketDebuggerUrl, MUSE_BRIDGE_HOTPATCH_SCRIPT, 1500).catch(() => {});
              this.hotPatchedPids.add(ch.pid);
            }
            const stateCheck = await evaluate(
              p.webSocketDebuggerUrl,
              `(() => {
                const loaded = Boolean(window.__flowCueMuseBridgeLoaded);
                const typingEl = document.querySelector('[data-testid="hatch-chat-typing-indicator"], [aria-label*="正在输入"], [aria-label*="is typing"]');
                let typingBubble = false;
                if (typingEl) {
                  const tr = typingEl.getBoundingClientRect();
                  if (tr.width > 0 && tr.height > 0) typingBubble = true;
                }
                const root = document.querySelector('[data-hatch-composer-chrome="true"]');
                let composerStop = false;
                if (root) {
                  const btns = root.querySelectorAll('button, [role="button"]');
                  for (const b of btns) {
                    const pel = (b.getAttribute('data-pel-click') || '').trim();
                    const aria = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
                    if (
                      pel === 'chat_stop_response' ||
                      /^(停止|停止任务|停止生成|停止回复|停止响应|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)
                    ) {
                      const r = b.getBoundingClientRect();
                      if (r.width > 0 && r.height > 0 && !b.disabled) { composerStop = true; break; }
                    }
                  }
                }
                const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
                let approvalHint = lockEl ? (lockEl.innerText || lockEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
                if (!approvalHint) {
                  const cRoot = document.querySelector('[data-hatch-composer-root="true"]') || root;
                  if (cRoot) {
                    const ct = (cRoot.innerText || cRoot.textContent || '').replace(/\\s+/g, ' ').trim();
                    const lm = ct.match(/((?:\\d+|一|两|兩|二|三|多)\\s*[项項]?(?:任务|任務|工作|操作|请求|請求)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|(?:任务|任務|工作)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|(?:tasks?|items?|jobs?)\\s+needs?\\s+(?:review|approval)|approval\\s+required)/i);
                    if (lm) approvalHint = lm[0];
                  }
                }
                let approvalDetail = '';
                if (approvalHint) {
                  const allowRe = /^(允许|允許|核准|批准|准许|准許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|同意|Allow|Allow once|Approve)$|^(始终允许|始終允許|总是允许|總是允許|一律允许|一律允許|永远允许|永遠允許|始终核准|始終核准|Always allow)/i;
                  const chatRoot = document.querySelector('[data-hatch-chat-content="true"]') || document.body;
                  const allBtns = Array.from(chatRoot.querySelectorAll('button, [role="button"]')).reverse();
                  for (const b of allBtns) {
                    const br = b.getBoundingClientRect();
                    if (br.width <= 0 || br.height <= 0) continue;
                    const bt = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
                    if (bt && bt.length <= 48 && allowRe.test(bt)) {
                      let cur = b.parentElement;
                      for (let lv = 0; lv < 5 && cur; lv++) {
                        const raw = (cur.innerText || '').replace(/\\s+/g, ' ').trim();
                        if (raw.length > 14 && raw.length <= 420) {
                          approvalDetail = raw
                            .replace(/(允许一次|始终允许|本次允许|仅允许一次|允许|拒绝|不允许|Allow once|Always allow|Allow|Deny|Reject)/gi, ' ')
                            .replace(/\\s+/g, ' ')
                            .trim()
                            .slice(0, 150);
                          break;
                        }
                        cur = cur.parentElement;
                      }
                      if (approvalDetail) break;
                    }
                  }
                }
                return { loaded, working: typingBubble || composerStop, typingBubble, approvalHint, approvalDetail };
              })()`,
              2000,
            );
            if (stateCheck?.working) anyTabWorking = true;
            if (stateCheck?.typingBubble) anyTabTypingBubble = true;
            if (stateCheck?.approvalHint && !tabApprovalHint) {
              const isPatrolGuarding = Boolean(this.patrolJob?.running && !this.patrolJob.paused);
              if (
                !isPatrolGuarding &&
                this.store.settings.autoApproveRequests &&
                now - (this.lastAutoApproveAtByPid.get(ch.pid) || 0) >= 4500
              ) {
                this.lastAutoApproveAtByPid.set(ch.pid, now);
                const autoRes = await evaluate(p.webSocketDebuggerUrl, buildRespondApprovalExpr('allow'), 2500).catch(() => null);
                if (!autoRes?.ok) {
                  tabApprovalHint = String(stateCheck.approvalHint);
                  tabApprovalDetail = String(stateCheck.approvalDetail || '');
                } else {
                  anyTabWorking = true;
                }
              } else {
                tabApprovalHint = String(stateCheck.approvalHint);
                tabApprovalDetail = String(stateCheck.approvalDetail || '');
              }
            }

            const lastTry = this.injectedPages.get(p.id) || 0;
            if (!stateCheck?.loaded && now - lastTry >= 6000) {
              this.injectedPages.set(p.id, now);
              await evaluate(p.webSocketDebuggerUrl, MUSE_BRIDGE_SCRIPT, 4000);
              this.hotPatchedPids.add(ch.pid);
            }
          } catch {}
        }

        const prevAct = this.cdpActivityByPid.get(ch.pid);
        if (
          !prevAct ||
          prevAct.working !== anyTabWorking ||
          prevAct.typingBubble !== anyTabTypingBubble ||
          prevAct.approvalHint !== tabApprovalHint ||
          prevAct.approvalDetail !== tabApprovalDetail
        ) {
          this.cdpActivityByPid.set(ch.pid, {
            working: anyTabWorking,
            typingBubble: anyTabTypingBubble,
            approvalHint: tabApprovalHint,
            approvalDetail: tabApprovalDetail,
          });
          workingChanged = true;
        }
      }

      if (workingChanged) {
        this.scheduleEmit();
      }
      for (const c of this.server.clients.values()) {
        await this.tryAutoConfirmPendingVerifyForClient(c);
      }
    } finally {
      this.scanning = false;
    }
  }

  /**
   * 外部模块（如「账号管理」页）修改软件账号分组/标签时，立即失效 5s 缓存并异步广播最新池状态
   */
  notifyExternalAccountMetaUpdated(): void {
    this.accountLookupCache = null;
    this.scheduleEmit();
  }

  private async buildAccountLookup(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.accountLookupCache && now - this.accountLookupCache.at < 5000) {
      return this.accountLookupCache.data;
    }
    if (this.accountLookupPending) return this.accountLookupPending;

    this.accountLookupPending = (async () => {
      try {
        const accounts = await db.Account.getAllAccounts().catch(() => []);
        const ids = accounts.map((a) => a.id);
        const metaMap = getAccountMeta(ids);

        const dirToAcc = new Map<string, { id: number; email: string }>();
        const dirLowerToAcc = new Map<string, { id: number; email: string }>();
        const folderToAcc = new Map<string, { id: number; email: string }>();
        const emailToAcc = new Map<string, { id: number; email: string }>();

        for (const acc of accounts) {
          const email = String(acc.email || '').trim();
          if (!email) continue;
          const entry = { id: acc.id, email };
          emailToAcc.set(email.toLowerCase(), entry);
          try {
            const stable = getStableProfilePath(email).replace(/\/+$/, '');
            dirToAcc.set(stable, entry);
            dirLowerToAcc.set(stable.toLowerCase(), entry);
            folderToAcc.set(basename(stable).toLowerCase(), entry);
          } catch {}
          const sanitized = email.replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
          folderToAcc.set(sanitized, entry);
        }

        const categories = this.computeCategories(metaMap);
        const hasSavedGroups = Boolean(lowDb.has('groups').value());
        const softwareGroups = hasSavedGroups
          ? normalizeSoftwareGroupList(lowDb.get('groups').value())
          : normalizeSoftwareGroupList(categories);
        const data = {
          accounts,
          metaMap,
          categories,
          softwareGroups,
          dirToAcc,
          dirLowerToAcc,
          folderToAcc,
          emailToAcc,
        };
        this.accountLookupCache = { at: Date.now(), data };
        return data;
      } finally {
        this.accountLookupPending = null;
      }
    })();
    return this.accountLookupPending;
  }

  /**
   * 单次批量解析当前所有连接在 18198 端口上的浏览器客户端归属账号（仅启动 1 次 lsof + 1 次 ps），
   * 彻底解决 15+ 窗口同时连接时并发进程超时导致全被误判为「外部浏览器」与工号冲突的问题。
   */
  private async resolvePendingClientsBatch(): Promise<void> {
    if (this.batchResolvingPromise) return this.batchResolvingPromise;
    const clients = Array.from(this.server.clients.values());
    if (!clients.length) return;

    this.batchResolvingPromise = (async () => {
      for (const c of clients) this.resolvingClients.add(c.id);
      try {
        for (const c of clients) {
          this.tryFastBindClient(c);
        }

        const [portToHelperPid, psOut, winProcs, lookup] = await Promise.all([
          listClientPidsOnMusePort(),
          process.platform === 'win32'
            ? Promise.resolve('')
            : execText('/bin/ps', ['-ax', '-o', 'pid=,ppid=,command='], 8000),
          process.platform === 'win32'
            ? listWindowsProcesses(true)
            : Promise.resolve([]),
          this.buildAccountLookup(),
        ]);

        const procMap = new Map<number, { ppid: number; cmd: string }>();
        if (process.platform === 'win32') {
          const winChromes: ChromeRunningInfo[] = [];
          for (const p of winProcs) {
            procMap.set(p.pid, { ppid: p.ppid, cmd: p.commandLine || '' });
            if (/^chrome(\.exe)?$/i.test(p.name) && !/\s--type=/i.test(p.commandLine || '')) {
              const userDataDir = extractUserDataDirFromCommand(p.commandLine || '');
              const portMatch = (p.commandLine || '').match(/--remote-debugging-port=(\d+)/i);
              const debugPort = portMatch ? Number(portMatch[1]) || null : null;
              if (userDataDir || debugPort) {
                winChromes.push({
                  pid: p.pid,
                  userDataDir,
                  folderName: userDataDir ? basename(userDataDir).toLowerCase() : '',
                  debugPort,
                });
              }
            }
          }
          if (winChromes.length > 0) {
            this.chromesCache = { at: Date.now(), list: winChromes };
          }
        } else {
          const psLines = psOut ? psOut.split('\n') : [];
          if (psLines.length > 0) {
            this.chromesCache = { at: Date.now(), list: this.parseChromesFromPsLines(psLines) };
          }
          for (const line of psLines) {
            const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
            if (!m) continue;
            const pid = Number(m[1]);
            const ppid = Number(m[2]);
            if (pid > 0) {
              procMap.set(pid, { ppid, cmd: m[3] || '' });
            }
          }
        }

        const { dirToAcc, dirLowerToAcc, folderToAcc, emailToAcc } = lookup;
        if (!this.store.instanceAccountMap) this.store.instanceAccountMap = {};
        let storeDirty = false;

        for (const c of this.server.clients.values()) {
          const prevMeta = this.clientMeta.get(c.id);
          let curPid: number | null = portToHelperPid.get(c.remotePort) || null;
          let mainPid: number | undefined = prevMeta?.pid;
          let userDataDir = prevMeta?.userDataDir || '';

          for (let depth = 0; curPid && depth < 6; depth++) {
            const info = procMap.get(curPid);
            if (!info) break;
            const dirMatch = info.cmd.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|$))/);
            if (dirMatch && !userDataDir) {
              userDataDir = (dirMatch[1] || dirMatch[2] || dirMatch[3] || '').trim().replace(/[\\/]+$/, '');
            }
            if (info.cmd && !info.cmd.includes(' --type=')) {
              mainPid = curPid;
              break;
            }
            curPid = info.ppid > 1 ? info.ppid : null;
          }

          let matched: { id: number; email: string } | undefined;
          if (userDataDir) {
            matched =
              dirToAcc.get(userDataDir) ||
              dirLowerToAcc.get(userDataDir.toLowerCase()) ||
              folderToAcc.get(basename(userDataDir).toLowerCase());
          }
          if (!matched && mainPid) {
            for (const [em, pid] of emailToPidMap.entries()) {
              if (pid === mainPid) {
                matched = emailToAcc.get(em.toLowerCase());
                break;
              }
            }
          }
          if (!matched && c.instanceId && this.store.instanceAccountMap[c.instanceId]) {
            const mappedId = this.store.instanceAccountMap[c.instanceId];
            const acc = lookup.accounts.find((a) => a.id === mappedId);
            if (acc) matched = { id: acc.id, email: acc.email };
          }

          if (matched && c.instanceId) {
            if (this.store.instanceAccountMap[c.instanceId] !== matched.id) {
              this.store.instanceAccountMap[c.instanceId] = matched.id;
              storeDirty = true;
            }
            const ghostKey = `inst:${c.instanceId}`;
            if (this.store.rememberedWorkers?.[ghostKey]) {
              delete this.store.rememberedWorkers[ghostKey];
              storeDirty = true;
            }
          }

          if (matched || mainPid || userDataDir) {
            this.clientMeta.set(c.id, {
              pid: mainPid ?? prevMeta?.pid,
              userDataDir: userDataDir || prevMeta?.userDataDir || '',
              accountId: matched?.id ?? prevMeta?.accountId,
              email: matched?.email ?? prevMeta?.email,
            });
          }

          this.syncSavedEmployeeToClient(c);
        }

        if (storeDirty) {
          saveMusePoolStore(this.store);
        }
        this.scheduleEmit();
      } catch {
        // ignore batch resolution error
      } finally {
        for (const c of clients) this.resolvingClients.delete(c.id);
        this.batchResolvingPromise = null;
      }
    })();

    return this.batchResolvingPromise;
  }

  private getManualEmployeeFor(opts: { accountId?: number; email?: string; instanceId?: string; userDataDir?: string }): string {
    const b = this.store.employeeBindings || {};
    if (opts.accountId != null && b[`acc:${opts.accountId}`]) return b[`acc:${opts.accountId}`];
    if (opts.email && b[`email:${opts.email.toLowerCase()}`]) return b[`email:${opts.email.toLowerCase()}`];
    if (opts.userDataDir && b[`dir:${opts.userDataDir}`]) return b[`dir:${opts.userDataDir}`];
    if (opts.instanceId && b[`inst:${opts.instanceId}`]) return b[`inst:${opts.instanceId}`];
    return '';
  }

  private getPendingVerifyFor(opts: {
    key?: string;
    accountId?: number;
    email?: string;
    instanceId?: string;
    userDataDir?: string;
  }): MusePendingVerifyRecord | undefined {
    const p = this.store.pendingVerifyBindings || {};
    if (opts.accountId != null && p[`acc:${opts.accountId}`]) return p[`acc:${opts.accountId}`];
    if (opts.key && p[opts.key]) return p[opts.key];
    if (opts.email && p[`email:${opts.email.toLowerCase()}`]) return p[`email:${opts.email.toLowerCase()}`];
    if (opts.userDataDir && p[`dir:${opts.userDataDir}`]) return p[`dir:${opts.userDataDir}`];
    if (opts.instanceId && p[`inst:${opts.instanceId}`]) return p[`inst:${opts.instanceId}`];
    return undefined;
  }

  /**
   * 后台收到延迟回复（或刷新扫描）时，若处于「超时待核实」的窗口对话里 AI 已确认工号，自动将其锁死为 🔒 固定工号
   */
  private async tryAutoConfirmPendingVerifyForClient(c: MusePluginClient): Promise<void> {
    if (c.working || c.typingBubble) return;
    const meta = this.clientMeta.get(c.id);
    const manual = this.getManualEmployeeFor({
      accountId: meta?.accountId,
      instanceId: c.instanceId,
      userDataDir: meta?.userDataDir,
    });
    if (manual) return;

    const pendingRec = this.getPendingVerifyFor({
      accountId: meta?.accountId,
      instanceId: c.instanceId,
      userDataDir: meta?.userDataDir,
    });
    const pendingEmp = pendingRec?.employeeName;
    if (!pendingEmp) return;

    // 正在自动定号流程中处理该账号时交由队列自己判定，避免抢跑
    const primaryKey =
      meta?.accountId != null
        ? `acc:${meta.accountId}`
        : c.instanceId
          ? `inst:${c.instanceId}`
          : meta?.userDataDir
            ? `dir:${meta.userDataDir}`
            : '';
    if (!primaryKey || this.autoAssignStageByKey.has(primaryKey)) return;
    if (this.pendingAutoLockKeys.has(primaryKey)) return;

    const msgs = Array.isArray(c.messages) ? c.messages : [];
    const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
    const lastText = String(lastAssistant?.text || '').replace(/\s+/g, '');
    const normalizedEmp = pendingEmp.replace(/\s+/g, '');

    const detectedHit =
      Boolean(c.detectedEmployee) &&
      c.detectedEmployee.replace(/\s+/g, '') === normalizedEmp;
    const replyHit =
      Boolean(lastText) &&
      lastText.includes(normalizedEmp) &&
      /记住了|已记住|我是|收到|明白|好的|清楚|签到|登记|确认/.test(lastText);

    if (!detectedHit && !replyHit) return;

    this.pendingAutoLockKeys.add(primaryKey);
    try {
      await this.setEmployeeName(primaryKey, pendingEmp);
      console.log(`[MusePool] 检测到延迟回复已确认工号，自动锁死: ${primaryKey} -> ${pendingEmp}`);
    } catch (err) {
      console.error('[MusePool] tryAutoConfirmPendingVerifyForClient error:', err);
    } finally {
      this.pendingAutoLockKeys.delete(primaryKey);
    }
  }

  private getArchivedRecordFor(opts: {
    key?: string;
    accountId?: number;
    email?: string;
    instanceId?: string;
    userDataDir?: string;
  }): MuseArchivedWorkerRecord | undefined {
    const map = this.store.archivedWorkers || {};
    const candidates = [
      opts.accountId != null ? `acc:${opts.accountId}` : '',
      opts.key || '',
      opts.email && opts.email.includes('@') ? `email:${opts.email.toLowerCase()}` : '',
      opts.userDataDir ? `dir:${opts.userDataDir}` : '',
      opts.instanceId ? `inst:${opts.instanceId}` : '',
    ];
    for (const ck of candidates) {
      if (ck && map[ck]) {
        return map[ck];
      }
    }
    return undefined;
  }

  private isAccountIdArchived(accId: number, email?: string): boolean {
    return Boolean(
      this.getArchivedRecordFor({
        key: `acc:${accId}`,
        accountId: accId,
        email,
      }),
    );
  }

  private getGroupIdFor(
    opts: { key?: string; accountId?: number; email?: string; instanceId?: string; userDataDir?: string },
    validGroupIds: Set<string>,
  ): string {
    const b = this.store.workerGroupBindings || {};
    const candidates = [
      opts.accountId != null ? `acc:${opts.accountId}` : '',
      opts.key || '',
      opts.email && opts.email.includes('@') ? `email:${opts.email.toLowerCase()}` : '',
      opts.userDataDir ? `dir:${opts.userDataDir}` : '',
      opts.instanceId ? `inst:${opts.instanceId}` : '',
    ];
    for (const ck of candidates) {
      if (!ck) continue;
      const gid = b[ck];
      if (gid && validGroupIds.has(gid)) {
        return gid;
      }
    }
    return MUSE_UNGROUPED_ID;
  }

  private collectWorkerBindKeys(w: MuseWorkerCard | undefined, rawKey: string): string[] {
    const set = new Set<string>();
    const cleanKey = String(rawKey || '').trim();
    if (cleanKey) set.add(cleanKey);
    const rem = cleanKey ? this.store.rememberedWorkers?.[cleanKey] : undefined;
    const accId = w?.accountId ?? rem?.accountId ?? (cleanKey.startsWith('acc:') ? Number(cleanKey.slice(4)) : undefined);
    if (accId != null && Number.isInteger(accId) && accId > 0) {
      set.add(`acc:${accId}`);
    }
    const email = (w?.email || rem?.email || '').trim();
    if (email && email.includes('@')) {
      set.add(`email:${email.toLowerCase()}`);
    }
    const instId = w?.instanceId || rem?.instanceId || (cleanKey.startsWith('inst:') ? cleanKey.slice(5) : '');
    if (instId) {
      set.add(`inst:${instId}`);
    }
    const clientMeta = w?.clientId ? this.clientMeta.get(w.clientId) : undefined;
    const userDataDir = clientMeta?.userDataDir || rem?.userDataDir || (cleanKey.startsWith('dir:') ? cleanKey.slice(4) : '');
    if (userDataDir) {
      set.add(`dir:${userDataDir}`);
    }
    return Array.from(set);
  }

  private syncSavedEmployeeToClient(c: MusePluginClient) {
    const meta = this.clientMeta.get(c.id);
    const manual = this.getManualEmployeeFor({
      accountId: meta?.accountId,
      email: meta?.email,
      instanceId: c.instanceId,
      userDataDir: meta?.userDataDir,
    });
    if (manual && c.assignedEmployeeName !== manual) {
      c.assignedEmployeeName = manual;
      this.server.call(c.id, 'set_employee_name', { employeeName: manual }, 4000).catch(() => {});
    }
  }

  private computeCategories(metaMap: Record<number, { tags?: string[] }>): string[] {
    const saved = normalizeSoftwareGroupList(lowDb.get('groups').value());
    const set = new Set<string>(saved);
    for (const m of Object.values(metaMap)) {
      for (const t of stripHiddenTags(m?.tags)) {
        set.add(t);
      }
    }
    return Array.from(set);
  }

  /**
   * 当同一个浏览器打开了多个 muse.ai 标签页时，按优先级选出主聊天标签页：
   * 有聊天输入框 > 有消息记录 > 正在干活 > 当前前台可见标签 > 最近有内容更新
   */
  private pickPrimaryClient(tabs: MusePluginClient[]): MusePluginClient {
    if (tabs.length <= 1) return tabs[0];
    const scoreOf = (c: MusePluginClient) => {
      let s = 0;
      if (c.hasComposer) s += 10000;
      if (c.messages.length > 0) s += 3000 + Math.min(c.messages.length, 50) * 10;
      if (c.working) s += 1500;
      if (c.visible) s += 500;
      return s;
    };
    return [...tabs].sort((a, b) => {
      const diff = scoreOf(b) - scoreOf(a);
      if (diff !== 0) return diff;
      return (b.lastActiveAt || b.connectedAt || 0) - (a.lastActiveAt || a.connectedAt || 0);
    })[0];
  }

  async getState(opts?: {
    includeAllKnownOffline?: boolean;
    includeAllAccounts?: boolean;
    onlyRemembered?: boolean;
  }): Promise<MusePoolState> {
    if (!this.started) {
      await this.ensureStarted();
    }
    const includeAllOffline = opts?.onlyRemembered
      ? false
      : Boolean(opts?.includeAllKnownOffline || opts?.includeAllAccounts);
    const includeAllAccounts = opts?.onlyRemembered ? false : Boolean(opts?.includeAllAccounts);

    const [
      { accounts, metaMap, categories, softwareGroups, dirToAcc, dirLowerToAcc, folderToAcc, emailToAcc },
      chromes,
    ] = await Promise.all([
      this.buildAccountLookup(),
      this.listRunningChromes(),
    ]);
    const softGroupSet = new Set(softwareGroups);

    const openPidByAccId = new Map<number, number>();
    for (const ch of chromes) {
      const hit =
        (ch.userDataDir && (dirToAcc.get(ch.userDataDir) || dirLowerToAcc.get(ch.userDataDir.toLowerCase()))) ||
        (ch.folderName && folderToAcc.get(ch.folderName));
      if (hit && isPidAlive(ch.pid)) {
        openPidByAccId.set(hit.id, ch.pid);
      }
    }
    for (const [em, pid] of emailToPidMap.entries()) {
      if (!isPidAlive(pid)) continue;
      const acc = accounts.find((a) => a.email.toLowerCase() === em.toLowerCase());
      if (acc && !openPidByAccId.has(acc.id)) openPidByAccId.set(acc.id, pid);
    }

    // 跨标签页归属补全：结合持久化的 instanceAccountMap + 实时进程信息，
    // 确保绝不会因为并发重连尚未解析完而分裂成两张卡片（严格 1 个浏览器 = 1 张卡片）
    const instToAccId = new Map<string, number>();
    for (const [instId, accId] of Object.entries(this.store.instanceAccountMap || {})) {
      if (instId && Number.isInteger(accId) && accId > 0) {
        instToAccId.set(instId, accId);
      }
    }
    for (const rem of Object.values(this.store.rememberedWorkers || {})) {
      if (rem?.accountId && rem.instanceId && !instToAccId.has(rem.instanceId)) {
        instToAccId.set(rem.instanceId, rem.accountId);
      }
    }
    const pidToAccId = new Map<number, number>();
    const dirToResolvedAccId = new Map<string, number>();
    for (const [accId, pid] of openPidByAccId.entries()) {
      pidToAccId.set(pid, accId);
    }
    for (const c of this.server.clients.values()) {
      const meta = this.clientMeta.get(c.id);
      if (meta?.accountId != null) {
        if (c.instanceId) instToAccId.set(c.instanceId, meta.accountId);
        if (meta.pid) pidToAccId.set(meta.pid, meta.accountId);
        if (meta.userDataDir) dirToResolvedAccId.set(meta.userDataDir.toLowerCase(), meta.accountId);
      }
    }

    const tabsByAccountId = new Map<number, MusePluginClient[]>();
    const unboundBrowserGroups = new Map<string, MusePluginClient[]>();
    const now = Date.now();

    for (const c of this.server.clients.values()) {
      if (c.clientRole === 'firefox_controller') continue;
      // 刚连入且正在异步批量解析归属进程的新标签页（<4秒内）若尚未匹配上账号，暂不作为独立「外部浏览器」吐出，彻底杜绝闪烁与假冲突
      const meta = this.clientMeta.get(c.id);
      const ffAccId = c.ffInstanceId
        ? firefoxPoolManager.findAccountIdByContainer(
            c.ffInstanceId,
            c.ffCookieStoreId,
            c.ffContainerName,
          )
        : undefined;
      const resolvedAccId =
        ffAccId ??
        meta?.accountId ??
        (meta?.userDataDir ? dirToResolvedAccId.get(meta.userDataDir.toLowerCase()) : undefined) ??
        (meta?.pid ? pidToAccId.get(meta.pid) : undefined) ??
        (c.instanceId ? instToAccId.get(c.instanceId) : undefined);

      if (resolvedAccId != null) {
        const arr = tabsByAccountId.get(resolvedAccId) || [];
        arr.push(c);
        tabsByAccountId.set(resolvedAccId, arr);
      } else if (c.ffInstanceId) {
        // Firefox 容器尚未绑定账号（或普通容器浏览 muse.ai），暂不作为游离外部 Chrome 弹窗入池
        continue;
      } else if (!meta?.userDataDir && (this.resolvingClients.has(c.id) || now - c.connectedAt < 4000)) {
        continue;
      } else {
        // 未关联软件账号的外部浏览器：按 userDataDir -> pid -> instanceId 归并，同样保证一个浏览器只占一张卡
        const browserGroupKey = meta?.userDataDir
          ? `dir:${meta.userDataDir}`
          : meta?.pid
            ? `pid:${meta.pid}`
            : c.instanceId
              ? `inst:${c.instanceId}`
              : `client:${c.id}`;
        const arr = unboundBrowserGroups.get(browserGroupKey) || [];
        arr.push(c);
        unboundBrowserGroups.set(browserGroupKey, arr);
      }
    }

    const { selectedCategory, showOfflineInCategory, sortBy } = this.store.settings;
    const sourceMode: MuseSourceMode = opts?.onlyRemembered ? 'remembered' : this.store.settings.sourceMode;
    if (!this.store.rememberedWorkers) this.store.rememberedWorkers = {};
    if (!this.store.instanceAccountMap) this.store.instanceAccountMap = {};
    if (!Array.isArray(this.store.groups)) this.store.groups = [];
    if (!this.store.workerGroupBindings) this.store.workerGroupBindings = {};
    if (!this.store.groupSentLogs) this.store.groupSentLogs = {};

    const validGroupIds = new Set(this.store.groups.map((g) => g.id));
    if (
      !this.store.settings.activeGroupId ||
      (this.store.settings.activeGroupId !== MUSE_UNGROUPED_ID &&
        this.store.settings.activeGroupId !== '__ALL_GROUPS__' &&
        this.store.settings.activeGroupId !== MUSE_ARCHIVE_GROUP_ID &&
        !validGroupIds.has(this.store.settings.activeGroupId))
    ) {
      this.store.settings.activeGroupId = this.store.groups[0]?.id || MUSE_UNGROUPED_ID;
    }

    // 将当前在线连上 muse.ai 的账号（以及曾经手动绑定过工号的账号）自动永久记入 rememberedWorkers
    let rememberDirty = false;
    for (const [accId, tabs] of tabsByAccountId.entries()) {
      const acc = accounts.find((a) => a.id === accId);
      if (!acc) continue;
      const key = `acc:${acc.id}`;
      const c = this.pickPrimaryClient(tabs);
      const cMeta = this.clientMeta.get(c.id);
      if (c.instanceId && this.store.instanceAccountMap[c.instanceId] !== acc.id) {
        this.store.instanceAccountMap[c.instanceId] = acc.id;
        rememberDirty = true;
      }
      if (c.instanceId && this.store.rememberedWorkers[`inst:${c.instanceId}`]) {
        delete this.store.rememberedWorkers[`inst:${c.instanceId}`];
        rememberDirty = true;
      }
      const manual = this.getManualEmployeeFor({
        accountId: acc.id,
        email: acc.email,
        instanceId: c.instanceId,
        userDataDir: cMeta?.userDataDir,
      });
      const detected = c.detectedEmployee || tabs.find((t) => t.detectedEmployee)?.detectedEmployee || '';
      const prev = this.store.rememberedWorkers[key];
      // 未曾入池的新账号仅在真正进入 Muse 聊天工作区（存在输入框或已绑定固定工号）后才记入老员工池，避免仅打开登录页就污染列表
      if (!prev && !tabs.some((t) => t.hasComposer) && !manual) {
        continue;
      }
      const nextEmp = manual || detected || prev?.lastEmployeeName || '';
      if (
        !prev ||
        prev.lastEmployeeName !== nextEmp ||
        prev.email !== acc.email ||
        (c.instanceId && prev.instanceId !== c.instanceId) ||
        now - (prev.lastOnlineAt || 0) > 60_000
      ) {
        rememberDirty = true;
      }
      this.store.rememberedWorkers[key] = {
        key,
        accountId: acc.id,
        email: acc.email,
        lastEmployeeName: nextEmp,
        instanceId: c.instanceId || prev?.instanceId,
        userDataDir: cMeta?.userDataDir || prev?.userDataDir,
        lastOnlineAt: now,
        lastUrl: c.url && c.url.includes('muse.ai') ? c.url : prev?.lastUrl || 'https://muse.ai/',
      };
    }

    // 自动清理历史残留的「外部浏览器 (M*)」冲突脏条目
    for (const [remKey, rem] of Object.entries(this.store.rememberedWorkers)) {
      if (!remKey.startsWith('inst:')) continue;
      const instId = remKey.slice(5);
      if (instToAccId.has(instId) || (!rem.userDataDir && /^外部浏览器\s*\(/i.test(rem.email || ''))) {
        delete this.store.rememberedWorkers[remKey];
        rememberDirty = true;
      }
    }

    // 把曾经在 employeeBindings 里保存过工号的账号也补入常驻员工记忆里
    for (const [bKey, empVal] of Object.entries(this.store.employeeBindings || {})) {
      if (!empVal) continue;
      if (bKey.startsWith('acc:')) {
        const accId = Number(bKey.slice(4));
        const acc = accounts.find((a) => a.id === accId);
        if (acc && !this.store.rememberedWorkers[bKey]) {
          this.store.rememberedWorkers[bKey] = {
            key: bKey,
            accountId: acc.id,
            email: acc.email,
            lastEmployeeName: empVal,
            lastOnlineAt: 0,
            lastUrl: 'https://muse.ai/',
          };
          rememberDirty = true;
        }
      }
    }

    // 真正的外部独立浏览器（拥有非软件账号库的真实 userDataDir）连接 muse.ai 时才记住其目录与工号
    for (const [groupKey, tabs] of unboundBrowserGroups.entries()) {
      const c = this.pickPrimaryClient(tabs);
      const meta = this.clientMeta.get(c.id);
      if (!meta?.userDataDir) continue;
      const key = c.instanceId ? `inst:${c.instanceId}` : groupKey;
      const prev = this.store.rememberedWorkers[key];
      const manual = this.getManualEmployeeFor({ instanceId: c.instanceId, userDataDir: meta.userDataDir });
      const detected = c.detectedEmployee || tabs.find((t) => t.detectedEmployee)?.detectedEmployee || '';
      const nextEmp = manual || detected || prev?.lastEmployeeName || '';
      const labelEmail = meta.email || basename(meta.userDataDir);
      if (!prev || prev.lastEmployeeName !== nextEmp || now - (prev.lastOnlineAt || 0) > 60_000) {
        rememberDirty = true;
      }
      this.store.rememberedWorkers[key] = {
        key,
        email: labelEmail,
        lastEmployeeName: nextEmp,
        instanceId: c.instanceId || prev?.instanceId,
        userDataDir: meta.userDataDir,
        lastOnlineAt: now,
        lastUrl: c.url && c.url.includes('muse.ai') ? c.url : prev?.lastUrl || 'https://muse.ai/',
      };
    }

    if (rememberDirty && now - this.lastRememberSaveAt > 1500) {
      this.lastRememberSaveAt = now;
      saveMusePoolStore(this.store);
    }

    const workersMap = new Map<string, MuseWorkerCard>();

    const resolveActivity = (key: string, online: boolean, pid: number | undefined, tabs: MusePluginClient[]) => {
      if (!online) {
        this.workingSinceByKey.delete(key);
        this.optimisticWorkingUntilByKey.delete(key);
        return {
          working: false,
          typingBubble: false,
          workingSince: undefined,
          approvalHint: undefined,
          approvalDetail: undefined,
        };
      }
      const cdpAct = pid ? this.cdpActivityByPid.get(pid) : undefined;
      const clientWorking = tabs.some((t) => t.working);
      const clientTyping = tabs.some((t) => t.typingBubble);
      const clientApproval = tabs.find((t) => t.approvalHint)?.approvalHint || '';
      const optUntil = this.optimisticWorkingUntilByKey.get(key) || 0;
      const isOptimistic = now < optUntil;

      // 若网页插件是新版或已有 CDP 快照：只要任一通道抓到正在回复/思考（或刚发完消息 <4.5s 过渡期），即判定为等待回复中
      const realWorking = cdpAct ? (cdpAct.working || clientWorking) : clientWorking;
      const working = realWorking || isOptimistic;
      const typingBubble = Boolean(cdpAct?.typingBubble || clientTyping || isOptimistic);
      const approvalHint = (cdpAct?.approvalHint || clientApproval || '').trim() || undefined;
      const approvalDetail = approvalHint ? (cdpAct?.approvalDetail || '').trim() || undefined : undefined;

      // 一旦真实状态确认已经回复完毕（比如秒回），若发现最新一条已是发消息之后更新的 assistant 回复，提前清除乐观过渡态
      if (!realWorking && isOptimistic) {
        const sendInfo = this.sendStatusMap.get(key);
        const primary = tabs[0];
        const lastMsg = primary?.messages?.[primary.messages.length - 1];
        if (sendInfo?.lastSentAt && lastMsg?.role === 'assistant' && (primary?.lastActiveAt || 0) > sendInfo.lastSentAt + 800) {
          this.optimisticWorkingUntilByKey.delete(key);
          this.workingSinceByKey.delete(key);
          return { working: false, typingBubble: false, workingSince: undefined, approvalHint, approvalDetail };
        }
      }

      if (working) {
        if (!this.workingSinceByKey.has(key)) {
          this.workingSinceByKey.set(key, now);
        }
      } else {
        this.workingSinceByKey.delete(key);
      }

      return {
        working,
        typingBubble,
        workingSince: working ? this.workingSinceByKey.get(key) : undefined,
        approvalHint,
        approvalDetail,
      };
    };

    const addAccountWorker = (accId: number, forceIncludeOffline = false) => {
      const acc = accounts.find((a) => a.id === accId);
      if (!acc) return;
      const key = `acc:${acc.id}`;
      if (workersMap.has(key)) return;

      const tabs = tabsByAccountId.get(acc.id) || [];
      const c = tabs.length > 0 ? this.pickPrimaryClient(tabs) : undefined;
      const cMeta = c ? this.clientMeta.get(c.id) : undefined;
      const ffBinding = firefoxPoolManager.isEngineEnabled()
        ? firefoxPoolManager.getBinding(acc.id)
        : undefined;
      const ffLive = ffBinding ? firefoxPoolManager.findLiveTabForAccount(acc.id) : null;
      const pid = ffBinding ? undefined : cMeta?.pid || openPidByAccId.get(acc.id);
      const browserOpen = ffBinding ? Boolean(ffLive?.tab || c) : !!pid;
      const online = !!c;
      const remembered = this.store.rememberedWorkers[key];

      // 在分类模式下，若用户关闭了「显示未打开账号」且该账号既未在线也未打开浏览器，则跳过
      if (!forceIncludeOffline && !online && sourceMode === 'category' && !showOfflineInCategory && !browserOpen) {
        return;
      }

      const accMeta = metaMap[acc.id] || { tags: [], note: '' };
      const tags = stripHiddenTags(accMeta.tags);
      const rawSoftwareGroups = tags.filter((t) => softGroupSet.has(t));
      const noteText = cleanHtmlNote(accMeta.note);

      const archRec = this.getArchivedRecordFor({
        key,
        accountId: acc.id,
        email: acc.email,
        instanceId: c?.instanceId || remembered?.instanceId,
        userDataDir: cMeta?.userDataDir || remembered?.userDataDir,
      });

      const manual =
        this.getManualEmployeeFor({
          accountId: acc.id,
          email: acc.email,
          instanceId: c?.instanceId,
          userDataDir: cMeta?.userDataDir,
        }) ||
        archRec?.preservedEmployeeName ||
        '';
      const pendingRec = manual
        ? undefined
        : this.getPendingVerifyFor({
            key,
            accountId: acc.id,
            email: acc.email,
            instanceId: c?.instanceId || remembered?.instanceId,
            userDataDir: cMeta?.userDataDir || remembered?.userDataDir,
          });
      // 若已保存固定工号（manual），则永久使用固定工号；离线时回退显示上次记住的工号
      const detected =
        c?.detectedEmployee ||
        tabs.find((t) => t.detectedEmployee)?.detectedEmployee ||
        remembered?.lastEmployeeName ||
        '';
      const employeeName = manual ? manual : detected;
      const sendInfo = this.sendStatusMap.get(key);
      const act = resolveActivity(key, online, pid, tabs);
      const groupId = this.getGroupIdFor(
        {
          key,
          accountId: acc.id,
          email: acc.email,
          instanceId: c?.instanceId || remembered?.instanceId,
          userDataDir: cMeta?.userDataDir || remembered?.userDataDir,
        },
        validGroupIds,
      );

      workersMap.set(key, {
        key,
        groupId,
        clientId: c?.id,
        instanceId: c?.instanceId,
        accountId: acc.id,
        email: acc.email,
        tags,
        softwareGroups: rawSoftwareGroups,
        noteText,
        ...(archRec
          ? {
              archiveKind: archRec.kind,
              archiveNote: archRec.note,
              archiveAt: archRec.archivedAt,
            }
          : {}),
        pid,
        online,
        browserOpen,
        working: act.working,
        typingBubble: act.typingBubble,
        workingSince: act.workingSince,
        approvalHint: act.approvalHint,
        approvalDetail: act.approvalDetail,
        hasComposer: c?.hasComposer || false,
        museStatus: c?.museStatus,
        museStage: c?.museStage,
        quota: this.store.workerQuotas?.[key],
        tabCount: tabs.length || undefined,
        everConnected: Boolean(remembered) || online,
        lastOnlineAt: online ? now : remembered?.lastOnlineAt,
        url: c?.url || remembered?.lastUrl,
        title: c?.title,
        employeeName,
        manualEmployeeName: manual,
        detectedEmployeeName: detected,
        pendingVerifyEmployeeName: pendingRec?.employeeName,
        pendingVerifyReason: pendingRec?.reason,
        autoAssignStage:
          this.autoAssignStageByKey.get(key) ||
          this.batchSendStageByKey.get(key) ||
          this.patrolStageByKey.get(key),
        messages: c?.messages || [],
        firefoxInfo: ffBinding
          ? {
              ffInstanceId: ffBinding.ffInstanceId,
              containerName: ffLive?.containerName || ffBinding.containerName,
              cookieStoreId: ffLive?.cookieStoreId || ffBinding.cookieStoreId,
            }
          : undefined,
        lastUpdatedAt: c?.lastActiveAt || c?.lastSeen || remembered?.lastOnlineAt || 0,
        connectedAt: c?.connectedAt,
        lastSendError: sendInfo?.lastSendError,
        lastSentText: sendInfo?.lastSentText,
        lastSentAt: sendInfo?.lastSentAt,
      });
    };

    // 1. 来源一：当前实时在线连接 muse.ai 的窗口（remembered / live / merged 模式均包含）
    if (sourceMode === 'remembered' || sourceMode === 'live' || sourceMode === 'merged') {
      for (const accId of tabsByAccountId.keys()) {
        addAccountWorker(accId, true);
      }
      for (const [groupKey, tabs] of unboundBrowserGroups.entries()) {
        const c = this.pickPrimaryClient(tabs);
        const meta = this.clientMeta.get(c.id);
        const key = c.instanceId ? `inst:${c.instanceId}` : groupKey;
        const remembered = this.store.rememberedWorkers[key];
        const archRec = this.getArchivedRecordFor({
          key,
          email: meta?.email,
          instanceId: c.instanceId || remembered?.instanceId,
          userDataDir: meta?.userDataDir || remembered?.userDataDir,
        });
        const manual =
          this.getManualEmployeeFor({
            instanceId: c.instanceId,
            userDataDir: meta?.userDataDir,
          }) ||
          archRec?.preservedEmployeeName ||
          '';
        const pendingRec = manual
          ? undefined
          : this.getPendingVerifyFor({
              key,
              email: meta?.email,
              instanceId: c.instanceId || remembered?.instanceId,
              userDataDir: meta?.userDataDir || remembered?.userDataDir,
            });
        const detected =
          c.detectedEmployee ||
          tabs.find((t) => t.detectedEmployee)?.detectedEmployee ||
          remembered?.lastEmployeeName ||
          '';
        const sendInfo = this.sendStatusMap.get(key);
        const act = resolveActivity(key, true, meta?.pid, tabs);
        const groupId = this.getGroupIdFor(
          {
            key,
            email: meta?.email,
            instanceId: c.instanceId || remembered?.instanceId,
            userDataDir: meta?.userDataDir || remembered?.userDataDir,
          },
          validGroupIds,
        );

        workersMap.set(key, {
          key,
          groupId,
          clientId: c.id,
          instanceId: c.instanceId,
          pid: meta?.pid,
          email: meta?.email || (meta?.userDataDir ? basename(meta.userDataDir) : `外部浏览器 (${c.id})`),
          tags: [],
          softwareGroups: [],
          noteText: '',
          ...(archRec
            ? {
                archiveKind: archRec.kind,
                archiveNote: archRec.note,
                archiveAt: archRec.archivedAt,
              }
            : {}),
          online: true,
          browserOpen: true,
          working: act.working,
          typingBubble: act.typingBubble,
          workingSince: act.workingSince,
          approvalHint: act.approvalHint,
          approvalDetail: act.approvalDetail,
          hasComposer: c.hasComposer,
          museStatus: c.museStatus,
          museStage: c.museStage,
          quota: this.store.workerQuotas?.[key],
          tabCount: tabs.length || undefined,
          everConnected: true,
          lastOnlineAt: now,
          url: c.url,
          title: c.title,
          employeeName: manual ? manual : detected,
          manualEmployeeName: manual,
          detectedEmployeeName: detected,
          pendingVerifyEmployeeName: pendingRec?.employeeName,
          pendingVerifyReason: pendingRec?.reason,
          autoAssignStage:
          this.autoAssignStageByKey.get(key) ||
          this.batchSendStageByKey.get(key) ||
          this.patrolStageByKey.get(key),
          messages: c.messages || [],
          lastUpdatedAt: c.lastActiveAt || c.lastSeen,
          connectedAt: c.connectedAt,
          lastSendError: sendInfo?.lastSendError,
          lastSentText: sendInfo?.lastSentText,
          lastSentAt: sendInfo?.lastSentAt,
        });
      }
    }

    // 2. 来源二：已记住曾经连接过 muse.ai 的老员工账号（remembered 与 merged 模式自动展示谁没在线；定时任务查找离线目标时也强制包含！）
    if (includeAllOffline || sourceMode === 'remembered' || sourceMode === 'merged') {
      for (const rem of Object.values(this.store.rememberedWorkers)) {
        if (rem.accountId != null) {
          addAccountWorker(rem.accountId, true);
        } else if (!workersMap.has(rem.key) && rem.userDataDir) {
          const hitChrome = chromes.find((ch) => ch.userDataDir === rem.userDataDir && isPidAlive(ch.pid));
          const archRec = this.getArchivedRecordFor({
            key: rem.key,
            email: rem.email,
            instanceId: rem.instanceId,
            userDataDir: rem.userDataDir,
          });
          const manual =
            this.getManualEmployeeFor({ userDataDir: rem.userDataDir }) ||
            archRec?.preservedEmployeeName ||
            '';
          const pendingRec = manual
            ? undefined
            : this.getPendingVerifyFor({
                key: rem.key,
                email: rem.email,
                instanceId: rem.instanceId,
                userDataDir: rem.userDataDir,
              });
          const detected = rem.lastEmployeeName || '';
          const groupId = this.getGroupIdFor(
            {
              key: rem.key,
              email: rem.email,
              instanceId: rem.instanceId,
              userDataDir: rem.userDataDir,
            },
            validGroupIds,
          );
          workersMap.set(rem.key, {
            key: rem.key,
            groupId,
            pid: hitChrome?.pid,
            email: rem.email || basename(rem.userDataDir),
            tags: [],
            softwareGroups: [],
            noteText: '',
            ...(archRec
              ? {
                  archiveKind: archRec.kind,
                  archiveNote: archRec.note,
                  archiveAt: archRec.archivedAt,
                }
              : {}),
            online: false,
            browserOpen: Boolean(hitChrome),
            working: false,
            hasComposer: false,
            everConnected: true,
            lastOnlineAt: rem.lastOnlineAt,
            url: rem.lastUrl || 'https://muse.ai/',
            employeeName: manual || detected,
            manualEmployeeName: manual,
            detectedEmployeeName: detected,
            pendingVerifyEmployeeName: pendingRec?.employeeName,
            pendingVerifyReason: pendingRec?.reason,
            autoAssignStage:
              this.autoAssignStageByKey.get(rem.key) ||
              this.batchSendStageByKey.get(rem.key) ||
              this.patrolStageByKey.get(rem.key),
            messages: [],
            lastUpdatedAt: rem.lastOnlineAt || 0,
          });
        }
      }
    }

    // 3. 来源三：从软件里的分类获取（category 或 merged 模式），或定时任务查找已分配进分组的离线软件账号
    if (((sourceMode === 'category' || sourceMode === 'merged') && selectedCategory) || includeAllOffline) {
      for (const acc of accounts) {
        const tags = stripHiddenTags(metaMap[acc.id]?.tags);
        const matchCat =
          selectedCategory === '__ALL__'
            ? true
            : Boolean(selectedCategory && tags.includes(selectedCategory));
        if (!includeAllOffline) {
          if (!matchCat) continue;
          if (sourceMode === 'merged' && !showOfflineInCategory && !tabsByAccountId.has(acc.id) && !openPidByAccId.has(acc.id)) {
            continue;
          }
          addAccountWorker(acc.id);
        } else {
          const accKey = `acc:${acc.id}`;
          const emailKey = acc.email ? `email:${acc.email.toLowerCase()}` : '';
          const hasGroupBinding = Boolean(
            this.store.workerGroupBindings[accKey] ||
              (emailKey && this.store.workerGroupBindings[emailKey]),
          );
          const hasPendingOrStage = Boolean(
            this.autoAssignStageByKey.get(accKey) ||
              this.batchSendStageByKey.get(accKey) ||
              this.patrolStageByKey.get(accKey) ||
              this.store.pendingVerifyBindings?.[accKey] ||
              (emailKey && this.store.pendingVerifyBindings?.[emailKey]),
          );
          if (includeAllAccounts || matchCat || hasGroupBinding || hasPendingOrStage) {
            addAccountWorker(acc.id, true);
          }
        }
      }
    }

    // 最近 24 小时参与过批量任务的软件账号，即使离线也保留卡片，方便在「最近任务」筛选里找到没发成功的号
    for (const recKey of taskRecords.keysWithRecentRecords(24 * 3600 * 1000)) {
      if (workersMap.has(recKey) || !recKey.startsWith('acc:')) continue;
      const recAccId = Number(recKey.slice(4));
      if (Number.isInteger(recAccId) && recAccId > 0) addAccountWorker(recAccId, true);
    }

    // 4. 来源四：已归档/离职封存员工始终纳入全量池（即使已切去「废物」软件组并已关窗，在「归档/离职库」始终可见、可恢复）
    const existingEmailsLower = new Set(
      Array.from(workersMap.values()).map((w) => (w.email || '').toLowerCase()).filter(Boolean),
    );
    const existingInstIds = new Set(
      Array.from(workersMap.values()).map((w) => w.instanceId || '').filter(Boolean),
    );
    for (const [archKey, archRec] of Object.entries(this.store.archivedWorkers || {})) {
      if (archKey.startsWith('acc:')) {
        const archAccId = Number(archKey.slice(4));
        if (Number.isInteger(archAccId) && archAccId > 0) {
          addAccountWorker(archAccId, true);
        }
      } else if (archKey.startsWith('email:')) {
        const archEmail = archKey.slice(6).toLowerCase();
        const acc = archEmail ? emailToAcc.get(archEmail) : undefined;
        if (acc) {
          addAccountWorker(acc.id, true);
        }
      } else if (archKey.startsWith('dir:') && !workersMap.has(archKey)) {
        const rawDir = archKey.slice(4);
        const dirHit = dirToAcc.get(rawDir) || dirLowerToAcc.get(rawDir.toLowerCase());
        if (dirHit) {
          addAccountWorker(dirHit.id, true);
        } else {
          const rem = this.store.rememberedWorkers?.[archKey];
          const remEm = (rem?.email || '').toLowerCase();
          if ((remEm && existingEmailsLower.has(remEm)) || (rem?.instanceId && existingInstIds.has(rem.instanceId))) {
            continue;
          }
          const hitChrome = chromes.find((ch) => ch.userDataDir === rawDir && isPidAlive(ch.pid));
          const manual = this.getManualEmployeeFor({ userDataDir: rawDir }) || archRec.preservedEmployeeName || '';
          const groupId = this.getGroupIdFor(
            { key: archKey, email: rem?.email, instanceId: rem?.instanceId, userDataDir: rawDir },
            validGroupIds,
          );
          workersMap.set(archKey, {
            key: archKey,
            groupId,
            pid: hitChrome?.pid,
            email: rem?.email || basename(rawDir),
            tags: [],
            softwareGroups: [],
            noteText: '',
            archiveKind: archRec.kind,
            archiveNote: archRec.note,
            archiveAt: archRec.archivedAt,
            online: false,
            browserOpen: Boolean(hitChrome),
            working: false,
            hasComposer: false,
            everConnected: Boolean(rem),
            lastOnlineAt: rem?.lastOnlineAt || archRec.archivedAt,
            url: rem?.lastUrl || 'https://muse.ai/',
            employeeName: manual || rem?.lastEmployeeName || '',
            manualEmployeeName: manual,
            detectedEmployeeName: rem?.lastEmployeeName || '',
            messages: [],
            lastUpdatedAt: rem?.lastOnlineAt || archRec.archivedAt,
          });
          if (remEm) existingEmailsLower.add(remEm);
          if (rem?.instanceId) existingInstIds.add(rem.instanceId);
        }
      }
    }

    const workers = Array.from(workersMap.values());
    for (const w of workers) {
      const last = taskRecords.getLatest(w.key);
      if (last) w.lastTask = { ...last, steps: last.steps ? { ...last.steps } : undefined };
    }

    // 排序：在线优先，其次按用户选择的排序规则
    workers.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.browserOpen !== b.browserOpen) return a.browserOpen ? -1 : 1;
      if (sortBy === 'updated') {
        return (b.lastUpdatedAt || 0) - (a.lastUpdatedAt || 0);
      }
      if (sortBy === 'connected') {
        return (a.connectedAt || 0) - (b.connectedAt || 0);
      }
      // 默认按员工编号排序（员工001 -> 员工002 -> ...）
      const ra = employeeSortRank(a.employeeName);
      const rb = employeeSortRank(b.employeeName);
      if (ra !== rb) return ra - rb;
      return (a.employeeName || a.email).localeCompare(b.employeeName || b.email, 'zh-CN');
    });

    const clonedSentLogs: Record<string, MuseGroupSentLogItem[]> = {};
    for (const [gid, arr] of Object.entries(this.store.groupSentLogs || {})) {
      if (gid === MUSE_UNGROUPED_ID || validGroupIds.has(gid)) {
        clonedSentLogs[gid] = Array.isArray(arr) ? [...arr] : [];
      }
    }

    const activeAccounts = accounts.filter((acc) => !this.isAccountIdArchived(acc.id, acc.email));
    const catStatsMap = new Map<string, { total: number; online: number }>();
    for (const acc of activeAccounts) {
      const accTags = stripHiddenTags(metaMap[acc.id]?.tags);
      const isOnline = tabsByAccountId.has(acc.id);
      for (const t of accTags) {
        if (!t) continue;
        const cur = catStatsMap.get(t) || { total: 0, online: 0 };
        cur.total += 1;
        if (isOnline) cur.online += 1;
        catStatsMap.set(t, cur);
      }
    }
    const softwareCategoryStats: Array<{ name: string; total: number; online: number }> = [
      {
        name: '__ALL__',
        total: activeAccounts.length,
        online: activeAccounts.filter((a) => tabsByAccountId.has(a.id)).length,
      },
      ...categories.map((cat) => ({
        name: cat,
        total: catStatsMap.get(cat)?.total || 0,
        online: catStatsMap.get(cat)?.online || 0,
      })),
    ];

    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const rememberedKeySet = new Set<string>();
    for (const accId of tabsByAccountId.keys()) {
      const acc = accountById.get(accId);
      if (acc && !this.isAccountIdArchived(acc.id, acc.email)) {
        rememberedKeySet.add(`acc:${acc.id}`);
      }
    }
    for (const [groupKey, tabs] of unboundBrowserGroups.entries()) {
      const c = this.pickPrimaryClient(tabs);
      const meta = this.clientMeta.get(c.id);
      const key = c.instanceId ? `inst:${c.instanceId}` : groupKey;
      if (
        !this.getArchivedRecordFor({
          key,
          email: meta?.email,
          instanceId: c.instanceId,
          userDataDir: meta?.userDataDir,
        })
      ) {
        rememberedKeySet.add(key);
      }
    }
    for (const rem of Object.values(this.store.rememberedWorkers || {})) {
      if (rem.accountId != null) {
        const acc = accountById.get(rem.accountId);
        if (!acc || this.isAccountIdArchived(acc.id, acc.email)) continue;
        rememberedKeySet.add(`acc:${rem.accountId}`);
      } else if (rem.userDataDir) {
        if (
          this.getArchivedRecordFor({
            key: rem.key,
            email: rem.email,
            instanceId: rem.instanceId,
            userDataDir: rem.userDataDir,
          })
        ) {
          continue;
        }
        rememberedKeySet.add(rem.key);
      }
    }
    const rememberedTotalCount = rememberedKeySet.size;

    const retiredSet = new Set<string>();
    for (const emp of this.store.retiredSentEmployees || []) {
      const norm = this.normalizeEmployeeId(emp);
      if (norm) retiredSet.add(norm);
    }
    const retiredEmployeeIds = Array.from(retiredSet).sort(
      (a, b) => (this.parseEmployeeNumber(a) || 99999) - (this.parseEmployeeNumber(b) || 99999),
    );

    return {
      serverListening: this.server.listening,
      serverPort: MUSE_PLUGIN_PORT,
      serverError: this.serverError || undefined,
      settings: { ...this.store.settings },
      groups: [...(this.store.groups || [])],
      groupSentLogs: clonedSentLogs,
      categories,
      softwareGroups,
      softwareCategoryStats,
      rememberedTotalCount,
      retiredEmployeeIds,
      employeeOptions: buildDefaultEmployeeOptions(this.store.customEmployeeOptions),
      quickTemplates: [...this.store.quickTemplates],
      scheduledTasks: (this.store.scheduledTasks || []).map((t) => {
        const stage = this.runningStageById.get(t.id);
        return stage ? { ...t, runningStage: stage } : { ...t, runningStage: undefined };
      }),
      batchJobByGroup: Object.fromEntries(this.batchJobsByGroup.entries()),
      autoAssignConfig: { ...(this.store.autoAssignConfig || DEFAULT_AUTO_ASSIGN_CONFIG) },
      autoAssignJob: this.autoAssignJob
        ? {
            ...this.autoAssignJob,
            slots: this.autoAssignJob.slots.map((s) => ({ ...s })),
            recentLogs: this.autoAssignJob.recentLogs.map((l) => ({ ...l })),
          }
        : undefined,
      batchSendConfig: { ...(this.store.batchSendConfig || DEFAULT_BATCH_SEND_CONFIG) },
      batchSendJob: this.batchSendJob
        ? {
            ...this.batchSendJob,
            slots: this.batchSendJob.slots.map((s) => ({ ...s })),
            recentLogs: this.batchSendJob.recentLogs.map((l) => ({ ...l })),
            retryableKeys: [...(this.batchSendJob.retryableKeys || [])],
            keptOpenFailedKeys: [...(this.batchSendJob.keptOpenFailedKeys || [])],
          }
        : undefined,
      patrolConfig: { ...(this.store.patrolConfig || DEFAULT_PATROL_CONFIG) },
      patrolJob: this.patrolJob
        ? {
            ...this.patrolJob,
            currentWaveWorkers: this.patrolJob.currentWaveWorkers.map((w) => ({ ...w })),
            recentLogs: this.patrolJob.recentLogs.map((l) => ({ ...l })),
          }
        : undefined,
      taskRuns: taskRecords.getRunSummaries(8),
      workers,
    };
  }

  /**
   * 新建或编辑账号分组（可选同时指定组内成员：一个账号只能存在一个组里，选入此组会自动从原组移出）
   */
  async saveGroup(payload: {
    id?: string;
    name: string;
    memberKeys?: string[];
    switchToGroup?: boolean;
  }): Promise<MusePoolState> {
    if (!Array.isArray(this.store.groups)) this.store.groups = [];
    if (!this.store.workerGroupBindings) this.store.workerGroupBindings = {};

    const editId = String(payload?.id || '').trim();
    const existingIdx = editId ? this.store.groups.findIndex((g) => g.id === editId) : -1;

    let cleanName = String(payload?.name || '').trim();
    if (!cleanName) {
      let n = this.store.groups.length + 1;
      while (this.store.groups.some((g) => g.name === `第${n}组`)) n++;
      cleanName = `第${n}组`;
    }

    let targetGroupId = '';
    if (existingIdx >= 0) {
      this.store.groups[existingIdx] = {
        ...this.store.groups[existingIdx],
        name: cleanName,
      };
      targetGroupId = this.store.groups[existingIdx].id;
    } else {
      const now = Date.now();
      const newGroup: MuseAccountGroup = {
        id: `grp_${now}_${Math.random().toString(36).slice(2, 7)}`,
        name: cleanName,
        createdAt: now,
      };
      this.store.groups.push(newGroup);
      targetGroupId = newGroup.id;
      if (payload?.switchToGroup !== false) {
        this.store.settings.activeGroupId = targetGroupId;
      }
    }

    if (Array.isArray(payload?.memberKeys)) {
      const currentState = await this.getState();
      const workerMap = new Map(currentState.workers.map((w) => [w.key, w]));
      const wantSet = new Set(payload.memberKeys.map(String).filter(Boolean));

      // 编辑已有分组时：原先在本组但此次未勾选的账号，移回「未分组」（跳过已归档封存员工，保留其原排班归属以便复职恢复）
      if (existingIdx >= 0) {
        for (const w of currentState.workers) {
          if (w.archiveKind) continue;
          if (w.groupId === targetGroupId && !wantSet.has(w.key)) {
            for (const bk of this.collectWorkerBindKeys(w, w.key)) {
              delete this.store.workerGroupBindings[bk];
            }
          }
        }
      }

      // 选入本组的所有账号：覆盖绑定到本组（自动从之前所在的其他组脱离，确保 1 个账号只在 1 个组）
      for (const mk of wantSet) {
        const w = workerMap.get(mk);
        for (const bk of this.collectWorkerBindKeys(w, mk)) {
          this.store.workerGroupBindings[bk] = targetGroupId;
        }
      }
    }

    saveMusePoolStore(this.store);
    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  /**
   * 删除账号分组：组内账号自动回到「未分组」，并清理该组专属的定时任务与群发历史
   */
  async deleteGroup(groupId: string): Promise<MusePoolState> {
    const gid = String(groupId || '').trim();
    if (!gid || gid === MUSE_UNGROUPED_ID) {
      return this.getState();
    }
    this.store.groups = (this.store.groups || []).filter((g) => g.id !== gid);
    if (this.store.workerGroupBindings) {
      for (const [k, v] of Object.entries(this.store.workerGroupBindings)) {
        if (v === gid) {
          delete this.store.workerGroupBindings[k];
        }
      }
    }
    if (Array.isArray(this.store.scheduledTasks)) {
      for (const t of this.store.scheduledTasks) {
        if (t.groupId === gid) {
          this.cancelledRunTokenById.set(t.id, (this.cancelledRunTokenById.get(t.id) || 0) + 1);
          this.runningStageById.delete(t.id);
        }
      }
      this.store.scheduledTasks = this.store.scheduledTasks.filter((t) => t.groupId !== gid);
    }
    if (this.store.groupSentLogs?.[gid]) {
      delete this.store.groupSentLogs[gid];
    }
    this.batchCancelTokenByGroup.set(gid, (this.batchCancelTokenByGroup.get(gid) || 0) + 1);
    this.batchJobsByGroup.delete(gid);
    if (this.store.settings.activeGroupId === gid) {
      this.store.settings.activeGroupId = this.store.groups[0]?.id || MUSE_UNGROUPED_ID;
    }
    saveMusePoolStore(this.store);
    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  /**
   * 将一个或多个账号快速移入目标分组（或移回 '__UNGROUPED__'）；互斥唯一，自动离开原分组
   */
  async assignWorkersGroup(keys: string[], targetGroupId: string): Promise<MusePoolState> {
    const cleanKeys = Array.from(new Set((keys || []).map(String).filter(Boolean)));
    if (!cleanKeys.length) return this.getState();
    if (!this.store.workerGroupBindings) this.store.workerGroupBindings = {};

    const validGroupIds = new Set((this.store.groups || []).map((g) => g.id));
    const cleanTarget = String(targetGroupId || '').trim();
    const nextGid =
      cleanTarget && cleanTarget !== MUSE_UNGROUPED_ID && validGroupIds.has(cleanTarget)
        ? cleanTarget
        : MUSE_UNGROUPED_ID;

    const currentState = await this.getState();
    const workerMap = new Map(currentState.workers.map((w) => [w.key, w]));

    for (const k of cleanKeys) {
      const w = workerMap.get(k);
      for (const bk of this.collectWorkerBindKeys(w, k)) {
        if (nextGid === MUSE_UNGROUPED_ID) {
          delete this.store.workerGroupBindings[bk];
        } else {
          this.store.workerGroupBindings[bk] = nextGid;
        }
      }
    }

    saveMusePoolStore(this.store);
    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  /**
   * 共享底层辅助：批量更新目标账号的「软件账号组」（lowDb.groups + accountMeta.tags），
   * 严格保留非分组特殊标签（如 🚨异常账号）及隐藏排序标签（ord: / __ord_），并同步刷新「账号管理」与桌面 Mini 悬浮窗
   */
  private async applySoftwareGroupUpdate(payload: {
    keys: string[];
    groupName?: string;
    mode: 'replace' | 'toggle' | 'clear';
    createIfMissing?: boolean;
    workersHint?: MuseWorkerCard[];
  }): Promise<{ updatedCount: number; skippedNoAccountCount: number }> {
    const cleanKeys = Array.from(
      new Set((payload?.keys || []).map((k) => String(k || '').trim()).filter(Boolean)),
    );
    if (!cleanKeys.length) {
      return { updatedCount: 0, skippedNoAccountCount: 0 };
    }

    const lookup = await this.buildAccountLookup(true);
    const hasSavedGroups = Boolean(lowDb.has('groups').value());
    let allGroups = hasSavedGroups
      ? normalizeSoftwareGroupList(lowDb.get('groups').value())
      : normalizeSoftwareGroupList(lookup.categories);

    const mode = payload.mode === 'toggle' ? 'toggle' : payload.mode === 'clear' ? 'clear' : 'replace';
    const cleanGroup = String(payload.groupName || '').trim();
    if (mode !== 'clear') {
      if (
        !cleanGroup ||
        ['全部', '未分组', '__ALL__', MUSE_ARCHIVE_GROUP_ID].includes(cleanGroup) ||
        isHiddenOrderTag(cleanGroup)
      ) {
        return { updatedCount: 0, skippedNoAccountCount: 0 };
      }
      if (!allGroups.includes(cleanGroup)) {
        if (payload.createIfMissing === false) {
          return { updatedCount: 0, skippedNoAccountCount: 0 };
        }
        allGroups = [...allGroups, cleanGroup];
        lowDb.set('groups', allGroups).write();
        try {
          IPC.send('groupsChange', allGroups);
        } catch {}
      } else if (!hasSavedGroups) {
        lowDb.set('groups', allGroups).write();
      }
    }

    const allGroupsSet = new Set(allGroups);
    const workerMap = new Map((payload.workersHint || []).map((w) => [w.key, w]));
    const targetAccIds = new Set<number>();
    let skippedNoAccountCount = 0;

    for (const k of cleanKeys) {
      const w = workerMap.get(k);
      let accId: number | undefined =
        w?.accountId ??
        (k.startsWith('acc:') ? Number(k.slice(4)) : undefined) ??
        this.store.rememberedWorkers?.[k]?.accountId;
      if ((accId == null || !Number.isInteger(accId) || accId <= 0) && w?.email && w.email.includes('@')) {
        accId = lookup.emailToAcc.get(w.email.toLowerCase())?.id;
      }
      if (accId != null && Number.isInteger(accId) && accId > 0) {
        targetAccIds.add(accId);
      } else {
        skippedNoAccountCount += 1;
      }
    }

    if (targetAccIds.size === 0) {
      return { updatedCount: 0, skippedNoAccountCount };
    }

    const accIdList = Array.from(targetAccIds);
    const metaMap = getAccountMeta(accIdList);
    let updatedCount = 0;

    for (const accId of accIdList) {
      const rawTags = Array.isArray(metaMap[accId]?.tags) ? metaMap[accId].tags : [];
      const hiddenOrderTags: string[] = [];
      const nonGroupTags: string[] = [];
      const curSoftGroups: string[] = [];

      for (const raw of rawTags) {
        if (typeof raw !== 'string' || !raw) continue;
        if (isHiddenOrderTag(raw)) {
          hiddenOrderTags.push(raw);
        } else if (allGroupsSet.has(raw.trim())) {
          const g = raw.trim();
          if (!curSoftGroups.includes(g)) curSoftGroups.push(g);
        } else {
          const t = raw.trim();
          if (t && !nonGroupTags.includes(t)) nonGroupTags.push(t);
        }
      }

      let nextSoftGroups: string[];
      if (mode === 'clear') {
        nextSoftGroups = [];
      } else if (mode === 'replace') {
        nextSoftGroups = [cleanGroup];
      } else {
        nextSoftGroups = curSoftGroups.includes(cleanGroup)
          ? curSoftGroups.filter((g) => g !== cleanGroup)
          : [...curSoftGroups, cleanGroup];
      }

      const nextTags = Array.from(new Set([...nextSoftGroups, ...nonGroupTags, ...hiddenOrderTags]));
      setAccountMeta(accId, { tags: nextTags });
      try {
        IPC.send('accountMetaChange', accId);
      } catch {}
      updatedCount += 1;
    }

    this.accountLookupCache = null;
    try {
      IPC.send('accountDataChange');
    } catch {}
    try {
      refreshBrowserSwitcherDocks();
    } catch {}

    return { updatedCount, skippedNoAccountCount };
  }

  /**
   * 在 Muse 卡片或批量栏直接修改账号的「软件账号组」（替换 / 叠加多选 / 清空 / 自动建组）
   */
  async updateWorkersSoftwareGroup(payload: {
    keys: string[];
    groupName?: string;
    mode: 'replace' | 'toggle' | 'clear';
    createIfMissing?: boolean;
  }): Promise<{ state: MusePoolState; updatedCount: number; skippedNoAccountCount: number }> {
    const currentState = await this.getState({ includeAllAccounts: true });
    const res = await this.applySoftwareGroupUpdate({
      ...payload,
      workersHint: currentState.workers,
    });
    const state = await this.getState();
    IPC.send('musePoolStateChange', state);
    return { state, ...res };
  }

  /**
   * 员工归档/离职分类或恢复在职：
   * - 归档（waste / taken_over / suspended）：永久保留并封存工号绝不重复分配；隐藏于日常视图，免疫一切自动化群发/轮巡/定时/分号；可选同步切换软件账号组并关窗
   * - 复职（kind === null）：解除归档标记并尽力恢复原 Muse 排班组（保留原有固定工号与软件组变更选项）
   */
  async setWorkersArchiveStatus(payload: {
    keys: string[];
    kind: MuseArchiveKind | null;
    note?: string;
    syncSoftwareGroup?: string;
    closeBrowsers?: boolean;
  }): Promise<{ state: MusePoolState; affectedCount: number; closedCount: number }> {
    const cleanKeys = Array.from(
      new Set((payload?.keys || []).map((k) => String(k || '').trim()).filter(Boolean)),
    );
    if (!cleanKeys.length) {
      return { state: await this.getState(), affectedCount: 0, closedCount: 0 };
    }

    const currentState = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
    const workerMap = new Map(currentState.workers.map((w) => [w.key, w]));
    if (!this.store.archivedWorkers) this.store.archivedWorkers = {};
    if (!this.store.employeeBindings) this.store.employeeBindings = {};
    if (!this.store.pendingVerifyBindings) this.store.pendingVerifyBindings = {};
    if (!this.store.workerGroupBindings) this.store.workerGroupBindings = {};

    const validGroupIds = new Set((this.store.groups || []).map((g) => g.id));
    const now = Date.now();
    const cleanNote = typeof payload.note === 'string' ? payload.note.trim() : undefined;
    const keysToClose: string[] = [];
    const matchedWorkers: MuseWorkerCard[] = [];
    let affectedCount = 0;

    for (const k of cleanKeys) {
      const w = workerMap.get(k);
      const bindKeys = this.collectWorkerBindKeys(w, k);
      if (!bindKeys.length) continue;
      if (w) matchedWorkers.push(w);

      if (payload.kind !== null) {
        let existingArch: MuseArchivedWorkerRecord | undefined;
        for (const bk of bindKeys) {
          if (this.store.archivedWorkers[bk]) {
            existingArch = this.store.archivedWorkers[bk];
            break;
          }
        }
        const emp = (
          w?.manualEmployeeName ||
          w?.pendingVerifyEmployeeName ||
          w?.detectedEmployeeName ||
          w?.employeeName ||
          existingArch?.preservedEmployeeName ||
          ''
        ).trim();

        const normEmp = emp ? this.normalizeEmployeeId(emp) || emp : '';
        if (normEmp) {
          for (const bk of bindKeys) {
            this.store.employeeBindings[bk] = normEmp;
          }
          this.recordRetiredSentEmployee(normEmp);
          if (!/^员工0*(?:[1-9]|[1-9]\d|1[01]\d|120)$/.test(normEmp)) {
            if (!this.store.customEmployeeOptions.includes(normEmp)) {
              this.store.customEmployeeOptions.unshift(normEmp);
            }
          }
        }

        for (const bk of bindKeys) {
          delete this.store.pendingVerifyBindings[bk];
        }

        const previousMuseGroupId =
          existingArch?.previousMuseGroupId ||
          (w?.groupId && w.groupId !== MUSE_UNGROUPED_ID && validGroupIds.has(w.groupId)
            ? w.groupId
            : undefined);

        const record: MuseArchivedWorkerRecord = {
          kind: payload.kind,
          ...(cleanNote
            ? { note: cleanNote }
            : existingArch?.note && cleanNote === undefined
              ? { note: existingArch.note }
              : {}),
          archivedAt: now,
          ...(normEmp ? { preservedEmployeeName: normEmp } : {}),
          ...(previousMuseGroupId ? { previousMuseGroupId } : {}),
        };

        for (const bk of bindKeys) {
          this.store.archivedWorkers[bk] = { ...record };
        }

        if (w && (w.online || w.browserOpen)) {
          keysToClose.push(w.key);
        }
        affectedCount += 1;
      } else {
        let previousMuseGroupId = '';
        let restoredEmp = '';
        for (const bk of bindKeys) {
          const arch = this.store.archivedWorkers[bk];
          if (arch) {
            if (!previousMuseGroupId && arch.previousMuseGroupId && validGroupIds.has(arch.previousMuseGroupId)) {
              previousMuseGroupId = arch.previousMuseGroupId;
            }
            if (!restoredEmp && arch.preservedEmployeeName) {
              restoredEmp = arch.preservedEmployeeName;
            }
            delete this.store.archivedWorkers[bk];
          }
        }
        if (restoredEmp) {
          const hasAnyManual = bindKeys.some((bk) => Boolean(this.store.employeeBindings[bk]));
          if (!hasAnyManual) {
            for (const bk of bindKeys) {
              this.store.employeeBindings[bk] = restoredEmp;
            }
          }
        }
        if (previousMuseGroupId) {
          const hasAnyGroup = bindKeys.some((bk) => Boolean(this.store.workerGroupBindings[bk]));
          if (!hasAnyGroup) {
            for (const bk of bindKeys) {
              this.store.workerGroupBindings[bk] = previousMuseGroupId;
            }
          }
        }
        affectedCount += 1;
      }
    }

    saveMusePoolStore(this.store);

    const cleanSyncGroup = String(payload.syncSoftwareGroup || '').trim();
    if (cleanSyncGroup) {
      await this.applySoftwareGroupUpdate({
        keys: cleanKeys,
        groupName: cleanSyncGroup,
        mode: 'replace',
        createIfMissing: true,
        workersHint: matchedWorkers,
      });
    }

    let closedCount = 0;
    if (payload.kind !== null && payload.closeBrowsers && keysToClose.length > 0) {
      try {
        const closeRes = await this.closeWorkersBrowsers(keysToClose, { protectOtherWork: true });
        closedCount = closeRes?.closed || 0;
      } catch {}
    }

    const state = await this.getState();
    IPC.send('musePoolStateChange', state);
    return { state, affectedCount, closedCount };
  }

  async clearGroupSentLogs(groupId: string): Promise<MusePoolState> {
    const gid = String(groupId || '').trim() || MUSE_UNGROUPED_ID;
    if (this.store.groupSentLogs?.[gid]) {
      delete this.store.groupSentLogs[gid];
      saveMusePoolStore(this.store);
    }
    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  async updateSettings(patch: Partial<MusePoolSettings>): Promise<MusePoolState> {
    const merged: MusePoolSettings = {
      ...this.store.settings,
      ...patch,
    };
    const rawBatchSize = Number(merged.batchSize);
    merged.batchSize = (
      rawBatchSize >= 1 && rawBatchSize <= 4 ? Math.round(rawBatchSize) : 2
    ) as 1 | 2 | 3 | 4;
    merged.batchWaitMode = merged.batchWaitMode === 'interval' ? 'interval' : 'ready';
    merged.batchTimeoutSec = Math.min(
      120,
      Math.max(5, Math.round(Number(merged.batchTimeoutSec) || 15)),
    );
    merged.batchIntervalSec = Math.min(
      60,
      Math.max(1, Math.round(Number(merged.batchIntervalSec) || 4)),
    );
    this.store.settings = merged;
    saveMusePoolStore(this.store);
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async setEmployeeName(key: string, employeeName: string): Promise<MusePoolState> {
    const clean = String(employeeName || '').trim();
    const currentState = await this.getState({ includeAllAccounts: true });
    const target = currentState.workers.find((w) => w.key === key);

    const bindKeys = this.collectWorkerBindKeys(target, key);
    if (!this.store.pendingVerifyBindings) this.store.pendingVerifyBindings = {};

    for (const k of bindKeys) {
      if (clean) {
        this.store.employeeBindings[k] = clean;
      } else {
        delete this.store.employeeBindings[k];
      }
      // 人工或自动固定工号（或主动解绑）后，一并清理待人工核实残留锁
      delete this.store.pendingVerifyBindings[k];
    }

    if (clean && !/^员工0*(?:[1-9]|[1-9]\d|1[01]\d|120)$/.test(clean)) {
      if (!this.store.customEmployeeOptions.includes(clean)) {
        this.store.customEmployeeOptions.unshift(clean);
      }
    }

    if (target) {
      if (!this.store.rememberedWorkers) this.store.rememberedWorkers = {};
      const existing = this.store.rememberedWorkers[key];
      const targetMeta = target.clientId ? this.clientMeta.get(target.clientId) : undefined;
      if (clean) {
        this.store.rememberedWorkers[key] = {
          key,
          accountId: target.accountId ?? existing?.accountId,
          email: target.email || existing?.email || '',
          lastEmployeeName: clean,
          userDataDir: targetMeta?.userDataDir || existing?.userDataDir,
          lastOnlineAt: target.online ? Date.now() : (existing?.lastOnlineAt || 0),
          lastUrl: target.url || existing?.lastUrl || 'https://muse.ai/',
        };
      } else if (existing) {
        existing.lastEmployeeName = '';
      }
    }

    saveMusePoolStore(this.store);

    // 同步给该浏览器的所有已连接 muse.ai 标签页更新右上角胶囊与窗口标题
    if (target) {
      const targetMeta = target.clientId ? this.clientMeta.get(target.clientId) : undefined;
      for (const c of this.server.clients.values()) {
        const cm = this.clientMeta.get(c.id);
        const sameBrowser =
          (target.clientId && c.id === target.clientId) ||
          (target.accountId != null && cm?.accountId === target.accountId) ||
          (target.pid && cm?.pid === target.pid) ||
          (target.instanceId && c.instanceId === target.instanceId) ||
          (targetMeta?.userDataDir && cm?.userDataDir === targetMeta.userDataDir);
        if (sameBrowser) {
          c.assignedEmployeeName = clean;
          if (!clean) c.detectedEmployee = '';
          this.server.call(c.id, 'set_employee_name', { employeeName: clean }, 4000).catch(() => {});
        }
      }
    }

    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  async saveQuickTemplates(templates: string[]): Promise<MusePoolState> {
    const clean = (Array.isArray(templates) ? templates : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    this.store.quickTemplates = clean;
    saveMusePoolStore(this.store);
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  private async tickScheduledTasks(): Promise<void> {
    const list = this.store.scheduledTasks || [];
    if (!list.length) return;
    const now = Date.now();
    for (const task of list) {
      if (!task.enabled || task.nextRunAt <= 0) continue;
      if (now < task.nextRunAt) continue;
      if (this.runningScheduledIds.has(task.id)) continue;
      this.executeScheduledTask(task, false).catch(() => {});
    }
  }

  private setTaskRunningStage(taskId: string, stage?: string) {
    const clean = stage ? String(stage).trim() : '';
    const prev = this.runningStageById.get(taskId) || '';
    if (clean === prev) return;
    if (clean) {
      this.runningStageById.set(taskId, clean);
    } else {
      this.runningStageById.delete(taskId);
    }
    this.scheduleEmit();
  }

  private appendGroupAutomationLog(
    groupId: string,
    text: string,
    targetWorkers: Array<{ employeeName?: string; email?: string }>,
    okCount: number,
  ) {
    if (!this.store.groupSentLogs) this.store.groupSentLogs = {};
    const prevLogs = Array.isArray(this.store.groupSentLogs[groupId]) ? this.store.groupSentLogs[groupId] : [];
    const names = targetWorkers
      .map((w) => w.employeeName || (w.email ? w.email.split('@')[0] : ''))
      .filter(Boolean);
    const targetSummary =
      names.length === 0
        ? '无目标'
        : names.length <= 3
          ? names.join('、')
          : `${names.slice(0, 3).join('、')} 等${targetWorkers.length}人`;
    const entry: MuseGroupSentLogItem = {
      id: `glog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      targetCount: targetWorkers.length,
      okCount,
      targetSummary,
      sentAt: Date.now(),
    };
    this.store.groupSentLogs[groupId] = [entry, ...prevLogs].slice(0, 30);
  }

  private getBatchPacingConfig(): {
    batchSize: 1 | 2 | 3 | 4;
    batchWaitMode: MuseBatchWaitMode;
    batchTimeoutSec: number;
    batchIntervalSec: number;
  } {
    const rawSize = Number(this.store.settings?.batchSize);
    const batchSize = (rawSize >= 1 && rawSize <= 4 ? Math.round(rawSize) : 2) as 1 | 2 | 3 | 4;
    const batchWaitMode: MuseBatchWaitMode =
      this.store.settings?.batchWaitMode === 'interval' ? 'interval' : 'ready';
    const batchTimeoutSec = Math.min(
      120,
      Math.max(5, Math.round(Number(this.store.settings?.batchTimeoutSec) || 15)),
    );
    const batchIntervalSec = Math.min(
      60,
      Math.max(1, Math.round(Number(this.store.settings?.batchIntervalSec) || 4)),
    );
    return { batchSize, batchWaitMode, batchTimeoutSec, batchIntervalSec };
  }

  private updateGroupBatchJob(job: MuseBatchJobStatus | null, groupId?: string) {
    if (!groupId) return;
    if (!job) {
      if (this.batchJobsByGroup.delete(groupId)) {
        this.scheduleEmit();
      }
      return;
    }
    this.batchJobsByGroup.set(groupId, job);
    this.scheduleEmit();
  }

  async cancelBatchJob(groupId?: string): Promise<{ cancelled: boolean }> {
    if (groupId) {
      const gid = String(groupId).trim();
      this.batchCancelTokenByGroup.set(gid, (this.batchCancelTokenByGroup.get(gid) || 0) + 1);
      this.batchJobsByGroup.delete(gid);
    } else {
      for (const gid of new Set([
        ...this.batchJobsByGroup.keys(),
        ...this.batchCancelTokenByGroup.keys(),
      ])) {
        this.batchCancelTokenByGroup.set(gid, (this.batchCancelTokenByGroup.get(gid) || 0) + 1);
      }
      this.batchJobsByGroup.clear();
    }
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return { cancelled: true };
  }

  private async waitFixedIntervalWithCancel(
    seconds: number,
    isCancelled: () => boolean,
    onTick?: (remainSec: number) => void,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, seconds) * 1000;
    let lastShownSec = -1;
    while (Date.now() < deadline) {
      if (isCancelled()) return;
      const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      if (remainSec !== lastShownSec) {
        lastShownSec = remainSec;
        onTick?.(remainSec);
      }
      await sleep(Math.min(450, Math.max(120, deadline - Date.now())));
    }
  }

  /**
   * 等待当前这 1~4 个浏览器完成加载并连回 muse.ai 输入框：
   * - 一旦本批全部就绪，立即提前结束等待进入下一批；
   * - 若个别账号掉登录或网速卡慢达到 timeoutSec，绝不关闭已打开的浏览器，仅跳过等待直接处理下一批，防止堵死整队。
   */
  private async waitForBatchChunkReady(opts: {
    chunkKeys: string[];
    mode: 'open' | 'reload';
    triggeredAt: number;
    timeoutSec: number;
    isCancelled: () => boolean;
    onProgress?: (readyCnt: number, remainSec: number) => void;
  }): Promise<void> {
    const { chunkKeys, mode, triggeredAt, timeoutSec, isCancelled, onProgress } = opts;
    if (!chunkKeys.length) return;

    const graceMs = mode === 'open' ? 1400 : 1000;
    const graceEnd = Date.now() + graceMs;
    while (Date.now() < graceEnd) {
      if (isCancelled()) return;
      await sleep(Math.min(350, Math.max(100, graceEnd - Date.now())));
    }

    const deadline = Date.now() + Math.max(5, timeoutSec) * 1000;
    while (Date.now() < deadline) {
      if (isCancelled()) return;
      this.chromesCache = null;
      await this.scanAndBridgeOpenBrowsers().catch(() => {});
      if (isCancelled()) return;

      const curTs = Date.now();
      const st = await this.getState({ includeAllKnownOffline: true });
      const wMap = new Map(st.workers.map((w) => [w.key, w]));
      let readyCnt = 0;
      for (const k of chunkKeys) {
        const w = wMap.get(k);
        if (!w || !w.online || !w.hasComposer) continue;
        if (mode === 'reload') {
          const freshConnected = (w.connectedAt || 0) >= triggeredAt - 250;
          const enoughElapsed = curTs - triggeredAt >= 4200;
          if (!freshConnected && !enoughElapsed) continue;
        }
        readyCnt++;
      }

      const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      onProgress?.(readyCnt, remainSec);
      if (readyCnt >= chunkKeys.length) {
        return;
      }
      await sleep(950);
    }
  }

  private async reloadSingleBatchChunk(
    chunkKeys: string[],
    workerByKey: Map<string, MuseWorkerCard>,
    chromes: ChromeRunningInfo[],
    onlyExistingMuseTab = false,
  ): Promise<{ reloaded: number; reloadedKeys: string[] }> {
    let reloaded = 0;
    const reloadedKeys: string[] = [];

    for (let i = 0; i < chunkKeys.length; i++) {
      const key = chunkKeys[i];
      const w = workerByKey.get(key);
      if (!w) continue;

      if (i > 0) {
        await sleep(280);
      }

      let didReload = false;

      const markClientPendingReload = () => {
        for (const c of this.server.clients.values()) {
          const cm = this.clientMeta.get(c.id);
          if (
            (w.clientId && c.id === w.clientId) ||
            (w.accountId != null && cm?.accountId === w.accountId) ||
            (w.pid && cm?.pid === w.pid)
          ) {
            c.hasComposer = false;
          }
        }
      };

      if ((w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId)) && w.accountId) {
        if (!onlyExistingMuseTab || w.browserOpen || w.online) {
          markClientPendingReload();
          didReload = await firefoxPoolManager.reloadAccountTab(w.accountId, 'https://muse.ai/').catch(() => false);
        }
        if (didReload) {
          reloaded++;
          reloadedKeys.push(key);
          this.optimisticWorkingUntilByKey.delete(key);
          this.workingSinceByKey.delete(key);
        }
        continue;
      }

      const rem = this.store.rememberedWorkers?.[key];
      let ch = w.pid ? chromes.find((c) => c.pid === w.pid) : undefined;
      if (!ch && rem?.userDataDir) {
        ch = chromes.find((c) => c.userDataDir === rem.userDataDir);
      }

      if (ch?.debugPort) {
        try {
          await dismissChromeSigninModals(ch.debugPort, 1200).catch(() => {});
          const pages = await listPages(ch.debugPort, 2000);
          const musePages = pages.filter(
            (p) =>
              p.webSocketDebuggerUrl &&
              /^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(String(p.url || '')),
          );
          if (musePages.length > 0) {
            this.hotPatchedPids.delete(ch.pid);
            markClientPendingReload();
            // 先在浏览器内部将活动标签页从 Gmail 等其他页面切回 muse.ai。
            // 注意：macOS 上 Page.bringToFront 会把整个 Chrome 拉到最前抢焦点，后台受保护的浏览器跳过这一步。
            const primaryMuse = musePages[0];
            if (primaryMuse?.webSocketDebuggerUrl && !isBrowserPidProtected(ch.pid)) {
              await cdpSend(primaryMuse.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2000).catch(() => {});
            }
            for (const mp of musePages) {
              if (!mp.webSocketDebuggerUrl) continue;
              await cdpSend(mp.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: false }, 3500).catch(() => {});
            }
            didReload = true;
          } else if (!onlyExistingMuseTab) {
            this.hotPatchedPids.delete(ch.pid);
            markClientPendingReload();
            const anyPage = pages.find((p) => p.webSocketDebuggerUrl);
            if (anyPage?.webSocketDebuggerUrl) {
              await cdpSend(
                anyPage.webSocketDebuggerUrl,
                'Target.createTarget',
                { url: 'https://muse.ai/', background: false },
                3500,
              ).catch(() => {});
              didReload = true;
            }
          }
        } catch {}
      }

      if (!didReload && w.clientId) {
        try {
          markClientPendingReload();
          const r = await this.server.call(w.clientId, 'reload_page', {}, 4000);
          if (r?.ok) didReload = true;
        } catch {}
      }

      if (didReload) {
        reloaded++;
        reloadedKeys.push(key);
        this.optimisticWorkingUntilByKey.delete(key);
        this.workingSinceByKey.delete(key);
      }
    }

    return { reloaded, reloadedKeys };
  }

  /**
   * 分批刷新指定员工卡片的 muse.ai 网页（自动将浏览器内部活动标签切回 muse.ai + 按全局分批节奏逐批刷新，支持随时停止）
   */
  async reloadWorkersPages(
    keys: string[],
    opts?: {
      groupId?: string;
      onStage?: (stage: string) => void;
      isCancelled?: () => boolean;
      onlyExistingMuseTab?: boolean;
    },
  ): Promise<{ reloaded: number; reloadedKeys: string[]; stopped?: boolean }> {
    const cleanKeys = Array.from(new Set((keys || []).map(String).filter(Boolean)));
    if (!cleanKeys.length) return { reloaded: 0, reloadedKeys: [] };
    const onlyExisting = Boolean(opts?.onlyExistingMuseTab);

    // 单个卡片直接点击「刷新」：快速直刷并自动切回 muse.ai 标签页
    if (cleanKeys.length === 1 && !opts?.groupId && !opts?.onStage) {
      const state = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
      const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
      const chromes = await this.listRunningChromes(true);
      const singleRes = await this.reloadSingleBatchChunk(cleanKeys, workerByKey, chromes, onlyExisting);
      if (singleRes.reloaded > 0) {
        this.scheduleEmit();
        setTimeout(() => {
          this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
        }, 1500);
        setTimeout(() => {
          this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
        }, 3500);
      }
      return singleRes;
    }

    const gid = opts?.groupId ? String(opts.groupId).trim() : undefined;
    if (gid && this.batchJobsByGroup.has(gid)) {
      return { reloaded: 0, reloadedKeys: [], stopped: true };
    }

    const { batchSize, batchWaitMode, batchTimeoutSec, batchIntervalSec } = this.getBatchPacingConfig();
    const startedAt = Date.now();
    const cancelToken = gid ? (this.batchCancelTokenByGroup.get(gid) || 0) + 1 : 0;
    if (gid) {
      this.batchCancelTokenByGroup.set(gid, cancelToken);
    }

    const checkCancelled = () => {
      if (opts?.isCancelled?.()) return true;
      if (gid && this.batchCancelTokenByGroup.get(gid) !== cancelToken) return true;
      return false;
    };

    const reportStage = (done: number, stageText: string) => {
      opts?.onStage?.(stageText);
      if (gid) {
        this.updateGroupBatchJob(
          {
            groupId: gid,
            kind: 'reload',
            done,
            total: cleanKeys.length,
            batchSize,
            stageText,
            startedAt,
          },
          gid,
        );
      }
    };

    let reloaded = 0;
    const reloadedKeys: string[] = [];

    try {
      for (let i = 0; i < cleanKeys.length; i += batchSize) {
        if (checkCancelled()) {
          return { reloaded, reloadedKeys, stopped: true };
        }
        const chunk = cleanKeys.slice(i, i + batchSize);
        const doneAfter = Math.min(i + chunk.length, cleanKeys.length);
        reportStage(doneAfter, `分批刷新中 ${doneAfter}/${cleanKeys.length} (每批${batchSize}个)…`);

        const chunkTriggeredAt = Date.now();
        const state = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
        const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
        const chromes = await this.listRunningChromes(true);
        const chunkRes = await this.reloadSingleBatchChunk(chunk, workerByKey, chromes, onlyExisting);
        reloaded += chunkRes.reloaded;
        reloadedKeys.push(...chunkRes.reloadedKeys);

        const hasMore = i + batchSize < cleanKeys.length;
        if (hasMore) {
          if (batchWaitMode === 'ready' && chunkRes.reloadedKeys.length > 0) {
            await this.waitForBatchChunkReady({
              chunkKeys: chunkRes.reloadedKeys,
              mode: 'reload',
              triggeredAt: chunkTriggeredAt,
              timeoutSec: batchTimeoutSec,
              isCancelled: checkCancelled,
              onProgress: (readyCnt, remainSec) => {
                reportStage(
                  doneAfter,
                  `分批刷新 ${doneAfter}/${cleanKeys.length} · 等本批就绪(${readyCnt}/${chunkRes.reloadedKeys.length}, 兜底${remainSec}s)…`,
                );
              },
            });
          } else {
            await this.waitFixedIntervalWithCancel(batchIntervalSec, checkCancelled, (remainSec) => {
              reportStage(
                doneAfter,
                `分批刷新 ${doneAfter}/${cleanKeys.length} · ${remainSec}s后刷下一批…`,
              );
            });
          }
        } else if (gid && chunkRes.reloadedKeys.length > 0 && !checkCancelled()) {
          await this.waitForBatchChunkReady({
            chunkKeys: chunkRes.reloadedKeys,
            mode: 'reload',
            triggeredAt: chunkTriggeredAt,
            timeoutSec: Math.min(batchTimeoutSec, 8),
            isCancelled: checkCancelled,
            onProgress: (readyCnt) => {
              reportStage(
                doneAfter,
                `刷新收尾就绪检测 (${readyCnt}/${chunkRes.reloadedKeys.length})…`,
              );
            },
          });
        }
      }

      if (reloaded > 0) {
        this.scheduleEmit();
        setTimeout(() => {
          this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
        }, 1600);
      }
      return { reloaded, reloadedKeys, stopped: checkCancelled() };
    } finally {
      if (gid && this.batchCancelTokenByGroup.get(gid) === cancelToken) {
        this.updateGroupBatchJob(null, gid);
      }
    }
  }

  private matchScheduledTaskTargets(
    state: MusePoolState,
    task: MuseScheduledTask,
    taskGroupId: string,
  ): MuseWorkerCard[] {
    const groupWorkers = state.workers.filter(
      (w) => !w.archiveKind && (w.groupId || MUSE_UNGROUPED_ID) === taskGroupId,
    );
    if (task.targetMode === 'all') {
      return groupWorkers;
    }
    const keySet = new Set(task.targetKeys || []);
    const labelSet = new Set(
      (task.targetLabels || []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean),
    );
    return groupWorkers.filter((w) => {
      if (keySet.has(w.key)) return true;
      if (w.employeeName && labelSet.has(w.employeeName.trim().toLowerCase())) return true;
      if (w.email && labelSet.has(w.email.trim().toLowerCase())) return true;
      return false;
    });
  }

  /**
   * 关闭目标员工浏览器（支持默认「直接强制关闭」，以及可选「若正在回复中则等回复完再关 + 超时兜底」）
   * 内置智能防误关保护：
   * - 未打开 muse.ai（用户在干其他事）的浏览器自动跳过不关；
   * - 同一个浏览器里若同时开着 Gmail / Hedra / 云盘等其他网页，仅关闭 muse.ai 标签页，保留窗口与其他网页。
   */
  private async closeScheduledTargetsWithPolicy(
    task: MuseScheduledTask,
    taskGroupId: string,
    closePolicy: MuseScheduleClosePolicy,
    closeWaitMaxMinutes: number,
    isCancelled: () => boolean,
  ): Promise<{
    closed: number;
    closedTabsOnly: number;
    skippedOtherWork: number;
    targetWorkers: MuseWorkerCard[];
    aborted: boolean;
  }> {
    if (closePolicy === 'wait_working') {
      const deadline = Date.now() + Math.max(1, closeWaitMaxMinutes) * 60 * 1000;
      while (Date.now() < deadline) {
        if (isCancelled()) {
          return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0, targetWorkers: [], aborted: true };
        }
        const st = await this.getState({ includeAllKnownOffline: true });
        const curTargets = this.matchScheduledTaskTargets(st, task, taskGroupId);
        const workingList = curTargets.filter((w) => w.online && w.working);
        if (workingList.length === 0) break;
        const remainSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
        this.setTaskRunningStage(
          task.id,
          `等待 ${workingList.length} 个员工回复完再关窗 (兜底剩 ${remainSec}s)…`,
        );
        await sleep(2000);
      }
    }

    if (isCancelled()) {
      return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0, targetWorkers: [], aborted: true };
    }

    const latestState = await this.getState({ includeAllKnownOffline: true });
    const latestTargets = this.matchScheduledTaskTargets(latestState, task, taskGroupId);
    const openTargets = latestTargets.filter((w) => w.browserOpen || w.online || Boolean(w.pid));
    if (openTargets.length === 0) {
      return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0, targetWorkers: latestTargets, aborted: false };
    }

    const closeRes = await this.closeWorkersBrowsers(
      openTargets.map((w) => w.key),
      {
        onStage: (stage) => this.setTaskRunningStage(task.id, stage),
        isCancelled,
        protectOtherWork: true,
      },
    );
    return {
      closed: closeRes.closed,
      closedTabsOnly: closeRes.closedTabsOnly || 0,
      skippedOtherWork: closeRes.skippedOtherWork || 0,
      targetWorkers: openTargets,
      aborted: Boolean(closeRes.stopped),
    };
  }

  private formatCloseResultSummary(closeOut: {
    closed: number;
    closedTabsOnly: number;
    skippedOtherWork: number;
  }, short = false): string {
    const parts: string[] = [];
    if (closeOut.closed > 0) {
      parts.push(short ? `关${closeOut.closed}窗` : `已关闭 ${closeOut.closed} 个 Muse 浏览器`);
    }
    if (closeOut.closedTabsOnly > 0) {
      parts.push(
        short
          ? `仅关Muse页${closeOut.closedTabsOnly}窗`
          : `仅关闭 ${closeOut.closedTabsOnly} 个窗口内的 muse.ai 标签页（保留其他网页）`,
      );
    }
    if (closeOut.skippedOtherWork > 0) {
      parts.push(
        short
          ? `跳过非Muse${closeOut.skippedOtherWork}窗`
          : `保护跳过 ${closeOut.skippedOtherWork} 个未开 Muse 的浏览器`,
      );
    }
    if (parts.length === 0) {
      return short ? '无Muse窗需关' : '当前无打开 muse.ai 的窗口需关闭';
    }
    return parts.join(short ? '·' : ' · ');
  }

  private async executeScheduledTask(
    task: MuseScheduledTask,
    isManualNow = false,
  ): Promise<{ okCount: number; totalCount: number }> {
    if (this.runningScheduledIds.has(task.id)) {
      return { okCount: 0, totalCount: 0 };
    }
    this.runningScheduledIds.add(task.id);
    const runToken = (this.cancelledRunTokenById.get(task.id) || 0) + 1;
    this.cancelledRunTokenById.set(task.id, runToken);
    const isCancelled = () =>
      this.cancelledRunTokenById.get(task.id) !== runToken || (!isManualNow && !task.enabled);

    try {
      const now = Date.now();

      // 先更新下一次触发时间或完成单次任务，避免长流程执行期间重复重入
      if (!isManualNow) {
        if (task.repeatMode === 'once') {
          task.enabled = false;
          task.nextRunAt = 0;
        } else {
          task.nextRunAt = computeNextTaskRunAt(task, now);
        }
      } else if (task.enabled && task.repeatMode !== 'once') {
        task.nextRunAt = computeNextTaskRunAt(task, now);
      }
      saveMusePoolStore(this.store);
      this.scheduleEmit();

      let state = await this.getState({ includeAllKnownOffline: true });
      const validGroupIds = new Set((state.groups || []).map((g) => g.id));
      const taskGroupId = task.groupId || MUSE_UNGROUPED_ID;
      if (taskGroupId !== MUSE_UNGROUPED_ID && !validGroupIds.has(taskGroupId)) {
        return { okCount: 0, totalCount: 0 };
      }

      const cleanText = String(task.text || '').trim();
      const autoOpenOffline = Boolean(task.autoOpenOffline);
      const refreshMode: MuseScheduleRefreshMode = task.refreshMode || 'none';
      const readyTimeoutSec = Math.min(240, Math.max(10, Number(task.readyTimeoutSec) || 45));
      const closeMode: MuseScheduleCloseMode = task.closeMode || 'none';
      const closeDelayMinutes = Math.min(1440, Math.max(1, Number(task.closeDelayMinutes) || 5));
      const closePolicy: MuseScheduleClosePolicy = task.closePolicy || 'force';
      const closeWaitMaxMinutes = Math.min(120, Math.max(1, Number(task.closeWaitMaxMinutes) || 5));

      let targets = this.matchScheduledTaskTargets(state, task, taskGroupId);
      if (targets.length === 0) {
        task.lastRunAt = Date.now();
        task.lastResultText = '本组暂无匹配的目标员工账号';
        saveMusePoolStore(this.store);
        this.scheduleEmit();
        return { okCount: 0, totalCount: 0 };
      }

      // 分支 A：纯定时关闭浏览器（默认直接强制关闭，可选等回复完再关；自动跳过正在干其他事的非 Muse 窗口）
      if (closeMode === 'only_close') {
        const closeOut = await this.closeScheduledTargetsWithPolicy(
          task,
          taskGroupId,
          closePolicy,
          closeWaitMaxMinutes,
          isCancelled,
        );
        if (closeOut.aborted) {
          return { okCount: 0, totalCount: 0 };
        }
        const totalHandled = closeOut.closed + closeOut.closedTabsOnly;
        task.lastRunAt = Date.now();
        task.runCount = (task.runCount || 0) + 1;
        task.lastResultText = this.formatCloseResultSummary(closeOut, false);
        this.appendGroupAutomationLog(
          taskGroupId,
          `[🔌定时关窗] ${task.lastResultText}`,
          closeOut.targetWorkers.length > 0 ? closeOut.targetWorkers : targets,
          totalHandled,
        );
        saveMusePoolStore(this.store);
        this.scheduleEmit();
        return { okCount: totalHandled, totalCount: closeOut.targetWorkers.length || targets.length };
      }

      // 分支 B：完整自动化流水线（按全局分批节奏打开未上线账号 -> 分批刷新网页 -> 智能等待输入框就绪 -> 发送定时消息 -> 可选自动关窗）
      const resultParts: string[] = [];
      const newlyOpenedKeys = new Set<string>();
      const reloadedKeys = new Set<string>();
      let openFinishedAt = 0;
      let reloadStartedAt = 0;

      // 步骤 1：自动按设定的分批节奏（1~4 个一批 + 等本批就绪/间隔秒数）打开未上线账号，跳过用户已手动打开正在干其他活的非 Muse 窗口
      if (autoOpenOffline) {
        const offlineTargets = targets.filter((w) => !w.online);
        if (offlineTargets.length > 0) {
          const openRes = await this.openWorkersToMuse(
            offlineTargets.map((w) => w.key),
            {
              onStage: (stage) => this.setTaskRunningStage(task.id, stage),
              isCancelled,
              skipIfDoingOtherWork: true,
            },
          );
          if (isCancelled()) return { okCount: 0, totalCount: 0 };
          for (const okKey of openRes.openedKeys) newlyOpenedKeys.add(okKey);
          openFinishedAt = Date.now();
          resultParts.push(`开${openRes.opened}窗`);
        }
      }

      if (isCancelled()) return { okCount: 0, totalCount: 0 };

      // 步骤 2：按全局分批节奏刷新已打开的 muse.ai 网页（跳过刚新拉起的窗口，且不往没开 muse.ai 的窗口强塞标签页）
      if (refreshMode === 'all' || refreshMode === 'abnormal') {
        state = await this.getState({ includeAllKnownOffline: true });
        targets = this.matchScheduledTaskTargets(state, task, taskGroupId);
        const candidatesToRefresh = targets.filter((w) => {
          if (newlyOpenedKeys.has(w.key)) return false;
          if (refreshMode === 'all') {
            return w.online || w.browserOpen;
          }
          // abnormal: 仅刷新开了浏览器但未上线，或虽在线但输入框未就绪的窗口
          return (w.browserOpen && !w.online) || (w.online && !w.hasComposer);
        });

        if (candidatesToRefresh.length > 0) {
          reloadStartedAt = Date.now();
          const relRes = await this.reloadWorkersPages(
            candidatesToRefresh.map((w) => w.key),
            {
              onStage: (stage) => this.setTaskRunningStage(task.id, stage),
              isCancelled,
              onlyExistingMuseTab: true,
            },
          );
          if (isCancelled()) return { okCount: 0, totalCount: 0 };
          for (const rk of relRes.reloadedKeys) reloadedKeys.add(rk);
          if (relRes.reloaded > 0) {
            resultParts.push(`刷${relRes.reloaded}页`);
          }
        }
      }

      if (isCancelled()) return { okCount: 0, totalCount: 0 };

      // 步骤 3：智能等待目标网页加载并连回插件、输入框真正就绪（online && hasComposer）
      const expectedReadyKeys = new Set<string>([...newlyOpenedKeys, ...reloadedKeys]);
      if (cleanText) {
        state = await this.getState({ includeAllKnownOffline: true });
        targets = this.matchScheduledTaskTargets(state, task, taskGroupId);
        for (const w of targets) {
          if (w.online) {
            expectedReadyKeys.add(w.key);
          }
        }
      }

      if (expectedReadyKeys.size > 0 && (newlyOpenedKeys.size > 0 || reloadedKeys.size > 0 || cleanText)) {
        // 若刚发起了开号或刷新，先给浏览器 1.4s 启动导航时间
        if (newlyOpenedKeys.size > 0 || reloadedKeys.size > 0) {
          this.setTaskRunningStage(task.id, `等待网页加载就绪 (0/${expectedReadyKeys.size})…`);
          await sleep(1400);
        }

        const bonusSec = newlyOpenedKeys.size > 6 ? Math.min(45, (newlyOpenedKeys.size - 6) * 3) : 0;
        const waitDeadline = Date.now() + (readyTimeoutSec + bonusSec) * 1000;
        let lastScanAt = 0;

        while (Date.now() < waitDeadline) {
          if (isCancelled()) return { okCount: 0, totalCount: 0 };
          const curTs = Date.now();
          if (curTs - lastScanAt >= 2800) {
            lastScanAt = curTs;
            await this.scanAndBridgeOpenBrowsers().catch(() => {});
          }
          state = await this.getState({ includeAllKnownOffline: true });
          const wMap = new Map(state.workers.map((w) => [w.key, w]));
          let readyCnt = 0;
          for (const k of expectedReadyKeys) {
            const w = wMap.get(k);
            if (!w || !w.online || !w.hasComposer) continue;
            if (reloadedKeys.has(k)) {
              const freshConnected = (w.connectedAt || 0) >= reloadStartedAt - 300;
              const enoughElapsed = curTs - reloadStartedAt >= 4800;
              if (!freshConnected && !enoughElapsed) continue;
            }
            if (newlyOpenedKeys.has(k) && curTs - openFinishedAt < 1000) {
              continue;
            }
            readyCnt++;
          }
          this.setTaskRunningStage(task.id, `等待网页加载就绪 (${readyCnt}/${expectedReadyKeys.size})…`);
          if (readyCnt >= expectedReadyKeys.size) {
            break;
          }
          await sleep(1200);
        }

        if (newlyOpenedKeys.size > 0 || reloadedKeys.size > 0) {
          await sleep(500);
        }
      }

      if (isCancelled()) return { okCount: 0, totalCount: 0 };

      // 步骤 4：发送定时消息（若配置了消息文本）
      let okCount = 0;
      let totalCount = 0;

      state = await this.getState({ includeAllKnownOffline: true });
      targets = this.matchScheduledTaskTargets(state, task, taskGroupId);

      if (cleanText) {
        const onlineTargets = targets.filter((w) => w.online);
        if (onlineTargets.length === 0) {
          resultParts.push('无在线就绪窗口可发');
        } else {
          // 若开启了全局自动帮点允许，发消息前顺手自动放行处于待批准状态的窗口
          if (state.settings.autoApproveRequests) {
            const approvalKeys = onlineTargets.filter((w) => Boolean(w.approvalHint)).map((w) => w.key);
            if (approvalKeys.length > 0) {
              await this.respondToApproval(approvalKeys, 'allow').catch(() => {});
              await sleep(600);
            }
          }

          this.setTaskRunningStage(task.id, `正在发送定时消息 (${onlineTargets.length}人)…`);
          const items = onlineTargets.map((w) => ({
            key: w.key,
            text: cleanText,
          }));
          const sendRes = await this.sendMessages(items, {
            staggerEnabled: state.settings.staggerEnabled,
            staggerMs: state.settings.staggerMs,
            groupId: taskGroupId,
            logText: `[⏱️定时] ${cleanText}`,
            taskSource: 'scheduled',
          });
          okCount = sendRes.filter((r) => r.ok).length;
          totalCount = sendRes.length;
          const failCount = totalCount - okCount;
          resultParts.push(
            failCount === 0 ? `发${okCount}/${totalCount}` : `发${okCount}/${totalCount}(败${failCount})`,
          );
        }
      } else {
        // 纯定时打开 / 刷新任务（不发消息）
        const onlineReadyCnt = targets.filter((w) => w.online).length;
        okCount = onlineReadyCnt;
        totalCount = targets.length;
        resultParts.push(`在线${onlineReadyCnt}/${targets.length}`);
        this.appendGroupAutomationLog(
          taskGroupId,
          `[⏱️定时维护] ${resultParts.join(' · ')}`,
          targets,
          onlineReadyCnt,
        );
      }

      // 步骤 5：后置自动关闭浏览器（发完等回复完成后关窗 / 延迟指定分钟后关窗）
      if (closeMode === 'after_delay') {
        const delayDeadline = Date.now() + closeDelayMinutes * 60 * 1000;
        while (Date.now() < delayDeadline) {
          if (isCancelled()) return { okCount, totalCount };
          const remainSec = Math.max(1, Math.ceil((delayDeadline - Date.now()) / 1000));
          const remainText =
            remainSec >= 60 ? `${Math.ceil(remainSec / 60)}分` : `${remainSec}秒`;
          this.setTaskRunningStage(task.id, `已执行，倒计时 ${remainText} 后自动关窗…`);
          await sleep(Math.min(2000, Math.max(300, delayDeadline - Date.now())));
        }
        const closeOut = await this.closeScheduledTargetsWithPolicy(
          task,
          taskGroupId,
          closePolicy,
          closeWaitMaxMinutes,
          isCancelled,
        );
        if (!closeOut.aborted) {
          resultParts.push(this.formatCloseResultSummary(closeOut, true));
        }
      } else if (closeMode === 'after_reply') {
        if (cleanText && okCount > 0) {
          // 先给网页 4.5s 进入流式回复状态，随后轮询等待所有窗口完成回复（连续两次检测无回复中即确认完成）
          this.setTaskRunningStage(task.id, '已发送，等待员工回复完成后自动关窗…');
          for (let wStep = 0; wStep < 3; wStep++) {
            if (isCancelled()) return { okCount, totalCount };
            await sleep(1500);
          }
          const replyDeadline = Date.now() + closeWaitMaxMinutes * 60 * 1000;
          let idleStreak = 0;
          while (Date.now() < replyDeadline) {
            if (isCancelled()) return { okCount, totalCount };
            const curSt = await this.getState({ includeAllKnownOffline: true });
            const curTargets = this.matchScheduledTaskTargets(curSt, task, taskGroupId);
            const workingCnt = curTargets.filter((w) => w.online && w.working).length;
            if (workingCnt === 0) {
              idleStreak++;
              if (idleStreak >= 2) break;
            } else {
              idleStreak = 0;
            }
            const remainSec = Math.max(1, Math.ceil((replyDeadline - Date.now()) / 1000));
            this.setTaskRunningStage(
              task.id,
              workingCnt > 0
                ? `等待 ${workingCnt} 个员工回复完自动关窗 (上限剩 ${remainSec}s)…`
                : '确认回复已完成，准备关闭浏览器…',
            );
            await sleep(2200);
          }
        }
        // 到达此处说明已全部回复完或已达最长兜底时间：按 closePolicy 关闭（默认 force 直接关）
        const closeOut = await this.closeScheduledTargetsWithPolicy(
          task,
          taskGroupId,
          'force',
          closeWaitMaxMinutes,
          isCancelled,
        );
        if (!closeOut.aborted) {
          resultParts.push(this.formatCloseResultSummary(closeOut, true));
        }
      }

      task.lastRunAt = Date.now();
      task.runCount = (task.runCount || 0) + 1;
      task.lastResultText = resultParts.join(' · ') || `成功 ${okCount}/${totalCount}`;

      saveMusePoolStore(this.store);
      this.scheduleEmit();
      return { okCount, totalCount };
    } finally {
      this.runningScheduledIds.delete(task.id);
      this.setTaskRunningStage(task.id, undefined);
    }
  }

  async saveScheduledTask(input: MuseScheduledTaskInput): Promise<MusePoolState> {
    if (!Array.isArray(this.store.scheduledTasks)) {
      this.store.scheduledTasks = [];
    }
    const closeMode: MuseScheduleCloseMode =
      input?.closeMode === 'only_close'
        ? 'only_close'
        : input?.closeMode === 'after_reply'
          ? 'after_reply'
          : input?.closeMode === 'after_delay'
            ? 'after_delay'
            : 'none';
    const cleanText = closeMode === 'only_close' ? '' : String(input?.text || '').trim();
    const autoOpenOffline = closeMode === 'only_close' ? false : Boolean(input?.autoOpenOffline);
    const refreshMode: MuseScheduleRefreshMode =
      closeMode === 'only_close'
        ? 'none'
        : input?.refreshMode === 'all'
          ? 'all'
          : input?.refreshMode === 'abnormal'
            ? 'abnormal'
            : 'none';

    const hasAnyAction =
      Boolean(cleanText) ||
      autoOpenOffline ||
      refreshMode !== 'none' ||
      closeMode !== 'none';
    if (!hasAnyAction) {
      return this.getState();
    }

    const intervalMinutes = Math.max(1, Math.round(Number(input?.intervalMinutes) || 15));
    const repeatMode: MuseScheduleRepeatMode =
      input?.repeatMode === 'once' ? 'once' : input?.repeatMode === 'daily' ? 'daily' : 'loop';
    const dailyTime = normalizeDailyTime(input?.dailyTime);
    const readyTimeoutSec = Math.min(240, Math.max(10, Math.round(Number(input?.readyTimeoutSec) || 45)));
    const closeDelayMinutes = Math.min(1440, Math.max(1, Math.round(Number(input?.closeDelayMinutes) || 5)));
    const closePolicy: MuseScheduleClosePolicy =
      input?.closePolicy === 'wait_working' ? 'wait_working' : 'force';
    const closeWaitMaxMinutes = Math.min(120, Math.max(1, Math.round(Number(input?.closeWaitMaxMinutes) || 5)));

    const targetMode: 'all' | 'custom' = input?.targetMode === 'custom' ? 'custom' : 'all';
    const targetKeys = Array.from(new Set((input?.targetKeys || []).map(String).filter(Boolean)));

    const currentState = await this.getState({ includeAllKnownOffline: true });
    const validGroupIds = new Set((currentState.groups || []).map((g) => g.id));
    const reqGroupId = String(input?.groupId || '').trim();
    const resolvedInputGroupId =
      reqGroupId && (reqGroupId === MUSE_UNGROUPED_ID || validGroupIds.has(reqGroupId))
        ? reqGroupId
        : undefined;

    const workerByKey = new Map(currentState.workers.map((w) => [w.key, w]));
    const derivedLabels = new Set<string>(
      (input?.targetLabels || []).map((s) => String(s || '').trim()).filter(Boolean),
    );
    for (const k of targetKeys) {
      const w = workerByKey.get(k);
      if (w?.employeeName) derivedLabels.add(w.employeeName.trim());
      else if (w?.email) derivedLabels.add(w.email.trim());
    }

    const now = Date.now();
    const enabled = input?.enabled !== undefined ? Boolean(input.enabled) : true;
    const nextRunAt = enabled ? computeNextTaskRunAt({ repeatMode, intervalMinutes, dailyTime }, now) : 0;

    let savedTask: MuseScheduledTask | undefined;
    if (input?.id) {
      const idx = this.store.scheduledTasks.findIndex((t) => t.id === input.id);
      if (idx >= 0) {
        const prev = this.store.scheduledTasks[idx];
        // 编辑保存时若任务正在等待旧流程，取消旧的挂起等待
        this.cancelledRunTokenById.set(prev.id, (this.cancelledRunTokenById.get(prev.id) || 0) + 1);
        savedTask = {
          ...prev,
          groupId: resolvedInputGroupId || prev.groupId || MUSE_UNGROUPED_ID,
          text: cleanText,
          intervalMinutes,
          repeatMode,
          dailyTime,
          targetMode,
          targetKeys,
          targetLabels: Array.from(derivedLabels),
          autoOpenOffline,
          refreshMode,
          readyTimeoutSec,
          closeMode,
          closeDelayMinutes,
          closePolicy,
          closeWaitMaxMinutes,
          enabled,
          nextRunAt,
        };
        this.store.scheduledTasks[idx] = savedTask;
      }
    }

    if (!savedTask) {
      savedTask = {
        id: `sched_${now}_${Math.random().toString(36).slice(2, 7)}`,
        groupId: resolvedInputGroupId || currentState.settings.activeGroupId || MUSE_UNGROUPED_ID,
        text: cleanText,
        intervalMinutes,
        repeatMode,
        dailyTime,
        targetMode,
        targetKeys,
        targetLabels: Array.from(derivedLabels),
        autoOpenOffline,
        refreshMode,
        readyTimeoutSec,
        closeMode,
        closeDelayMinutes,
        closePolicy,
        closeWaitMaxMinutes,
        enabled,
        nextRunAt,
        runCount: 0,
        createdAt: now,
      };
      this.store.scheduledTasks.unshift(savedTask);
    }

    saveMusePoolStore(this.store);

    if (input?.runImmediately && savedTask) {
      // 立即执行可能包含开号/等待就绪/后置关窗等耗时步骤，采用异步后台执行并通过 runningStage 实时推送状态，避免卡住保存弹窗！
      this.executeScheduledTask(savedTask, true).catch(() => {});
    }

    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async toggleScheduledTask(id: string, enabled: boolean): Promise<MusePoolState> {
    const list = this.store.scheduledTasks || [];
    const target = list.find((t) => t.id === id);
    if (target) {
      target.enabled = Boolean(enabled);
      if (!target.enabled) {
        target.nextRunAt = 0;
        this.cancelledRunTokenById.set(id, (this.cancelledRunTokenById.get(id) || 0) + 1);
        this.runningStageById.delete(id);
      } else {
        target.nextRunAt = computeNextTaskRunAt(target, Date.now());
      }
      saveMusePoolStore(this.store);
    }
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async deleteScheduledTask(id: string): Promise<MusePoolState> {
    this.cancelledRunTokenById.set(id, (this.cancelledRunTokenById.get(id) || 0) + 1);
    this.runningStageById.delete(id);
    if (Array.isArray(this.store.scheduledTasks)) {
      this.store.scheduledTasks = this.store.scheduledTasks.filter((t) => t.id !== id);
      saveMusePoolStore(this.store);
    }
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async runScheduledTaskNow(
    id: string,
  ): Promise<{ state: MusePoolState; okCount: number; totalCount: number }> {
    const list = this.store.scheduledTasks || [];
    const target = list.find((t) => t.id === id);
    let res = { okCount: 0, totalCount: 0 };
    if (target) {
      // 若包含后置关窗或自动开号等待等长耗时流水线，前段等待开号/发送完或直接完整执行；这里直接 await 并通过 runningStage 实时向前端推送进度
      res = await this.executeScheduledTask(target, true);
    }
    const state = await this.getState();
    IPC.send('musePoolStateChange', state);
    return { state, ...res };
  }

  private async findMusePageWsUrlForWorker(w: MuseWorkerCard, chromes: ChromeRunningInfo[]): Promise<string> {
    if (w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId)) {
      return '';
    }
    let ch = w.pid ? chromes.find((c) => c.pid === w.pid) : undefined;
    if (!ch) {
      const rem = this.store.rememberedWorkers?.[w.key];
      if (rem?.userDataDir) {
        ch = chromes.find((c) => c.userDataDir === rem.userDataDir);
      }
    }
    if (!ch?.debugPort) return '';
    const pages = await listPages(ch.debugPort, 2000);
    const musePages = pages.filter(
      (p) => p.webSocketDebuggerUrl && /^https?:\/\/([a-z0-9-]+\.)*muse\.ai(\/|$)/i.test(String(p.url || '')),
    );
    if (musePages.length === 0) return '';
    const exact = w.url ? musePages.find((p) => String(p.url || '') === w.url) : undefined;
    return (exact || musePages[0])?.webSocketDebuggerUrl || '';
  }

  async pickImages(): Promise<MusePickedImageItem[]> {
    const res = await dialog.showOpenDialog({
      title: '选择要发送给 Muse 员工的图片（可多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
    });
    if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
      return [];
    }
    const items: MusePickedImageItem[] = [];
    for (const fp of res.filePaths) {
      try {
        if (!existsSync(fp)) continue;
        const buf = readFileSync(fp);
        const ext = extname(fp) || '.png';
        const mimeType = mimeFromExt(ext);
        items.push({
          path: fp,
          name: basename(fp),
          mimeType,
          previewDataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
        });
      } catch {}
    }
    return items;
  }

  async respondToApproval(
    keys: string[],
    decision: 'allow' | 'reject',
    options?: { preferAlwaysAllow?: boolean },
  ): Promise<{
    okCount: number;
    results: Array<{ key: string; employeeName: string; ok: boolean; buttonText?: string; error?: string }>;
  }> {
    const state = await this.getState();
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const chromes = await this.listRunningChromes();
    const mode: 'allow' | 'reject' = decision === 'reject' ? 'reject' : 'allow';
    const preferAlways = Boolean(options?.preferAlwaysAllow);
    const results: Array<{ key: string; employeeName: string; ok: boolean; buttonText?: string; error?: string }> = [];
    let okCount = 0;

    for (const key of keys) {
      const w = workerByKey.get(key);
      if (!w) {
        results.push({ key, employeeName: '', ok: false, error: '未找到该员工窗口' });
        continue;
      }
      const empLabel = w.employeeName || w.email || key;
      try {
        let clickRes: { ok?: boolean; buttonText?: string; error?: string } | null = null;
        const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
        if (wsUrl) {
          clickRes = await evaluate(wsUrl, buildRespondApprovalExpr(mode, preferAlways), 6500);
        } else if (w.clientId) {
          clickRes = await this.server.call(
            w.clientId,
            'respond_approval',
            { decision: mode, preferAlwaysAllow: preferAlways },
            8000,
          );
        } else {
          clickRes = { ok: false, error: '该窗口未在线或无法连接调试通道' };
        }
        if (
          !clickRes?.ok &&
          w.accountId &&
          (w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId))
        ) {
          const ffLive = firefoxPoolManager.findLiveTabForAccount(w.accountId);
          if (ffLive?.tab?.tabId) {
            const ffRes = await firefoxPoolManager
              .execInSpecificTab(
                ffLive.ffInstanceId,
                ffLive.tab.tabId,
                buildRespondApprovalExpr(mode, preferAlways),
                6500,
              )
              .catch(() => null);
            if (ffRes && typeof ffRes === 'object') {
              clickRes = ffRes;
            }
          }
        }

        if (clickRes?.ok) {
          okCount++;
          if (w.pid) {
            const prev = this.cdpActivityByPid.get(w.pid);
            if (prev) {
              this.cdpActivityByPid.set(w.pid, {
                ...prev,
                approvalHint: '',
                approvalDetail: '',
                working: mode === 'allow' ? true : prev.working,
              });
            }
          }
          if (mode === 'allow') {
            const nowTs = Date.now();
            this.optimisticWorkingUntilByKey.set(key, nowTs + 4500);
            if (!this.workingSinceByKey.has(key)) this.workingSinceByKey.set(key, nowTs);
          }
          results.push({
            key,
            employeeName: empLabel,
            ok: true,
            buttonText: clickRes.buttonText || (mode === 'allow' ? '允许' : '拒绝'),
          });
        } else {
          results.push({
            key,
            employeeName: empLabel,
            ok: false,
            error: String(clickRes?.error || '未找到可点击按钮'),
          });
        }
      } catch (e: any) {
        results.push({
          key,
          employeeName: empLabel,
          ok: false,
          error: String(e?.message || e || '操作失败'),
        });
      }
    }

    this.scheduleEmit();
    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().catch(() => {});
    }, 500);
    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().catch(() => {});
    }, 1800);
    return { okCount, results };
  }

  async sendMessages(
    items: Array<{ key: string; text: string; images?: MuseImageAttachment[] }>,
    options?: {
      staggerEnabled?: boolean;
      staggerMs?: number;
      groupId?: string;
      logText?: string;
      imageCount?: number;
      /** 卡片执行记录来源：默认有分组为同步群发，否则为手动发送；定时任务传 scheduled */
      taskSource?: MuseTaskSource;
    },
  ): Promise<MuseSendResultItem[]> {
    const state = await this.getState();
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const taskSource: MuseTaskSource = options?.taskSource || (options?.groupId ? 'broadcast' : 'manual');
    const textByKey: Record<string, string> = {};
    for (const it of items) textByKey[it.key] = String(it.text || '').trim();
    const sameText = new Set(Object.values(textByKey)).size <= 1;
    const runId = items.length
      ? taskRecords.startRun({
          source: taskSource,
          text: String(items[0]?.text || '').trim() || (items[0]?.images?.length ? '[图片]' : ''),
          keys: items.map((it) => it.key),
          initialStatus: 'running',
          textByKey: sameText ? undefined : textByKey,
        })
      : undefined;
    const staggerEnabled = options?.staggerEnabled ?? state.settings.staggerEnabled;
    const staggerMs = Math.max(0, options?.staggerMs ?? state.settings.staggerMs ?? 350);

    const hasAnyImages = items.some((it) => Array.isArray(it.images) && it.images.length > 0);
    const chromes = hasAnyImages ? await this.listRunningChromes() : [];

    // 针对群发同一批图片：缓存准备好的本地临时图片文件，避免重复写盘
    const preparedCache = new Map<MuseImageAttachment[], PreparedMuseImage[]>();
    const results: MuseSendResultItem[] = [];

    for (let i = 0; i < items.length; i++) {
      const { key, text, images } = items[i];
      const w = workerByKey.get(key);
      const cleanText = String(text || '').trim();
      let preparedImages: PreparedMuseImage[] = [];
      if (Array.isArray(images) && images.length > 0) {
        if (preparedCache.has(images)) {
          preparedImages = preparedCache.get(images)!;
        } else {
          preparedImages = prepareMuseAttachments(images);
          preparedCache.set(images, preparedImages);
        }
      }

      if (!w) {
        taskRecords.update(runId, key, { status: 'failed', reason: '未找到目标窗口' });
        results.push({ key, employeeName: '', email: '', ok: false, error: '未找到目标窗口' });
        continue;
      }
      if (!w.online || (!w.clientId && !w.pid)) {
        const err = '该窗口尚未打开或未连接 muse.ai';
        taskRecords.update(runId, key, { status: 'failed', reason: '窗口没开或没连上 muse.ai' });
        this.sendStatusMap.set(key, { lastSendError: err, lastSentAt: Date.now() });
        results.push({ key, employeeName: w.employeeName, email: w.email, ok: false, error: err });
        continue;
      }
      if (!cleanText && preparedImages.length === 0) {
        results.push({ key, employeeName: w.employeeName, email: w.email, ok: false, error: '消息和图片均为空' });
        continue;
      }

      if (i > 0 && staggerEnabled && staggerMs > 0) {
        await sleep(staggerMs);
      }

      const sentSummary =
        preparedImages.length > 0
          ? `${preparedImages.length > 1 ? `[🖼️ 图片×${preparedImages.length}]` : '[🖼️ 图片]'}${cleanText ? ` ${cleanText}` : ''}`
          : cleanText;

      try {
        this.lastSentPayloadByKey.set(key, {
          text: cleanText,
          preparedImages,
          runId,
          sentAt: Date.now(),
        });
        if (w.clientId) {
          const targetClient = this.server.clients.get(w.clientId);
          if (targetClient) targetClient.lastActiveAt = Date.now();
        }
        taskRecords.setStage(runId, key, '正在发送消息…');
        const preHealth = await this.probeWorkerSendHealth(w);
        if (preHealth.composerLocked) {
          if (this.store.settings.autoApproveRequests) {
            taskRecords.setStage(runId, key, '检测到任务需审核锁定，正在自动点击允许…');
            await this.respondToApproval([key], 'allow').catch(() => {});
            await sleep(1500);
          } else {
            const lockErr = `当前窗口处于「${preHealth.approvalHint || '一项任务需要审核'}」锁定状态，无法发送消息`;
            taskRecords.update(runId, key, { status: 'failed', reason: lockErr });
            this.sendStatusMap.set(key, {
              lastSendError: lockErr,
              lastSentText: sentSummary,
              lastSentAt: Date.now(),
            });
            results.push({ key, employeeName: w.employeeName, email: w.email, ok: false, error: lockErr });
            continue;
          }
        } else if (preHealth.hasRetryButton) {
          taskRecords.setStage(runId, key, '检测到页面存在「重试」按钮，正在先点击重试…');
          await this.clickRetryOnWorker(w).catch(() => {});
          await sleep(1800);
        }
        const { snap: baseSnap, msgs: baseMsgs } = await this.getHydratedBaselineSnapshot(w.clientId, w.messages);
        const wasWorkingBeforeSend = Boolean(baseSnap ? baseSnap.working || baseSnap.typingBubble : w.working);

        let res: { ok?: boolean; error?: string; composerLocked?: boolean } | null = null;
        if (preparedImages.length > 0) {
          const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
          if (wsUrl) {
            res = await cdpUploadAndSendToMuse(
              wsUrl,
              preparedImages.map((img) => img.localPath),
              cleanText,
              25_000,
            );
          } else if (w.clientId) {
            res = await this.sendPromptViaPlugin(
              w.clientId,
              {
                text: cleanText,
                images: preparedImages.map((img) => ({
                  name: img.name,
                  mimeType: img.mimeType,
                  base64: img.base64,
                })),
              },
              25_000,
            );
          } else {
            res = { ok: false, error: '未找到可用的发送通道' };
          }
        } else if (w.clientId) {
          res = await this.sendPromptViaPlugin(w.clientId, { text: cleanText }, 15_000);
        } else {
          res = { ok: false, error: '窗口插件通道未连接' };
        }

        if (res?.ok) {
          const sentAt = Date.now();
          this.sendStatusMap.set(key, {
            lastSendError: undefined,
            lastSentText: sentSummary,
            lastSentAt: sentAt,
          });
          // 发送成功后立即进入等待回复状态（无缝衔接网页跳出 ••• 的瞬间），并快速触发一次 CDP 状态扫描
          this.optimisticWorkingUntilByKey.set(key, sentAt + 4200);
          if (!this.workingSinceByKey.has(key)) {
            this.workingSinceByKey.set(key, sentAt);
          }
          results.push({ key, employeeName: w.employeeName, email: w.email, ok: true });
          // 三步确认（后台进行，不拖慢群发；若检测到「未确认送达」或消息未上屏则自动刷新账号并重发）
          const preSendBaselineIds = new Set(baseMsgs.map((m) => m.id));
          taskRecords.update(runId, key, {
            status: 'running',
            stage: '已发送，确认 Muse 是否开始执行…',
            steps: { cleared: true, appeared: false, started: false },
          });
          void this.confirmMuseSendStarted({
            key,
            accountId: w.accountId,
            email: w.email,
            clientId: w.clientId || '',
            text: cleanText,
            hasImages: preparedImages.length > 0,
            wasWorkingBeforeSend,
            baselineMsgIds: preSendBaselineIds,
            baselineCount: baseMsgs.length,
          })
            .then(async (conf) => {
              const steps = { cleared: true, appeared: conf.appeared || conf.started, started: conf.started };
              if (conf.started) {
                taskRecords.update(runId, key, { status: 'started', steps });
                return;
              }
              if ((conf.deliveryFailed || !conf.appeared) && this.canAutoRecoverSignature(key, cleanText)) {
                const recovered = await this.reloadAndResendOnce({
                  w,
                  key,
                  accountId: w.accountId,
                  email: w.email || key,
                  text: cleanText,
                  preparedImages,
                  runId,
                  previousClientId: w.clientId,
                  preSendBaselineIds,
                  preSendBaselineCount: baseMsgs.length,
                  triggerLabel: conf.deliveryFailed ? '检测到「未确认送达」' : '消息未上屏',
                });
                if (recovered) {
                  this.applyRecoveryResultToRecords({
                    key,
                    runId,
                    sentSummary,
                    res: recovered,
                  });
                  return;
                }
              }
              if (conf.deliveryFailed) {
                const reason = '检测到「未确认送达」，发送失败';
                taskRecords.update(runId, key, {
                  status: 'failed',
                  reason,
                  steps: { cleared: true, appeared: false, started: false },
                });
                this.sendStatusMap.set(key, {
                  lastSendError: reason,
                  lastSentText: sentSummary,
                  lastSentAt: Date.now(),
                });
                this.scheduleEmit();
              } else if (conf.appeared) {
                taskRecords.update(runId, key, {
                  status: 'sent_no_response',
                  reason: '对话里已出现这条消息，但 20 秒内 Muse 没开始执行',
                  steps,
                });
              } else {
                taskRecords.update(runId, key, {
                  status: 'failed',
                  reason: '输入框清空了，但对话里没出现这条消息',
                  steps,
                });
              }
            })
            .catch(() => {});
        } else {
          const nowSnap = await this.snapshotOf(w.clientId);
          const museBusy = Boolean(nowSnap ? nowSnap.working || nowSnap.typingBubble : w.working);
          const isLockedErr = Boolean(res?.composerLocked || /需要审核|需要審核|需要检阅|需要檢閱|需要审阅|需要審閱|需要批准|需要核准|锁定状态|鎖定狀態/i.test(String(res?.error || '')));
          let err = String(res?.error || '发送未确认');
          if (isLockedErr && !this.store.settings.autoApproveRequests) {
            taskRecords.update(runId, key, { status: 'failed', reason: err });
          } else if (museBusy && preparedImages.length === 0 && cleanText) {
            // Muse 正忙导致发不进去：后台等它空闲后自动补发
            err = 'Muse 正在执行上一个任务，已自动等空闲后补发';
            taskRecords.update(runId, key, { status: 'busy_wait', stage: 'Muse 正忙，等空闲后自动补发…' });
            void this.sendAndConfirm({
              w,
              key,
              accountId: w.accountId,
              email: w.email || key,
              text: cleanText,
              preparedImages: [],
              runId,
              busyWaitSec: 300,
            })
              .then((r) => {
                if (r.status === 'failed') taskRecords.update(runId, key, { status: 'failed', reason: r.reason });
              })
              .catch(() => {});
          } else if ((w.browserOpen || w.online) && this.canAutoRecoverSignature(key, cleanText)) {
            err = '发送未成功，已自动刷新账号并尝试重发';
            taskRecords.update(runId, key, {
              status: 'running',
              stage: '发送异常，正在自动刷新账号并重发…',
            });
            const preSendBaselineIds = new Set(baseMsgs.map((m) => m.id));
            void this.reloadAndResendOnce({
              w,
              key,
              accountId: w.accountId,
              email: w.email || key,
              text: cleanText,
              preparedImages,
              runId,
              previousClientId: w.clientId,
              preSendBaselineIds,
              preSendBaselineCount: baseMsgs.length,
              triggerLabel: '发送未成功',
            })
              .then((recovered) => {
                if (!recovered) return;
                this.applyRecoveryResultToRecords({
                  key,
                  runId,
                  sentSummary,
                  res: recovered,
                });
              })
              .catch((recoveryErr: any) => {
                taskRecords.update(runId, key, {
                  status: 'failed',
                  reason: String(recoveryErr?.message || recoveryErr || '自动刷新重发失败'),
                });
                this.scheduleEmit();
              });
          } else {
            taskRecords.update(runId, key, { status: 'failed', reason: this.friendlySendError(res?.error, museBusy) });
          }
          this.sendStatusMap.set(key, {
            lastSendError: err,
            lastSentText: sentSummary,
            lastSentAt: Date.now(),
          });
          results.push({ key, employeeName: w.employeeName, email: w.email, ok: false, error: err });
        }
      } catch (e: any) {
        const err = String(e?.message || e || '发送失败');
        taskRecords.update(runId, key, { status: 'failed', reason: err });
        this.sendStatusMap.set(key, {
          lastSendError: err,
          lastSentText: sentSummary,
          lastSentAt: Date.now(),
        });
        results.push({ key, employeeName: w.employeeName, email: w.email, ok: false, error: err });
      }
    }

    if (options?.groupId && results.length > 0) {
      const gid = String(options.groupId).trim();
      const validGroupIds = new Set((state.groups || []).map((g) => g.id));
      if (gid === MUSE_UNGROUPED_ID || validGroupIds.has(gid)) {
        if (!this.store.groupSentLogs) this.store.groupSentLogs = {};
        const prevLogs = Array.isArray(this.store.groupSentLogs[gid]) ? this.store.groupSentLogs[gid] : [];
        const okCount = results.filter((r) => r.ok).length;
        const names = results
          .map((r) => r.employeeName || (r.email ? r.email.split('@')[0] : ''))
          .filter(Boolean);
        const targetSummary =
          names.length <= 3
            ? names.join('、')
            : `${names.slice(0, 3).join('、')} 等${results.length}人`;
        const firstImgCnt =
          options.imageCount ??
          (Array.isArray(items[0]?.images) ? items[0].images.length : 0);
        const displayLogText =
          (options.logText !== undefined ? options.logText : items[0]?.text || '').trim() ||
          (firstImgCnt > 0 ? `[发送图片 ×${firstImgCnt}]` : '');
        const entry: MuseGroupSentLogItem = {
          id: `glog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          text: displayLogText,
          imageCount: firstImgCnt > 0 ? firstImgCnt : undefined,
          targetCount: results.length,
          okCount,
          targetSummary,
          sentAt: Date.now(),
        };
        this.store.groupSentLogs[gid] = [entry, ...prevLogs].slice(0, 30);
        saveMusePoolStore(this.store);
      }
    }

    this.scheduleEmit();
    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().catch(() => {});
    }, 500);
    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().catch(() => {});
    }, 1800);
    return results;
  }

  async stopTasks(keys: string[]): Promise<{ stopped: number }> {
    const state = await this.getState();
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    let stopped = 0;
    for (const key of keys) {
      const w = workerByKey.get(key);
      if (!w?.clientId) continue;
      try {
        const r = await this.server.call(w.clientId, 'stop_task', {}, 8000);
        if (r?.ok) {
          stopped++;
          this.optimisticWorkingUntilByKey.delete(key);
          this.workingSinceByKey.delete(key);
        }
      } catch {}
    }
    this.scheduleEmit();
    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().catch(() => {});
    }, 400);
    return { stopped };
  }

  async focusBrowserWindow(key: string): Promise<{ ok: boolean; error?: string }> {
    const state = await this.getState();
    const w = state.workers.find((x) => x.key === key);
    if (!w) return { ok: false, error: '未找到该窗口' };

    if ((w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId)) && w.accountId) {
      const ok = await firefoxPoolManager.focusAccountTab(w.accountId).catch(() => false);
      return ok ? { ok: true } : { ok: false, error: 'Firefox 容器标签未打开，请先点击打开' };
    }

    // 1. 若有调试端口，先把该浏览器内的 muse.ai 标签页激活到前台标签
    if (w.pid) {
      // 用户主动「切窗」：先解除焦点保安对它的保护，否则刚切出来就会被藏回去
      await unprotectBrowserPid(w.pid);
      const chromes = await this.listRunningChromes();
      const ch = chromes.find((c) => c.pid === w.pid);
      if (ch?.debugPort) {
        const pages = await listPages(ch.debugPort, 1500);
        const musePage = pages.find((p) => p.url && p.url.includes('muse.ai'));
        if (musePage?.webSocketDebuggerUrl) {
          await cdpSend(musePage.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2000).catch(() => {});
        }
      }
      // 2. 原生激活对应进程窗口到最前（macOS & Windows）
      if (process.platform === 'darwin' || process.platform === 'win32') {
        await runBrowserWindowNative(['activate-app', String(w.pid)]).catch(() => {});
      }
      return { ok: true };
    }

    return { ok: false, error: '未找到该窗口的进程号，请确认浏览器仍在运行' };
  }

  async openAccountsToMuse(
    accountIds: number[],
    opts?: { background?: boolean },
  ): Promise<{ opened: number }> {
    const ids = Array.from(new Set((accountIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    if (!ids.length) return { opened: 0 };

    const urlMap: Record<number, string> = {};
    const emailOf: Record<number, string> = {};
    const validIds: number[] = [];
    const accById = new Map<number, any>();

    for (const id of ids) {
      const acc = await db.Account.getAccountById(id).catch(() => null);
      if (acc?.email) {
        validIds.push(id);
        emailOf[id] = acc.email;
        urlMap[id] = 'https://muse.ai/';
        accById.set(id, acc);
      }
    }
    if (!validIds.length) return { opened: 0 };

    const firefoxIds = validIds.filter((id) => firefoxPoolManager.isFirefoxAccount(id));
    const chromeIds = validIds.filter((id) => !firefoxPoolManager.isFirefoxAccount(id));
    let ffOpenedCount = 0;

    if (firefoxIds.length > 0) {
      const ffActive = !opts?.background;
      for (const id of firefoxIds) {
        const ffRes = await firefoxPoolManager
          .openAccountTab(id, 'https://muse.ai/', ffActive, ffActive)
          .catch(() => ({ ok: false }));
        if (ffRes.ok) {
          ffOpenedCount++;
        }
      }
      await db.Account.updateAccountsInBulk(
        firefoxIds.map((id) => ({ id, lastOpenedTimestamp: Date.now() })),
      ).catch(() => {});
    }

    let openedMap: Record<number, number> = {};
    if (chromeIds.length > 0) {
      if (opts?.background) {
        // 批量/定时后台打开：隐藏启动 + 焦点保安，不铺满屏幕、不抢焦点
        try {
          await db.Account.updateAccountsInBulk(chromeIds.map((id) => ({ id, lastOpenedTimestamp: Date.now() }))).catch(() => {});
          const res = await spawnFallbackOpen(chromeIds, emailOf, urlMap, { background: true });
          if (res) Object.assign(openedMap, res);
          for (const [id, pid] of Object.entries(openedMap)) {
            taskManager.registerExternalBrowser(accById.get(Number(id)), pid);
          }
        } catch {}
      } else {
        try {
          const res = await taskManager.openBrowsersByIds(chromeIds, urlMap);
          if (res) Object.assign(openedMap, res);
        } catch {}

        const missed = chromeIds.filter((id) => !openedMap[id]);
        if (missed.length) {
          await sleep(1000);
          const fb = await spawnFallbackOpen(missed, emailOf, urlMap);
          if (fb) Object.assign(openedMap, fb);
        }
      }
    }

    const openedCount = Object.keys(openedMap).length + ffOpenedCount;
    if (openedCount > 0 && !opts?.background) {
      try { autoOpenBrowserSwitcher(); } catch {}
    }

    setTimeout(() => {
      this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
    }, 2200);

    return { opened: openedCount };
  }

  private async openSingleBatchChunk(
    chunkKeys: string[],
    activateOsWindow = false,
    skipIfDoingOtherWork = false,
  ): Promise<{ opened: number; openedKeys: string[] }> {
    if (!chunkKeys.length) return { opened: 0, openedKeys: [] };

    const state = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const chromes = await this.listRunningChromes(true);
    // 单卡「打开」= 用户要看（前台）；分批 / 定时打开 = 后台（跟随「后台静默登录」设置）
    const background = !activateOsWindow && (await isBackgroundLoginEnabled());

    const accIdsToLaunch: Array<{ accId: number; key: string }> = [];
    const openedKeys: string[] = [];
    let opened = 0;

    for (const key of chunkKeys) {
      const w = workerByKey.get(key);
      const rem = this.store.rememberedWorkers?.[key];
      const targetUrl = 'https://muse.ai/';
      const resolvedAccId =
        w?.accountId ?? rem?.accountId ?? (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);

      // 情况 0：已托管到 Firefox 多容器引擎的账号，走 Firefox 容器标签打开/激活
      if (resolvedAccId && Number.isInteger(resolvedAccId) && resolvedAccId > 0 && (w?.firefoxInfo || firefoxPoolManager.isFirefoxAccount(resolvedAccId))) {
        if (skipIfDoingOtherWork && !w?.online) {
          const ffLive = firefoxPoolManager.findLiveTabForAccount(resolvedAccId);
          const tabUrl = String(ffLive?.tab?.url || '');
          if (ffLive?.tab && !isMusePageUrl(tabUrl) && !isBlankOrInternalStartupUrl(tabUrl)) {
            continue;
          }
        }
        const ffRes = await firefoxPoolManager
          .openAccountTab(resolvedAccId, targetUrl, activateOsWindow, activateOsWindow)
          .catch(() => ({ ok: false }));
        if (ffRes.ok) {
          opened++;
          openedKeys.push(key);
        }
        continue;
      }

      // 情况 1：浏览器进程已经打开了，检查是否已有 muse.ai 页面，或用户是否正在用该窗口干其他事
      if (w?.browserOpen && w.pid) {
        if (skipIfDoingOtherWork && !w.online) {
          const ch = chromes.find((c) => c.pid === w.pid);
          if (!ch?.debugPort) {
            // 后台定时任务：用户手动开着浏览器且未连 Muse、无调试端口可查，不强塞标签页打断用户
            continue;
          }
          try {
            const pages = await listPages(ch.debugPort, 1500);
            const existingMuse = pages.find((p) => isMusePageUrl(p.url));
            const otherWorkPages = pages.filter(
              (p) => !isMusePageUrl(p.url) && !isBlankOrInternalStartupUrl(p.url),
            );
            if (!existingMuse && otherWorkPages.length > 0) {
              // 用户正用这个账号浏览器干其他非 Muse 的事，后台定时任务跳过不打扰
              continue;
            }
          } catch {
            continue;
          }
        }

        const ch = chromes.find((c) => c.pid === w.pid);
        if (ch?.debugPort) {
          try {
            if (background) protectBrowserPid(w.pid, 'soft');
            const pages = await listPages(ch.debugPort, 1500);
            const existingMuse = pages.find((p) => p.url && p.url.includes('muse.ai'));
            if (existingMuse?.webSocketDebuggerUrl) {
              if (!background) {
                await cdpSend(existingMuse.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2000).catch(() => {});
              }
            } else {
              const anyPage = pages.find((p) => p.webSocketDebuggerUrl);
              if (anyPage?.webSocketDebuggerUrl) {
                await cdpSend(
                  anyPage.webSocketDebuggerUrl,
                  'Target.createTarget',
                  { url: targetUrl, background },
                  3000,
                ).catch(() => {});
              }
            }
            if (activateOsWindow && (process.platform === 'darwin' || process.platform === 'win32')) {
              await runBrowserWindowNative(['activate-app', String(w.pid)]).catch(() => {});
            }
            opened++;
            openedKeys.push(key);
            continue;
          } catch {}
        }
      }

      // 情况 2：关联了软件账号 ID，走原生账号浏览器启动并进入 muse.ai
      const accId = w?.accountId ?? rem?.accountId ?? (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
      if (accId && Number.isInteger(accId) && accId > 0) {
        accIdsToLaunch.push({ accId, key });
        continue;
      }

      // 情况 3：外部独立 Chrome Profile 目录，直接拉起该目录并进入 muse.ai
      const userDataDir = rem?.userDataDir || (key.startsWith('dir:') ? key.slice(4) : '');
      if (userDataDir && (process.platform === 'darwin' || process.platform === 'win32')) {
        try {
          const chromeExe = await guessChromeExecutablePath();
          if (chromeExe) {
            const child = spawn(
              chromeExe,
              [`--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', targetUrl],
              { detached: true, stdio: 'ignore' },
            );
            child.unref();
            opened++;
            openedKeys.push(key);
          }
        } catch {}
      }
    }

    // 同一小批（例如 2~3 个）内部也错开 400ms 逐个 spawn 进程，避免瞬间抢占磁盘锁
    for (let idx = 0; idx < accIdsToLaunch.length; idx++) {
      if (idx > 0) {
        await sleep(400);
      }
      const item = accIdsToLaunch[idx];
      const res = await this.openAccountsToMuse([item.accId], { background });
      if (res.opened > 0) {
        opened += res.opened;
        openedKeys.push(item.key);
      }
    }

    this.chromesCache = null;
    return { opened, openedKeys };
  }

  /**
   * 分批打开指定员工卡片进入 muse.ai（支持手动一键打开未上线 + 定时任务自动开号，按 1~4 个每批稳步推进并支持中途随时停止）
   */
  async openWorkersToMuse(
    keys: string[],
    opts?: {
      groupId?: string;
      onStage?: (stage: string) => void;
      isCancelled?: () => boolean;
      skipIfDoingOtherWork?: boolean;
    },
  ): Promise<{ opened: number; openedKeys: string[]; stopped?: boolean }> {
    const cleanKeys = Array.from(new Set((keys || []).map(String).filter(Boolean)));
    if (!cleanKeys.length) return { opened: 0, openedKeys: [] };
    const skipOther = Boolean(opts?.skipIfDoingOtherWork);

    // 单个卡片直接点「打开进 muse.ai」：快速单开并置顶
    if (cleanKeys.length === 1 && !opts?.groupId && !opts?.onStage) {
      const singleRes = await this.openSingleBatchChunk(cleanKeys, true, skipOther);
      if (singleRes.opened > 0) {
        setTimeout(() => {
          this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
        }, 2000);
      }
      return singleRes;
    }

    const gid = opts?.groupId ? String(opts.groupId).trim() : undefined;
    if (gid && this.batchJobsByGroup.has(gid)) {
      return { opened: 0, openedKeys: [], stopped: true };
    }

    const { batchSize, batchWaitMode, batchTimeoutSec, batchIntervalSec } = this.getBatchPacingConfig();
    const startedAt = Date.now();
    const cancelToken = gid ? (this.batchCancelTokenByGroup.get(gid) || 0) + 1 : 0;
    if (gid) {
      this.batchCancelTokenByGroup.set(gid, cancelToken);
    }

    const checkCancelled = () => {
      if (opts?.isCancelled?.()) return true;
      if (gid && this.batchCancelTokenByGroup.get(gid) !== cancelToken) return true;
      return false;
    };

    const reportStage = (done: number, stageText: string) => {
      opts?.onStage?.(stageText);
      if (gid) {
        this.updateGroupBatchJob(
          {
            groupId: gid,
            kind: 'open',
            done,
            total: cleanKeys.length,
            batchSize,
            stageText,
            startedAt,
          },
          gid,
        );
      }
    };

    let openedTotal = 0;
    const allOpenedKeys: string[] = [];

    try {
      for (let i = 0; i < cleanKeys.length; i += batchSize) {
        if (checkCancelled()) {
          return { opened: openedTotal, openedKeys: allOpenedKeys, stopped: true };
        }
        const chunk = cleanKeys.slice(i, i + batchSize);
        const doneAfter = Math.min(i + chunk.length, cleanKeys.length);
        reportStage(doneAfter, `分批打开中 ${doneAfter}/${cleanKeys.length} (每批${batchSize}个)…`);

        const chunkTriggeredAt = Date.now();
        const chunkRes = await this.openSingleBatchChunk(chunk, false, skipOther);
        openedTotal += chunkRes.opened;
        allOpenedKeys.push(...chunkRes.openedKeys);

        const hasMore = i + batchSize < cleanKeys.length;
        if (hasMore) {
          if (batchWaitMode === 'ready' && chunkRes.openedKeys.length > 0) {
            await this.waitForBatchChunkReady({
              chunkKeys: chunkRes.openedKeys,
              mode: 'open',
              triggeredAt: chunkTriggeredAt,
              timeoutSec: batchTimeoutSec,
              isCancelled: checkCancelled,
              onProgress: (readyCnt, remainSec) => {
                reportStage(
                  doneAfter,
                  `分批打开 ${doneAfter}/${cleanKeys.length} · 等本批加载(${readyCnt}/${chunkRes.openedKeys.length}, 兜底${remainSec}s)…`,
                );
              },
            });
          } else if (chunkRes.opened > 0) {
            await this.waitFixedIntervalWithCancel(batchIntervalSec, checkCancelled, (remainSec) => {
              reportStage(
                doneAfter,
                `分批打开 ${doneAfter}/${cleanKeys.length} · ${remainSec}s后开下一批…`,
              );
            });
          }
        } else if (gid && chunkRes.openedKeys.length > 0 && !checkCancelled()) {
          await this.waitForBatchChunkReady({
            chunkKeys: chunkRes.openedKeys,
            mode: 'open',
            triggeredAt: chunkTriggeredAt,
            timeoutSec: Math.min(batchTimeoutSec, 10),
            isCancelled: checkCancelled,
            onProgress: (readyCnt) => {
              reportStage(
                doneAfter,
                `最后一批等待连线 (${readyCnt}/${chunkRes.openedKeys.length})…`,
              );
            },
          });
        }
      }

      this.chromesCache = null;
      await this.scanAndBridgeOpenBrowsers().catch(() => {});
      this.scheduleEmit();
      return { opened: openedTotal, openedKeys: allOpenedKeys, stopped: checkCancelled() };
    } finally {
      if (gid && this.batchCancelTokenByGroup.get(gid) === cancelToken) {
        this.updateGroupBatchJob(null, gid);
      }
    }
  }

  private async closeSingleBatchChunk(
    chunkKeys: string[],
    protectOtherWork = false,
  ): Promise<{ closed: number; closedTabsOnly: number; skippedOtherWork: number }> {
    if (!chunkKeys.length) return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0 };

    const state = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const chromes = await this.listRunningChromes(true);

    const accIdsToClose = new Set<number>();
    const pidsToClose = new Set<number>();
    const emailsClosed = new Map<number, string>();
    let closedTabsOnly = 0;
    let closedFirefoxCount = 0;
    let skippedOtherWork = 0;

    for (const key of chunkKeys) {
      const w = workerByKey.get(key);
      const rem = this.store.rememberedWorkers?.[key];
      const accId = w?.accountId ?? rem?.accountId ?? (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
      const email = (w?.email || rem?.email || '').trim();

      if (accId && Number.isInteger(accId) && accId > 0 && (w?.firefoxInfo || firefoxPoolManager.isFirefoxAccount(accId))) {
        if (protectOtherWork && !w?.online) {
          const ffLive = firefoxPoolManager.findLiveTabForAccount(accId);
          const tabUrl = String(ffLive?.tab?.url || '');
          if (ffLive?.tab && !isMusePageUrl(tabUrl) && !isBlankOrInternalStartupUrl(tabUrl)) {
            skippedOtherWork++;
            continue;
          }
          if (!ffLive?.tab) {
            skippedOtherWork++;
            continue;
          }
        }
        const closedCnt = await firefoxPoolManager.closeAccountTabs([accId]).catch(() => 0);
        this.optimisticWorkingUntilByKey.delete(key);
        this.workingSinceByKey.delete(key);
        if (closedCnt > 0) {
          closedTabsOnly += closedCnt;
          closedFirefoxCount++;
        } else {
          skippedOtherWork++;
        }
        continue;
      }
      let candidateDir = rem?.userDataDir || (key.startsWith('dir:') ? key.slice(4) : '');
      if (!candidateDir && email && email.includes('@')) {
        try {
          candidateDir = getStableProfilePath(email);
        } catch {}
      }

      let hitChrome = w?.pid ? chromes.find((c) => c.pid === w.pid && isPidAlive(c.pid)) : undefined;
      if (!hitChrome && candidateDir) {
        const lowerDir = candidateDir.toLowerCase().replace(/\/+$/, '');
        hitChrome = chromes.find(
          (c) => c.userDataDir && c.userDataDir.toLowerCase().replace(/\/+$/, '') === lowerDir && isPidAlive(c.pid),
        );
      }

      const livePid = hitChrome?.pid || (w?.pid && isPidAlive(w.pid) ? w.pid : undefined);
      const effectiveDir = hitChrome?.userDataDir || candidateDir;
      const isDedicatedProfile =
        Boolean(accId && Number.isInteger(accId) && accId > 0) || isDedicatedAppProfileDir(effectiveDir);

      // 安全防误关检测：定时关窗（protectOtherWork=true）或非独立账号浏览器（如系统主 Chrome）绝不粗暴一刀切杀进程
      if (protectOtherWork || !isDedicatedProfile) {
        if (hitChrome?.debugPort) {
          const pages = await listPages(hitChrome.debugPort, 2000);
          const musePages = pages.filter((p) => isMusePageUrl(p.url));
          const otherWorkPages = pages.filter(
            (p) => !isMusePageUrl(p.url) && !isBlankOrInternalStartupUrl(p.url),
          );

          if (pages.length > 0 && musePages.length === 0) {
            // 该浏览器根本没有打开 muse.ai（用户打开它是去干别的活，或刚开空白新标签页），跳过不关！
            skippedOtherWork++;
            continue;
          }
          if (pages.length === 0 && !w?.online) {
            skippedOtherWork++;
            continue;
          }
          if (musePages.length > 0 && (otherWorkPages.length > 0 || !isDedicatedProfile)) {
            // 同一个浏览器里还开着其他网站标签页（或属于系统主 Chrome）：仅关闭 muse.ai 标签页，完整保留其他页面与窗口！
            let anyTabClosed = false;
            for (const mp of musePages) {
              const ok = await closeCdpPageTarget(hitChrome.debugPort, mp.id, mp.webSocketDebuggerUrl);
              if (ok) anyTabClosed = true;
            }
            this.optimisticWorkingUntilByKey.delete(key);
            this.workingSinceByKey.delete(key);
            if (anyTabClosed) {
              closedTabsOnly++;
            } else {
              skippedOtherWork++;
            }
            continue;
          }
        } else {
          // 没有调试端口可检查标签页：若并非软件专属账号目录，或定时关窗时当前并未连上 Muse，绝不盲杀进程！
          if (!isDedicatedProfile || (protectOtherWork && !w?.online)) {
            skippedOtherWork++;
            continue;
          }
        }
      }

      if (accId && Number.isInteger(accId) && accId > 0) {
        accIdsToClose.add(accId);
        if (email) {
          emailsClosed.set(accId, email);
        }
      }

      if (livePid && isPidAlive(livePid)) {
        pidsToClose.add(livePid);
      }

      this.optimisticWorkingUntilByKey.delete(key);
      this.workingSinceByKey.delete(key);
    }

    if (accIdsToClose.size > 0) {
      try {
        await taskManager.closeBrowsersByIds([...accIdsToClose]);
      } catch {}
    }

    await Promise.all(
      [...pidsToClose].map(async (pid) => {
        if (!isPidAlive(pid)) return;
        try {
          await closeChromeProcess(pid);
        } catch {}
        this.cdpActivityByPid.delete(pid);
        this.hotPatchedPids.delete(pid);
      }),
    );

    for (const [em, pid] of [...emailToPidMap.entries()]) {
      if (pidsToClose.has(pid) || !isPidAlive(pid)) {
        emailToPidMap.delete(em);
      }
    }
    if (accIdsToClose.size > 0) {
      try {
        const { recordBrowserClose } = await import('@main/helpers/usageTracker');
        for (const id of accIdsToClose) {
          const em = emailsClosed.get(id);
          if (em) recordBrowserClose(id, em, 'default');
        }
      } catch {}
      try {
        IPC.send('accountDataChange');
      } catch {}
    }

    return {
      closed: Math.max(pidsToClose.size, accIdsToClose.size) + closedFirefoxCount,
      closedTabsOnly,
      skippedOtherWork,
    };
  }

  /**
   * 关闭指定员工卡片对应的浏览器进程（超过 3 个时自动按每批 3 个平滑分批关闭，防止大批量同时杀进程造成系统瞬卡）
   */
  async closeWorkersBrowsers(
    keys: string[],
    opts?: {
      groupId?: string;
      onStage?: (stage: string) => void;
      isCancelled?: () => boolean;
      protectOtherWork?: boolean;
    },
  ): Promise<{ closed: number; closedTabsOnly?: number; skippedOtherWork?: number; stopped?: boolean }> {
    const cleanKeys = Array.from(new Set((keys || []).map(String).filter(Boolean)));
    if (!cleanKeys.length) return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0 };
    const protectOther = Boolean(opts?.protectOtherWork);

    if (cleanKeys.length <= 3 && !opts?.groupId && !opts?.onStage) {
      const res = await this.closeSingleBatchChunk(cleanKeys, protectOther);
      this.chromesCache = null;
      this.scheduleEmit();
      setTimeout(() => {
        this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
      }, 600);
      return res;
    }

    const gid = opts?.groupId ? String(opts.groupId).trim() : undefined;
    if (gid && this.batchJobsByGroup.has(gid)) {
      return { closed: 0, closedTabsOnly: 0, skippedOtherWork: 0, stopped: true };
    }

    const closeChunkSize = 3;
    const startedAt = Date.now();
    const cancelToken = gid ? (this.batchCancelTokenByGroup.get(gid) || 0) + 1 : 0;
    if (gid) {
      this.batchCancelTokenByGroup.set(gid, cancelToken);
    }

    const checkCancelled = () => {
      if (opts?.isCancelled?.()) return true;
      if (gid && this.batchCancelTokenByGroup.get(gid) !== cancelToken) return true;
      return false;
    };

    let closedTotal = 0;
    let closedTabsTotal = 0;
    let skippedOtherTotal = 0;
    try {
      for (let i = 0; i < cleanKeys.length; i += closeChunkSize) {
        if (checkCancelled()) {
          return {
            closed: closedTotal,
            closedTabsOnly: closedTabsTotal,
            skippedOtherWork: skippedOtherTotal,
            stopped: true,
          };
        }
        const chunk = cleanKeys.slice(i, i + closeChunkSize);
        const doneAfter = Math.min(i + chunk.length, cleanKeys.length);
        const stageText = `正在分批关闭 (${doneAfter}/${cleanKeys.length})…`;
        opts?.onStage?.(stageText);
        if (gid) {
          this.updateGroupBatchJob(
            {
              groupId: gid,
              kind: 'close',
              done: doneAfter,
              total: cleanKeys.length,
              batchSize: closeChunkSize,
              stageText,
              startedAt,
            },
            gid,
          );
        }

        const r = await this.closeSingleBatchChunk(chunk, protectOther);
        closedTotal += r.closed;
        closedTabsTotal += r.closedTabsOnly;
        skippedOtherTotal += r.skippedOtherWork;
        if (i + closeChunkSize < cleanKeys.length) {
          await sleep(450);
        }
      }

      this.chromesCache = null;
      this.scheduleEmit();
      setTimeout(() => {
        this.scanAndBridgeOpenBrowsers().then(() => this.scheduleEmit()).catch(() => {});
      }, 600);
      return {
        closed: closedTotal,
        closedTabsOnly: closedTabsTotal,
        skippedOtherWork: skippedOtherTotal,
        stopped: checkCancelled(),
      };
    } finally {
      if (gid && this.batchCancelTokenByGroup.get(gid) === cancelToken) {
        this.updateGroupBatchJob(null, gid);
      }
    }
  }

  /** 获取全部已记住员工列表（无论当前顶部处于何种来源模式均返回完整记忆池） */
  async listRememberedWorkers(): Promise<MuseWorkerCard[]> {
    const st = await this.getState({ onlyRemembered: true });
    const list = st.workers.filter(
      (w) => w.everConnected || Boolean(w.manualEmployeeName) || Boolean(w.archiveKind) || Boolean(w.quota),
    );
    const existKeys = new Set(list.map((w) => w.key));
    for (const [qKey, quota] of Object.entries(this.store.workerQuotas || {})) {
      if (!quota || existKeys.has(qKey) || !qKey.startsWith('acc:')) continue;
      const accId = Number(qKey.slice(4));
      if (!Number.isInteger(accId) || accId <= 0) continue;
      list.push({
        key: qKey,
        groupId: this.store.workerGroupBindings?.[qKey] || MUSE_UNGROUPED_ID,
        accountId: accId,
        email: '',
        tags: [],
        noteText: '',
        online: false,
        browserOpen: false,
        working: false,
        hasComposer: false,
        employeeName: '',
        manualEmployeeName: '',
        detectedEmployeeName: '',
        messages: [],
        lastUpdatedAt: quota.checkedAt || 0,
        quota,
      });
    }
    return list;
  }

  /** 从「已记住员工」记录中移除某个不再需要的记录（不影响软件原账号库） */
  async forgetRememberedWorker(key: string, releaseEmployeeId = false): Promise<MusePoolState> {
    return this.removeMembers([key], 'forget_member', { releaseEmployeeId });
  }

  /**
   * 删除工作台成员：
   * - group_only: 仅将成员移出当前分组（移回「未分组」，保留工号与常驻记忆）
   * - forget_member: 彻底从 Muse 工作台移除（清理常驻记忆、固定工号绑定、待核实锁、分组归属及近期任务缓存，并关闭其已开的 muse.ai 窗口；绝不删除软件原账号库）
   *   - opts.releaseEmployeeId === false（默认）：记录其原工号至 retiredSentEmployees 保持永久封存，绝不复用
   *   - opts.releaseEmployeeId === true：释放其原工号出 retiredSentEmployees，供新账号自动/手动重用
   */
  async removeMembers(
    keys: string[],
    mode: 'group_only' | 'forget_member' = 'forget_member',
    opts?: { releaseEmployeeId?: boolean },
  ): Promise<MusePoolState> {
    const cleanKeys = Array.from(new Set((keys || []).map((k) => String(k || '').trim()).filter(Boolean)));
    if (!cleanKeys.length) return this.getState();

    if (mode === 'group_only') {
      return this.assignWorkersGroup(cleanKeys, MUSE_UNGROUPED_ID);
    }

    const currentState = await this.getState({ includeAllKnownOffline: true, includeAllAccounts: true });
    const workerMap = new Map(currentState.workers.map((w) => [w.key, w]));

    const cleanKeySet = new Set(cleanKeys);
    const allBindKeys = new Set<string>();
    const accIdsToForget = new Set<number>();
    const instIdsToForget = new Set<string>();
    const emailsToForget = new Set<string>();
    const forgottenEmps = new Set<string>();
    const collectEmp = (raw?: string) => {
      const norm = this.normalizeEmployeeId(raw || '');
      if (norm) forgottenEmps.add(norm);
    };
    const keysToClose: string[] = [];

    for (const k of cleanKeys) {
      allBindKeys.add(k);
      const w = workerMap.get(k);
      if (w) {
        if (w.online || w.browserOpen) {
          keysToClose.push(k);
        }
        if (w.accountId != null && Number.isInteger(w.accountId) && w.accountId > 0) {
          accIdsToForget.add(w.accountId);
        }
        if (w.instanceId) {
          instIdsToForget.add(w.instanceId);
        }
        if (w.email && w.email.includes('@')) {
          emailsToForget.add(w.email.trim().toLowerCase());
        }
        collectEmp(w.manualEmployeeName);
        collectEmp(w.pendingVerifyEmployeeName);
        collectEmp(w.detectedEmployeeName);
        collectEmp(w.employeeName);
      }
      if (k.startsWith('acc:')) {
        const parsedAccId = Number(k.slice(4));
        if (Number.isInteger(parsedAccId) && parsedAccId > 0) accIdsToForget.add(parsedAccId);
      } else if (k.startsWith('inst:')) {
        const inst = k.slice(5);
        if (inst) instIdsToForget.add(inst);
      } else if (k.startsWith('email:')) {
        const em = k.slice(6).trim().toLowerCase();
        if (em) emailsToForget.add(em);
      }
      for (const bk of this.collectWorkerBindKeys(w, k)) {
        allBindKeys.add(bk);
      }
    }

    if (keysToClose.length > 0) {
      try {
        await this.closeWorkersBrowsers(keysToClose, { protectOtherWork: true });
      } catch {}

      for (const c of [...this.server.clients.values()]) {
        const meta = this.clientMeta.get(c.id);
        const matchAcc = meta?.accountId != null && accIdsToForget.has(meta.accountId);
        const matchInst = Boolean(c.instanceId && instIdsToForget.has(c.instanceId));
        const matchClientKey = cleanKeySet.has(`client:${c.id}`);
        if (matchAcc || matchInst || matchClientKey) {
          try {
            c.socket?.terminate?.();
          } catch {}
          this.server.clients.delete(c.id);
          this.clientMeta.delete(c.id);
        }
      }
    }

    if (this.store.rememberedWorkers) {
      for (const [remKey, rem] of Object.entries(this.store.rememberedWorkers)) {
        const remEmail = (rem?.email || '').trim().toLowerCase();
        const matchKey = cleanKeySet.has(remKey) || allBindKeys.has(remKey);
        const matchAcc = rem?.accountId != null && accIdsToForget.has(rem.accountId);
        const matchInst = Boolean(rem?.instanceId && instIdsToForget.has(rem.instanceId));
        const matchEmail = Boolean(remEmail && emailsToForget.has(remEmail));
        if (matchKey || matchAcc || matchInst || matchEmail) {
          collectEmp(rem?.lastEmployeeName);
          for (const extraBk of this.collectWorkerBindKeys(undefined, remKey)) {
            allBindKeys.add(extraBk);
          }
          if (rem?.accountId != null && Number.isInteger(rem.accountId) && rem.accountId > 0) {
            allBindKeys.add(`acc:${rem.accountId}`);
          }
          if (remEmail && remEmail.includes('@')) {
            allBindKeys.add(`email:${remEmail}`);
          }
          if (rem?.instanceId) {
            allBindKeys.add(`inst:${rem.instanceId}`);
          }
          if (rem?.userDataDir) {
            allBindKeys.add(`dir:${rem.userDataDir}`);
          }
          delete this.store.rememberedWorkers[remKey];
        }
      }
    }

    for (const bk of allBindKeys) {
      if (this.store.employeeBindings && bk in this.store.employeeBindings) {
        collectEmp(this.store.employeeBindings[bk]);
        delete this.store.employeeBindings[bk];
      }
      if (this.store.pendingVerifyBindings && bk in this.store.pendingVerifyBindings) {
        collectEmp(this.store.pendingVerifyBindings[bk]?.employeeName);
        delete this.store.pendingVerifyBindings[bk];
      }
      if (this.store.workerGroupBindings && bk in this.store.workerGroupBindings) {
        delete this.store.workerGroupBindings[bk];
      }
      if (this.store.archivedWorkers && bk in this.store.archivedWorkers) {
        collectEmp(this.store.archivedWorkers[bk]?.preservedEmployeeName);
        delete this.store.archivedWorkers[bk];
      }
    }

    if (opts?.releaseEmployeeId) {
      const stillHeldEmps = new Set<string>();
      for (const emp of Object.values(this.store.employeeBindings || {})) {
        const norm = this.normalizeEmployeeId(emp);
        if (norm) stillHeldEmps.add(norm);
      }
      for (const rec of Object.values(this.store.pendingVerifyBindings || {})) {
        const norm = this.normalizeEmployeeId(rec?.employeeName || '');
        if (norm) stillHeldEmps.add(norm);
      }
      for (const rec of Object.values(this.store.archivedWorkers || {})) {
        const norm = this.normalizeEmployeeId(rec?.preservedEmployeeName || '');
        if (norm) stillHeldEmps.add(norm);
      }
      if (Array.isArray(this.store.retiredSentEmployees) && forgottenEmps.size > 0) {
        this.store.retiredSentEmployees = this.store.retiredSentEmployees.filter((emp) => {
          const norm = this.normalizeEmployeeId(emp);
          if (!norm) return false;
          return !(forgottenEmps.has(norm) && !stillHeldEmps.has(norm));
        });
      }
    } else {
      for (const emp of forgottenEmps) {
        this.recordRetiredSentEmployee(emp);
      }
    }

    if (Array.isArray(this.store.scheduledTasks)) {
      for (const t of this.store.scheduledTasks) {
        if (t.targetMode === 'custom' && Array.isArray(t.targetKeys)) {
          t.targetKeys = t.targetKeys.filter((tk) => !cleanKeySet.has(tk) && !allBindKeys.has(tk));
        }
      }
    }

    taskRecords.removeKeys(Array.from(allBindKeys));
    saveMusePoolStore(this.store);

    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  // =========================================================================
  // 一键自动分配并绑定固定工号（4 槽位滑动窗口池 + 三态锁防撞号 + 在线总表双端校验）
  // =========================================================================

  private parseEmployeeNumber(raw: string): number | null {
    const s = String(raw || '').trim();
    if (!s) return null;
    const m = s.match(/^(?:员工|工号)?\s*0*(\d{1,5})$/i);
    if (!m) return null;
    const num = Number(m[1]);
    return Number.isInteger(num) && num > 0 ? num : null;
  }

  private formatEmployeeId(num: number): string {
    return num < 1000 ? `员工${String(num).padStart(3, '0')}` : `员工${num}`;
  }

  private normalizeEmployeeId(raw: string): string {
    const s = String(raw || '').trim();
    if (!s) return '';
    const n = this.parseEmployeeNumber(s);
    return n != null ? this.formatEmployeeId(n) : s;
  }

  private extractEmployeeToken(cell: string): string {
    const s = String(cell || '').trim();
    if (!s) return '';
    const m = s.match(/员工\s*0*(\d{1,5})/);
    if (!m) return '';
    const num = Number(m[1]);
    return Number.isInteger(num) && num > 0 ? this.formatEmployeeId(num) : '';
  }

  private collectLocalOccupiedEmployees(): Set<string> {
    const set = new Set<string>();
    for (const emp of Object.values(this.store.employeeBindings || {})) {
      const norm = this.normalizeEmployeeId(emp);
      if (norm) set.add(norm);
    }
    for (const rec of Object.values(this.store.pendingVerifyBindings || {})) {
      const norm = this.normalizeEmployeeId(rec?.employeeName || '');
      if (norm) set.add(norm);
    }
    for (const emp of this.store.retiredSentEmployees || []) {
      const norm = this.normalizeEmployeeId(emp);
      if (norm) set.add(norm);
    }
    for (const rec of Object.values(this.store.archivedWorkers || {})) {
      const norm = this.normalizeEmployeeId(rec?.preservedEmployeeName || '');
      if (norm) set.add(norm);
    }
    return set;
  }

  private recordRetiredSentEmployee(emp: string): void {
    const norm = this.normalizeEmployeeId(emp);
    if (!norm) return;
    if (!Array.isArray(this.store.retiredSentEmployees)) {
      this.store.retiredSentEmployees = [];
    }
    if (!this.store.retiredSentEmployees.includes(norm)) {
      this.store.retiredSentEmployees.push(norm);
    }
  }

  private parseCsvTable(csvText: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;
    const len = csvText.length;
    for (let i = 0; i < len; i++) {
      const ch = csvText[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < len && csvText[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field);
          field = '';
        } else if (ch === '\r') {
          if (i + 1 < len && csvText[i + 1] === '\n') i++;
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else if (ch === '\n') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  private fetchHttpsTextWithRedirects(url: string, timeoutMs = 7000, maxRedirects = 4): Promise<{ ok: boolean; status: number; finalUrl: string; body: string; error?: string }> {
    return new Promise((resolveDone) => {
      const step = (currentUrl: string, left: number) => {
        if (!/^https:\/\//i.test(currentUrl)) {
          resolveDone({ ok: false, status: 0, finalUrl: currentUrl, body: '', error: '仅支持 https 总表链接' });
          return;
        }
        let settled = false;
        const req = httpsGet(
          currentUrl,
          {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
              Accept: 'text/csv,text/plain,*/*',
            },
          },
          (res) => {
            const code = res.statusCode || 0;
            const loc = res.headers.location ? String(res.headers.location) : '';
            if ([301, 302, 303, 307, 308].includes(code) && loc) {
              res.resume();
              if (left <= 0) {
                if (!settled) {
                  settled = true;
                  resolveDone({ ok: false, status: code, finalUrl: currentUrl, body: '', error: '重定向次数过多' });
                }
                return;
              }
              let nextUrl = loc;
              try {
                nextUrl = new URL(loc, currentUrl).toString();
              } catch {}
              if (/accounts\.google\.com|ServiceLogin/i.test(nextUrl)) {
                if (!settled) {
                  settled = true;
                  resolveDone({
                    ok: false,
                    status: 401,
                    finalUrl: nextUrl,
                    body: '',
                    error: '总表未开启公开链接可读权限（跳转了 Google 登录）',
                  });
                }
                return;
              }
              step(nextUrl, left - 1);
              return;
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            res.on('data', (chunk: Buffer) => {
              totalBytes += chunk.length;
              if (totalBytes <= 12 * 1024 * 1024) {
                chunks.push(chunk);
              }
            });
            res.on('end', () => {
              if (settled) return;
              settled = true;
              const body = Buffer.concat(chunks).toString('utf-8');
              resolveDone({ ok: code >= 200 && code < 300, status: code, finalUrl: currentUrl, body });
            });
          },
        );
        req.setTimeout(timeoutMs, () => {
          if (settled) return;
          settled = true;
          try {
            req.destroy();
          } catch {}
          resolveDone({ ok: false, status: 0, finalUrl: currentUrl, body: '', error: '读取在线总表网络超时' });
        });
        req.on('error', (err) => {
          if (settled) return;
          settled = true;
          resolveDone({ ok: false, status: 0, finalUrl: currentUrl, body: '', error: String(err?.message || err || '网络异常') });
        });
      };
      step(url, maxRedirects);
    });
  }

  /**
   * 读取在线 Google 工作总表的「01-员工名单」分页（A~H 列）：
   * - 提取已真正被占用的工号集合（过滤预填空白行与范例行）
   * - 提取 `邮箱 -> 员工NNN` 映射，用于本地未绑号的老账号自动认亲！
   */
  private async fetchOnlineSheetRoster(sheetUrl: string): Promise<{
    ok: boolean;
    occupiedEmployees: string[];
    emailToEmployee: Map<string, string>;
    message: string;
  }> {
    const cleanUrl = String(sheetUrl || '').trim();
    const idMatch = cleanUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!idMatch) {
      return {
        ok: false,
        occupiedEmployees: [],
        emailToEmployee: new Map(),
        message: '总表链接格式无法识别（未包含 /spreadsheets/d/...），已仅按本地工号池防撞顺延',
      };
    }
    const sheetId = idMatch[1];
    const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent('01-员工名单')}`;
    const res = await this.fetchHttpsTextWithRedirects(csvUrl, 7500);
    if (!res.ok || !res.body || /^\s*<!doctype\s+html|^\s*<html/i.test(res.body)) {
      return {
        ok: false,
        occupiedEmployees: [],
        emailToEmployee: new Map(),
        message:
          res.error ||
          '在线总表需开启「知道链接的任何人可读」才可后台直读；当前已自动按本地已锁工号 + 起始工号顺延',
      };
    }

    const rows = this.parseCsvTable(res.body);
    const occupiedSet = new Set<string>();
    const emailToEmployee = new Map<string, string>();
    const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

    // 先扫描是否存在 B/C 列填数据的标准模板结构（防止 A 列预填了 员工001~员工100 空模板行被误判已占用）
    let sheetUsesColBOrC = false;
    for (const r of rows) {
      const lineJoined = r.slice(0, 6).join(' ');
      if (/范例|示例|样例|example@/i.test(lineJoined)) continue;
      const bEmp = this.extractEmployeeToken(r[1] || '');
      const cEmail = (r[2] || '').match(emailRe)?.[0] || '';
      if (bEmp || cEmail) {
        sheetUsesColBOrC = true;
        break;
      }
    }

    for (const r of rows) {
      if (!r.length) continue;
      const colA = String(r[0] || '').trim();
      const colB = String(r[1] || '').trim();
      const colC = String(r[2] || '').trim();
      const colD = String(r[3] || '').trim();
      const colH = String(r[7] || '').trim();
      const headJoined = `${colA} ${colB} ${colC} ${colD}`;
      if (/范例|示例|样例|example@|test@|xxx@/i.test(headJoined)) continue;
      if (/^(序号|编号|工号|员工编号)$/i.test(colA) || /^(工号|员工编号|姓名|昵称)$/i.test(colB)) continue;

      const empB = this.extractEmployeeToken(colB);
      const empA = this.extractEmployeeToken(colA);
      const emailHit =
        colC.match(emailRe)?.[0] ||
        colB.match(emailRe)?.[0] ||
        colD.match(emailRe)?.[0] ||
        '';

      const chosenEmp = empB || empA;
      if (!chosenEmp) continue;

      const isRowOccupied = Boolean(
        empB ||
          emailHit ||
          (!sheetUsesColBOrC && empA) ||
          (empA && (colB !== '' || colC !== '' || colD !== '' || colH !== '')),
      );
      if (isRowOccupied) {
        occupiedSet.add(chosenEmp);
        if (emailHit) {
          emailToEmployee.set(emailHit.toLowerCase(), chosenEmp);
        }
      }
    }

    const occupiedEmployees = Array.from(occupiedSet).sort(
      (a, b) => (this.parseEmployeeNumber(a) || 99999) - (this.parseEmployeeNumber(b) || 99999),
    );
    return {
      ok: true,
      occupiedEmployees,
      emailToEmployee,
      message: `已同步总表「01-员工名单」：识别已占用工号 ${occupiedEmployees.length} 个，登记邮箱 ${emailToEmployee.size} 个`,
    };
  }

  private computeNextFreeEmployee(
    occupied: Set<string>,
    numberMode: 'from_start' | 'fill_gaps',
    startFromEmployee: string,
  ): string {
    let cursor = 1;
    if (numberMode === 'from_start') {
      const explicit = this.parseEmployeeNumber(startFromEmployee);
      if (explicit != null) {
        cursor = explicit;
      } else {
        let maxN = 0;
        for (const it of occupied) {
          const n = this.parseEmployeeNumber(it);
          if (n != null && n > maxN) maxN = n;
        }
        cursor = maxN + 1;
      }
    }
    while (occupied.has(this.formatEmployeeId(cursor))) {
      cursor++;
    }
    return this.formatEmployeeId(cursor);
  }

  async previewSheetSync(sheetUrl?: string): Promise<MuseSheetSyncPreview> {
    const cfg = this.store.autoAssignConfig || DEFAULT_AUTO_ASSIGN_CONFIG;
    const urlToUse = String(sheetUrl ?? cfg.onlineSheetUrl ?? '').trim();
    const localOccupied = this.collectLocalOccupiedEmployees();
    const roster = await this.fetchOnlineSheetRoster(urlToUse);
    const mergedOccupied = new Set<string>(localOccupied);
    for (const emp of roster.occupiedEmployees) mergedOccupied.add(emp);

    const fullState = await this.getState({ includeAllAccounts: true });
    let matchedUnboundCount = 0;
    if (roster.ok && roster.emailToEmployee.size > 0) {
      for (const w of fullState.workers) {
        if (w.archiveKind || w.manualEmployeeName || w.pendingVerifyEmployeeName) continue;
        const em = (w.email || '').trim().toLowerCase();
        if (em && roster.emailToEmployee.has(em)) {
          matchedUnboundCount++;
        }
      }
    }

    const suggestedNextEmployee = this.computeNextFreeEmployee(
      mergedOccupied,
      cfg.numberMode,
      cfg.startFromEmployee,
    );

    const localLockedSet = new Set<string>();
    for (const emp of Object.values(this.store.employeeBindings || {})) {
      const norm = this.normalizeEmployeeId(emp);
      if (norm) localLockedSet.add(norm);
    }
    for (const rec of Object.values(this.store.archivedWorkers || {})) {
      const norm = this.normalizeEmployeeId(rec?.preservedEmployeeName || '');
      if (norm) localLockedSet.add(norm);
    }
    for (const emp of this.store.retiredSentEmployees || []) {
      const norm = this.normalizeEmployeeId(emp);
      if (norm) localLockedSet.add(norm);
    }
    const pendingSet = new Set<string>();
    for (const rec of Object.values(this.store.pendingVerifyBindings || {})) {
      const norm = this.normalizeEmployeeId(rec?.employeeName || '');
      if (norm) pendingSet.add(norm);
    }
    const sortEmps = (s: Set<string>) =>
      Array.from(s).sort((a, b) => (this.parseEmployeeNumber(a) || 99999) - (this.parseEmployeeNumber(b) || 99999));

    return {
      ok: roster.ok,
      message: roster.message,
      sheetOccupiedEmployees: roster.occupiedEmployees,
      localLockedEmployees: sortEmps(localLockedSet),
      pendingVerifyEmployees: sortEmps(pendingSet),
      emailToEmployee: Object.fromEntries(roster.emailToEmployee.entries()),
      matchedUnboundCount,
      suggestedNextEmployee,
    };
  }

  async updateAutoAssignConfig(patch: Partial<MuseAutoAssignConfig>): Promise<MusePoolState> {
    this.store.autoAssignConfig = sanitizeAutoAssignConfig({
      ...(this.store.autoAssignConfig || DEFAULT_AUTO_ASSIGN_CONFIG),
      ...(patch || {}),
    });
    saveMusePoolStore(this.store);
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async resolvePendingVerify(
    key: string,
    action: 'confirm_lock' | 'release',
  ): Promise<MusePoolState> {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return this.getState();
    const fullState = await this.getState({ includeAllAccounts: true });
    const target = fullState.workers.find((w) => w.key === cleanKey);
    const bindKeys = this.collectWorkerBindKeys(target, cleanKey);

    let pendingEmp = target?.pendingVerifyEmployeeName || '';
    if (!pendingEmp && this.store.pendingVerifyBindings) {
      for (const bk of bindKeys) {
        const hit = this.store.pendingVerifyBindings[bk]?.employeeName;
        if (hit) {
          pendingEmp = hit;
          break;
        }
      }
    }

    if (action === 'confirm_lock' && pendingEmp) {
      return this.setEmployeeName(cleanKey, pendingEmp);
    }

    // 即使人工取消该卡片的待核实标记，凡已发出过定号信息的工号依然永久保留在 retiredSentEmployees 中，绝不复用给其他号
    if (pendingEmp) {
      this.recordRetiredSentEmployee(pendingEmp);
    }
    if (this.store.pendingVerifyBindings) {
      for (const bk of bindKeys) {
        delete this.store.pendingVerifyBindings[bk];
      }
      saveMusePoolStore(this.store);
    }
    const nextState = await this.getState();
    IPC.send('musePoolStateChange', nextState);
    return nextState;
  }

  private setAutoAssignWorkerStage(key: string, stage?: string) {
    const clean = stage ? String(stage).trim() : '';
    if (clean) {
      this.autoAssignStageByKey.set(key, clean);
      taskRecords.setStage(this.autoAssignJob?.runId, key, clean);
    } else {
      this.autoAssignStageByKey.delete(key);
    }
    this.scheduleEmit();
  }

  private pushAutoAssignLog(entry: Omit<MuseAutoAssignLogEntry, 'id' | 'at'>) {
    if (!this.autoAssignJob) return;
    // 同步写入该账号卡片的执行记录
    const rid = this.autoAssignJob.runId;
    if (rid && entry.key) {
      if (entry.status === 'locked' || entry.status === 'matched_sheet') {
        taskRecords.update(rid, entry.key, {
          status: 'replied',
          reply: `${entry.employeeName ? `🔒 ${entry.employeeName} · ` : ''}${entry.detail}`.slice(0, 160),
          steps: { cleared: true, appeared: true, started: true },
        });
      } else if (entry.status === 'pending_verify') {
        taskRecords.update(rid, entry.key, { status: 'sent_no_response', reason: entry.detail });
      } else if (entry.status === 'skipped') {
        taskRecords.update(rid, entry.key, { status: 'skipped', reason: entry.detail });
      } else {
        taskRecords.update(rid, entry.key, { status: 'failed', reason: entry.detail });
      }
    }
    const item: MuseAutoAssignLogEntry = {
      ...entry,
      id: `aal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
    };
    this.autoAssignJob.recentLogs = [item, ...this.autoAssignJob.recentLogs].slice(0, 50);
    this.scheduleEmit();
  }

  private upsertAutoAssignSlot(slot: MuseAutoAssignSlotStatus | null, slotIndex: number) {
    if (!this.autoAssignJob) return;
    const rest = this.autoAssignJob.slots.filter((s) => s.slotIndex !== slotIndex);
    if (slot) {
      rest.push(slot);
      rest.sort((a, b) => a.slotIndex - b.slotIndex);
    }
    this.autoAssignJob.slots = rest;
    this.scheduleEmit();
  }

  private async maybeScanBridgeDuringAssign(minIntervalMs = 1200): Promise<void> {
    const now = Date.now();
    if (now - this.lastAutoAssignBridgeScanAt < minIntervalMs) return;
    this.lastAutoAssignBridgeScanAt = now;
    this.chromesCache = null;
    await this.scanAndBridgeOpenBrowsers().catch(() => {});
  }

  /** 多个窗口同时轮询确认时共用最近 500ms 内的状态，避免几十个并发轮询各算一遍全量状态 */
  private liveStateShared: { at: number; p: Promise<MusePoolState> } | null = null;

  private getLiveStateShared(): Promise<MusePoolState> {
    const now = Date.now();
    if (this.liveStateShared && now - this.liveStateShared.at < 500) return this.liveStateShared.p;
    const p = this.getState({ includeAllAccounts: true });
    this.liveStateShared = { at: now, p };
    p.catch(() => {
      if (this.liveStateShared?.p === p) this.liveStateShared = null;
    });
    return p;
  }

  private async findLiveWorkerForAssign(
    key: string,
    accountId?: number,
    email?: string,
  ): Promise<MuseWorkerCard | undefined> {
    const st = await this.getLiveStateShared();
    let hit = st.workers.find((w) => w.key === key);
    if (!hit && accountId != null) {
      hit = st.workers.find((w) => w.accountId === accountId);
    }
    if (!hit && email) {
      const lower = email.toLowerCase();
      hit = st.workers.find((w) => (w.email || '').toLowerCase() === lower);
    }
    return hit;
  }

  private async openWorkerForAutoAssign(
    key: string,
    background: boolean,
  ): Promise<{ opened: boolean; error?: string }> {
    const w = await this.findLiveWorkerForAssign(key);
    const rem = this.store.rememberedWorkers?.[key];
    const targetUrl = 'https://muse.ai/';

    // 情况 0：已托管在 Firefox 多容器引擎中的账号 -> 直接打开或复用对应火狐容器标签页（绝不错误拉起 Chrome！）
    const resolvedFfAccId =
      w?.accountId ??
      rem?.accountId ??
      (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
    if (
      resolvedFfAccId &&
      Number.isInteger(resolvedFfAccId) &&
      resolvedFfAccId > 0 &&
      (w?.firefoxInfo || firefoxPoolManager.isFirefoxAccount(resolvedFfAccId))
    ) {
      await db.Account.updateAccountsInBulk([{ id: resolvedFfAccId, lastOpenedTimestamp: Date.now() }]).catch(() => {});
      // 火狐容器标签必须 active=true 才能完成窗口内渲染与输入框水合；focusWindow 才决定是否抢系统焦点
      const ffRes = await firefoxPoolManager
        .openAccountTab(resolvedFfAccId, targetUrl, true, !background)
        .catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
      if (ffRes.ok) {
        return { opened: true };
      }
      return { opened: false, error: ffRes.error || '打开 Firefox 容器标签页失败' };
    }

    // 情况 1：浏览器已经开着（可能停留在别的标签页，或者还没进 muse.ai）
    if (w?.browserOpen && w.pid) {
      const chromes = await this.listRunningChromes(true);
      const ch = chromes.find((c) => c.pid === w.pid);
      if (ch?.debugPort) {
        try {
          if (background) protectBrowserPid(w.pid, 'soft');
          const pages = await listPages(ch.debugPort, 1800);
          const existingMuse = pages.find((p) => p.url && p.url.includes('muse.ai'));
          if (existingMuse?.webSocketDebuggerUrl) {
            if (!background) {
              await cdpSend(existingMuse.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2000).catch(() => {});
            }
          } else {
            const anyPage = pages.find((p) => p.webSocketDebuggerUrl);
            if (anyPage?.webSocketDebuggerUrl) {
              await cdpSend(
                anyPage.webSocketDebuggerUrl,
                'Target.createTarget',
                { url: targetUrl, background },
                3000,
              ).catch(() => {});
            }
          }
          if (!background && (process.platform === 'darwin' || process.platform === 'win32')) {
            await runBrowserWindowNative(['activate-app', String(w.pid)]).catch(() => {});
          }
          return { opened: true };
        } catch {}
      }
    }

    // 情况 2：关联软件账号库 ID -> 走增强版 spawnFallbackOpen（自带后台免抢焦点 & 禁用 Chrome 本地网络弹窗参数）
    const accId =
      w?.accountId ??
      rem?.accountId ??
      (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
    if (accId && Number.isInteger(accId) && accId > 0) {
      const acc = await db.Account.getAccountById(accId).catch(() => null);
      if (!acc?.email) {
        return { opened: false, error: '未找到对应软件账号记录' };
      }
      try {
        await db.Account.updateAccountsInBulk([{ id: accId, lastOpenedTimestamp: Date.now() }]).catch(() => {});
        const openMap = await spawnFallbackOpen(
          [accId],
          { [accId]: acc.email },
          { [accId]: targetUrl },
          { background },
        );
        const pid = openMap?.[accId];
        if (pid) {
          taskManager.registerExternalBrowser(acc, pid);
          try {
            IPC.send('accountDataChange');
          } catch {}
          this.chromesCache = null;
          return { opened: true };
        }
      } catch (e: any) {
        return { opened: false, error: String(e?.message || e || '启动浏览器失败') };
      }
      return { opened: false, error: '启动浏览器未返回进程号' };
    }

    // 情况 3：外部独立 Profile 目录
    const userDataDir = rem?.userDataDir || (key.startsWith('dir:') ? key.slice(4) : '');
    if (userDataDir && (process.platform === 'darwin' || process.platform === 'win32')) {
      try {
        const chromeExe = await guessChromeExecutablePath();
        if (!chromeExe) {
          return { opened: false, error: '未检测到 Chrome 可执行文件，请在设置中配置路径' };
        }
        const port = await (await import('get-port')).default();
        const child = spawn(
          chromeExe,
          [
            `--user-data-dir=${userDataDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-sync',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights',
            `--remote-debugging-port=${port}`,
            targetUrl,
          ],
          { detached: true, stdio: 'ignore' },
        );
        child.unref();
        this.chromesCache = null;
        return { opened: true };
      } catch (e: any) {
        return { opened: false, error: String(e?.message || e || '启动外部目录失败') };
      }
    }

    return { opened: false, error: '该离线卡片无法关联账号目录，无法自动打开' };
  }

  /**
   * 启动一键自动分配固定工号（4 并发滑动槽位池）
   */
  async startAutoAssign(
    targetKeys: string[],
    configPatch?: Partial<MuseAutoAssignConfig>,
  ): Promise<{ started: boolean; message?: string; state: MusePoolState }> {
    if (this.autoAssignJob?.running) {
      return {
        started: false,
        message: '自动分配工号任务正在运行中，请等待完成或先点击停止',
        state: await this.getState(),
      };
    }

    const cfg = sanitizeAutoAssignConfig({
      ...(this.store.autoAssignConfig || DEFAULT_AUTO_ASSIGN_CONFIG),
      ...(configPatch || {}),
    });
    this.store.autoAssignConfig = cfg;
    if (cfg.startFromEmployee) {
      this.store.autoAssignConfig.startFromEmployee = this.normalizeEmployeeId(cfg.startFromEmployee);
      cfg.startFromEmployee = this.store.autoAssignConfig.startFromEmployee;
    }
    saveMusePoolStore(this.store);

    const cleanTargetKeys = Array.from(new Set((targetKeys || []).map(String).filter(Boolean)));
    const fullState = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(fullState.workers.map((w) => [w.key, w]));

    const rawCandidates: MuseWorkerCard[] = [];
    for (const k of cleanTargetKeys) {
      const w = workerByKey.get(k);
      if (!w || w.archiveKind) continue;
      // 已有固定工号（🔒）或已有待核实冻结工号（⚠️）的账号绝不重复派号
      if (w.manualEmployeeName) continue;
      if (w.pendingVerifyEmployeeName) continue;
      if (!cfg.includeUnlockedDetected && w.detectedEmployeeName) continue;
      rawCandidates.push(w);
    }
    rawCandidates.sort((a, b) => {
      const aOpen = Boolean(a.online || a.browserOpen) ? 1 : 0;
      const bOpen = Boolean(b.online || b.browserOpen) ? 1 : 0;
      return bOpen - aOpen;
    });
    if (cfg.maxAssignCount > 0 && rawCandidates.length > cfg.maxAssignCount) {
      rawCandidates.splice(cfg.maxAssignCount);
    }

    if (rawCandidates.length === 0) {
      return {
        started: false,
        message: '所选范围内没有「未绑定固定工号」的账号（或均处于待人工核实状态）',
        state: await this.getState(),
      };
    }

    // 1. 汇总本地已固定 + 本地待核实冻结工号 + 在线总表已占用工号，并执行「老号自动认亲」
    const occupied = this.collectLocalOccupiedEmployees();
    let sheetSyncNote = '未启用在线总表直读（按本地已锁工号防撞顺延）';
    let matchedFromSheetCount = 0;

    this.autoAssignAbort = false;
    this.autoAssignSkipKeys.clear();
    this.autoAssignStageByKey.clear();

    const assignRunId = taskRecords.startRun({
      source: 'auto_assign',
      text: '自动分配固定工号',
      keys: rawCandidates.map((w) => w.key),
    });
    this.autoAssignJob = {
      runId: assignRunId,
      running: true,
      stopping: false,
      startedAt: Date.now(),
      total: rawCandidates.length,
      done: 0,
      lockedCount: 0,
      sheetMatchedCount: 0,
      pendingVerifyCount: 0,
      failedCount: 0,
      skippedCount: 0,
      concurrency: cfg.concurrency,
      nextCandidateEmployee: '',
      sheetSyncSummary: cfg.syncOnlineSheet ? '正在读取在线工作总表校验占用工号…' : sheetSyncNote,
      slots: [],
      recentLogs: [],
    };
    this.scheduleEmit();

    const queueAfterSheet: MuseWorkerCard[] = [];
    if (cfg.syncOnlineSheet && cfg.onlineSheetUrl) {
      const roster = await this.fetchOnlineSheetRoster(cfg.onlineSheetUrl);
      sheetSyncNote = roster.message;
      for (const emp of roster.occupiedEmployees) {
        occupied.add(emp);
      }
      for (const w of rawCandidates) {
        const em = (w.email || '').trim().toLowerCase();
        const sheetEmp = em ? roster.emailToEmployee.get(em) : undefined;
        if (sheetEmp) {
          await this.setEmployeeName(w.key, sheetEmp);
          occupied.add(sheetEmp);
          matchedFromSheetCount++;
          if (this.autoAssignJob) {
            this.autoAssignJob.done++;
            this.autoAssignJob.sheetMatchedCount = matchedFromSheetCount;
          }
          this.pushAutoAssignLog({
            key: w.key,
            email: w.email,
            employeeName: sheetEmp,
            status: 'matched_sheet',
            detail: `总表「01-员工名单」已登记该邮箱，自动认亲永久锁定 🔒 ${sheetEmp}`,
          });
        } else {
          queueAfterSheet.push(w);
        }
      }
    } else {
      queueAfterSheet.push(...rawCandidates);
    }

    // 2. 构建单线程原子发号器（支持退回未发出的工号、零断号顺延）
    const returnedPool: string[] = [];
    let cursorNum = 1;
    if (cfg.numberMode === 'from_start') {
      const explicit = this.parseEmployeeNumber(cfg.startFromEmployee);
      if (explicit != null) {
        cursorNum = explicit;
      } else {
        let maxN = 0;
        for (const it of occupied) {
          const n = this.parseEmployeeNumber(it);
          if (n != null && n > maxN) maxN = n;
        }
        cursorNum = maxN + 1;
      }
    }

    const peekNextEmployee = (): string => {
      for (const r of returnedPool) {
        if (!occupied.has(r)) return r;
      }
      let probe = cursorNum;
      while (occupied.has(this.formatEmployeeId(probe))) {
        probe++;
      }
      return this.formatEmployeeId(probe);
    };

    const claimNextEmployee = (): string => {
      while (returnedPool.length > 0) {
        const candidate = returnedPool.shift()!;
        if (!occupied.has(candidate)) {
          occupied.add(candidate);
          if (this.autoAssignJob) {
            this.autoAssignJob.nextCandidateEmployee = peekNextEmployee();
          }
          return candidate;
        }
      }
      while (occupied.has(this.formatEmployeeId(cursorNum))) {
        cursorNum++;
      }
      const assigned = this.formatEmployeeId(cursorNum++);
      occupied.add(assigned);
      if (this.autoAssignJob) {
        this.autoAssignJob.nextCandidateEmployee = peekNextEmployee();
      }
      return assigned;
    };

    const returnUnusedEmployee = (emp: string) => {
      occupied.delete(emp);
      if (!returnedPool.includes(emp)) {
        returnedPool.push(emp);
        returnedPool.sort(
          (a, b) => (this.parseEmployeeNumber(a) || 99999) - (this.parseEmployeeNumber(b) || 99999),
        );
      }
      if (this.autoAssignJob) {
        this.autoAssignJob.nextCandidateEmployee = peekNextEmployee();
      }
    };

    if (this.autoAssignJob) {
      this.autoAssignJob.sheetSyncSummary = sheetSyncNote;
      this.autoAssignJob.nextCandidateEmployee = peekNextEmployee();
    }

    // 3. 记录启动快照 wasOpen，已打开窗口优先第一批秒级发消息（处理完绝不关窗），未打开窗口进滑动槽位池
    const queueItems = queueAfterSheet
      .map((w) => ({
        key: w.key,
        accountId: w.accountId,
        email: w.email,
        wasOpen: Boolean(w.online || w.browserOpen),
      }))
      .sort((a, b) => {
        if (a.wasOpen !== b.wasOpen) return a.wasOpen ? -1 : 1;
        return 0;
      });

    if (queueItems.length === 0) {
      if (this.autoAssignJob) {
        this.autoAssignJob.running = false;
        this.autoAssignJob.finishedAt = Date.now();
        taskRecords.finishRun(this.autoAssignJob.runId, '未执行');
      }
      const nextSt = await this.getState();
      IPC.send('musePoolStateChange', nextSt);
      return {
        started: true,
        message: `全部 ${matchedFromSheetCount} 个账号已通过在线总表自动认亲锁定，无需打开浏览器！`,
        state: nextSt,
      };
    }

    // 4. 异步运行 4 槽位滑动窗口池
    this.runAutoAssignQueue(queueItems, cfg, claimNextEmployee, returnUnusedEmployee).catch((err) => {
      console.error('[MuseAutoAssign] fatal error:', err);
      if (this.autoAssignJob) {
        this.autoAssignJob.running = false;
        this.autoAssignJob.finishedAt = Date.now();
        this.autoAssignJob.slots = [];
        taskRecords.finishRun(this.autoAssignJob.runId, '自动分配异常中断，未执行');
      }
      this.autoAssignStageByKey.clear();
      this.scheduleEmit();
    });

    const latest = await this.getState();
    IPC.send('musePoolStateChange', latest);
    return {
      started: true,
      state: latest,
    };
  }

  async stopAutoAssign(payload?: { skipSlotKey?: string }): Promise<MusePoolState> {
    const skipKey = String(payload?.skipSlotKey || '').trim();
    if (skipKey) {
      this.autoAssignSkipKeys.add(skipKey);
      this.scheduleEmit();
      return this.getState();
    }
    this.autoAssignAbort = true;
    if (this.autoAssignJob?.running) {
      this.autoAssignJob.stopping = true;
    }
    this.scheduleEmit();
    return this.getState();
  }

  private async runAutoAssignQueue(
    queue: Array<{ key: string; accountId?: number; email: string; wasOpen: boolean }>,
    cfg: MuseAutoAssignConfig,
    claimNextEmployee: () => string,
    returnUnusedEmployee: (emp: string) => void,
  ): Promise<void> {
    const slotCount = Math.min(cfg.concurrency, queue.length);
    const usesSheetSignPrompt = /spreadsheets\/d\//i.test(cfg.promptTemplate);
    let unclosedTimeoutWindows = 0;

    const runSlotWorker = async (slotIndex: number) => {
      // 首次并发启动错峰 850ms，避免瞬间并发创建多个 Chrome 进程抢占磁盘锁
      if (slotIndex > 1) {
        await sleep((slotIndex - 1) * 850);
      }

      while (!this.autoAssignAbort) {
        const item = queue.shift();
        if (!item) break;

        this.autoAssignSkipKeys.delete(item.key);
        const slotStartedAt = Date.now();
        const isInterrupted = () => this.autoAssignAbort || this.autoAssignSkipKeys.has(item.key);

        const recordUnclosedAbnormalWindow = () => {
          if (item.wasOpen) return;
          unclosedTimeoutWindows++;
          if (
            cfg.maxTimeoutOpenLimit > 0 &&
            unclosedTimeoutWindows >= cfg.maxTimeoutOpenLimit &&
            !this.autoAssignAbort &&
            queue.length > 0
          ) {
            this.autoAssignAbort = true;
            if (this.autoAssignJob) {
              this.autoAssignJob.stopping = true;
              this.autoAssignJob.sheetSyncSummary = `⚠️ 新开窗口已累计 ${unclosedTimeoutWindows} 个超时未就绪/未回复（窗口均保留），已触发防爆窗保护自动暂停后续 ${queue.length} 个账号`;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              status: 'skipped',
              detail: `累计 ${unclosedTimeoutWindows} 个新开窗口未回复留窗，自动暂停后续队列防止开窗过多`,
            });
          }
        };

        const updateStage = (
          phase: MuseAutoAssignSlotStatus['phase'],
          stageText: string,
          assignedEmployee?: string,
        ) => {
          this.setAutoAssignWorkerStage(item.key, stageText);
          this.upsertAutoAssignSlot(
            {
              slotIndex,
              key: item.key,
              email: item.email,
              wasOpen: item.wasOpen,
              assignedEmployee,
              phase,
              stageText,
              startedAt: slotStartedAt,
            },
            slotIndex,
          );
        };

        try {
          // --- 阶段 A：确保窗口打开并等待 Muse 输入框就绪（此时尚未领号，失败零断号！） ---
          updateStage(
            'opening',
            item.wasOpen ? '检查已打开窗口的 Muse 输入框…' : '正在唤醒浏览器并加载 Muse…',
          );

          let curW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
          // 二次幂等保护：排队期间若人工已手动绑定了工号，直接跳过不发
          if (curW?.manualEmployeeName) {
            if (this.autoAssignJob) {
              this.autoAssignJob.done++;
              this.autoAssignJob.skippedCount++;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              employeeName: curW.manualEmployeeName,
              status: 'skipped',
              detail: `该账号已绑定 ${curW.manualEmployeeName}，自动跳过`,
            });
            continue;
          }

          if (!curW?.online || !curW?.hasComposer) {
            const openRes = await this.openWorkerForAutoAssign(item.key, cfg.backgroundOpen);
            if (!openRes.opened) {
              if (this.autoAssignJob) {
                this.autoAssignJob.done++;
                this.autoAssignJob.failedCount++;
              }
              this.pushAutoAssignLog({
                key: item.key,
                email: item.email,
                status: 'failed',
                detail: `${openRes.error || '打开浏览器失败'}（未占用工号）`,
              });
              continue;
            }
          }

          const readyDeadline = Date.now() + cfg.readyTimeoutSec * 1000;
          let readyClientId = '';
          let lastSeenUrl = '';
          let lastSnapProbeAt = 0;

          while (Date.now() < readyDeadline && !isInterrupted()) {
            await this.maybeScanBridgeDuringAssign(1250);
            curW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            if (curW?.url) lastSeenUrl = curW.url;

            if (curW?.online && curW.clientId) {
              if (curW.hasComposer) {
                readyClientId = curW.clientId;
                break;
              }
              if (Date.now() - lastSnapProbeAt >= 1800) {
                lastSnapProbeAt = Date.now();
                const probe = await this.server
                  .call(curW.clientId, 'get_snapshot', {}, 2200)
                  .catch(() => null);
                if (probe?.ok && probe.data?.hasComposer) {
                  readyClientId = curW.clientId;
                  break;
                }
              }
            }
            await sleep(700);
          }

          if (!readyClientId || isInterrupted()) {
            const wasSkipped = isInterrupted();
            const isLoginUrl = /login|signin|auth|accounts\.google\.com/i.test(lastSeenUrl);
            const reasonText = wasSkipped
              ? '发送前已跳过/停止（未占用工号，窗口保留）'
              : isLoginUrl
                ? '账号停留在登录页/未登录 Muse（未占用工号，窗口保留）'
                : `等待 Muse 输入框就绪超时 ${cfg.readyTimeoutSec}s（未占用工号，超时不关窗）`;

            if (this.autoAssignJob) {
              this.autoAssignJob.done++;
              if (wasSkipped) this.autoAssignJob.skippedCount++;
              else this.autoAssignJob.failedCount++;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              status: wasSkipped ? 'skipped' : 'failed',
              detail: reasonText,
            });
            if (!wasSkipped) {
              recordUnclosedAbnormalWindow();
            }
            continue;
          }

          // --- 阶段 B：输入框就绪瞬间原子领号 + 独立页面通道隔离发送 ---
          const assignedEmp = claimNextEmployee();
          updateStage('sending', `分配 ${assignedEmp}，正在发送定号通知…`, assignedEmp);

          const { msgs: baseMessages } = await this.getHydratedBaselineSnapshot(
            readyClientId,
            curW?.messages,
            isInterrupted,
          );
          const baselineMsgIds = new Set(baseMessages.map((m) => m.id).filter(Boolean));
          const baselineLastAssistant =
            [...baseMessages].reverse().find((m) => m.role === 'assistant')?.text || '';

          const promptText = cfg.promptTemplate
            .replace(/\{\{\s*工号\s*\}\}/g, assignedEmp)
            .trim();

          const checkPromptAlreadyOnPage = async (cid: string): Promise<boolean> => {
            try {
              const checkSnap = await this.server.call(cid, 'get_snapshot', {}, 2500).catch(() => null);
              const snapMsgs: Array<{ id: string; role: string; text: string }> =
                (checkSnap?.ok && Array.isArray(checkSnap.data?.messages) ? checkSnap.data.messages : []) || [];
              const hit = findMatchingNewUserBubble({
                messages: snapMsgs,
                expectedText: promptText,
                baselineMsgIds,
                baselineCount: baseMessages.length,
              });
              return Boolean(hit && !hit.deliveryFailed);
            } catch {
              return false;
            }
          };

          let sendRes = await this
            .sendPromptViaPlugin(readyClientId, { text: promptText }, 15_000)
            .catch((e: any) => ({ ok: false, error: String(e?.message || e || '发送异常') }));

          let sentConfirmedOnPage = false;
          if (!sendRes?.ok) {
            sentConfirmedOnPage = await checkPromptAlreadyOnPage(readyClientId);
          }

          if (!sendRes?.ok && !sentConfirmedOnPage && !isInterrupted()) {
            await sleep(1200);
            const retryW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            const retryClientId = retryW?.clientId || readyClientId;
            sentConfirmedOnPage = await checkPromptAlreadyOnPage(retryClientId);
            if (!sentConfirmedOnPage) {
              sendRes = await this
                .sendPromptViaPlugin(retryClientId, { text: promptText }, 15_000)
                .catch((e: any) => ({ ok: false, error: String(e?.message || e || '重试发送异常') }));
              if (!sendRes?.ok) {
                sentConfirmedOnPage = await checkPromptAlreadyOnPage(retryClientId);
              }
            }
          }

          if (!sendRes?.ok && !sentConfirmedOnPage) {
            // 经二次快照核验消息确实未进入对话框 -> 退回未发送工号，但超时/异常窗口一律保留不关
            returnUnusedEmployee(assignedEmp);
            if (this.autoAssignJob) {
              this.autoAssignJob.done++;
              this.autoAssignJob.failedCount++;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              employeeName: assignedEmp,
              status: 'failed',
              detail: `发送未进入对话框（${sendRes?.error || '输入框未响应'}），${assignedEmp} 已退回号池，窗口保留`,
            });
            if (!isInterrupted()) {
              recordUnclosedAbnormalWindow();
            }
            continue;
          }

          // --- 阶段 C：一旦信息发出（无论网速多慢/后续是否回复），该工号立即永久防复用并落盘 ---
          const sentAt = Date.now();
          this.recordRetiredSentEmployee(assignedEmp);
          {
            const sentW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            const sentBindKeys = this.collectWorkerBindKeys(sentW, item.key);
            if (!this.store.pendingVerifyBindings) this.store.pendingVerifyBindings = {};
            const initialRec: MusePendingVerifyRecord = {
              employeeName: assignedEmp,
              email: item.email,
              reason: `已发出 ${assignedEmp} 定号信息，正在等待 AI 回复（工号已永久防复用）`,
              assignedAt: sentAt,
            };
            for (const bk of sentBindKeys) {
              this.store.pendingVerifyBindings[bk] = initialRec;
            }
            saveMusePoolStore(this.store);
          }

          this.sendStatusMap.set(item.key, {
            lastSentText: promptText.slice(0, 120),
            lastSentAt: sentAt,
          });
          this.optimisticWorkingUntilByKey.set(item.key, sentAt + 3500);

          updateStage('waiting_reply', `已发 ${assignedEmp}，等待 AI 回复确认…`, assignedEmp);

          const replyDeadline = sentAt + cfg.replyTimeoutSec * 1000;
          let trackedReplyText = '';
          let replyStableSince = 0;
          let replyConfirmed = false;
          let deliveryFailedDuringWait = false;
          let confirmedPreview = '';

          // 给网页至少 1.2s 启动生成
          await sleep(1200);

          while (Date.now() < replyDeadline && !isInterrupted()) {
            await this.maybeScanBridgeDuringAssign(2200);
            const liveW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            const activeClientId = liveW?.clientId || readyClientId;
            const snapRes = activeClientId
              ? await this.server.call(activeClientId, 'get_snapshot', {}, 2500).catch(() => null)
              : null;
            const snap = snapRes?.ok && snapRes.data ? snapRes.data : null;

            const msgs: Array<{ id: string; role: string; text: string }> =
              (snap && Array.isArray(snap.messages) ? snap.messages : liveW?.messages) || [];
            const sentHitWait = findMatchingNewUserBubble({
              messages: msgs,
              expectedText: promptText,
              baselineMsgIds,
              baselineCount: baseMessages.length,
            });
            if (sentHitWait?.deliveryFailed) {
              deliveryFailedDuringWait = true;
              break;
            }
            const grewWait = msgs.length > baseMessages.length;
            const userDeliveryFailed = msgs.some((m, idx) => {
              if (m.role !== 'user') return false;
              const isNew = !baselineMsgIds.has(m.id) || (grewWait && idx >= baseMessages.length);
              return isNew && isMuseMessageDeliveryFailed(m.text, promptText);
            });
            if (userDeliveryFailed) {
              deliveryFailedDuringWait = true;
              break;
            }
            const allBaselineScrolledOut =
              msgs.length >= 45 && baselineMsgIds.size > 0 && !msgs.some((m) => baselineMsgIds.has(m.id));
            const isWorking = Boolean(snap ? snap.working : liveW?.working);
            const isTyping = Boolean(snap ? snap.typingBubble : liveW?.typingBubble);
            const hasApproval = Boolean((snap ? snap.approvalHint : liveW?.approvalHint) || '');

            if (!sentHitWait && !allBaselineScrolledOut && Date.now() - sentAt >= 8500 && !isWorking && !isTyping) {
              deliveryFailedDuringWait = true;
              break;
            }

            // 查找发送之后新增的最新一条 assistant 回复（必须位于本条定号消息之后）
            let newAssistantText = '';
            const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
            const canAcceptAssistant =
              (sentHitWait !== null && msgs.length - 1 > sentHitWait.index) || allBaselineScrolledOut;
            if (lastMsg?.role === 'assistant' && canAcceptAssistant) {
              if (
                lastMsg.id
                  ? !baselineMsgIds.has(lastMsg.id)
                  : msgs.length > baseMessages.length && (lastMsg.text || '').trim() !== baselineLastAssistant.trim()
              ) {
                newAssistantText = (lastMsg.text || '').trim();
              }
            }

            if (newAssistantText) {
              if (newAssistantText !== trackedReplyText) {
                trackedReplyText = newAssistantText;
                replyStableSince = Date.now();
              }
              const stableMs = Date.now() - replyStableSince;
              const elapsedSec = Math.max(1, Math.round((Date.now() - sentAt) / 1000));

              if (!isWorking && !isTyping && !hasApproval) {
                const hitFastAck = !usesSheetSignPrompt
                  ? /记住了|已记住|收到|明白|好的|清楚/i.test(newAssistantText)
                  : /已记住并完成签到|完成签到|填好|已登记/i.test(newAssistantText);
                const requiredStableMs = hitFastAck ? 2200 : 5000;

                if (stableMs >= requiredStableMs && newAssistantText.length >= 2) {
                  // 若 AI 回复中明确自报了别的工号却没有包含本次新分配的 assignedEmp，说明把旧对话框内容/旧号复读出来了，不能误锁
                  const mentionedOtherEmp =
                    /员工\s*0*\d{1,3}/.test(newAssistantText) &&
                    !newAssistantText.replace(/\s+/g, '').includes(assignedEmp.replace(/\s+/g, ''));
                  if (!mentionedOtherEmp) {
                    replyConfirmed = true;
                    confirmedPreview = newAssistantText.replace(/\s+/g, ' ').trim();
                    break;
                  }
                }
                updateStage(
                  'waiting_reply',
                  `已收到回复，静默防抖确认中 (${Math.min(100, Math.round((stableMs / requiredStableMs) * 100))}%)…`,
                  assignedEmp,
                );
              } else {
                updateStage(
                  'waiting_reply',
                  hasApproval
                    ? `等待网页工具权限确认 (${elapsedSec}s)…`
                    : `AI 正在输入回复中 (${elapsedSec}s)…`,
                  assignedEmp,
                );
              }
            } else {
              const elapsedSec = Math.max(1, Math.round((Date.now() - sentAt) / 1000));
              updateStage(
                'waiting_reply',
                `已发 ${assignedEmp}，等待 AI 回复 (${elapsedSec}/${cfg.replyTimeoutSec}s)…`,
                assignedEmp,
              );
            }

            await sleep(650);
          }

          let didReloadFollowup = false;
          const followupWaitSec = Math.min(300, Math.max(20, Number(cfg.followupWaitSec) || 120));
          if (!replyConfirmed && !isInterrupted() && (deliveryFailedDuringWait || cfg.reloadAndFollowupOnTimeout !== false)) {
            didReloadFollowup = true;
            updateStage(
              'reloading',
              deliveryFailedDuringWait
                ? `检测到「未确认送达」，正在刷新页面并重新发送定号消息 ${assignedEmp}…`
                : `超过 ${cfg.replyTimeoutSec}s 未回复，正在刷新页面并追问 ${assignedEmp} 是否收到…`,
              assignedEmp,
            );
            const latestBeforeReload = await this.findLiveWorkerForAssign(
              item.key,
              item.accountId,
              item.email,
            );
            const chromes = await this.listRunningChromes(true);
            if (latestBeforeReload) {
              await this.reloadSingleBatchChunk(
                [item.key],
                new Map([[item.key, latestBeforeReload]]),
                chromes,
                false,
              ).catch(() => {});
            }
            await sleep(2000);

            const reloadedW = await this.waitWorkerComposerReady(
              item.key,
              item.accountId,
              item.email,
              cfg.readyTimeoutSec,
              isInterrupted,
              latestBeforeReload?.clientId || readyClientId,
            );

            if (reloadedW?.clientId && !isInterrupted()) {
              updateStage(
                'waiting_followup',
                deliveryFailedDuringWait
                  ? `页面已刷新，正在重新发送 ${assignedEmp}…`
                  : `页面已刷新，正在追问是否收到 ${assignedEmp}…`,
                assignedEmp,
              );
              const { msgs: postMsgs } = await this.getHydratedBaselineSnapshot(
                reloadedW.clientId,
                reloadedW.messages,
                isInterrupted,
              );
              const postBaselineIds = new Set(postMsgs.map((m) => m.id));
              const postLastAssistant =
                [...postMsgs].reverse().find((m) => m.role === 'assistant')?.text || '';

              const followPrompt = deliveryFailedDuringWait
                ? promptText
                : `请问你收到我刚才发给你的固定工号 ${assignedEmp} 了吗？如果收到了请立即回复确认一下（只需要回复：“记住了，我是${assignedEmp}”）。`;
              const followSendRes = await this
                .sendPromptViaPlugin(reloadedW.clientId, { text: followPrompt }, 15_000)
                .catch(() => null);

              if (followSendRes?.ok) {
                const followSentAt = Date.now();
                this.optimisticWorkingUntilByKey.set(item.key, followSentAt + 3500);
                const followRes = await this.waitWorkerReplyOnce({
                  key: item.key,
                  accountId: item.accountId,
                  email: item.email,
                  initialClientId: reloadedW.clientId,
                  sentAt: followSentAt,
                  waitSec: followupWaitSec,
                  baselineMsgIds: postBaselineIds,
                  baselineCount: postMsgs.length,
                  baselineLastAssistant: postLastAssistant,
                  sentText: followPrompt,
                  isInterrupted,
                  onProgress: (msg) =>
                    updateStage(
                      'waiting_followup',
                      deliveryFailedDuringWait ? `[刷新重发 ${assignedEmp}] ${msg}` : `[刷新追问 ${assignedEmp}] ${msg}`,
                      assignedEmp,
                    ),
                });
                if (followRes.replied) {
                  replyConfirmed = true;
                  confirmedPreview = deliveryFailedDuringWait
                    ? `刷新重发后已回复：${followRes.preview || '（已确认）'}`
                    : `刷新追问后已回复：${followRes.preview || '（已确认）'}`;
                }
              }
            }
          }

          // --- 阶段 D：根据回应结果落盘锁死工号 或 标为待核实防撞（超时绝不关窗、工号绝不复用） ---
          if (replyConfirmed) {
            await this.setEmployeeName(item.key, assignedEmp);
            if (this.autoAssignJob) {
              this.autoAssignJob.done++;
              this.autoAssignJob.lockedCount++;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              employeeName: assignedEmp,
              status: 'locked',
              detail: `AI 已回复「${confirmedPreview.slice(0, 38)}」，永久锁定 🔒 ${assignedEmp}${
                item.wasOpen ? '（原已开窗口保留）' : cfg.keepWindowOpen ? '（按设置留窗）' : '（已自动关窗）'
              }`,
            });

            if (!item.wasOpen && !cfg.keepWindowOpen) {
              updateStage('closing', `已固定 🔒 ${assignedEmp}，正在关闭窗口释放内存…`, assignedEmp);
              await sleep(1000);
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(800);
            }
          } else {
            // 超时/跳过：工号已发出绝不复用给任何其他号，且窗口绝不关闭（等网络慢回复或人工查看）
            const latestW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            const bindKeys = this.collectWorkerBindKeys(latestW, item.key);
            const reason = this.autoAssignSkipKeys.has(item.key)
              ? `已发送 ${assignedEmp} 后手动跳过（窗口已保留，工号永久不复用）`
              : this.autoAssignAbort
                ? `已发送 ${assignedEmp} 后停止队列（窗口已保留，工号永久不复用）`
                : didReloadFollowup
                  ? `已发送 ${assignedEmp} 且刷新追问等待 ${followupWaitSec}s 仍无回复，网络较慢窗口已保留不关，工号永久不复用`
                  : `已发送 ${assignedEmp} 等待回复超时(${cfg.replyTimeoutSec}s)，网络较慢窗口已保留不关，工号永久不复用`;

            if (!this.store.pendingVerifyBindings) this.store.pendingVerifyBindings = {};
            const rec: MusePendingVerifyRecord = {
              employeeName: assignedEmp,
              email: item.email,
              reason,
              assignedAt: sentAt,
            };
            for (const bk of bindKeys) {
              this.store.pendingVerifyBindings[bk] = rec;
            }
            this.recordRetiredSentEmployee(assignedEmp);
            saveMusePoolStore(this.store);

            if (this.autoAssignJob) {
              this.autoAssignJob.done++;
              this.autoAssignJob.pendingVerifyCount++;
            }
            this.pushAutoAssignLog({
              key: item.key,
              email: item.email,
              employeeName: assignedEmp,
              status: 'pending_verify',
              detail: `${reason}；可随时在卡片点「锁死」或等待网页回完后核实`,
            });
            if (!this.autoAssignSkipKeys.has(item.key) && !this.autoAssignAbort) {
              recordUnclosedAbnormalWindow();
            }
          }
        } finally {
          this.setAutoAssignWorkerStage(item.key, undefined);
          this.upsertAutoAssignSlot(null, slotIndex);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let s = 1; s <= slotCount; s++) {
      workers.push(runSlotWorker(s));
    }
    await Promise.all(workers);

    if (this.autoAssignJob) {
      this.autoAssignJob.running = false;
      this.autoAssignJob.finishedAt = Date.now();
      this.autoAssignJob.slots = [];
      taskRecords.finishRun(this.autoAssignJob.runId, this.autoAssignAbort ? '自动分配已停止，未执行' : '未执行');
    }
    this.autoAssignStageByKey.clear();
    const finalState = await this.getState();
    IPC.send('musePoolStateChange', finalState);
  }

  // ==================== 滑动并发限流群发（控窗 + 超时刷新追问 + 自动关窗） ====================

  private pushBatchSendLog(entry: Omit<MuseBatchSendLogEntry, 'id' | 'at'>) {
    if (!this.batchSendJob) return;
    if (entry.key) {
      const list = this.batchSendJob.retryableKeys || [];
      if (
        entry.status === 'timeout_closed' ||
        entry.status === 'failed' ||
        entry.status === 'skipped' ||
        entry.status === 'no_response'
      ) {
        if (!list.includes(entry.key)) {
          this.batchSendJob.retryableKeys = [...list, entry.key];
        }
      } else if (
        entry.status === 'replied' ||
        entry.status === 'followup_replied' ||
        entry.status === 'started'
      ) {
        if (list.includes(entry.key)) {
          this.batchSendJob.retryableKeys = list.filter((k) => k !== entry.key);
        }
      }
    }
    // 同步写入该账号卡片的执行记录
    this.recordBatchOutcome(this.batchSendJob.runId, entry);
    const item: MuseBatchSendLogEntry = {
      id: `bs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
      ...entry,
    };
    this.batchSendJob.recentLogs = [item, ...this.batchSendJob.recentLogs].slice(0, 60);
    this.scheduleEmit();
  }

  // ==================== 员工卡片执行记录 & 三步发送确认 ====================

  /** 把滑窗群发的每个结果写进对应账号的卡片记录 */
  private recordBatchOutcome(runId: string | undefined, entry: Omit<MuseBatchSendLogEntry, 'id' | 'at'>) {
    if (!runId || !entry.key) return;
    const detail = String(entry.detail || '');
    const cleanDetail = detail.replace(/^\[第\d+\/\d+轮重试\]\s*/, '');
    switch (entry.status) {
      case 'replied':
      case 'followup_replied':
        taskRecords.update(runId, entry.key, {
          status: 'replied',
          reason: undefined,
          reply: cleanDetail.replace(/^(刷新重发后已回复|刷新追问后已回复|刷新核验确认原消息已回复|重试前核验已回复|已收到回复)[：:]\s*/, '').slice(0, 160),
          steps: { cleared: true, appeared: true, started: true },
        });
        break;
      case 'started':
        taskRecords.update(runId, entry.key, {
          status: 'started',
          reason: undefined,
          steps: { cleared: true, appeared: true, started: true },
        });
        break;
      case 'no_response':
        taskRecords.update(runId, entry.key, {
          status: 'sent_no_response',
          reason: detail,
          steps: { cleared: true, appeared: true, started: false },
        });
        break;
      case 'timeout_closed': {
        const rec = taskRecords.getHistory(entry.key).find((r) => r.runId === runId);
        if (rec?.steps?.started) {
          taskRecords.update(runId, entry.key, { status: 'started', reason: `已开始执行，但${detail}` });
        } else if (rec?.steps?.appeared) {
          taskRecords.update(runId, entry.key, { status: 'sent_no_response', reason: detail });
        } else {
          taskRecords.update(runId, entry.key, { status: 'failed', reason: detail });
        }
        break;
      }
      case 'skipped':
        taskRecords.update(runId, entry.key, { status: 'skipped', reason: detail });
        break;
      default:
        taskRecords.update(runId, entry.key, { status: 'failed', reason: detail.replace(/^发送失败[：:]\s*/, '') });
    }
  }

  /** 把发送通道返回的错误翻译成看得懂的原因 */
  private friendlySendError(raw: string | undefined, museBusy: boolean): string {
    const err = String(raw || '').trim();
    if (museBusy) return 'Muse 正在执行上一个任务，发送按钮未解锁';
    if (/未找到.*输入框/.test(err)) return '页面未加载完成，找不到输入框';
    if (/未解锁|未提交/.test(err)) return '发送按钮未解锁，消息没有提交';
    if (/通道|未连接|timeout|超时/i.test(err)) return `窗口插件通道未连接（${err || '无响应'}）`;
    return err || '发送未确认';
  }

  private async snapshotOf(clientId: string | undefined) {
    if (!clientId) return null;
    const res = await this.server.call(clientId, 'get_snapshot', {}, 2500).catch(() => null);
    return res?.ok && res.data ? res.data : null;
  }

  private async probeWorkerSendHealth(
    w: MuseWorkerCard | null | undefined,
    clientIdOverride?: string,
    forceDomProbe = false,
  ): Promise<{
    snap: any;
    composerLocked: boolean;
    approvalHint: string;
    hasRetryButton: boolean;
    retryHint: string;
  }> {
    const cid = clientIdOverride || w?.clientId;
    const snap = await this.snapshotOf(cid);
    if (!forceDomProbe && snap && typeof snap.composerLocked === 'boolean' && typeof snap.hasRetryButton === 'boolean') {
      return {
        snap,
        composerLocked: Boolean(snap.composerLocked),
        approvalHint: String(snap.approvalHint || ''),
        hasRetryButton: Boolean(snap.hasRetryButton),
        retryHint: String(snap.retryHint || ''),
      };
    }

    let composerLocked = Boolean(snap?.composerLocked);
    let approvalHint = String(snap?.approvalHint || w?.approvalHint || '');
    let hasRetryButton = Boolean(snap?.hasRetryButton);
    let retryHint = String(snap?.retryHint || '');

    if (w) {
      let domProbe: any = null;
      if (w.accountId && (w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId))) {
        const ffLive = firefoxPoolManager.findLiveTabForAccount(w.accountId);
        if (ffLive?.tab?.tabId) {
          domProbe = await firefoxPoolManager
            .execInSpecificTab(ffLive.ffInstanceId, ffLive.tab.tabId, buildProbeSendHealthExpr(), 3500)
            .catch(() => null);
        }
      } else if (w.pid) {
        const chromes = await this.listRunningChromes();
        const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
        if (wsUrl) {
          domProbe = await evaluate(wsUrl, buildProbeSendHealthExpr(), 3500).catch(() => null);
        }
      }
      if (domProbe && typeof domProbe === 'object') {
        composerLocked = Boolean(domProbe.composerLocked);
        if (domProbe.approvalHint) approvalHint = String(domProbe.approvalHint);
        hasRetryButton = Boolean(domProbe.hasRetryButton);
        if (domProbe.retryHint) retryHint = String(domProbe.retryHint);
      }
    }

    return {
      snap,
      composerLocked,
      approvalHint,
      hasRetryButton,
      retryHint,
    };
  }

  private async clickRetryOnWorker(
    w: MuseWorkerCard | null | undefined,
    clientIdOverride?: string,
  ): Promise<{ clicked: boolean; buttonText?: string }> {
    const cid = clientIdOverride || w?.clientId;
    if (cid) {
      const wsRes = await this.server.call(cid, 'click_retry', {}, 4000).catch(() => null);
      if (wsRes?.ok) {
        return { clicked: true, buttonText: String(wsRes.buttonText || '重试') };
      }
    }
    if (w) {
      if (w.accountId && (w.firefoxInfo || firefoxPoolManager.isFirefoxAccount(w.accountId))) {
        const ffLive = firefoxPoolManager.findLiveTabForAccount(w.accountId);
        if (ffLive?.tab?.tabId) {
          const ffRes = await firefoxPoolManager
            .execInSpecificTab(ffLive.ffInstanceId, ffLive.tab.tabId, buildClickRetryExpr(), 4000)
            .catch(() => null);
          if (ffRes?.ok) {
            return { clicked: true, buttonText: String(ffRes.buttonText || '重试') };
          }
        }
      } else if (w.pid) {
        const chromes = await this.listRunningChromes();
        const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
        if (wsUrl) {
          const domRes = await evaluate(wsUrl, buildClickRetryExpr(), 4000).catch(() => null);
          if (domRes?.ok) {
            return { clicked: true, buttonText: String(domRes.buttonText || '重试') };
          }
        }
      }
    }
    return { clicked: false };
  }

  private buildAutoRecoverSignature(key: string, text: string): string {
    return `${key}::${String(text || '').replace(/\s+/g, '').slice(0, 120)}`;
  }

  private canAutoRecoverSignature(key: string, text: string, cooldownMs = 75_000): boolean {
    const now = Date.now();
    for (const [k, at] of this.autoRecoveredSignatures.entries()) {
      if (now - at > 10 * 60_000) this.autoRecoveredSignatures.delete(k);
    }
    const sig = this.buildAutoRecoverSignature(key, text);
    const prevAt = this.autoRecoveredSignatures.get(sig);
    return !prevAt || now - prevAt >= cooldownMs;
  }

  private markAutoRecoverSignature(key: string, text: string): void {
    this.autoRecoveredSignatures.set(this.buildAutoRecoverSignature(key, text), Date.now());
  }

  private applyRecoveryResultToRecords(params: {
    key: string;
    runId?: string;
    sentSummary: string;
    res: {
      status: 'started' | 'sent_no_response' | 'failed';
      reason?: string;
      sentAt?: number;
    };
  }): void {
    const { key, runId, sentSummary, res } = params;
    const summary = sentSummary.slice(0, 120);
    if (res.status === 'started') {
      this.sendStatusMap.set(key, {
        lastSendError: undefined,
        lastSentText: summary,
        lastSentAt: res.sentAt || Date.now(),
      });
    } else if (res.status === 'sent_no_response') {
      taskRecords.update(runId, key, {
        status: 'sent_no_response',
        reason: res.reason,
        steps: { cleared: true, appeared: true, started: false },
      });
      this.sendStatusMap.set(key, {
        lastSendError: undefined,
        lastSentText: summary,
        lastSentAt: res.sentAt || Date.now(),
      });
    } else {
      taskRecords.update(runId, key, {
        status: 'failed',
        reason: res.reason,
        steps: { cleared: true, appeared: false, started: false },
      });
      this.sendStatusMap.set(key, {
        lastSendError: res.reason || '自动刷新重发失败',
        lastSentText: summary,
        lastSentAt: Date.now(),
      });
    }
    this.scheduleEmit();
  }

  private async reloadSingleWorkerAndWaitReady(params: {
    w?: MuseWorkerCard;
    key: string;
    accountId?: number;
    email?: string;
    previousClientId?: string;
    readyTimeoutSec?: number;
    isInterrupted?: () => boolean;
  }): Promise<MuseWorkerCard | null> {
    const latest =
      (await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null)) ||
      params.w;
    if (!latest) return null;

    const chromes = await this.listRunningChromes(true).catch(() => []);
    await this.reloadSingleBatchChunk(
      [params.key],
      new Map([[params.key, latest]]),
      chromes,
      false,
    ).catch(() => ({ reloaded: 0, reloadedKeys: [] }));

    await sleep(1600);
    return this.waitWorkerComposerReady(
      params.key,
      params.accountId ?? latest.accountId,
      params.email || latest.email || '',
      params.readyTimeoutSec ?? 35,
      params.isInterrupted || (() => false),
      params.previousClientId || latest.clientId,
    );
  }

  private maybeAutoRecoverUndeliveredFromSnapshot(c: MusePluginClient, eventType?: string): void {
    const msgs = Array.isArray(c.messages) ? c.messages : [];
    const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    if (!lastMsg || lastMsg.role !== 'user' || !isMuseMessageDeliveryFailed(lastMsg.text)) {
      return;
    }

    const meta = this.clientMeta.get(c.id);
    const primaryKey =
      meta?.accountId != null
        ? `acc:${meta.accountId}`
        : c.instanceId
          ? `inst:${c.instanceId}`
          : meta?.userDataDir
            ? `dir:${meta.userDataDir}`
            : `client:${c.id}`;

    const msgKey = `${c.instanceId || primaryKey}::${lastMsg.id}`;
    const recent = this.lastSentPayloadByKey.get(primaryKey);
    const hasFreshSend = Boolean(recent && Date.now() - recent.sentAt < 180_000);

    if (eventType === 'muse_online' && !hasFreshSend) {
      if (this.ignoredInitialUndeliveredMsgKeys.size > 600) {
        this.ignoredInitialUndeliveredMsgKeys.clear();
      }
      this.ignoredInitialUndeliveredMsgKeys.add(msgKey);
      return;
    }

    if (this.ignoredInitialUndeliveredMsgKeys.has(msgKey) && !hasFreshSend) {
      return;
    }
    if (c.working || c.typingBubble) return;
    if (
      this.activeSendConfirmKeys.has(primaryKey) ||
      this.autoRecoverInFlightByKey.has(primaryKey) ||
      this.batchSendStageByKey.has(primaryKey) ||
      this.autoAssignStageByKey.has(primaryKey)
    ) {
      return;
    }

    const { text: bubbleText, hadImageTag } = extractCleanPromptFromFailedBubble(lastMsg.text);
    let resendText = '';
    let resendImages: PreparedMuseImage[] = [];
    let existingRunId: string | undefined;

    if (hasFreshSend && recent) {
      resendText = recent.text;
      resendImages = recent.preparedImages;
      existingRunId = recent.runId;
    } else if (bubbleText && !hadImageTag) {
      resendText = bubbleText;
    } else {
      return;
    }

    if (!this.canAutoRecoverSignature(primaryKey, resendText)) {
      return;
    }

    if (this.ignoredInitialUndeliveredMsgKeys.size > 600) {
      this.ignoredInitialUndeliveredMsgKeys.clear();
    }
    this.ignoredInitialUndeliveredMsgKeys.add(msgKey);

    const activeRunId =
      existingRunId ||
      taskRecords.startRun({
        source: 'resend',
        sourceLabel: '自动刷新重发',
        text: resendText,
        keys: [primaryKey],
        initialStatus: 'running',
      });

    const sentSummary =
      resendImages.length > 0
        ? `${resendImages.length > 1 ? `[🖼️ 图片×${resendImages.length}]` : '[🖼️ 图片]'}${resendText ? ` ${resendText}` : ''}`
        : resendText;

    void this.reloadAndResendOnce({
      key: primaryKey,
      accountId: meta?.accountId,
      email: meta?.email || '',
      text: resendText,
      preparedImages: resendImages,
      runId: activeRunId,
      previousClientId: c.id,
      preSendBaselineIds: new Set(msgs.filter((m) => m.id !== lastMsg.id).map((m) => m.id)),
      preSendBaselineCount: Math.max(0, msgs.length - 1),
      triggerLabel: '检测到「未确认送达」',
    })
      .then((res) => {
        if (!res) return;
        this.applyRecoveryResultToRecords({
          key: primaryKey,
          runId: activeRunId,
          sentSummary,
          res,
        });
      })
      .catch((e: any) => {
        taskRecords.update(activeRunId, primaryKey, {
          status: 'failed',
          reason: String(e?.message || e || '自动刷新重发异常'),
        });
        this.scheduleEmit();
      })
      .finally(() => {
        if (!existingRunId) {
          taskRecords.finishRun(activeRunId);
        }
      });
  }

  private async reloadAndResendOnce(params: {
    w?: MuseWorkerCard;
    key: string;
    accountId?: number;
    email: string;
    text: string;
    preparedImages: PreparedMuseImage[];
    runId?: string;
    previousClientId?: string;
    preSendBaselineIds?: Set<string>;
    preSendBaselineCount?: number;
    confirmWaitMs?: number;
    readyTimeoutSec?: number;
    triggerLabel: string;
    isInterrupted?: () => boolean;
    onStage?: (stage: string) => void;
  }): Promise<{
    status: 'started' | 'sent_no_response' | 'failed';
    reason?: string;
    clientId?: string;
    sentAt?: number;
    baselineMsgIds: Set<string>;
    baselineCount: number;
    baselineLastAssistant: string;
  } | null> {
    if (this.autoRecoverInFlightByKey.has(params.key)) return null;
    this.autoRecoverInFlightByKey.add(params.key);
    this.markAutoRecoverSignature(params.key, params.text);

    const makeBaselineFromMsgs = (msgs: Array<{ id: string; role: string; text: string }>) => ({
      baselineMsgIds: new Set(msgs.map((m) => m.id)),
      baselineCount: msgs.length,
      baselineLastAssistant: [...msgs].reverse().find((m) => m.role === 'assistant')?.text || '',
    });

    const reportStage = (stage: string) => {
      params.onStage?.(stage);
      taskRecords.update(params.runId, params.key, { status: 'running', stage });
      this.scheduleEmit();
    };

    try {
      const reloadStage =
        params.triggerLabel === '检测到「未确认送达」'
          ? '检测到「未确认送达」，正在自动刷新账号并重新发送…'
          : `${params.triggerLabel}，正在自动刷新账号并重新发送…`;
      reportStage(reloadStage);

      const reloadedW = await this.reloadSingleWorkerAndWaitReady({
        w: params.w,
        key: params.key,
        accountId: params.accountId,
        email: params.email,
        previousClientId: params.previousClientId || params.w?.clientId,
        readyTimeoutSec: params.readyTimeoutSec ?? 35,
        isInterrupted: params.isInterrupted,
      });

      if (!reloadedW?.clientId) {
        return {
          status: 'failed',
          reason: `${params.triggerLabel}，自动刷新后页面未就绪`,
          clientId: params.previousClientId || params.w?.clientId,
          ...makeBaselineFromMsgs(params.w?.messages || []),
        };
      }

      const { snap: postSnap, msgs: postMsgs } = await this.getHydratedBaselineSnapshot(
        reloadedW.clientId,
        reloadedW.messages,
        params.isInterrupted,
      );
      const postBaseline = makeBaselineFromMsgs(postMsgs);

      // 防重发护栏：必须明确确认本条发送的用户气泡已持久化进对话且未失败，且服务端正在执行或该条消息后已出现新回复，才可跳过重发
      const serverAlreadyWorking = Boolean(postSnap && (postSnap.working || postSnap.typingBubble));
      const persistedUserHit = params.preSendBaselineIds
        ? findMatchingNewUserBubble({
            messages: postMsgs,
            expectedText: params.text,
            hasImages: params.preparedImages.length > 0,
            baselineMsgIds: params.preSendBaselineIds,
            baselineCount: params.preSendBaselineCount ?? 0,
          })
        : null;
      if (
        persistedUserHit &&
        !persistedUserHit.deliveryFailed &&
        !postSnap?.hasRetryButton &&
        (serverAlreadyWorking || persistedUserHit.hasAssistantAfter)
      ) {
        const now = Date.now();
        this.optimisticWorkingUntilByKey.set(params.key, now + 3500);
        if (!this.workingSinceByKey.has(params.key)) {
          this.workingSinceByKey.set(params.key, now);
        }
        this.sendStatusMap.set(params.key, {
          lastSendError: undefined,
          lastSentText: params.text.slice(0, 120),
          lastSentAt: now,
        });
        taskRecords.update(params.runId, params.key, {
          status: 'started',
          steps: { cleared: true, appeared: true, started: true },
        });
        return {
          status: 'started',
          clientId: reloadedW.clientId,
          sentAt: now,
          ...postBaseline,
        };
      }

      const postHealth = await this.probeWorkerSendHealth(reloadedW, reloadedW.clientId);
      if (postHealth.composerLocked) {
        if (this.store.settings.autoApproveRequests) {
          reportStage('刷新后检测到任务需审核锁定，正在自动点击允许…');
          await this.respondToApproval([params.key], 'allow').catch(() => {});
          await sleep(1800);
        } else {
          return {
            status: 'failed',
            reason: `当前窗口处于「${postHealth.approvalHint || '一项任务需要审核'}」锁定状态，无法发送消息`,
            clientId: reloadedW.clientId,
            ...postBaseline,
          };
        }
      } else if (postHealth.hasRetryButton) {
        reportStage('刷新后检测到页面「重试」按钮，正在先点击重试恢复…');
        await this.clickRetryOnWorker(reloadedW, reloadedW.clientId).catch(() => {});
        await sleep(1800);
      }

      reportStage('账号页面已刷新就绪，正在重新发送…');
      const retryRes = await this.sendPromptPayloadToWorker(
        reloadedW,
        params.text,
        params.preparedImages,
      ).catch((e: any) => ({ ok: false, error: String(e?.message || e) }));

      if (!retryRes?.ok) {
        return {
          status: 'failed',
          reason: `${params.triggerLabel}，自动刷新重发失败：${this.friendlySendError(retryRes?.error, false)}`,
          clientId: reloadedW.clientId,
          ...postBaseline,
        };
      }

      const retrySentAt = Date.now();
      this.optimisticWorkingUntilByKey.set(params.key, retrySentAt + 4200);
      if (!this.workingSinceByKey.has(params.key)) {
        this.workingSinceByKey.set(params.key, retrySentAt);
      }
      taskRecords.update(params.runId, params.key, {
        status: 'running',
        stage: '已自动刷新并重发，正在确认 Muse 开始执行…',
        steps: { cleared: true, appeared: false, started: false },
      });

      const retryConf = await this.confirmMuseSendStarted({
        key: params.key,
        accountId: params.accountId ?? reloadedW.accountId,
        email: params.email || reloadedW.email,
        clientId: reloadedW.clientId,
        text: params.text,
        hasImages: params.preparedImages.length > 0,
        wasWorkingBeforeSend: serverAlreadyWorking,
        baselineMsgIds: postBaseline.baselineMsgIds,
        baselineCount: postBaseline.baselineCount,
        waitMs: params.confirmWaitMs,
        isInterrupted: params.isInterrupted,
      });

      const steps = {
        cleared: true,
        appeared: retryConf.appeared || retryConf.started,
        started: retryConf.started,
      };
      if (retryConf.started) {
        this.optimisticWorkingUntilByKey.set(params.key, Date.now() + 3500);
        if (!this.workingSinceByKey.has(params.key)) {
          this.workingSinceByKey.set(params.key, Date.now());
        }
        taskRecords.update(params.runId, params.key, { status: 'started', steps });
        this.sendStatusMap.set(params.key, {
          lastSendError: undefined,
          lastSentText: params.text.slice(0, 120),
          lastSentAt: retrySentAt,
        });
        return {
          status: 'started',
          clientId: reloadedW.clientId,
          sentAt: retrySentAt,
          ...postBaseline,
        };
      }
      if (retryConf.deliveryFailed) {
        return {
          status: 'failed',
          reason: '自动刷新并重发后仍显示「未确认送达」，请检查该账号网络或登录态',
          clientId: reloadedW.clientId,
          sentAt: retrySentAt,
          ...postBaseline,
        };
      }
      if (retryConf.appeared) {
        return {
          status: 'sent_no_response',
          reason: '已自动刷新重发并上屏，但 Muse 暂未开始响应',
          clientId: reloadedW.clientId,
          sentAt: retrySentAt,
          ...postBaseline,
        };
      }
      return {
        status: 'failed',
        reason: '自动刷新重发后消息仍未出现在对话中',
        clientId: reloadedW.clientId,
        sentAt: retrySentAt,
        ...postBaseline,
      };
    } finally {
      this.autoRecoverInFlightByKey.delete(params.key);
    }
  }

  /**
   * 三步发送确认的第 ②③ 步：
   *  ② 对话里出现了刚发的消息（内容对得上，且是新消息）
   *  ③ Muse 开始响应（正在思考 / 输入，或已出现新的 AI 回复）
   */
  private async confirmMuseSendStarted(params: {
    key: string;
    accountId?: number;
    email?: string;
    clientId: string;
    text: string;
    hasImages?: boolean;
    wasWorkingBeforeSend?: boolean;
    baselineMsgIds: Set<string>;
    baselineCount: number;
    waitMs?: number;
    isInterrupted?: () => boolean;
  }): Promise<{
    appeared: boolean;
    started: boolean;
    deliveryFailed?: boolean;
    hasRetryButton?: boolean;
    composerLocked?: boolean;
    lockReason?: string;
  }> {
    const deadline = Date.now() + (params.waitMs ?? 20_000);
    let appeared = false;
    let appearedAt = 0;
    let settledNonPendingAt = 0;
    this.activeSendConfirmKeys.add(params.key);
    try {
      while (Date.now() < deadline && !params.isInterrupted?.()) {
        await sleep(800);
        const live = await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null);
        const health = await this.probeWorkerSendHealth(live || undefined, live?.clientId || params.clientId);
        const snap = health.snap;
        const msgs: Array<{ id: string; role: string; text: string; pending?: boolean; deliveryFailed?: boolean }> =
          (snap && Array.isArray(snap.messages) ? snap.messages : live?.messages) || [];
        const hit = findMatchingNewUserBubble({
          messages: msgs,
          expectedText: params.text,
          hasImages: params.hasImages,
          baselineMsgIds: params.baselineMsgIds,
          baselineCount: params.baselineCount,
        });
        if (hit?.deliveryFailed || health.hasRetryButton) {
          return {
            appeared: Boolean(hit),
            started: false,
            deliveryFailed: true,
            hasRetryButton: health.hasRetryButton,
          };
        }
        if (!hit && health.composerLocked) {
          return {
            appeared: false,
            started: false,
            composerLocked: true,
            lockReason: health.approvalHint || '一项任务需要审核',
          };
        }
        if (hit && !appeared) {
          appeared = true;
          appearedAt = Date.now();
        }
        if (hit && !hit.pending) {
          if (!settledNonPendingAt) settledNonPendingAt = Date.now();
        } else {
          settledNonPendingAt = 0;
        }
        if (
          hit &&
          !hit.pending &&
          hit.hasAssistantAfter &&
          !health.hasRetryButton &&
          appearedAt > 0 &&
          Date.now() - appearedAt >= 1200
        ) {
          return { appeared: true, started: true };
        }
        // 必须先真正确认「② 对话里出现这条新消息」且非 aria-busy/sending 状态（代表已收到 Muse 服务端 chat.stream ACK），
        // 再停留复核未翻车成「未确认送达 / 重试」，才能认定「③ Muse 开始执行」；
        const pageWorking = Boolean(snap && (snap.working || snap.typingBubble));
        const settleMs = params.wasWorkingBeforeSend ? 2500 : 2200;
        if (
          hit &&
          !hit.pending &&
          pageWorking &&
          !health.hasRetryButton &&
          settledNonPendingAt > 0 &&
          Date.now() - settledNonPendingAt >= settleMs
        ) {
          return { appeared: true, started: true };
        }
      }
      return { appeared, started: false };
    } finally {
      this.activeSendConfirmKeys.delete(params.key);
    }
  }

  /**
   * 发送并确认：直接发（Muse 正忙也先直接发）；若发送按钮被锁住，等 Muse 空闲后自动补发。
   * 返回三步确认结果，并把过程写进卡片记录。
   */
  private async sendAndConfirm(params: {
    w: MuseWorkerCard;
    key: string;
    accountId?: number;
    email: string;
    text: string;
    preparedImages: PreparedMuseImage[];
    runId?: string;
    busyWaitSec: number;
    confirmWaitMs?: number;
    isInterrupted?: () => boolean;
    onStage?: (stage: string) => void;
    /** 消息已发出（输入框已清空）时回调一次：流水线群发据此让出槽位，确认放到后台继续 */
    onSent?: () => void;
  }): Promise<{
    status: 'started' | 'sent_no_response' | 'failed';
    reason?: string;
    clientId?: string;
    sentAt?: number;
    baselineMsgIds: Set<string>;
    baselineCount: number;
    baselineLastAssistant: string;
  }> {
    this.lastSentPayloadByKey.set(params.key, {
      text: params.text,
      preparedImages: params.preparedImages,
      runId: params.runId,
      sentAt: Date.now(),
    });
    const stage = (s: string) => {
      params.onStage?.(s);
      taskRecords.update(params.runId, params.key, { status: 'running', stage: s });
    };
    let w = params.w;
    let hydratedBase = await this.getHydratedBaselineSnapshot(w.clientId, w.messages, params.isInterrupted);
    let baseSnap = hydratedBase.snap;
    let baseMsgs: Array<{ id: string; role: string; text: string }> = hydratedBase.msgs;
    const makeBaseline = () => ({
      baselineMsgIds: new Set(baseMsgs.map((m) => m.id)),
      baselineCount: baseMsgs.length,
      baselineLastAssistant: [...baseMsgs].reverse().find((m) => m.role === 'assistant')?.text || '',
    });

    // 发送前健康检查：① 是否被「一项任务需要审核」锁住 ② 页面上是否残留上一次失败的「重试」按钮
    const preHealth = await this.probeWorkerSendHealth(w);
    if (preHealth.composerLocked) {
      const lockLabel = preHealth.approvalHint || '一项任务需要审核';
      if (!this.store.settings.autoApproveRequests) {
        const lockReason = `当前窗口处于「${lockLabel}」锁定状态，无法发送消息`;
        taskRecords.update(params.runId, params.key, {
          status: 'failed',
          reason: lockReason,
          steps: { cleared: false, appeared: false, started: false },
        });
        return {
          status: 'failed',
          reason: lockReason,
          clientId: w.clientId,
          ...makeBaseline(),
        };
      }
      stage(`检测到「${lockLabel}」锁定，正在自动展开审核并点击允许…`);
      await this.respondToApproval([params.key], 'allow').catch(() => {});
      const unlockDeadline = Date.now() + Math.min(45, Math.max(12, params.busyWaitSec || 30)) * 1000;
      let retriedApprove = false;
      while (Date.now() < unlockDeadline && !params.isInterrupted?.()) {
        await sleep(1500);
        const live = await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null);
        if (live) w = live;
        const curHealth = await this.probeWorkerSendHealth(w);
        if (curHealth.composerLocked && !retriedApprove) {
          retriedApprove = true;
          await this.respondToApproval([params.key], 'allow').catch(() => {});
          continue;
        }
        const curBusy = Boolean(curHealth.snap && (curHealth.snap.working || curHealth.snap.typingBubble));
        if (!curHealth.composerLocked && !curBusy) {
          break;
        }
      }
      const afterApproveHealth = await this.probeWorkerSendHealth(w);
      if (afterApproveHealth.composerLocked) {
        const lockReason = `当前窗口处于「${afterApproveHealth.approvalHint || lockLabel}」锁定状态，自动允许未能解除锁定`;
        taskRecords.update(params.runId, params.key, {
          status: 'failed',
          reason: lockReason,
          steps: { cleared: false, appeared: false, started: false },
        });
        return {
          status: 'failed',
          reason: lockReason,
          clientId: w.clientId,
          ...makeBaseline(),
        };
      }
      hydratedBase = await this.getHydratedBaselineSnapshot(w.clientId, w.messages, params.isInterrupted);
      baseSnap = hydratedBase.snap;
      baseMsgs = hydratedBase.msgs;
    }

    const preRetryHealth = await this.probeWorkerSendHealth(w);
    if (preRetryHealth.hasRetryButton && !params.isInterrupted?.()) {
      stage(`检测到页面存在「${preRetryHealth.retryHint || '重试'}」按钮，正在先点击重试恢复后再发送…`);
      const preRetryClick = await this.clickRetryOnWorker(w);
      if (preRetryClick.clicked) {
        const settleDeadline = Date.now() + 18_000;
        await sleep(1800);
        while (Date.now() < settleDeadline && !params.isInterrupted?.()) {
          const live = await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null);
          if (live) w = live;
          const s = await this.snapshotOf(w.clientId);
          if (!s || (!s.working && !s.typingBubble)) break;
          await sleep(1500);
        }
        hydratedBase = await this.getHydratedBaselineSnapshot(w.clientId, w.messages, params.isInterrupted);
        baseSnap = hydratedBase.snap;
        baseMsgs = hydratedBase.msgs;
      }
    }

    stage('正在发送消息…');
    let res: { ok?: boolean; error?: string; composerLocked?: boolean } = await this.sendPromptPayloadToWorker(
      w,
      params.text,
      params.preparedImages,
    ).catch((e: any) => ({
      ok: false,
      error: String(e?.message || e),
    }));

    if (!res?.ok) {
      const errStr = String(res?.error || '');
      const lockedErr = Boolean(res?.composerLocked || /需要审核|需要審核|需要检阅|需要檢閱|需要审阅|需要審閱|需要批准|需要核准|锁定状态|鎖定狀態/i.test(errStr));
      if (lockedErr && !this.store.settings.autoApproveRequests) {
        const lockReason = errStr || '当前窗口处于「一项任务需要审核」锁定状态，无法发送消息';
        taskRecords.update(params.runId, params.key, {
          status: 'failed',
          reason: lockReason,
          steps: { cleared: false, appeared: false, started: false },
        });
        return {
          status: 'failed',
          reason: lockReason,
          clientId: w.clientId,
          ...makeBaseline(),
        };
      }

      const failHealth = await this.probeWorkerSendHealth(w);
      if (failHealth.hasRetryButton && !params.isInterrupted?.()) {
        stage('发送受阻且检测到页面「重试」按钮，正在点击重试后补发…');
        const clicked = await this.clickRetryOnWorker(w);
        if (clicked.clicked) {
          await sleep(2200);
          hydratedBase = await this.getHydratedBaselineSnapshot(w.clientId, w.messages, params.isInterrupted);
          baseSnap = hydratedBase.snap;
          baseMsgs = hydratedBase.msgs;
          res = await this.sendPromptPayloadToWorker(w, params.text, params.preparedImages).catch((e: any) => ({
            ok: false,
            error: String(e?.message || e),
          }));
        }
      }
    }

    if (!res?.ok) {
      const nowSnap = await this.snapshotOf(w.clientId);
      const busy = Boolean(nowSnap ? nowSnap.working || nowSnap.typingBubble : w.working);
      let stillBusyAfterWait = false;
      if (busy && params.busyWaitSec > 0) {
        // Muse 正忙导致发不进去：等它空闲后自动补发
        taskRecords.update(params.runId, params.key, { status: 'busy_wait', stage: 'Muse 正忙，等空闲后自动补发…' });
        params.onStage?.('Muse 正忙，等空闲后自动补发…');
        const deadline = Date.now() + params.busyWaitSec * 1000;
        let idle = false;
        while (Date.now() < deadline && !params.isInterrupted?.()) {
          await sleep(2500);
          const live = await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null);
          const s = await this.snapshotOf(live?.clientId || w.clientId);
          if (live) w = live;
          if (s && !s.working && !s.typingBubble) {
            idle = true;
            baseSnap = s;
            baseMsgs = Array.isArray(s.messages) ? s.messages : baseMsgs;
            break;
          }
        }
        if (!idle) {
          return {
            status: 'failed',
            reason: `Muse 一直在忙（等了 ${params.busyWaitSec} 秒），没能发出`,
            clientId: w.clientId,
            ...makeBaseline(),
          };
        }
        stage('Muse 已空闲，正在补发…');
        res = await this.sendPromptPayloadToWorker(w, params.text, params.preparedImages).catch((e: any) => ({
          ok: false,
          error: String(e?.message || e),
        }));
      } else {
        stillBusyAfterWait = busy;
      }

      if (!res?.ok) {
        if (!stillBusyAfterWait && !params.isInterrupted?.() && this.canAutoRecoverSignature(params.key, params.text)) {
          const baselineBeforeReload = makeBaseline();
          const recovered = await this.reloadAndResendOnce({
            w,
            key: params.key,
            accountId: params.accountId,
            email: params.email,
            text: params.text,
            preparedImages: params.preparedImages,
            runId: params.runId,
            previousClientId: w.clientId,
            preSendBaselineIds: baselineBeforeReload.baselineMsgIds,
            preSendBaselineCount: baselineBeforeReload.baselineCount,
            confirmWaitMs: params.confirmWaitMs,
            triggerLabel: '发送未成功',
            isInterrupted: params.isInterrupted,
            onStage: params.onStage,
          });
          if (recovered) {
            if (recovered.status === 'sent_no_response') {
              taskRecords.update(params.runId, params.key, {
                status: 'sent_no_response',
                reason: recovered.reason,
                steps: { cleared: true, appeared: true, started: false },
              });
            } else if (recovered.status === 'failed') {
              taskRecords.update(params.runId, params.key, {
                status: 'failed',
                reason: recovered.reason,
                steps: { cleared: true, appeared: false, started: false },
              });
            }
            return recovered;
          }
        }
        return {
          status: 'failed',
          reason: this.friendlySendError(res?.error, stillBusyAfterWait),
          clientId: w.clientId,
          ...makeBaseline(),
        };
      }
    }

    // 第 ① 步通过：输入框已清空
    let sentAt = Date.now();
    try {
      params.onSent?.();
    } catch {
      /* ignore */
    }
    taskRecords.update(params.runId, params.key, {
      status: 'running',
      stage: '已发送，确认对话里是否出现消息…',
      steps: { cleared: true, appeared: false, started: false },
    });
    params.onStage?.('已发送，确认对话里是否出现消息…');
    let baseline = makeBaseline();
    const wasWorkingBeforeSend = Boolean(baseSnap && (baseSnap.working || baseSnap.typingBubble));
    let conf = await this.confirmMuseSendStarted({
      key: params.key,
      accountId: params.accountId,
      email: params.email,
      clientId: w.clientId || '',
      text: params.text,
      hasImages: params.preparedImages.length > 0,
      wasWorkingBeforeSend,
      baselineMsgIds: baseline.baselineMsgIds,
      baselineCount: baseline.baselineCount,
      waitMs: params.confirmWaitMs,
      isInterrupted: params.isInterrupted,
    });

    if (conf.composerLocked && !this.store.settings.autoApproveRequests) {
      const reason = `当前窗口处于「${conf.lockReason || '一项任务需要审核'}」锁定状态，消息未发出`;
      taskRecords.update(params.runId, params.key, {
        status: 'failed',
        reason,
        steps: { cleared: false, appeared: false, started: false },
      });
      return { status: 'failed', reason, clientId: w.clientId, sentAt, ...baseline };
    }

    // 若发出后页面出现「重试」按钮或发送失败，先自动点「重试」，若消息不在列表则再补发一次并复核
    if ((conf.hasRetryButton || conf.deliveryFailed) && !params.isInterrupted?.()) {
      const liveNow =
        (await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null)) || w;
      const retryClick = await this.clickRetryOnWorker(liveNow, liveNow.clientId || w.clientId);
      if (retryClick.clicked) {
        w = liveNow;
        stage(`检测到发送失败「${retryClick.buttonText || '重试'}」按钮，已自动点击重试并核验…`);
        await sleep(2200);
        const postRetrySnap = await this.snapshotOf(w.clientId);
        const postRetryMsgs: Array<{ id: string; role: string; text: string }> =
          (postRetrySnap && Array.isArray(postRetrySnap.messages) ? postRetrySnap.messages : []) || [];
        const retryHit = findMatchingNewUserBubble({
          messages: postRetryMsgs,
          expectedText: params.text,
          hasImages: params.preparedImages.length > 0,
          baselineMsgIds: baseline.baselineMsgIds,
          baselineCount: baseline.baselineCount,
        });
        if (!retryHit || retryHit.deliveryFailed) {
          stage('点击「重试」后正在重新发送本条消息…');
          hydratedBase = await this.getHydratedBaselineSnapshot(w.clientId, postRetryMsgs, params.isInterrupted);
          baseSnap = hydratedBase.snap;
          baseMsgs = hydratedBase.msgs;
          baseline = makeBaseline();
          const resendRes = await this.sendPromptPayloadToWorker(w, params.text, params.preparedImages).catch(
            (e: any) => ({ ok: false, error: String(e?.message || e) }),
          );
          if (resendRes?.ok) {
            sentAt = Date.now();
            conf = await this.confirmMuseSendStarted({
              key: params.key,
              accountId: params.accountId,
              email: params.email,
              clientId: w.clientId || '',
              text: params.text,
              hasImages: params.preparedImages.length > 0,
              wasWorkingBeforeSend: Boolean(baseSnap && (baseSnap.working || baseSnap.typingBubble)),
              baselineMsgIds: baseline.baselineMsgIds,
              baselineCount: baseline.baselineCount,
              waitMs: params.confirmWaitMs ?? 16_000,
              isInterrupted: params.isInterrupted,
            });
          }
        } else {
          sentAt = Date.now();
          conf = await this.confirmMuseSendStarted({
            key: params.key,
            accountId: params.accountId,
            email: params.email,
            clientId: w.clientId || '',
            text: params.text,
            hasImages: params.preparedImages.length > 0,
            wasWorkingBeforeSend: false,
            baselineMsgIds: baseline.baselineMsgIds,
            baselineCount: baseline.baselineCount,
            waitMs: params.confirmWaitMs ?? 16_000,
            isInterrupted: params.isInterrupted,
          });
        }
      }
    }

    const steps = { cleared: true, appeared: conf.appeared, started: conf.started };
    if (conf.started) {
      this.optimisticWorkingUntilByKey.set(params.key, Date.now() + 3500);
      taskRecords.update(params.runId, params.key, { status: 'started', steps });
      return { status: 'started', clientId: w.clientId, sentAt, ...baseline };
    }
    if ((conf.deliveryFailed || !conf.appeared) && !params.isInterrupted?.() && this.canAutoRecoverSignature(params.key, params.text)) {
      const recovered = await this.reloadAndResendOnce({
        w,
        key: params.key,
        accountId: params.accountId,
        email: params.email,
        text: params.text,
        preparedImages: params.preparedImages,
        runId: params.runId,
        previousClientId: w.clientId,
        preSendBaselineIds: baseline.baselineMsgIds,
        preSendBaselineCount: baseline.baselineCount,
        confirmWaitMs: params.confirmWaitMs,
        triggerLabel: conf.deliveryFailed ? '检测到「未确认送达/需重试」' : '消息未上屏',
        isInterrupted: params.isInterrupted,
        onStage: params.onStage,
      });
      if (recovered) {
        if (recovered.status === 'sent_no_response') {
          taskRecords.update(params.runId, params.key, {
            status: 'sent_no_response',
            reason: recovered.reason,
            steps: { cleared: true, appeared: true, started: false },
          });
        } else if (recovered.status === 'failed') {
          taskRecords.update(params.runId, params.key, {
            status: 'failed',
            reason: recovered.reason,
            steps: { cleared: true, appeared: false, started: false },
          });
        }
        return recovered;
      }
    }
    if (conf.deliveryFailed) {
      const reason = conf.hasRetryButton ? '检测到页面「重试」发送失败状态，重试后仍未成功' : '检测到「未确认送达」，发送失败';
      taskRecords.update(params.runId, params.key, { status: 'failed', reason, steps: { cleared: true, appeared: false, started: false } });
      return { status: 'failed', reason, clientId: w.clientId, sentAt, ...baseline };
    }
    if (conf.appeared) {
      const reason = `对话里已出现这条消息，但 ${Math.round((params.confirmWaitMs ?? 20_000) / 1000)} 秒内 Muse 没开始执行`;
      taskRecords.update(params.runId, params.key, { status: 'sent_no_response', reason, steps });
      return { status: 'sent_no_response', reason, clientId: w.clientId, sentAt, ...baseline };
    }
    const reason = '输入框清空了，但对话里没出现这条消息';
    taskRecords.update(params.runId, params.key, { status: 'failed', reason, steps });
    return { status: 'failed', reason, clientId: w.clientId, sentAt, ...baseline };
  }

  /** 获取某个账号卡片的执行记录（展开时调用） */
  getTaskHistory(key: string) {
    return taskRecords.getHistory(String(key || ''));
  }

  /**
   * 巡一遍：把选中账号里「标签页已打开但还没连上群控」的火狐标签页逐个在火狐窗口内切到前台
   * （不抢系统焦点），等它连上再切下一个；不同火狐实例并行巡，同一实例内按顺序。
   */
  async patrolConnectTabs(payload: { keys: string[]; perTabWaitMs?: number }): Promise<{
    ok: boolean;
    message: string;
    total: number;
    alreadyConnected: number;
    connected: number;
    noComposer: string[];
    stillOffline: string[];
    noTab: string[];
  }> {
    const keys = Array.from(new Set((payload?.keys || []).map(String).filter(Boolean)));
    const perTabWaitMs = Math.min(20_000, Math.max(2_000, Number(payload?.perTabWaitMs) || 8_000));
    const result = {
      ok: true,
      message: '',
      total: keys.length,
      alreadyConnected: 0,
      connected: 0,
      noComposer: [] as string[],
      stillOffline: [] as string[],
      noTab: [] as string[],
    };
    if (!keys.length) return { ...result, ok: false, message: '没有要巡的账号' };

    const state = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const labelOf = (key: string) => {
      const w = workerByKey.get(key);
      return w?.employeeName || w?.email || key;
    };

    const byInstance = new Map<string, Array<{ key: string; accountId: number; tabId: number }>>();
    for (const key of keys) {
      const w = workerByKey.get(key);
      if (w?.online && w.clientId && isMuseStageReady(w.museStage)) {
        if (w.hasComposer) result.alreadyConnected++;
        else result.noComposer.push(labelOf(key));
        continue;
      }
      const accountId = w?.accountId ?? (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
      if (!accountId || !firefoxPoolManager.isFirefoxAccount(accountId)) {
        result.noTab.push(labelOf(key));
        continue;
      }
      const live = firefoxPoolManager.findLiveTabForAccount(accountId);
      if (!live?.tab?.tabId) {
        result.noTab.push(labelOf(key));
        continue;
      }
      const list = byInstance.get(live.ffInstanceId) || [];
      list.push({ key, accountId, tabId: live.tab.tabId });
      byInstance.set(live.ffInstanceId, list);
    }

    const patrolOneInstance = async (instanceId: string, items: Array<{ key: string; accountId: number; tabId: number }>) => {
      for (const it of items) {
        // 与发消息共用同一实例的排队锁，避免巡的时候和正在发的消息抢前台标签页
        const previous = this.firefoxSendQueues.get(instanceId) || Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.firefoxSendQueues.set(instanceId, current);
        await previous;
        let hit: MuseWorkerCard | undefined;
        try {
          const pre = await this.findLiveWorkerForAssign(it.key, it.accountId);
          if (pre?.online && pre.clientId && pre.hasComposer && isMuseStageReady(pre.museStage)) {
            hit = pre;
          } else {
            const live = firefoxPoolManager.findLiveTabForAccount(it.accountId);
            const tabId = live?.tab?.tabId || it.tabId;
            await firefoxPoolManager.pulseTabInInstance(instanceId, tabId).catch(() => false);
            const deadline = Date.now() + perTabWaitMs;
            while (Date.now() < deadline) {
              await sleep(400);
              const w = await this.findLiveWorkerForAssign(it.key, it.accountId);
              if (w?.online && w.clientId) {
                hit = w;
                // 连上后再等输入框出来、Muse 状态就绪（不是加载中/预热/连接中），最多再等 8 秒
                if (!w.hasComposer || !isMuseStageReady(w.museStage)) {
                  const readyDeadline = Date.now() + 8_000;
                  while (Date.now() < readyDeadline) {
                    await sleep(400);
                    const w2 = await this.findLiveWorkerForAssign(it.key, it.accountId);
                    if (w2?.online) hit = w2;
                    if (w2?.online && w2.hasComposer && isMuseStageReady(w2.museStage)) break;
                  }
                }
                break;
              }
            }
          }
        } finally {
          release();
          if (this.firefoxSendQueues.get(instanceId) === current) this.firefoxSendQueues.delete(instanceId);
        }
        if (!hit) result.stillOffline.push(labelOf(it.key));
        else if (!isMuseStageReady(hit.museStage))
          result.stillOffline.push(`${labelOf(it.key)}(${MUSE_STAGE_LABEL[hit.museStage || ''] || hit.museStatus || hit.museStage})`);
        else if (!hit.hasComposer) result.noComposer.push(labelOf(it.key));
        else result.connected++;
      }
    };

    await Promise.all(Array.from(byInstance.entries()).map(([inst, items]) => patrolOneInstance(inst, items)));
    this.scheduleEmit();

    const parts = [`新连上 ${result.connected}`, `本来就已连 ${result.alreadyConnected}`];
    if (result.noComposer.length) parts.push(`已连但没输入框(可能在登录页) ${result.noComposer.length}`);
    if (result.stillOffline.length) parts.push(`仍没连上 ${result.stillOffline.length}`);
    if (result.noTab.length) parts.push(`没找到打开的标签页 ${result.noTab.length}`);
    result.message = `巡一遍完成：${parts.join('，')}`;
    return result;
  }

  /**
   * 在指定账号当前打开的 Muse 标签页里执行一段脚本（兼容 Firefox 扩展与 Chrome 调试端口）
   */
  async runScriptInWorkerTab(workerKey: string, code: string, timeoutMs = 15_000): Promise<any> {
    const w = await this.findLiveWorkerForAssign(workerKey);
    if (!w || !w.online) {
      throw new Error('账号未上线或窗口未打开');
    }
    const cleanCode = String(code || '').trim();
    if (!cleanCode) throw new Error('脚本内容不能为空');
    const resolvedTimeout = Math.min(30_000, Math.max(2_000, Number(timeoutMs) || 15_000));

    if (w.accountId && firefoxPoolManager.isFirefoxAccount(w.accountId)) {
      const live = firefoxPoolManager.findLiveTabForAccount(w.accountId);
      if (!live?.tab?.tabId) throw new Error('未找到该账号的火狐标签页');
      return firefoxPoolManager.execInSpecificTab(live.ffInstanceId, live.tab.tabId, cleanCode, resolvedTimeout);
    }

    const chromes = await this.listRunningChromes();
    const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
    if (!wsUrl) throw new Error('未找到该账号的谷歌浏览器页面');
    return evaluate(wsUrl, cleanCode, resolvedTimeout);
  }

  /** 保存指定账号的使用额度并通知界面刷新 */
  saveWorkerQuotas(items: Array<{ key: string; quota: MuseWorkerQuota }>): void {
    if (!this.store.workerQuotas) this.store.workerQuotas = {};
    for (const it of items) {
      if (it?.key && it?.quota) this.store.workerQuotas[it.key] = it.quota;
    }
    saveMusePoolStore(this.store);
    this.scheduleEmit();
  }

  /**
   * 批量读取账号的 Muse 使用额度（设置 → 通用 → 使用情况），保存到本地并在卡片/账号列表显示。
   * 逐个串行打开设置弹窗读取并关闭弹窗，中间保留间隔，遇限流提示立即停止。
   * - autoOpen=true 时：对未打开/未进 muse.ai 的账号按并发分批自动打开、等就绪查完额度后自动关闭新开窗口（原本开着的保留不关）。
   */
  async checkWorkersQuota(payload: {
    keys: string[];
    delayMs?: number;
    autoOpen?: boolean;
    autoCloseOpened?: boolean;
    concurrency?: number;
  }): Promise<{
    ok: boolean;
    message: string;
    rateLimited: boolean;
    results: Array<{ key: string; emp: string; ok: boolean; quota?: MuseWorkerQuota; error?: string }>;
  }> {
    const keys = Array.from(new Set((payload?.keys || []).map(String).filter(Boolean)));
    if (!keys.length) return { ok: false, message: '没有要查额度的账号', rateLimited: false, results: [] };
    const autoOpen = Boolean(payload?.autoOpen);
    const autoCloseOpened = payload?.autoCloseOpened !== undefined ? Boolean(payload.autoCloseOpened) : autoOpen;
    const chunkSize = Math.min(5, Math.max(1, Number(payload?.concurrency) || 3));

    let st = await this.getState({ includeAllAccounts: true });
    let byKey = new Map(st.workers.map((w) => [w.key, w]));
    if (keys.some((k) => !byKey.get(k)?.online)) {
      await this.scanAndBridgeOpenBrowsers().catch(() => {});
      await sleep(350);
      st = await this.getState({ includeAllAccounts: true });
      byKey = new Map(st.workers.map((w) => [w.key, w]));
    }
    const delayMs = Math.min(5000, Math.max(500, Number(payload?.delayMs) || 800));

    const buildClickMoreCode = (mode: 'pointer' | 'click' | 'keyboard') => `(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (dlg && (/免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage/i.test(dlg.innerText || '') || /\\d+(?:\\.\\d+)?%/.test(dlg.innerText || ''))) return 'already_open';
      if (document.querySelector('[role="menu"] [role="menuitem"], [role="menuitem"][data-pel-click="settings_nav_click"]')) return 'menu_open';
      const promoClose = document.querySelector('button[data-pel-click="status_close_panel"], button[data-testid="hatch-status-panel-close"]');
      if (promoClose) try { (promoClose.wrappedJSObject || promoClose).click(); } catch {}
      const btn = document.querySelector('button[data-testid="hatch-dock-more"], button[data-pel-click="settings_menu_open_click"], [data-testid="hatch-dock-more"]');
      if (btn) {
        const pw = window.wrappedJSObject || window;
        const toP = (o) => (typeof cloneInto === 'function' ? cloneInto(o, window) : o);
        const r = btn.wrappedJSObject || btn;
        const rect = r.getBoundingClientRect ? r.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if ('${mode}' === 'pointer') {
          const pOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
          const mOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
          r.dispatchEvent(new pw.PointerEvent('pointerdown', toP(pOpts)));
          r.dispatchEvent(new pw.MouseEvent('mousedown', toP(mOpts)));
          r.dispatchEvent(new pw.PointerEvent('pointerup', toP({ ...pOpts, buttons: 0 })));
          r.dispatchEvent(new pw.MouseEvent('mouseup', toP({ ...mOpts, buttons: 0 })));
        } else if ('${mode}' === 'click') {
          try { r.focus(); } catch {}
          r.click();
        } else {
          try { r.focus(); } catch {}
          r.dispatchEvent(new pw.KeyboardEvent('keydown', toP({ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })));
          r.dispatchEvent(new pw.KeyboardEvent('keyup', toP({ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })));
        }
        return 'clicked_more';
      }
      const href = String(location.href || '');
      const bodyTxt = (document.body?.innerText || '').slice(0, 600);
      if (/\\/login|\\/signin|\\/auth/i.test(href) || (/登录|登入|Sign in|Log in|Continue with/i.test(bodyTxt) && !document.querySelector('[data-message-id], textarea, [contenteditable="true"]'))) {
        return 'not_logged_in';
      }
      return 'no_more_btn';
    })()`;

    const clickSettingsCode = `(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (dlg && (/免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage/i.test(dlg.innerText || '') || /\\d+(?:\\.\\d+)?%/.test(dlg.innerText || ''))) return 'already_open';
      const pw = window.wrappedJSObject || window;
      const toP = (o) => (typeof cloneInto === 'function' ? cloneInto(o, window) : o);
      const click = (el) => {
        const r = el.wrappedJSObject || el;
        const rect = r.getBoundingClientRect ? r.getBoundingClientRect() : { left: 10, top: 10, width: 20, height: 20 };
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const pOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
        const mOpts = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: 0, buttons: 1 };
        r.dispatchEvent(new pw.PointerEvent('pointerdown', toP(pOpts)));
        r.dispatchEvent(new pw.MouseEvent('mousedown', toP(mOpts)));
        r.dispatchEvent(new pw.PointerEvent('pointerup', toP({ ...pOpts, buttons: 0 })));
        r.dispatchEvent(new pw.MouseEvent('mouseup', toP({ ...mOpts, buttons: 0 })));
        r.click();
      };
      const item =
        document.querySelector('[role="menu"] [role="menuitem"][data-pel-click="settings_nav_click"], [role="menuitem"][data-pel-click="settings_nav_click"]') ||
        [...document.querySelectorAll('[role="menuitem"]')].find((e) => /^(设置|設定|Settings|Paramètres|Ajustes|Einstellungen)/i.test((e.innerText || '').trim()));
      if (!item) return 'no_settings_item';
      click(item);
      return 'clicked_settings';
    })()`;

    const readAndCloseCode = `(() => {
      const dlg = document.querySelector('[role="dialog"]');
      if (!dlg) return { ready: false };
      const txt = dlg.innerText || '';
      if (/请求次数过多|嘗試次數過多|尝试次数过多|Too many requests|rate limit/i.test(txt)) return { ready: true, rateLimited: true, txt };
      if (/正在加载你的使用情况|正在載入你的使用情況|正在載入.*使用量|Loading/i.test(txt)) return { ready: false };
      const hasQuotaSignal =
        /免费版|免費方案|免費版|额外的使用额度|額外符元|額外的使用額度|Free|Extra usage|Extra tokens|Additional tokens|Additional usage|无法加载使用情况|無法載入使用量|Unable to load usage/i.test(txt) ||
        /\\d+(?:\\.\\d+)?%/.test(txt);
      if (!hasQuotaSignal) {
        const dlgRect = dlg.getBoundingClientRect();
        const navBtns = [...dlg.querySelectorAll('button')].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 40 && r.height > 20 && r.left < dlgRect.left + 260;
        });
        if (navBtns.length > 0 && !dlg.dataset.__quotaSwitchedGeneral) {
          dlg.dataset.__quotaSwitchedGeneral = '1';
          try { (navBtns[0].wrappedJSObject || navBtns[0]).click(); } catch {}
        }
        return { ready: false };
      }
      const dlgRect = dlg.getBoundingClientRect();
      const cb = dlg.querySelector('button[aria-label="关闭"],button[aria-label="關閉"],button[aria-label="Close"]') ||
        [...dlg.querySelectorAll('button')].find((b) => {
          const r = b.getBoundingClientRect();
          return Boolean(b.querySelector('svg')) && !(b.innerText || '').trim() && r.top < dlgRect.top + 80 && r.left > dlgRect.left + dlgRect.width * 0.7;
        });
      if (cb) (cb.wrappedJSObject || cb).click();
      return { ready: true, txt: txt.slice(0, 1500) };
    })()`;

    const parseQuotaText = (txt: string): MuseWorkerQuota => {
      const freeBlock = txt.match(/(?:免费版|免費方案|免費版|Free(?:\s+plan)?)[\s\S]{0,160}/i)?.[0] || '';
      const freePctM = freeBlock.match(/(?:已使用\s*(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%\s*used|(\d+(?:\.\d+)?)%)/i);
      const freeResetM = freeBlock.match(/(每周限额将在[^\n]+|每週上限會於[^\n]+|每週限額將在[^\n]+|Weekly limit resets[^\n]+)/i);
      const extraBlock = txt.match(/(?:额外的使用额度|額外符元|額外的使用額度|Additional tokens|Additional usage|Extra usage|Extra tokens)[\s\S]{0,180}/i)?.[0] || '';
      const extraPctM = extraBlock.match(/(?:已使用\s*(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%\s*used|(\d+(?:\.\d+)?)%)/i);
      const extraRemM = extraBlock.match(/(剩余\s*[^）)\n]+|剩餘\s*[^）)\n]+|[^\n(（]*(?:remaining|left)[^\n)）]*)/i);
      let freePctVal = freePctM ? Number(freePctM[1] ?? freePctM[2] ?? freePctM[3]) : undefined;
      let extraPctVal = extraPctM ? Number(extraPctM[1] ?? extraPctM[2] ?? extraPctM[3]) : undefined;
      let extraRemText = extraRemM ? extraRemM[1].trim() : undefined;

      // 兜底：若为其他小语种界面，按弹窗内百分比出现顺序提取（第 1 个为免费版，第 2 个为额外额度）
      if (freePctVal === undefined && extraPctVal === undefined) {
        const pctMatches = Array.from(txt.matchAll(/(\d+(?:\.\d+)?)%[^\n(（]{0,20}(?:[（(]([^）)\n]+)[）)])?/g));
        if (pctMatches[0]) freePctVal = Number(pctMatches[0][1]);
        if (pctMatches[1]) {
          extraPctVal = Number(pctMatches[1][1]);
          if (!extraRemText && pctMatches[1][2]) extraRemText = pctMatches[1][2].trim();
        }
      }

      return {
        freeUsedPct: Number.isFinite(freePctVal) ? freePctVal : undefined,
        freeResetText: freeResetM ? freeResetM[1].trim() : undefined,
        extraUsedPct: Number.isFinite(extraPctVal) ? extraPctVal : undefined,
        extraRemainingText: extraRemText,
        rawText: txt.replace(/\s+/g, ' ').slice(0, 240),
        checkedAt: Date.now(),
      };
    };

    const results: Array<{ key: string; emp: string; ok: boolean; quota?: MuseWorkerQuota; error?: string }> = [];
    let okCnt = 0;
    let queriedCount = 0;
    let rateLimited = false;

    const queryOneOnline = async (key: string, emp: string, waitForButtonMs: number): Promise<void> => {
      if (queriedCount > 0) await sleep(delayMs);
      queriedCount++;
      try {
        let s1: any = 'no_more_btn';
        const btnDeadline = Date.now() + waitForButtonMs;
        while (true) {
          s1 = await this.runScriptInWorkerTab(key, buildClickMoreCode('pointer'), 6000);
          if (s1 !== 'no_more_btn' || Date.now() >= btnDeadline) break;
          await sleep(700);
        }
        if (s1 === 'not_logged_in') {
          results.push({ key, emp, ok: false, error: '未登录 Muse' });
          return;
        }
        if (s1 === 'no_more_btn') {
          results.push({ key, emp, ok: false, error: '未找到设置按钮（页面未就绪或未登录）' });
          return;
        }

        if (s1 !== 'already_open') {
          let settingsClicked = false;
          const retryModes: Array<'pointer' | 'click' | 'keyboard'> = ['pointer', 'click', 'keyboard'];
          for (let attempt = 0; attempt < retryModes.length; attempt++) {
            if (attempt > 0) {
              const retryOpen = await this.runScriptInWorkerTab(key, buildClickMoreCode(retryModes[attempt]), 6000);
              if (retryOpen === 'already_open') {
                settingsClicked = true;
                break;
              }
            }
            for (let mIdx = 0; mIdx < 6; mIdx++) {
              await sleep(250);
              const s2 = await this.runScriptInWorkerTab(key, clickSettingsCode, 6000);
              if (s2 === 'clicked_settings' || s2 === 'already_open') {
                settingsClicked = true;
                break;
              }
            }
            if (settingsClicked) break;
          }
          if (!settingsClicked) {
            results.push({ key, emp, ok: false, error: '未找到设置菜单项' });
            return;
          }
        }
        let read: any = null;
        for (let pIdx = 0; pIdx < 16; pIdx++) {
          await sleep(350);
          read = await this.runScriptInWorkerTab(key, readAndCloseCode, 6000);
          if (read?.ready) break;
        }
        if (read?.rateLimited) {
          results.push({ key, emp, ok: false, error: '检测到限流提示，已停止' });
          rateLimited = true;
          return;
        }
        if (!read?.ready || !read?.txt) {
          results.push({ key, emp, ok: false, error: '使用情况加载超时' });
          return;
        }
        const quota = parseQuotaText(String(read.txt));
        this.saveWorkerQuotas([{ key, quota }]);
        okCnt++;
        results.push({ key, emp, ok: true, quota });
      } catch (e: any) {
        results.push({ key, emp, ok: false, error: String(e?.message || e) });
      }
    };

    const onlineKeys: string[] = [];
    const offlineKeys: string[] = [];
    for (const key of keys) {
      if (byKey.get(key)?.online) onlineKeys.push(key);
      else offlineKeys.push(key);
    }

    // 1. 先查原本已经在线的账号（不关闭它们）
    for (const key of onlineKeys) {
      if (rateLimited) break;
      const w = byKey.get(key);
      const emp = w?.employeeName || w?.email || key;
      await queryOneOnline(key, emp, 1500);
    }

    // 2. 处理原本未在线的账号
    if (!rateLimited && offlineKeys.length > 0) {
      if (!autoOpen) {
        for (const key of offlineKeys) {
          const w = byKey.get(key);
          const emp = w?.employeeName || w?.email || key;
          results.push({ key, emp, ok: false, error: '账号未打开' });
        }
      } else {
        for (let i = 0; i < offlineKeys.length; i += chunkSize) {
          if (rateLimited) break;
          const chunk = offlineKeys.slice(i, i + chunkSize);
          let openedKeys: string[] = [];
          try {
            const openRes = await this.openSingleBatchChunk(chunk, false, false);
            openedKeys = openRes.openedKeys || [];
            if (openedKeys.length > 0) {
              const waitDeadline = Date.now() + 25_000;
              let ffPatrolled = false;
              const openedStartAt = Date.now();
              while (Date.now() < waitDeadline) {
                await sleep(800);
                await this.scanAndBridgeOpenBrowsers().catch(() => {});
                st = await this.getState({ includeAllAccounts: true });
                byKey = new Map(st.workers.map((w) => [w.key, w]));
                const stillOffline = openedKeys.filter((k) => !byKey.get(k)?.online);
                if (stillOffline.length === 0) break;
                if (!ffPatrolled && Date.now() - openedStartAt > 4000) {
                  const ffStillOffline = stillOffline.filter((k) => {
                    const accId = k.startsWith('acc:') ? Number(k.slice(4)) : byKey.get(k)?.accountId;
                    return Boolean(accId && firefoxPoolManager.isFirefoxAccount(accId));
                  });
                  if (ffStillOffline.length > 0) {
                    ffPatrolled = true;
                    await this.patrolConnectTabs({ keys: ffStillOffline, perTabWaitMs: 3000 }).catch(() => {});
                  }
                }
              }
            }

            st = await this.getState({ includeAllAccounts: true });
            byKey = new Map(st.workers.map((w) => [w.key, w]));

            for (const key of chunk) {
              if (rateLimited) break;
              const w = byKey.get(key);
              const emp = w?.employeeName || w?.email || key;
              if (!w?.online) {
                results.push({
                  key,
                  emp,
                  ok: false,
                  error: openedKeys.includes(key) ? '打开窗口后等待 Muse 页面上线超时' : '打开账号窗口失败',
                });
                continue;
              }
              await queryOneOnline(key, emp, 8000);
            }
          } finally {
            if (autoCloseOpened && openedKeys.length > 0) {
              await sleep(200);
              await this.closeWorkersBrowsers(openedKeys, { protectOtherWork: true }).catch(() => {});
            }
          }
        }
      }
    }

    const failed = results.filter((r) => !r.ok);
    const detailSuffix =
      okCnt === 0 && failed.length > 0
        ? `（${failed.slice(0, 2).map((f) => `${f.emp}: ${f.error || '失败'}`).join('；')}）`
        : '';
    return {
      ok: true,
      rateLimited,
      message: `查额度完成：成功 ${okCnt}/${keys.length}${rateLimited ? '（遇到限流已提前停止）' : detailSuffix}`,
      results,
    };
  }

  /**
   * 复查「🟡已发未响应」：读取开着的窗口当前对话，
   * - 找到这条消息且 Muse 已在执行 / 已回复 → 改为 ✅
   * - 对话已加载但找不到这条消息 → 改为 ❌（可一键重发）
   * - 消息在但 Muse 仍没动 → 保持 🟡
   * 窗口没开的账号无法复查，只计数返回。
   */
  async recheckTasks(payload: { keys: string[]; runId?: string }): Promise<{
    ok: boolean;
    message: string;
    toOk: number;
    toErr: number;
    stillWarn: number;
    offline: number;
    unreadable: number;
  }> {
    const keys = Array.from(new Set((payload?.keys || []).map(String).filter(Boolean)));
    const result = { ok: true, message: '', toOk: 0, toErr: 0, stillWarn: 0, offline: 0, unreadable: 0 };
    if (!keys.length) return { ...result, ok: false, message: '没有要复查的账号' };

    const state = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    let checked = 0;

    for (const key of keys) {
      const runId = payload.runId || taskRecords.getLatest(key)?.runId;
      if (!runId) continue;
      const rec = taskRecords.getRecordFor(key, runId);
      if (!rec || rec.status !== 'sent_no_response') continue;
      checked++;

      const w = workerByKey.get(key);
      if (!w?.online || !w.clientId) {
        result.offline++;
        continue;
      }
      const snap = await this.snapshotOf(w.clientId);
      const msgs: Array<{ id: string; role: string; text: string }> =
        snap && Array.isArray(snap.messages) ? snap.messages : [];
      if (!snap || snap.loginRequired || msgs.length === 0) {
        // 页面没加载出对话（后台标签页可能没渲染），不乱改状态
        result.unreadable++;
        continue;
      }

      const text = taskRecords.getTextFor(key, runId) || '';
      let hitIdx = -1;
      for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 12); i--) {
        const m = msgs[i];
        if (m?.role === 'user' && doesMuseUserBubbleMatchPrompt(m.text, text, /\[🖼️/.test(m.text || ''))) {
          hitIdx = i;
          break;
        }
      }

      if (hitIdx < 0) {
        taskRecords.update(runId, key, {
          status: 'failed',
          reason: '复查：对话里找不到这条消息，可能没发出去',
          steps: { cleared: true, appeared: false, started: false },
        });
        result.toErr++;
        continue;
      }

      const assistantAfter = msgs.slice(hitIdx + 1).filter((m) => m.role === 'assistant');
      const working = Boolean(snap.working || snap.typingBubble);
      if (assistantAfter.length > 0 || working) {
        const lastReply = assistantAfter.length ? assistantAfter[assistantAfter.length - 1].text || '' : '';
        taskRecords.update(runId, key, {
          status: assistantAfter.length > 0 && !working ? 'replied' : 'started',
          reason: '复查：Muse 已开始执行',
          reply: lastReply ? lastReply.slice(0, 200) : rec.reply,
          steps: { cleared: true, appeared: true, started: true },
        });
        result.toOk++;
      } else {
        taskRecords.update(runId, key, { reason: '复查：消息在对话里，但 Muse 还没开始执行' });
        result.stillWarn++;
      }
    }

    if (checked === 0) {
      return { ...result, ok: false, message: '所选账号里没有 🟡未响应 的记录' };
    }
    const parts = [`✅变成功 ${result.toOk}`, `❌确认没发出 ${result.toErr}`, `🟡仍未响应 ${result.stillWarn}`];
    if (result.offline) parts.push(`窗口没开无法复查 ${result.offline}`);
    if (result.unreadable) parts.push(`页面没加载出对话 ${result.unreadable}`);
    result.message = `复查完成：${parts.join('，')}`;
    this.scheduleEmit();
    return result;
  }

  /**
   * 重发：窗口开着的直接发（带三步确认，Muse 正忙则等空闲后补发）；没开窗的走滑窗（发完就走）。
   * @param runId 指定重发哪一次任务的内容；不传则用各账号最近一次任务的内容
   */
  async resendTasks(payload: { keys: string[]; runId?: string }): Promise<{ started: boolean; message: string }> {
    const keys = Array.from(new Set((payload?.keys || []).map(String).filter(Boolean)));
    if (!keys.length) return { started: false, message: '没有要重发的账号' };

    // 按发送内容分组
    const byText = new Map<string, string[]>();
    for (const key of keys) {
      const runId = payload.runId || taskRecords.getLatest(key)?.runId;
      const text = runId ? taskRecords.getTextFor(key, runId) : undefined;
      if (!text) continue;
      const list = byText.get(text) || [];
      list.push(key);
      byText.set(text, list);
    }
    if (!byText.size) return { started: false, message: '找不到原来的发送内容（记录太旧已被清理），请重新发送' };

    const state = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    let directCount = 0;
    const offlineGroups: Array<{ text: string; keys: string[] }> = [];

    for (const [text, groupKeys] of byText) {
      const online = groupKeys.filter((k) => {
        const w = workerByKey.get(k);
        return Boolean(w?.online && w.clientId && w.hasComposer);
      });
      const offline = groupKeys.filter((k) => !online.includes(k));
      if (offline.length) offlineGroups.push({ text, keys: offline });
      if (!online.length) continue;

      const runId = taskRecords.startRun({ source: 'resend', text, keys: online });
      directCount += online.length;
      // 后台逐个直接发（错开一点，避免同时操作太多窗口）
      void (async () => {
        for (let i = 0; i < online.length; i++) {
          const key = online[i];
          const w = workerByKey.get(key)!;
          if (i > 0) await sleep(400);
          try {
            const r = await this.sendAndConfirm({
              w,
              key,
              accountId: w.accountId,
              email: w.email || key,
              text,
              preparedImages: [],
              runId,
              busyWaitSec: 300,
            });
            if (r.status === 'started') {
              taskRecords.update(runId, key, { status: 'started', steps: { cleared: true, appeared: true, started: true } });
            } else {
              taskRecords.update(runId, key, { status: r.status, reason: r.reason });
            }
            this.sendStatusMap.set(key, {
              lastSendError: r.status === 'failed' ? r.reason : undefined,
              lastSentText: text.slice(0, 120),
              lastSentAt: Date.now(),
            });
          } catch (e: any) {
            taskRecords.update(runId, key, { status: 'failed', reason: String(e?.message || e) });
          }
        }
        taskRecords.finishRun(runId);
      })();
    }

    let offlineMsg = '';
    if (offlineGroups.length) {
      if (this.batchSendJob?.running) {
        offlineMsg = `；${offlineGroups.reduce((n, g) => n + g.keys.length, 0)} 个未开窗的账号需要等当前滑窗群发结束后再重发`;
      } else {
        const g = offlineGroups[0];
        const res = await this.startBatchSend({
          targetKeys: g.keys,
          text: g.text,
          source: 'resend',
          config: { noWaitReply: true },
        });
        offlineMsg = res.started
          ? `；${g.keys.length} 个未开窗的账号已开始滑窗重发（发完就走）`
          : `；未开窗账号重发失败：${res.message || ''}`;
        if (offlineGroups.length > 1) offlineMsg += '（其余不同内容的账号请稍后再重发）';
      }
    }
    return {
      started: directCount > 0 || /已开始/.test(offlineMsg),
      message: `${directCount ? `${directCount} 个已开窗的账号正在直接重发` : '没有已开窗的账号'}${offlineMsg}`,
    };
  }

  private upsertBatchSendSlot(slot: MuseBatchSendSlotStatus | null, slotIndex: number) {
    if (!this.batchSendJob) return;
    const rest = this.batchSendJob.slots.filter((s) => s.slotIndex !== slotIndex);
    if (slot) {
      rest.push(slot);
      rest.sort((a, b) => a.slotIndex - b.slotIndex);
    }
    this.batchSendJob.slots = rest;
    this.scheduleEmit();
  }

  private setBatchSendWorkerStage(key: string, stage?: string) {
    if (stage) {
      this.batchSendStageByKey.set(key, stage);
    } else {
      this.batchSendStageByKey.delete(key);
    }
    this.scheduleEmit();
  }

  async updateBatchSendConfig(patch: Partial<MuseBatchSendConfig>): Promise<MusePoolState> {
    this.store.batchSendConfig = sanitizeBatchSendConfig({
      ...(this.store.batchSendConfig || DEFAULT_BATCH_SEND_CONFIG),
      ...(patch || {}),
    });
    saveMusePoolStore(this.store);
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  async startBatchSend(payload: {
    targetKeys: string[];
    targetEmails?: string[];
    targetEmployeeIds?: string[];
    softwareCategory?: string;
    softwareCategories?: string[];
    text: string;
    images?: MuseImageAttachment[];
    groupId?: string;
    config?: Partial<MuseBatchSendConfig>;
    /** 记录来源：默认滑窗群发；重发时为 resend */
    source?: MuseTaskSource;
  }): Promise<{ started: boolean; message?: string; state: MusePoolState }> {
    if (this.batchSendJob?.running) {
      return {
        started: false,
        message: '已有滑动并发群发任务正在运行中，请先等待完成或点击停止',
        state: await this.getState(),
      };
    }

    const cleanText = String(payload?.text || '').trim();
    const rawImages = Array.isArray(payload?.images) ? payload.images : [];
    const preparedImages = rawImages.length > 0 ? prepareMuseAttachments(rawImages) : [];
    if (!cleanText && preparedImages.length === 0) {
      return {
        started: false,
        message: '发送内容和图片不能同时为空',
        state: await this.getState(),
      };
    }

    const cfg = sanitizeBatchSendConfig({
      ...(this.store.batchSendConfig || DEFAULT_BATCH_SEND_CONFIG),
      ...(payload?.config || {}),
    });
    this.store.batchSendConfig = cfg;
    saveMusePoolStore(this.store);

    const state = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const cleanCategories = Array.from(
      new Set(
        [
          ...(Array.isArray(payload?.softwareCategories) ? payload.softwareCategories : []),
          ...(payload?.softwareCategory ? [payload.softwareCategory] : []),
        ]
          .map((s) => String(s || '').trim())
          .filter(Boolean),
      ),
    );
    const cleanEmails = Array.from(
      new Set(
        (Array.isArray(payload?.targetEmails) ? payload.targetEmails : [])
          .map((e) => String(e || '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const cleanEmployeeIds = Array.from(
      new Set(
        (Array.isArray(payload?.targetEmployeeIds) ? payload.targetEmployeeIds : [])
          .map((e) => String(e || '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    let rawTargets: MuseWorkerCard[] = [];
    if (cleanEmails.length > 0 || cleanEmployeeIds.length > 0) {
      const workerByEmail = new Map<string, MuseWorkerCard>();
      const workerByEmpToken = new Map<string, MuseWorkerCard[]>();
      const pushEmpToken = (tok: string, w: MuseWorkerCard) => {
        if (!tok) return;
        const arr = workerByEmpToken.get(tok);
        if (arr) {
          if (!arr.some((x) => x.key === w.key)) arr.push(w);
        } else {
          workerByEmpToken.set(tok, [w]);
        }
      };
      for (const w of state.workers) {
        if (w.archiveKind) continue;
        const em = (w.email || '').trim().toLowerCase();
        if (em && !workerByEmail.has(em)) {
          workerByEmail.set(em, w);
        }
        const emp = (w.employeeName || '').trim().toLowerCase();
        if (emp) {
          pushEmpToken(emp, w);
          const m = emp.match(/^员工\s*0*(\d+)$/);
          if (m) {
            const numStr = m[1];
            pushEmpToken(numStr, w);
            pushEmpToken(numStr.padStart(3, '0'), w);
            pushEmpToken(`员工${numStr}`, w);
            pushEmpToken(`员工${numStr.padStart(3, '0')}`, w);
          }
        }
      }
      const seenKeys = new Set<string>();
      for (const em of cleanEmails) {
        const hit = workerByEmail.get(em);
        if (hit && !hit.archiveKind && !seenKeys.has(hit.key)) {
          seenKeys.add(hit.key);
          rawTargets.push(hit);
        }
      }
      for (const empTok of cleanEmployeeIds) {
        const normalized = empTok.replace(/^员工\s+/, '员工');
        const hits = workerByEmpToken.get(normalized) || workerByEmpToken.get(empTok) || [];
        for (const hit of hits) {
          if (!hit.archiveKind && !seenKeys.has(hit.key)) {
            seenKeys.add(hit.key);
            rawTargets.push(hit);
          }
        }
      }
    } else if (cleanCategories.length > 0) {
      const wantAll = cleanCategories.includes('__ALL__');
      rawTargets = state.workers.filter(
        (w) => !w.archiveKind && (wantAll ? w.accountId != null : cleanCategories.some((cat) => w.tags.includes(cat))),
      );
    } else {
      const dedupKeys = Array.from(
        new Set((Array.isArray(payload?.targetKeys) ? payload.targetKeys : []).filter(Boolean)),
      );
      rawTargets = dedupKeys
        .map((k) => workerByKey.get(k))
        .filter((w): w is MuseWorkerCard => w != null && !w.archiveKind);
    }

    if (rawTargets.length === 0) {
      return {
        started: false,
        message: '未找到任何可发送的目标账号',
        state: await this.getState(),
      };
    }

    const selectedTargets = cfg.maxSendCount > 0 ? rawTargets.slice(0, cfg.maxSendCount) : rawTargets;
    const queue = selectedTargets.map((w) => ({
      key: w.key,
      accountId: w.accountId,
      email: w.email || w.key,
      employeeName: w.employeeName,
      wasOpen: Boolean(w.browserOpen),
    }));

    const promptPreview =
      preparedImages.length > 0
        ? `${preparedImages.length > 1 ? `[图片×${preparedImages.length}]` : '[图片]'}${cleanText ? ` ${cleanText}` : ''}`
        : cleanText;

    this.batchSendAbort = false;
    this.batchSendSkipKeys.clear();
    this.batchSendStageByKey.clear();
    this.lastBatchSendImages = rawImages;
    const runId = taskRecords.startRun({
      source: payload?.source || 'batch_send',
      text: promptPreview,
      keys: queue.map((q) => q.key),
      sourceLabel:
        payload?.source === 'ai'
          ? '🤖 AI 发送'
          : payload?.source === 'resend'
            ? '重发'
            : cfg.noWaitReply
              ? '滑窗群发·发完就走'
              : '滑窗群发',
    });
    const maxRetryRounds = Math.min(10, Math.max(0, Math.round(cfg.autoRetryRounds ?? 3)));
    this.batchSendJob = {
      runId,
      noWaitReply: Boolean(cfg.noWaitReply),
      startedCount: 0,
      noResponseCount: 0,
      running: true,
      stopping: false,
      groupId: payload?.groupId,
      startedAt: Date.now(),
      total: queue.length,
      done: 0,
      repliedCount: 0,
      followupRepliedCount: 0,
      timeoutClosedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      concurrency: cfg.concurrency,
      promptPreview: promptPreview.slice(0, 80),
      lastText: cleanText,
      retryableKeys: [],
      retryRound: 0,
      maxRetryRounds,
      roundTotal: queue.length,
      roundDone: 0,
      keptOpenFailedKeys: [],
      slots: [],
      recentLogs: [],
    };

    const emitState = await this.getState();
    IPC.send('musePoolStateChange', emitState);

    void this.runBatchSendQueue(queue, selectedTargets, cleanText, preparedImages, payload?.groupId, cfg).catch(
      async (err) => {
        console.error('[MusePool] runBatchSendQueue fatal:', err);
        if (this.batchSendJob) {
          this.batchSendJob.running = false;
          this.batchSendJob.finishedAt = Date.now();
          this.batchSendJob.slots = [];
        }
        taskRecords.finishRun(runId, '群发任务异常中断，未执行');
        this.batchSendStageByKey.clear();
        const st = await this.getState();
        IPC.send('musePoolStateChange', st);
      },
    );

    return {
      started: true,
      message: `已启动滑动并发群发（共 ${queue.length} 个账号，并发 ${cfg.concurrency} 个窗口${maxRetryRounds > 0 ? `；失败自动重试最多 ${maxRetryRounds} 轮` : ''}）`,
      state: emitState,
    };
  }

  async stopBatchSend(payload?: { skipSlotKey?: string }): Promise<MusePoolState> {
    if (payload?.skipSlotKey) {
      this.batchSendSkipKeys.add(payload.skipSlotKey);
      return this.getState();
    }
    this.batchSendAbort = true;
    if (this.batchSendJob?.running) {
      this.batchSendJob.stopping = true;
    }
    this.scheduleEmit();
    return this.getState();
  }

  async retryFailedBatchSend(): Promise<{ started: boolean; message?: string; state: MusePoolState }> {
    if (this.batchSendJob?.running) {
      return {
        started: false,
        message: '已有滑动并发群发任务正在运行中，请先等待完成或点击停止',
        state: await this.getState(),
      };
    }
    const retryKeys = [...(this.batchSendJob?.retryableKeys || [])];
    if (retryKeys.length === 0) {
      return {
        started: false,
        message: '没有需要重试的超时或失败账号',
        state: await this.getState(),
      };
    }
    return this.startBatchSend({
      targetKeys: retryKeys,
      text: this.batchSendJob?.lastText || '',
      images: this.lastBatchSendImages,
      groupId: this.batchSendJob?.groupId,
    });
  }

  private async getHydratedBaselineSnapshot(
    clientId: string | undefined,
    fallbackMsgs?: Array<{ id: string; role: string; text: string }>,
    isInterrupted?: () => boolean,
  ): Promise<{ snap: any; msgs: Array<{ id: string; role: string; text: string }> }> {
    let snap = await this.snapshotOf(clientId);
    let msgs: Array<{ id: string; role: string; text: string }> =
      (snap && Array.isArray(snap.messages) ? snap.messages : fallbackMsgs) || [];
    const client = clientId ? this.server.clients.get(clientId) : undefined;
    if (clientId && client && Date.now() - (client.connectedAt || 0) < 12_000) {
      const maxPolls = msgs.length === 0 ? 7 : 3;
      for (let i = 0; i < maxPolls; i++) {
        if (isInterrupted?.()) break;
        await sleep(550);
        if (isInterrupted?.()) break;
        const nextSnap = await this.snapshotOf(clientId);
        if (!nextSnap) break;
        const nextMsgs: Array<{ id: string; role: string; text: string }> = Array.isArray(nextSnap.messages)
          ? nextSnap.messages
          : [];
        const prevLastId = msgs.length > 0 ? msgs[msgs.length - 1].id : '';
        const nextLastId = nextMsgs.length > 0 ? nextMsgs[nextMsgs.length - 1].id : '';
        snap = nextSnap;
        if (nextMsgs.length > 0 && nextMsgs.length === msgs.length && nextLastId === prevLastId) {
          msgs = nextMsgs;
          break;
        }
        msgs = nextMsgs;
      }
    }
    return { snap, msgs };
  }

  private async waitWorkerComposerReady(
    key: string,
    accountId: number | undefined,
    email: string,
    readyTimeoutSec: number,
    isInterrupted: () => boolean,
    excludeClientId?: string,
  ): Promise<MuseWorkerCard | null> {
    const startAt = Date.now();
    const deadline = startAt + readyTimeoutSec * 1000;
    let lastPulseAt = 0;
    while (Date.now() < deadline && !isInterrupted()) {
      await this.maybeScanBridgeDuringAssign(1500);
      let w = await this.findLiveWorkerForAssign(key, accountId, email);
      if (excludeClientId && w?.clientId === excludeClientId && Date.now() - startAt < 10_000) {
        await sleep(600);
        continue;
      }
      if ((!w?.online || !w?.hasComposer || !isMuseStageReady(w?.museStage)) && accountId && firefoxPoolManager.isFirefoxAccount(accountId)) {
        const now = Date.now();
        if (now - startAt > 3500 && now - lastPulseAt >= 4500) {
          const ffLive = firefoxPoolManager.findLiveTabForAccount(accountId);
          if (ffLive?.tab?.tabId && !this.firefoxSendQueues.has(ffLive.ffInstanceId)) {
            lastPulseAt = now;
            await firefoxPoolManager.pulseTabInInstance(ffLive.ffInstanceId, ffLive.tab.tabId).catch(() => false);
          }
        }
      }
      if (w?.online && w?.hasComposer && w?.clientId && isMuseStageReady(w.museStage)) {
        const client = this.server.clients.get(w.clientId);
        if (!client) {
          await sleep(600);
          continue;
        }
        const ageMs = Date.now() - (client.connectedAt || startAt);
        if (ageMs < 2000) {
          await sleep(Math.min(2000 - ageMs, Math.max(0, deadline - Date.now())));
          if (isInterrupted()) return null;
        }
        const snap = await this.snapshotOf(w.clientId);
        if (this.server.clients.has(w.clientId) && Boolean(snap ? snap.hasComposer : client.hasComposer)) {
          if (snap && Array.isArray(snap.messages)) {
            w = {
              ...w,
              messages: snap.messages,
              working: Boolean(snap.working),
              typingBubble: Boolean(snap.typingBubble),
            };
          }
          return w;
        }
      }
      await sleep(900);
    }
    return null;
  }

  private async sendPromptPayloadToWorker(
    w: MuseWorkerCard,
    text: string,
    preparedImages: PreparedMuseImage[],
  ): Promise<{ ok: boolean; error?: string }> {
    if (!w.clientId && !w.pid) {
      return { ok: false, error: '窗口通道未连接' };
    }
    if (w.clientId) {
      const targetClient = this.server.clients.get(w.clientId);
      if (targetClient) targetClient.lastActiveAt = Date.now();
    }
    if (preparedImages.length > 0) {
      const chromes = await this.listRunningChromes();
      const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
      if (wsUrl) {
        return cdpUploadAndSendToMuse(
          wsUrl,
          preparedImages.map((img) => img.localPath),
          text,
          25_000,
        );
      }
      if (w.clientId) {
        return this.sendPromptViaPlugin(
          w.clientId,
          {
            text,
            images: preparedImages.map((img) => ({
              name: img.name,
              mimeType: img.mimeType,
              base64: img.base64,
            })),
          },
          25_000,
        );
      }
      return { ok: false, error: '未找到可用的图片发送通道' };
    }
    if (w.clientId) {
      return this.sendPromptViaPlugin(w.clientId, { text }, 15_000);
    }
    return { ok: false, error: '窗口插件通道未连接' };
  }

  private async waitWorkerReplyOnce(params: {
    key: string;
    accountId?: number;
    email: string;
    initialClientId: string;
    sentAt: number;
    waitSec: number;
    baselineMsgIds: Set<string>;
    baselineCount: number;
    baselineLastAssistant: string;
    sentText?: string;
    sentHasImages?: boolean;
    preparedImages?: PreparedMuseImage[];
    isInterrupted: () => boolean;
    onProgress: (text: string) => void;
  }): Promise<{ replied: boolean; preview: string; deliveryFailed?: boolean }> {
    const {
      key,
      accountId,
      email,
      initialClientId,
      waitSec,
      sentText,
      sentHasImages,
      preparedImages,
      isInterrupted,
      onProgress,
    } = params;

    let activeSentAt = params.sentAt;
    let curBaselineIds = params.baselineMsgIds;
    let curBaselineCount = params.baselineCount;
    let curBaselineLastAssistant = params.baselineLastAssistant;
    const deadline = params.sentAt + waitSec * 1000;
    const hasExpectedPrompt = Boolean((sentText || '').trim() || sentHasImages);
    let trackedReplyText = '';
    let replyStableSince = 0;
    let autoRetryClicks = 0;
    let lastRetryClickAt = 0;

    await sleep(1200);

    while (Date.now() < deadline && !isInterrupted()) {
      await this.maybeScanBridgeDuringAssign(2200);
      const liveW = await this.findLiveWorkerForAssign(key, accountId, email);
      const activeClientId = liveW?.clientId || initialClientId;
      const health = await this.probeWorkerSendHealth(liveW || undefined, activeClientId);
      const snap = health.snap;

      const msgs: Array<{ id: string; role: string; text: string }> =
        (snap && Array.isArray(snap.messages) ? snap.messages : liveW?.messages) || [];
      const sentHit = hasExpectedPrompt
        ? findMatchingNewUserBubble({
            messages: msgs,
            expectedText: sentText || '',
            hasImages: sentHasImages,
            baselineMsgIds: curBaselineIds,
            baselineCount: curBaselineCount,
          })
        : null;
      const allBaselineScrolledOut =
        msgs.length >= 45 &&
        curBaselineIds.size > 0 &&
        !msgs.some((m) => curBaselineIds.has(m.id));
      let lastBaselineIdx = -1;
      if (curBaselineIds.size > 0) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (curBaselineIds.has(msgs[i].id)) {
            lastBaselineIdx = i;
            break;
          }
        }
      }
      const baselineBarrier =
        lastBaselineIdx >= 0
          ? lastBaselineIdx + 1
          : allBaselineScrolledOut
            ? 0
            : Math.min(curBaselineCount, msgs.length);
      const grew = msgs.length > curBaselineCount;
      const userDeliveryFailed =
        Boolean(sentHit?.deliveryFailed) ||
        msgs.some((m, idx) => {
          if (m.role !== 'user' || idx < baselineBarrier) return false;
          const isNew = !curBaselineIds.has(m.id) || (grew && idx >= curBaselineCount);
          return isNew && isMuseMessageDeliveryFailed(m.text, sentText);
        });

      if (health.composerLocked && !this.store.settings.autoApproveRequests && !sentHit) {
        return { replied: false, preview: '', deliveryFailed: true };
      }

      if (health.hasRetryButton || userDeliveryFailed) {
        trackedReplyText = '';
        replyStableSince = 0;
        if (autoRetryClicks < 2 && Date.now() - lastRetryClickAt >= 6000 && (liveW || activeClientId)) {
          const clickRes = await this.clickRetryOnWorker(liveW || undefined, activeClientId);
          if (clickRes.clicked) {
            autoRetryClicks++;
            lastRetryClickAt = Date.now();
            onProgress(`检测到发送失败「${clickRes.buttonText || '重试'}」按钮，已自动点击重试 (${autoRetryClicks}/2)…`);
            await sleep(2200);
            const afterRetrySnap = await this.snapshotOf(activeClientId);
            const afterRetryMsgs: Array<{ id: string; role: string; text: string }> =
              (afterRetrySnap && Array.isArray(afterRetrySnap.messages) ? afterRetrySnap.messages : []) || [];
            const hitAfterRetry = hasExpectedPrompt
              ? findMatchingNewUserBubble({
                  messages: afterRetryMsgs,
                  expectedText: sentText || '',
                  hasImages: sentHasImages,
                  baselineMsgIds: curBaselineIds,
                  baselineCount: curBaselineCount,
                })
              : null;
            if (hasExpectedPrompt && (!hitAfterRetry || hitAfterRetry.deliveryFailed) && liveW) {
              onProgress('点击「重试」后正在自动重新发送消息…');
              const reBase = await this.getHydratedBaselineSnapshot(activeClientId, afterRetryMsgs, isInterrupted);
              const resendOk = await this.sendPromptPayloadToWorker(
                liveW,
                sentText || '',
                preparedImages || [],
              ).catch(() => ({ ok: false }));
              if (resendOk?.ok) {
                curBaselineIds = new Set(reBase.msgs.map((m) => m.id));
                curBaselineCount = reBase.msgs.length;
                curBaselineLastAssistant =
                  [...reBase.msgs].reverse().find((m) => m.role === 'assistant')?.text || curBaselineLastAssistant;
                activeSentAt = Date.now();
              }
            } else {
              activeSentAt = Date.now();
            }
            continue;
          }
        }
        if (autoRetryClicks === 0 || Date.now() - lastRetryClickAt >= 5000) {
          return { replied: false, preview: '', deliveryFailed: true };
        }
      }

      const isWorking = Boolean(snap ? snap.working : liveW?.working);
      const isTyping = Boolean(snap ? snap.typingBubble : liveW?.typingBubble);
      const hasApproval = Boolean(
        health.composerLocked || (snap ? snap.approvalHint : liveW?.approvalHint) || '',
      );

      if (hasApproval && this.store.settings.autoApproveRequests) {
        await this.respondToApproval([key], 'allow').catch(() => {});
      }

      // 发出后 8.5s 仍看不到本人消息气泡且网页未处于工作中，说明压根没送出去（例如未水合输入框被清空或被审核锁拦截），尽早触发重发
      if (
        snap &&
        hasExpectedPrompt &&
        !sentHit &&
        !allBaselineScrolledOut &&
        Date.now() - activeSentAt >= 8500 &&
        !isWorking &&
        !isTyping &&
        (!hasApproval || !this.store.settings.autoApproveRequests)
      ) {
        return { replied: false, preview: '', deliveryFailed: true };
      }

      let newAssistantText = '';
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      const afterSentUserBubble =
        !hasExpectedPrompt ||
        (sentHit !== null && msgs.length - 1 > sentHit.index) ||
        allBaselineScrolledOut;
      if (lastMsg?.role === 'assistant' && afterSentUserBubble && !health.hasRetryButton) {
        const isNewAssistantId = Boolean(lastMsg.id) && !curBaselineIds.has(lastMsg.id);
        const isChangedAfterGrowth =
          msgs.length > curBaselineCount &&
          (lastMsg.text || '').trim() !== curBaselineLastAssistant.trim();
        if (isNewAssistantId || (!lastMsg.id && isChangedAfterGrowth) || isChangedAfterGrowth) {
          newAssistantText = (lastMsg.text || '').trim();
        }
      }

      const elapsedSec = Math.max(1, Math.round((Date.now() - activeSentAt) / 1000));
      if (newAssistantText) {
        if (isMuseAssistantErrorReply(newAssistantText)) {
          return { replied: false, preview: '', deliveryFailed: true };
        }
        if (newAssistantText !== trackedReplyText) {
          trackedReplyText = newAssistantText;
          replyStableSince = Date.now();
        }
        const stableMs = Date.now() - replyStableSince;
        if (!isWorking && !isTyping && !hasApproval && !health.hasRetryButton && !health.composerLocked) {
          const requiredStableMs = 2600;
          if (stableMs >= requiredStableMs && newAssistantText.length >= 1) {
            return {
              replied: true,
              preview: newAssistantText.replace(/\s+/g, ' ').trim().slice(0, 80),
            };
          }
          onProgress(
            `已收到回复，确认生成结束 (${Math.min(100, Math.round((stableMs / requiredStableMs) * 100))}%)…`,
          );
        } else {
          onProgress(
            hasApproval
              ? `等待网页工具权限确认 (${elapsedSec}/${waitSec}s)…`
              : `AI 正在输入回复中 (${elapsedSec}/${waitSec}s)…`,
          );
        }
      } else {
        onProgress(`等待 AI 回复 (${elapsedSec}/${waitSec}s)…`);
      }

      await sleep(1100);
    }

    return { replied: false, preview: '' };
  }

  private async runBatchSendQueue(
    initialQueue: Array<{ key: string; accountId?: number; email: string; employeeName?: string; wasOpen: boolean }>,
    allTargets: MuseWorkerCard[],
    text: string,
    preparedImages: PreparedMuseImage[],
    groupId: string | undefined,
    cfg: MuseBatchSendConfig,
  ): Promise<void> {
    type BatchQueueItem = {
      key: string;
      accountId?: number;
      email: string;
      employeeName?: string;
      wasOpen: boolean;
    };

    const runId = this.batchSendJob?.runId;
    const maxRetryRounds = Math.min(10, Math.max(0, Math.round(cfg.autoRetryRounds ?? 3)));
    const closeDelaySec = Math.min(60, Math.max(2, Math.round(cfg.closeDelaySec ?? 6)));
    const closeDelayMs = closeDelaySec * 1000;
    const replyCloseSettleMs = Math.min(6000, Math.max(1500, Math.round(closeDelayMs * 0.5)));
    // 流水线（仅显式开启时生效）：默认关闭，严格「好一个关一个、最多 concurrency 个窗口」
    const pipelineOn = cfg.pipelineSend === true;
    const maxOpenWindows = Math.min(100, Math.max(cfg.concurrency, Math.round(cfg.maxOpenWindows ?? cfg.concurrency)));
    const pipelineConfirmWaitMs = Math.min(900, Math.max(30, Math.round(cfg.confirmTimeoutSec ?? 300))) * 1000;
    let inFlightCount = 0;
    let bgSlotSeq = 0;
    const promptSummary =
      preparedImages.length > 0
        ? `${preparedImages.length > 1 ? `[🖼️ 图片×${preparedImages.length}]` : '[🖼️ 图片]'}${text ? ` ${text}` : ''}`
        : text;

    const outcomeByKey = new Map<string, MuseBatchSendLogEntry['status']>();
    const userSkippedKeys = new Set<string>();
    const keptOpenFailedKeySet = new Set<string>();
    const initialBaselineByKey = new Map<string, { baselineMsgIds: Set<string>; baselineCount: number }>();

    const isRetryableOutcomeStatus = (st?: MuseBatchSendLogEntry['status']) =>
      st === 'failed' || st === 'timeout_closed' || st === 'no_response';

    const syncJobCountersFromOutcomes = () => {
      if (!this.batchSendJob) return;
      let repliedCount = 0;
      let followupRepliedCount = 0;
      let startedCount = 0;
      let noResponseCount = 0;
      let timeoutClosedCount = 0;
      let failedCount = 0;
      let skippedCount = 0;
      const retryableKeys: string[] = [];

      for (const q of initialQueue) {
        const st = outcomeByKey.get(q.key);
        if (!st) continue;
        if (st === 'replied') repliedCount++;
        else if (st === 'followup_replied') followupRepliedCount++;
        else if (st === 'started') startedCount++;
        else if (st === 'no_response') {
          noResponseCount++;
          retryableKeys.push(q.key);
        } else if (st === 'timeout_closed') {
          timeoutClosedCount++;
          retryableKeys.push(q.key);
        } else if (st === 'failed') {
          failedCount++;
          retryableKeys.push(q.key);
        } else if (st === 'skipped') {
          skippedCount++;
          retryableKeys.push(q.key);
        }
      }

      this.batchSendJob.repliedCount = repliedCount;
      this.batchSendJob.followupRepliedCount = followupRepliedCount;
      this.batchSendJob.startedCount = startedCount;
      this.batchSendJob.noResponseCount = noResponseCount;
      this.batchSendJob.timeoutClosedCount = timeoutClosedCount;
      this.batchSendJob.failedCount = failedCount;
      this.batchSendJob.skippedCount = skippedCount;
      this.batchSendJob.retryableKeys = retryableKeys;
      this.batchSendJob.keptOpenFailedKeys = initialQueue
        .filter((q) => keptOpenFailedKeySet.has(q.key))
        .map((q) => q.key);
    };

    const finishAttemptOutcome = (
      item: BatchQueueItem,
      status: MuseBatchSendLogEntry['status'],
      detail: string,
      retryRound: number,
    ) => {
      outcomeByKey.set(item.key, status);
      const isOkStatus = status === 'replied' || status === 'followup_replied' || status === 'started';
      if (isOkStatus) {
        keptOpenFailedKeySet.delete(item.key);
        const prevSendStatus = this.sendStatusMap.get(item.key);
        this.sendStatusMap.set(item.key, {
          lastSendError: undefined,
          lastSentText: prevSendStatus?.lastSentText || promptSummary.slice(0, 120),
          lastSentAt: prevSendStatus?.lastSentAt || Date.now(),
        });
      } else if (status === 'skipped' && !this.batchSendAbort && this.batchSendSkipKeys.has(item.key)) {
        userSkippedKeys.add(item.key);
      }

      if (this.batchSendJob) {
        this.batchSendJob.roundDone = (this.batchSendJob.roundDone || 0) + 1;
        if (retryRound === 0) {
          this.batchSendJob.done++;
        }
      }
      syncJobCountersFromOutcomes();

      const logPrefix = retryRound > 0 ? `[第${retryRound}/${maxRetryRounds}轮重试] ` : '';
      this.pushBatchSendLog({
        key: item.key,
        email: item.email,
        employeeName: item.employeeName,
        status,
        detail: `${logPrefix}${detail}`,
      });
    };

    const closeOrKeepFailedWindow = async (
      item: BatchQueueItem,
      retryRound: number,
      closingStageText: string,
      windowLikelyOpen: boolean,
      updateStageFn: (phase: MuseBatchSendSlotStatus['phase'], stageText: string) => void,
    ): Promise<{ keptOpen: boolean; closed: boolean }> => {
      const isFinalRetryAttempt = maxRetryRounds > 0 && retryRound >= maxRetryRounds;
      if (isFinalRetryAttempt && cfg.keepFailedOpenAfterFinalRetry === true) {
        if (windowLikelyOpen) {
          keptOpenFailedKeySet.add(item.key);
          syncJobCountersFromOutcomes();
        }
        return { keptOpen: windowLikelyOpen, closed: false };
      }
      const shouldClose = cfg.noWaitReply
        ? !item.wasOpen || !cfg.keepAlreadyOpenWindows
        : cfg.closeOnFinalTimeout && (!item.wasOpen || !cfg.keepAlreadyOpenWindows);
      if (shouldClose && windowLikelyOpen) {
        updateStageFn('closing', closingStageText);
        await this.closeSingleBatchChunk([item.key], false).catch(() => {});
        await sleep(450);
        return { keptOpen: false, closed: true };
      }
      return { keptOpen: false, closed: false };
    };

    let completedRetryRounds = 0;

    for (let retryRound = 0; retryRound <= maxRetryRounds; retryRound++) {
      if (this.batchSendAbort) break;

      let roundItems: BatchQueueItem[];
      if (retryRound === 0) {
        roundItems = initialQueue.map((q) => ({ ...q }));
      } else {
        roundItems = initialQueue
          .filter(
            (q) =>
              !userSkippedKeys.has(q.key) &&
              !this.getArchivedRecordFor({ key: q.key, accountId: q.accountId, email: q.email }) &&
              isRetryableOutcomeStatus(outcomeByKey.get(q.key)),
          )
          .map((q) => ({ ...q }));
        if (roundItems.length === 0) {
          break;
        }
        if (this.batchSendJob) {
          this.batchSendJob.retryRound = retryRound;
          this.batchSendJob.maxRetryRounds = maxRetryRounds;
          this.batchSendJob.roundTotal = roundItems.length;
          this.batchSendJob.roundDone = 0;
          this.batchSendJob.slots = [];
          this.scheduleEmit();
        }
        await sleep(1500);
        if (this.batchSendAbort) break;

        for (const q of roundItems) {
          this.autoRecoveredSignatures.delete(this.buildAutoRecoverSignature(q.key, text));
        }
        taskRecords.requeueForRetry(
          runId,
          roundItems.map((q) => q.key),
          retryRound,
          maxRetryRounds,
        );
        completedRetryRounds = retryRound;
      }

      if (roundItems.length === 0) break;

      const roundQueue = [...roundItems];
      const slotCount = Math.min(cfg.concurrency, roundQueue.length);
      const backgroundTasks: Promise<void>[] = [];

      const runSlotWorker = async (slotIndex: number) => {
        if (slotIndex > 1) {
          await sleep((slotIndex - 1) * 750);
        }

        while (!this.batchSendAbort) {
          // 流水线：开着的窗口（含后台等确认的）达到上限时，先等前面的确认关掉一些
          while (pipelineOn && inFlightCount >= maxOpenWindows && !this.batchSendAbort) {
            await sleep(500);
          }
          if (this.batchSendAbort) break;
          const item = roundQueue.shift();
          if (!item) break;
          taskRecords.refreshQueuePositions(runId, roundQueue.map((q) => q.key));

          this.batchSendSkipKeys.delete(item.key);
          const slotStartedAt = Date.now();
          const isInterrupted = () => this.batchSendAbort || this.batchSendSkipKeys.has(item.key);
          const roundPrefix = retryRound > 0 ? `[重试${retryRound}/${maxRetryRounds}] ` : '';

          let curSlotIndex = slotIndex;
          let slotReleased = false;
          let releaseSlotResolve: () => void = () => {};
          const slotFreed = new Promise<void>((resolve) => {
            releaseSlotResolve = resolve;
          });
          const releaseSlot = () => {
            if (slotReleased) return;
            slotReleased = true;
            releaseSlotResolve();
          };

          const updateStage = (
            phase: MuseBatchSendSlotStatus['phase'],
            stageText: string,
          ) => {
            const fullStage = roundPrefix ? `${roundPrefix}${stageText}` : stageText;
            this.setBatchSendWorkerStage(item.key, fullStage);
            taskRecords.setStage(runId, item.key, fullStage);
            this.upsertBatchSendSlot(
              {
                slotIndex: curSlotIndex,
                key: item.key,
                email: item.email,
                employeeName: item.employeeName,
                wasOpen: item.wasOpen,
                phase,
                stageText: fullStage,
                startedAt: slotStartedAt,
              },
              curSlotIndex,
            );
          };

          // 消息发出后：把该窗口挪到后台显示位，让出前台槽位给下一个账号
          const onItemSent = () => {
            if (!pipelineOn || slotReleased) return;
            this.upsertBatchSendSlot(null, curSlotIndex);
            bgSlotSeq++;
            curSlotIndex = 1000 + bgSlotSeq;
            releaseSlot();
          };

          inFlightCount++;
          const itemTask = (async () => {
          for (const _onceItem of [item]) {
          void _onceItem;
          try {
            // 阶段 1：确保窗口打开并就绪
            const liveBeforeOpen = await this.findLiveWorkerForAssign(
              item.key,
              item.accountId,
              item.email,
            ).catch(() => null);
            const alreadyOpenAtAttemptStart = Boolean(liveBeforeOpen?.browserOpen);
            updateStage(
              'opening',
              alreadyOpenAtAttemptStart ? '检查已打开窗口…' : '正在后台打开浏览器并等待就绪…',
            );

            let readyW: MuseWorkerCard | null | undefined = liveBeforeOpen;
            if (!readyW?.online || !readyW?.hasComposer || !readyW?.clientId) {
              const openRes = await this.openWorkerForAutoAssign(item.key, cfg.backgroundOpen);
              if (!openRes.opened) {
                // 即使启动超时未返回进程号，也尝试清理可能已经拉起的残留窗口，防止窗口越积越多
                if (!alreadyOpenAtAttemptStart) {
                  await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                }
                const closeRes = await closeOrKeepFailedWindow(
                  item,
                  retryRound,
                  '打开窗口失败，自动关闭残留窗口…',
                  alreadyOpenAtAttemptStart,
                  updateStage,
                );
                const errReason = openRes.error || '打开窗口失败';
                const finalDetail = closeRes.keptOpen
                  ? `${errReason}（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）`
                  : errReason;
                taskRecords.update(runId, item.key, { status: 'failed', reason: finalDetail });
                finishAttemptOutcome(item, 'failed', finalDetail, retryRound);
                continue;
              }
              readyW = await this.waitWorkerComposerReady(
                item.key,
                item.accountId,
                item.email,
                cfg.readyTimeoutSec,
                isInterrupted,
              );
            }

            if (!readyW || !readyW.clientId) {
              const wasSkipped = isInterrupted();
              if (wasSkipped) {
                finishAttemptOutcome(item, 'skipped', '已跳过等待就绪', retryRound);
              } else {
                const closeRes = await closeOrKeepFailedWindow(
                  item,
                  retryRound,
                  '未就绪超时，自动关闭窗口…',
                  true,
                  updateStage,
                );
                const timeoutReason = `等待网页输入框就绪超时 (${cfg.readyTimeoutSec}s)${
                  closeRes.keptOpen ? `（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）` : ''
                }`;
                taskRecords.update(runId, item.key, { status: 'failed', reason: timeoutReason });
                finishAttemptOutcome(item, 'failed', timeoutReason, retryRound);
              }
              continue;
            }

            // 水合消息并记录首次基线；重试轮先核验上一轮是否其实已成功上屏/回复，未成功且窗口本来就开着则先自动刷新
            const { snap: preRetrySnap, msgs: preRetryMsgs } = await this.getHydratedBaselineSnapshot(
              readyW.clientId,
              readyW.messages,
              isInterrupted,
            );
            if (isInterrupted()) {
              finishAttemptOutcome(item, 'skipped', '页面水合期间已手动跳过/停止', retryRound);
              continue;
            }

            const existingInitBaseline = initialBaselineByKey.get(item.key);
            if (!existingInitBaseline) {
              initialBaselineByKey.set(item.key, {
                baselineMsgIds: new Set(preRetryMsgs.map((m) => m.id)),
                baselineCount: preRetryMsgs.length,
              });
            } else if (retryRound >= 1) {
              const priorHit = findMatchingNewUserBubble({
                messages: preRetryMsgs,
                expectedText: text,
                hasImages: preparedImages.length > 0,
                baselineMsgIds: existingInitBaseline.baselineMsgIds,
                baselineCount: existingInitBaseline.baselineCount,
              });
              const snapWorking = Boolean(
                preRetrySnap ? preRetrySnap.working || preRetrySnap.typingBubble : readyW.working || readyW.typingBubble,
              );
              const snapApproval = Boolean((preRetrySnap ? preRetrySnap.approvalHint : readyW.approvalHint) || '');

              if (
                cfg.noWaitReply &&
                priorHit &&
                !priorHit.deliveryFailed &&
                (priorHit.hasAssistantAfter || snapWorking)
              ) {
                finishAttemptOutcome(item, 'started', '重试前核验确认前序消息已开始执行', retryRound);
                if (!item.wasOpen || !cfg.keepAlreadyOpenWindows) {
                  updateStage('closing', '已确认开始执行，自动关闭窗口…');
                  await sleep(800);
                  await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                  await sleep(400);
                }
                continue;
              }

              if (
                !cfg.noWaitReply &&
                priorHit &&
                !priorHit.deliveryFailed &&
                priorHit.hasAssistantAfter &&
                !snapWorking &&
                !snapApproval
              ) {
                const priorReply =
                  [...preRetryMsgs]
                    .slice(priorHit.index + 1)
                    .reverse()
                    .find((m) => m.role === 'assistant')
                    ?.text?.trim() || '';
                if (priorReply) {
                  finishAttemptOutcome(
                    item,
                    'followup_replied',
                    `重试前核验已回复：${priorReply.replace(/\s+/g, ' ').slice(0, 80)}`,
                    retryRound,
                  );
                  if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
                    updateStage('closing', '核验已回复，自动关闭窗口…');
                    await sleep(800);
                    await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                    await sleep(500);
                  }
                  continue;
                }
              }

              if (alreadyOpenAtAttemptStart && !snapWorking) {
                updateStage('reloading', '窗口仍开着且未完成，正在自动刷新页面重发…');
                const refreshedW = await this.reloadSingleWorkerAndWaitReady({
                  w: readyW,
                  key: item.key,
                  accountId: item.accountId,
                  email: item.email,
                  previousClientId: readyW.clientId,
                  readyTimeoutSec: cfg.readyTimeoutSec,
                  isInterrupted,
                });
                if (!refreshedW?.clientId) {
                  const wasSkipped = isInterrupted();
                  if (wasSkipped) {
                    finishAttemptOutcome(item, 'skipped', '刷新重发等待期间已跳过/停止', retryRound);
                  } else {
                    const closeRes = await closeOrKeepFailedWindow(
                      item,
                      retryRound,
                      '重试刷新后未就绪，自动关闭窗口…',
                      true,
                      updateStage,
                    );
                    const errDetail = `重试刷新后页面未就绪${
                      closeRes.keptOpen ? `（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）` : ''
                    }`;
                    taskRecords.update(runId, item.key, { status: 'failed', reason: errDetail });
                    finishAttemptOutcome(item, 'failed', errDetail, retryRound);
                  }
                  continue;
                }
                readyW = refreshedW;
              }
            }

            // 阶段 2：直接发送主消息（Muse 正忙也先直接发，发不进去则等空闲后自动补发），并做三步确认
            updateStage('sending', '正在发送消息…');
            const sendResult = await this.sendAndConfirm({
              w: readyW,
              key: item.key,
              accountId: item.accountId,
              email: item.email,
              text,
              preparedImages,
              runId,
              busyWaitSec: cfg.noWaitReply ? 90 : 120,
              confirmWaitMs: pipelineOn && cfg.noWaitReply ? pipelineConfirmWaitMs : undefined,
              isInterrupted,
              onStage: (st) => updateStage('sending', st),
              onSent: onItemSent,
            });
            if (sendResult.status === 'failed') {
              const closeRes = await closeOrKeepFailedWindow(
                item,
                retryRound,
                '发送失败，自动关闭窗口…',
                true,
                updateStage,
              );
              const reasonMsg = `${sendResult.reason || '未知错误'}${
                closeRes.keptOpen ? `（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）` : ''
              }`;
              this.sendStatusMap.set(item.key, {
                lastSendError: reasonMsg,
                lastSentAt: Date.now(),
              });
              finishAttemptOutcome(item, 'failed', `发送失败：${reasonMsg}`, retryRound);
              continue;
            }

            const sentAt = sendResult.sentAt || Date.now();
            this.sendStatusMap.set(item.key, {
              lastSentText: promptSummary.slice(0, 120),
              lastSentAt: sentAt,
            });

            // 发完就走：已确认 Muse 开始执行后，驻留 closeDelaySec 秒持续由插件复核真送达、无「重试」失败按钮后再关窗换下一个
            if (cfg.noWaitReply) {
              let resolvedStatus: 'started' | 'sent_no_response' | 'failed' = sendResult.status;
              let resolvedReason = sendResult.reason;
              let verifyClientId = sendResult.clientId || readyW.clientId || '';
              let curVerifyBaselineIds = sendResult.baselineMsgIds;
              let curVerifyBaselineCount = sendResult.baselineCount;
              let alreadyWaitedCloseSettle = false;

              if (resolvedStatus === 'started' && !isInterrupted()) {
                const dwellStartedAt = Date.now();
                let dwellDeadline = dwellStartedAt + closeDelayMs;
                const maxPendingDeadline = dwellStartedAt + Math.max(closeDelayMs, 15_000);
                let sawVerifiedBubble = false;
                let retryBtnFixCount = 0;
                let reloadFixAttempted = false;

                while (Date.now() < dwellDeadline && !isInterrupted()) {
                  const elapsedSec = Math.min(
                    closeDelaySec,
                    Math.max(1, Math.round((Date.now() - dwellStartedAt) / 1000)),
                  );
                  updateStage(
                    'closing',
                    `已发送，驻留复核是否真送达/有无失败重试 (${elapsedSec}/${closeDelaySec}s)…`,
                  );
                  await sleep(Math.min(1200, Math.max(350, dwellDeadline - Date.now())));
                  if (isInterrupted()) break;

                  let liveVerifyW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
                  let activeVerifyClientId = liveVerifyW?.clientId || verifyClientId;
                  if (!activeVerifyClientId || !this.server.clients.has(activeVerifyClientId)) {
                    await this.maybeScanBridgeDuringAssign(900);
                    liveVerifyW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
                    activeVerifyClientId = liveVerifyW?.clientId || verifyClientId;
                  }

                  const verifyHealth = await this.probeWorkerSendHealth(
                    liveVerifyW || readyW,
                    activeVerifyClientId,
                  );
                  const verifySnap = verifyHealth.snap;

                  if (!verifySnap) {
                    continue;
                  }

                  const verifyMsgs: Array<{ id: string; role: string; text: string; pending?: boolean; deliveryFailed?: boolean }> = Array.isArray(
                    verifySnap.messages,
                  )
                    ? verifySnap.messages
                    : [];
                  const verifyHit = findMatchingNewUserBubble({
                    messages: verifyMsgs,
                    expectedText: text,
                    hasImages: preparedImages.length > 0,
                    baselineMsgIds: curVerifyBaselineIds,
                    baselineCount: curVerifyBaselineCount,
                  });
                  const verifyAllScrolledOut =
                    verifyMsgs.length >= 45 &&
                    curVerifyBaselineIds.size > 0 &&
                    !verifyMsgs.some((m) => curVerifyBaselineIds.has(m.id));
                  const verifyUserDeliveryFailed =
                    Boolean(verifyHit?.deliveryFailed) ||
                    verifyMsgs.some((m, idx) => {
                      if (m.role !== 'user') return false;
                      const isNew =
                        !curVerifyBaselineIds.has(m.id) ||
                        (verifyMsgs.length > curVerifyBaselineCount && idx >= curVerifyBaselineCount);
                      return isNew && (Boolean(m.deliveryFailed) || isMuseMessageDeliveryFailed(m.text, text));
                    });
                  const verifyPending = Boolean(verifyHit?.pending);
                  const verifyHasRetry = Boolean(verifyHealth.hasRetryButton);
                  const verifyLocked =
                    Boolean(verifyHealth.composerLocked) && !this.store.settings.autoApproveRequests;
                  const verifyVanished =
                    !verifyHit &&
                    !verifyAllScrolledOut &&
                    !verifySnap.working &&
                    !verifySnap.typingBubble;

                  if (verifyLocked && !verifyHit) {
                    resolvedStatus = 'failed';
                    resolvedReason = `当前窗口处于「${verifyHealth.approvalHint || '一项任务需要审核'}」锁定状态，消息未发出`;
                    break;
                  }

                  if (verifyHealth.composerLocked && this.store.settings.autoApproveRequests) {
                    await this.respondToApproval([item.key], 'allow').catch(() => {});
                  }

                  if (!verifyHasRetry && !verifyUserDeliveryFailed && !verifyVanished) {
                    if ((verifyHit && !verifyPending) || verifyAllScrolledOut) {
                      sawVerifiedBubble = true;
                    } else if (verifyPending && Date.now() < maxPendingDeadline) {
                      dwellDeadline = Math.min(maxPendingDeadline, Math.max(dwellDeadline, Date.now() + 1500));
                    }
                    alreadyWaitedCloseSettle = true;
                    continue;
                  }

                  // 发现发送失败：页面出现「重试」按钮、未确认送达、或本人消息消失
                  if (verifyHasRetry && retryBtnFixCount < 2) {
                    retryBtnFixCount++;
                    const targetW = liveVerifyW || readyW;
                    updateStage(
                      'sending',
                      `复核检测到页面「${verifyHealth.retryHint || '重试'}」按钮，正在自动点重试并补发 (${retryBtnFixCount}/2)…`,
                    );
                    const clicked = await this.clickRetryOnWorker(targetW, activeVerifyClientId);
                    if (clicked.clicked) {
                      await sleep(2200);
                      const afterRetrySnap = await this.snapshotOf(activeVerifyClientId);
                      const afterRetryMsgs: Array<{ id: string; role: string; text: string }> =
                        (afterRetrySnap && Array.isArray(afterRetrySnap.messages)
                          ? afterRetrySnap.messages
                          : []) || [];
                      const afterRetryHit = findMatchingNewUserBubble({
                        messages: afterRetryMsgs,
                        expectedText: text,
                        hasImages: preparedImages.length > 0,
                        baselineMsgIds: curVerifyBaselineIds,
                        baselineCount: curVerifyBaselineCount,
                      });
                      let retryReconfirmed = false;
                      if (!afterRetryHit || afterRetryHit.deliveryFailed) {
                        updateStage('sending', '已点「重试」，正在重新发送本条消息…');
                        const reBase = await this.getHydratedBaselineSnapshot(
                          activeVerifyClientId,
                          afterRetryMsgs,
                          isInterrupted,
                        );
                        const resendAfterRetry = await this.sendPromptPayloadToWorker(
                          targetW,
                          text,
                          preparedImages,
                        ).catch(() => ({ ok: false }));
                        if (resendAfterRetry?.ok) {
                          curVerifyBaselineIds = new Set(reBase.msgs.map((m) => m.id));
                          curVerifyBaselineCount = reBase.msgs.length;
                          const reConf = await this.confirmMuseSendStarted({
                            key: item.key,
                            accountId: item.accountId,
                            email: item.email,
                            clientId: activeVerifyClientId,
                            text,
                            hasImages: preparedImages.length > 0,
                            wasWorkingBeforeSend: Boolean(
                              reBase.snap && (reBase.snap.working || reBase.snap.typingBubble),
                            ),
                            baselineMsgIds: curVerifyBaselineIds,
                            baselineCount: curVerifyBaselineCount,
                            waitMs: 16_000,
                            isInterrupted,
                          });
                          retryReconfirmed = reConf.started;
                        }
                      } else {
                        const reConf = await this.confirmMuseSendStarted({
                          key: item.key,
                          accountId: item.accountId,
                          email: item.email,
                          clientId: activeVerifyClientId,
                          text,
                          hasImages: preparedImages.length > 0,
                          wasWorkingBeforeSend: false,
                          baselineMsgIds: curVerifyBaselineIds,
                          baselineCount: curVerifyBaselineCount,
                          waitMs: 16_000,
                          isInterrupted,
                        });
                        retryReconfirmed = reConf.started;
                      }
                      if (retryReconfirmed) {
                        sawVerifiedBubble = true;
                        dwellDeadline = Date.now() + Math.max(3000, Math.round(closeDelayMs * 0.6));
                        alreadyWaitedCloseSettle = false;
                        continue;
                      }
                    }
                  }

                  if (!reloadFixAttempted && !isInterrupted()) {
                    reloadFixAttempted = true;
                    updateStage(
                      'sending',
                      verifyHasRetry
                        ? '点击「重试」后仍异常，正在刷新页面并重发…'
                        : verifyUserDeliveryFailed
                          ? '关窗前复核检测到「未确认送达」，正在刷新重发…'
                          : '关窗前复核未看到本人消息，正在刷新重发…',
                    );
                    const recovered = await this.reloadAndResendOnce({
                      w: liveVerifyW || readyW,
                      key: item.key,
                      accountId: item.accountId,
                      email: item.email,
                      text,
                      preparedImages,
                      runId,
                      previousClientId: activeVerifyClientId,
                      preSendBaselineIds: curVerifyBaselineIds,
                      preSendBaselineCount: curVerifyBaselineCount,
                      readyTimeoutSec: cfg.readyTimeoutSec,
                      confirmWaitMs: 16_000,
                      triggerLabel: verifyHasRetry
                        ? '检测到页面「重试」失败状态'
                        : verifyUserDeliveryFailed
                          ? '检测到「未确认送达」'
                          : '关闭前核验未在对话中看到消息',
                      isInterrupted,
                      onStage: (st) => updateStage('sending', st),
                    });
                    if (recovered && recovered.status === 'started') {
                      resolvedStatus = 'started';
                      resolvedReason = recovered.reason;
                      verifyClientId = recovered.clientId || activeVerifyClientId;
                      curVerifyBaselineIds = recovered.baselineMsgIds;
                      curVerifyBaselineCount = recovered.baselineCount;
                      sawVerifiedBubble = true;
                      dwellDeadline = Date.now() + Math.max(3000, Math.round(closeDelayMs * 0.6));
                      alreadyWaitedCloseSettle = false;
                      continue;
                    }
                    resolvedStatus = recovered ? recovered.status : 'failed';
                    resolvedReason =
                      recovered?.reason || (isInterrupted() ? '已手动跳过/停止' : '刷新重发未启动');
                    break;
                  }

                  resolvedStatus = 'failed';
                  resolvedReason = verifyHasRetry
                    ? '页面持续出现「重试」按钮，发送失败'
                    : verifyUserDeliveryFailed
                      ? '关窗前复核仍为「未确认送达」'
                      : '关窗前复核对话中未保留本人消息';
                  break;
                }

                if (resolvedStatus === 'started' && !isInterrupted()) {
                  await this.maybeScanBridgeDuringAssign(600);
                  const finalLiveW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
                  const finalHealth = await this.probeWorkerSendHealth(
                    finalLiveW || readyW,
                    finalLiveW?.clientId || verifyClientId,
                    true,
                  );
                  const finalMsgs: Array<{ id: string; role: string; text: string; pending?: boolean; deliveryFailed?: boolean }> = Array.isArray(
                    finalHealth.snap?.messages,
                  )
                    ? finalHealth.snap.messages
                    : [];
                  const finalAllScrolledOut =
                    finalMsgs.length >= 45 &&
                    curVerifyBaselineIds.size > 0 &&
                    !finalMsgs.some((m) => curVerifyBaselineIds.has(m.id));
                  const finalHit = findMatchingNewUserBubble({
                    messages: finalMsgs,
                    expectedText: text,
                    hasImages: preparedImages.length > 0,
                    baselineMsgIds: curVerifyBaselineIds,
                    baselineCount: curVerifyBaselineCount,
                  });
                  if ((!finalHit && !finalAllScrolledOut) || finalHit?.pending || finalHit?.deliveryFailed || finalHealth.hasRetryButton) {
                    resolvedStatus = 'failed';
                    resolvedReason = finalHealth.hasRetryButton || finalHit?.deliveryFailed
                      ? '关窗前检测到「未确认送达 / 重试」发送失败状态'
                      : finalHit?.pending
                        ? '关窗前消息仍处于「正在发送」未获后台确认状态'
                        : '关窗前插件未能确认消息成功上屏';
                  }
                }
              }

              if (isInterrupted()) {
                finishAttemptOutcome(item, 'skipped', '发送核验期间已手动跳过/停止', retryRound);
                continue;
              }

              if (resolvedStatus === 'failed') {
                const closeRes = await closeOrKeepFailedWindow(
                  item,
                  retryRound,
                  '发送核验失败，自动关闭窗口…',
                  true,
                  updateStage,
                );
                const errMsg = `${resolvedReason || '发送未送达，刷新重发失败'}${
                  closeRes.keptOpen ? `（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）` : ''
                }`;
                this.sendStatusMap.set(item.key, {
                  lastSendError: errMsg,
                  lastSentAt: Date.now(),
                });
                taskRecords.update(runId, item.key, {
                  status: 'failed',
                  reason: errMsg,
                });
                finishAttemptOutcome(item, 'failed', `发送失败：${errMsg}`, retryRound);
                continue;
              }

              const startedOk = resolvedStatus === 'started';
              if (startedOk) {
                finishAttemptOutcome(item, 'started', '已确认真送达且 Muse 开始执行（发完就走）', retryRound);
                if (!item.wasOpen || !cfg.keepAlreadyOpenWindows) {
                  updateStage('closing', '已复核送达无误，自动关闭窗口…');
                  if (!alreadyWaitedCloseSettle) {
                    await sleep(Math.min(2500, closeDelayMs));
                  }
                  await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                  await sleep(400);
                }
              } else {
                const closeRes = await closeOrKeepFailedWindow(
                  item,
                  retryRound,
                  '已发出未响应，自动关闭窗口…',
                  true,
                  updateStage,
                );
                const noRespMsg = `${resolvedReason || '消息已出现，但 Muse 没开始执行'}${
                  closeRes.keptOpen ? `（已满 ${maxRetryRounds} 轮重试仍未响应，已保留窗口未关闭）` : ''
                }`;
                finishAttemptOutcome(item, 'no_response', noRespMsg, retryRound);
              }
              continue;
            }

            const baselineMsgIds = sendResult.baselineMsgIds;
            const baseMsgs = { length: sendResult.baselineCount };
            const baselineLastAssistant = sendResult.baselineLastAssistant;
            const activeClientId = sendResult.clientId || readyW.clientId || '';

            // 阶段 3：首次等待回复（默认 60 秒）
            updateStage('waiting_reply', `已发送，等待回复 (0/${cfg.firstReplyWaitSec}s)…`);
            const firstWait = await this.waitWorkerReplyOnce({
              key: item.key,
              accountId: item.accountId,
              email: item.email,
              initialClientId: activeClientId,
              sentAt,
              waitSec: cfg.firstReplyWaitSec,
              baselineMsgIds,
              baselineCount: baseMsgs.length,
              baselineLastAssistant,
              sentText: text,
              sentHasImages: preparedImages.length > 0,
              preparedImages,
              isInterrupted,
              onProgress: (msg) => updateStage('waiting_reply', msg),
            });

            if (firstWait.replied) {
              finishAttemptOutcome(
                item,
                'replied',
                `已收到回复：${firstWait.preview || '（已回复）'}`,
                retryRound,
              );
              if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
                updateStage('closing', '已收到回复，延迟复核后自动关闭窗口…');
                await sleep(replyCloseSettleMs);
                await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                await sleep(500);
              }
              continue;
            }

            if (isInterrupted()) {
              finishAttemptOutcome(item, 'skipped', '已发送后手动跳过/停止', retryRound);
              continue;
            }

            // 阶段 4：检测到消息未送达/未上屏，或卡住未回复 -> 刷新网页并核验/重新发送原消息或追问，再等 2 分钟（默认 120s），仍不回则按轮次关窗或保留
            const initialDeliveryFailed = Boolean(firstWait.deliveryFailed);
            updateStage(
              'reloading',
              initialDeliveryFailed
                ? '检测到消息「未确认送达」或未出现在对话中，正在刷新页面并核验/重发原消息…'
                : `超过 ${cfg.firstReplyWaitSec}s 未回复，正在刷新页面并核验/准备追问…`,
            );
            const latestBeforeReload = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email);
            const chromes = await this.listRunningChromes(true);
            if (latestBeforeReload) {
              await this.reloadSingleBatchChunk(
                [item.key],
                new Map([[item.key, latestBeforeReload]]),
                chromes,
                false,
              ).catch(() => {});
            }
            await sleep(2000);

            const reloadedW = await this.waitWorkerComposerReady(
              item.key,
              item.accountId,
              item.email,
              cfg.readyTimeoutSec,
              isInterrupted,
              latestBeforeReload?.clientId || activeClientId,
            );

            if (!reloadedW?.clientId) {
              const wasSkipped = isInterrupted();
              if (wasSkipped) {
                finishAttemptOutcome(item, 'skipped', '刷新后已跳过', retryRound);
              } else {
                const closeRes = await closeOrKeepFailedWindow(
                  item,
                  retryRound,
                  '刷新后未就绪，自动关闭窗口…',
                  true,
                  updateStage,
                );
                const errReason = closeRes.keptOpen
                  ? `刷新后页面未就绪（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）`
                  : `刷新后页面未就绪${closeRes.closed ? '，已自动关闭窗口' : ''}`;
                this.sendStatusMap.set(item.key, {
                  lastSendError: errReason,
                  lastSentAt: Date.now(),
                });
                taskRecords.update(runId, item.key, {
                  status: 'failed',
                  reason: errReason,
                });
                finishAttemptOutcome(item, 'timeout_closed', errReason, retryRound);
              }
              continue;
            }

            const { snap: snapAfterReload, msgs: postReloadMsgs } = await this.getHydratedBaselineSnapshot(
              reloadedW.clientId,
              reloadedW.messages,
              isInterrupted,
            );
            if (isInterrupted()) {
              finishAttemptOutcome(item, 'skipped', '刷新等待历史加载期间已手动跳过/停止', retryRound);
              continue;
            }

            const persistedOriginalHit = findMatchingNewUserBubble({
              messages: postReloadMsgs,
              expectedText: text,
              hasImages: preparedImages.length > 0,
              baselineMsgIds,
              baselineCount: baseMsgs.length,
            });
            const reloadedWorking = Boolean(snapAfterReload ? snapAfterReload.working : reloadedW.working);
            const reloadedTyping = Boolean(
              snapAfterReload ? snapAfterReload.typingBubble : reloadedW.typingBubble,
            );
            const reloadedApproval = Boolean(
              (snapAfterReload ? snapAfterReload.approvalHint : reloadedW.approvalHint) || '',
            );

            if (
              persistedOriginalHit &&
              !persistedOriginalHit.deliveryFailed &&
              persistedOriginalHit.hasAssistantAfter &&
              !reloadedWorking &&
              !reloadedTyping &&
              !reloadedApproval
            ) {
              const postLastAssistant =
                [...postReloadMsgs]
                  .slice(persistedOriginalHit.index + 1)
                  .reverse()
                  .find((m) => m.role === 'assistant')
                  ?.text?.trim() || '';
              if (postLastAssistant) {
                finishAttemptOutcome(
                  item,
                  'followup_replied',
                  `刷新核验确认原消息已回复：${postLastAssistant.replace(/\s+/g, ' ').slice(0, 80)}`,
                  retryRound,
                );
                if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
                  updateStage('closing', '刷新核验已回复，延迟复核后自动关闭窗口…');
                  await sleep(replyCloseSettleMs);
                  await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                  await sleep(500);
                }
                continue;
              }
            }

            const isDeliveryRetry = Boolean(
              firstWait.deliveryFailed || !persistedOriginalHit || persistedOriginalHit.deliveryFailed,
            );
            updateStage(
              'waiting_followup',
              isDeliveryRetry ? '页面已刷新（未见原消息成功落库），正在重新发送原消息…' : '页面已刷新，正在发送追问确认消息…',
            );
            const postReloadBaselineIds = new Set(postReloadMsgs.map((m) => m.id));
            const postReloadLastAssistant =
              [...postReloadMsgs].reverse().find((m) => m.role === 'assistant')?.text || '';
            const wasWorkingBeforeFollow = reloadedWorking;

            const followText = isDeliveryRetry ? text : cfg.followUpPrompt;
            const followImages = isDeliveryRetry ? preparedImages : [];
            const followRes = await this.sendPromptPayloadToWorker(reloadedW, followText, followImages);
            if (!followRes?.ok) {
              const baseReason = `${isDeliveryRetry ? '刷新后重发原消息失败' : '刷新后追问发送失败'}（${followRes?.error || '未知错误'}）`;
              const closeRes = await closeOrKeepFailedWindow(
                item,
                retryRound,
                `${baseReason}，自动关闭窗口…`,
                true,
                updateStage,
              );
              const failReason = closeRes.keptOpen
                ? `${baseReason}（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）`
                : `${baseReason}${closeRes.closed ? '，已自动关闭' : ''}`;
              this.sendStatusMap.set(item.key, {
                lastSendError: failReason,
                lastSentAt: Date.now(),
              });
              taskRecords.update(runId, item.key, {
                status: 'failed',
                reason: failReason,
              });
              finishAttemptOutcome(item, 'timeout_closed', failReason, retryRound);
              continue;
            }

            const followSentAt = Date.now();
            this.optimisticWorkingUntilByKey.set(item.key, followSentAt + 3500);

            const followConf = await this.confirmMuseSendStarted({
              key: item.key,
              accountId: item.accountId,
              email: item.email,
              clientId: reloadedW.clientId,
              text: followText,
              hasImages: followImages.length > 0,
              wasWorkingBeforeSend: wasWorkingBeforeFollow,
              baselineMsgIds: postReloadBaselineIds,
              baselineCount: postReloadMsgs.length,
              waitMs: 14_000,
              isInterrupted,
            });
            if (isInterrupted()) {
              finishAttemptOutcome(
                item,
                'skipped',
                `${isDeliveryRetry ? '刷新重发' : '刷新追问'}确认期间已手动跳过/停止`,
                retryRound,
              );
              continue;
            }
            if (!followConf.appeared || followConf.deliveryFailed) {
              const baseFailReason = followConf.deliveryFailed
                ? isDeliveryRetry
                  ? '刷新后重发原消息仍「未确认送达」'
                  : '刷新后追问「未确认送达」'
                : isDeliveryRetry
                  ? '刷新后重发原消息仍未出现在对话中'
                  : '刷新后追问未出现在对话中';
              const closeRes = await closeOrKeepFailedWindow(
                item,
                retryRound,
                `${baseFailReason}，自动关闭窗口…`,
                true,
                updateStage,
              );
              const failReason = closeRes.keptOpen
                ? `${baseFailReason}（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）`
                : `${baseFailReason}${closeRes.closed ? '，已自动关闭' : ''}`;
              this.sendStatusMap.set(item.key, {
                lastSendError: failReason,
                lastSentAt: Date.now(),
              });
              taskRecords.update(runId, item.key, {
                status: 'failed',
                reason: failReason,
              });
              finishAttemptOutcome(item, 'timeout_closed', failReason, retryRound);
              continue;
            }

            const followWait = await this.waitWorkerReplyOnce({
              key: item.key,
              accountId: item.accountId,
              email: item.email,
              initialClientId: reloadedW.clientId,
              sentAt: followSentAt,
              waitSec: cfg.followupWaitSec,
              baselineMsgIds: postReloadBaselineIds,
              baselineCount: postReloadMsgs.length,
              baselineLastAssistant: postReloadLastAssistant,
              sentText: followText,
              sentHasImages: followImages.length > 0,
              preparedImages: followImages,
              isInterrupted,
              onProgress: (msg) =>
                updateStage('waiting_followup', `${isDeliveryRetry ? '[刷新重发]' : '[刷新追问]'} ${msg}`),
            });

            if (followWait.replied) {
              finishAttemptOutcome(
                item,
                'followup_replied',
                `${isDeliveryRetry ? '刷新重发后已回复' : '刷新追问后已回复'}：${followWait.preview || '（已回复）'}`,
                retryRound,
              );
              if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
                updateStage('closing', '追问后已回复，延迟复核后自动关闭窗口…');
                await sleep(replyCloseSettleMs);
                await this.closeSingleBatchChunk([item.key], false).catch(() => {});
                await sleep(500);
              }
            } else if (isInterrupted()) {
              finishAttemptOutcome(item, 'skipped', '追问等待期间已手动跳过/停止', retryRound);
            } else {
              const baseTimeoutReason = followWait.deliveryFailed
                ? `${isDeliveryRetry ? '刷新重发' : '刷新追问'}检测到未送达或消息消失`
                : `${isDeliveryRetry ? '刷新重发' : '刷新追问'}等待 ${cfg.followupWaitSec}s 仍无回复`;
              const closeRes = await closeOrKeepFailedWindow(
                item,
                retryRound,
                `${baseTimeoutReason}，自动关闭窗口…`,
                true,
                updateStage,
              );
              const timeoutReason = closeRes.keptOpen
                ? `${baseTimeoutReason}（已满 ${maxRetryRounds} 轮重试仍失败，已保留窗口未关闭）`
                : `${baseTimeoutReason}${closeRes.closed ? '，已自动关闭窗口' : ''}`;
              this.sendStatusMap.set(item.key, {
                lastSendError: timeoutReason,
                lastSentAt: Date.now(),
              });
              taskRecords.update(runId, item.key, {
                status: 'failed',
                reason: timeoutReason,
              });
              finishAttemptOutcome(item, 'timeout_closed', timeoutReason, retryRound);
            }
          } finally {
            this.setBatchSendWorkerStage(item.key, undefined);
            this.upsertBatchSendSlot(null, curSlotIndex);
          }
          }
          })()
            .catch((err) => {
              console.error('[MusePool] 群发单个账号处理异常：', err);
            })
            .finally(() => {
              inFlightCount = Math.max(0, inFlightCount - 1);
              releaseSlot();
            });

          if (pipelineOn) {
            backgroundTasks.push(itemTask);
            await slotFreed;
          } else {
            await itemTask;
          }
        }
      };

      const workers: Promise<void>[] = [];
      for (let s = 1; s <= slotCount; s++) {
        workers.push(runSlotWorker(s));
      }
      await Promise.all(workers);
      // 本轮所有已发出、仍在后台等确认的窗口都结束后，再进入下一轮重试
      await Promise.all(backgroundTasks);
    }

    taskRecords.finishRun(
      runId,
      this.batchSendAbort
        ? completedRetryRounds > 0
          ? `群发已手动停止（第 ${completedRetryRounds} 轮重试未执行）`
          : '群发已手动停止，未执行'
        : '未执行',
    );

    if (groupId && this.batchSendJob) {
      const okTotal =
        this.batchSendJob.repliedCount + this.batchSendJob.followupRepliedCount + (this.batchSendJob.startedCount || 0);
      this.appendGroupAutomationLog(
        groupId,
        `[滑窗群发] ${promptSummary}`,
        allTargets,
        okTotal,
      );
    }

    if (this.batchSendJob) {
      this.batchSendJob.running = false;
      this.batchSendJob.finishedAt = Date.now();
      this.batchSendJob.slots = [];
    }
    this.batchSendStageByKey.clear();
    const finalState = await this.getState();
    IPC.send('musePoolStateChange', finalState);
  }

  // ==================== 自动机器人值班轮巡（分批打开 + 驻留点允许 + 到点才关窗） ====================

  async updatePatrolConfig(patch: Partial<MusePatrolConfig>): Promise<MusePoolState> {
    this.store.patrolConfig = sanitizePatrolConfig({
      ...(this.store.patrolConfig || DEFAULT_PATROL_CONFIG),
      ...(patch || {}),
    });
    saveMusePoolStore(this.store);
    const st = await this.getState();
    IPC.send('musePoolStateChange', st);
    return st;
  }

  private async resolveScopeTargets(payload: {
    targetKeys?: string[];
    targetEmails?: string[];
    targetEmployeeIds?: string[];
    softwareCategory?: string;
    softwareCategories?: string[];
  }): Promise<MuseWorkerCard[]> {
    const state = await this.getState({ includeAllAccounts: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const cleanCategories = Array.from(
      new Set(
        [
          ...(Array.isArray(payload?.softwareCategories) ? payload.softwareCategories : []),
          ...(payload?.softwareCategory ? [payload.softwareCategory] : []),
        ]
          .map((s) => String(s || '').trim())
          .filter(Boolean),
      ),
    );
    const cleanEmails = Array.from(
      new Set(
        (Array.isArray(payload?.targetEmails) ? payload.targetEmails : [])
          .map((e) => String(e || '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const cleanEmployeeIds = Array.from(
      new Set(
        (Array.isArray(payload?.targetEmployeeIds) ? payload.targetEmployeeIds : [])
          .map((e) => String(e || '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );

    let rawTargets: MuseWorkerCard[] = [];
    if (cleanEmails.length > 0 || cleanEmployeeIds.length > 0) {
      const workerByEmail = new Map<string, MuseWorkerCard>();
      const workerByEmpToken = new Map<string, MuseWorkerCard[]>();
      const pushEmpToken = (tok: string, w: MuseWorkerCard) => {
        if (!tok) return;
        const arr = workerByEmpToken.get(tok);
        if (arr) {
          if (!arr.some((x) => x.key === w.key)) arr.push(w);
        } else {
          workerByEmpToken.set(tok, [w]);
        }
      };
      for (const w of state.workers) {
        if (w.archiveKind) continue;
        const em = (w.email || '').trim().toLowerCase();
        if (em && !workerByEmail.has(em)) {
          workerByEmail.set(em, w);
        }
        const emp = (w.employeeName || '').trim().toLowerCase();
        if (emp) {
          pushEmpToken(emp, w);
          const m = emp.match(/^员工\s*0*(\d+)$/);
          if (m) {
            const numStr = m[1];
            pushEmpToken(numStr, w);
            pushEmpToken(numStr.padStart(3, '0'), w);
            pushEmpToken(`员工${numStr}`, w);
            pushEmpToken(`员工${numStr.padStart(3, '0')}`, w);
          }
        }
      }
      const seenKeys = new Set<string>();
      for (const em of cleanEmails) {
        const hit = workerByEmail.get(em);
        if (hit && !hit.archiveKind && !seenKeys.has(hit.key)) {
          seenKeys.add(hit.key);
          rawTargets.push(hit);
        }
      }
      for (const empTok of cleanEmployeeIds) {
        const normalized = empTok.replace(/^员工\s+/, '员工');
        const hits = workerByEmpToken.get(normalized) || workerByEmpToken.get(empTok) || [];
        for (const hit of hits) {
          if (!hit.archiveKind && !seenKeys.has(hit.key)) {
            seenKeys.add(hit.key);
            rawTargets.push(hit);
          }
        }
      }
    } else if (cleanCategories.length > 0) {
      const wantAll = cleanCategories.includes('__ALL__');
      rawTargets = state.workers.filter(
        (w) => !w.archiveKind && (wantAll ? w.accountId != null : cleanCategories.some((cat) => w.tags.includes(cat))),
      );
    } else {
      const dedupKeys = Array.from(
        new Set((Array.isArray(payload?.targetKeys) ? payload.targetKeys : []).filter(Boolean)),
      );
      rawTargets = dedupKeys
        .map((k) => workerByKey.get(k))
        .filter((w): w is MuseWorkerCard => w != null && !w.archiveKind);
    }

    return rawTargets;
  }

  private setPatrolWorkerStage(key: string, text?: string) {
    if (text) {
      this.patrolStageByKey.set(key, text);
    } else {
      this.patrolStageByKey.delete(key);
    }
    this.scheduleEmit();
  }

  private pushPatrolLog(entry: Omit<MusePatrolLogEntry, 'id' | 'at'>) {
    if (!this.patrolJob) return;
    this.patrolJob.recentLogs.unshift({
      ...entry,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      at: Date.now(),
    });
    if (this.patrolJob.recentLogs.length > 80) {
      this.patrolJob.recentLogs.length = 80;
    }
    this.scheduleEmit();
  }

  private async tryPatrolApproveWorker(
    w: MuseWorkerCard,
    preferAlwaysAllow: boolean,
    chromesCache?: ChromeRunningInfo[],
  ): Promise<{ clicked: boolean; buttonText?: string }> {
    try {
      const chromes = chromesCache || (await this.listRunningChromes());
      let clickRes: { ok?: boolean; buttonText?: string; error?: string } | null = null;
      const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes);
      if (wsUrl) {
        clickRes = await evaluate(wsUrl, buildRespondApprovalExpr('allow', preferAlwaysAllow), 3500).catch(
          () => null,
        );
      } else if (w.clientId) {
        clickRes = await this.server
          .call(w.clientId, 'respond_approval', { decision: 'allow', preferAlwaysAllow }, 4500)
          .catch(() => null);
      }
      if (!clickRes?.ok) {
        return { clicked: false };
      }

      if (w.pid) {
        const prev = this.cdpActivityByPid.get(w.pid);
        if (prev) {
          this.cdpActivityByPid.set(w.pid, {
            ...prev,
            approvalHint: '',
            approvalDetail: '',
            working: true,
          });
        }
      }
      const nowTs = Date.now();
      this.optimisticWorkingUntilByKey.set(w.key, nowTs + 4500);
      if (!this.workingSinceByKey.has(w.key)) this.workingSinceByKey.set(w.key, nowTs);
      this.scheduleEmit();
      return {
        clicked: true,
        buttonText: clickRes.buttonText || '允许',
      };
    } catch {
      return { clicked: false };
    }
  }

  async startPatrol(payload: {
    targetKeys: string[];
    targetEmails?: string[];
    targetEmployeeIds?: string[];
    softwareCategory?: string;
    softwareCategories?: string[];
    groupId?: string;
    config?: Partial<MusePatrolConfig>;
  }): Promise<{ started: boolean; message?: string; state: MusePoolState }> {
    if (this.patrolJob?.running) {
      return {
        started: false,
        message: '已有自动机器人值班轮巡正在运行中，请先停止或调整后再启动',
        state: await this.getState(),
      };
    }

    const cfg = sanitizePatrolConfig({
      ...(this.store.patrolConfig || DEFAULT_PATROL_CONFIG),
      ...(payload?.config || {}),
    });
    this.store.patrolConfig = cfg;
    saveMusePoolStore(this.store);

    const rawTargets = await this.resolveScopeTargets(payload);
    if (rawTargets.length === 0) {
      return {
        started: false,
        message: '未找到任何可轮巡的目标员工账号',
        state: await this.getState(),
      };
    }

    const targets = rawTargets.map((w) => ({
      key: w.key,
      accountId: w.accountId,
      email: w.email || w.key,
      employeeName: w.employeeName,
    }));

    const totalWavesPerRound = Math.max(1, Math.ceil(targets.length / cfg.waveSize));
    const now = Date.now();
    const endDeadlineAt =
      cfg.stopMode === 'hours' ? now + Math.round(cfg.maxHours * 3600 * 1000) : undefined;

    this.patrolAbort = false;
    this.patrolCloseOnStop = true;
    this.patrolSkipWaveNow = false;
    this.patrolStageByKey.clear();

    this.patrolJob = {
      running: true,
      paused: false,
      stopping: false,
      startedAt: now,
      endDeadlineAt,
      stopMode: cfg.stopMode,
      maxRounds: cfg.maxRounds,
      maxHours: cfg.maxHours,
      currentRound: 1,
      currentWaveIndex: 1,
      totalWavesPerRound,
      totalTargets: targets.length,
      waveSize: cfg.waveSize,
      stayMinutes: cfg.stayMinutes,
      roundRestMinutes: cfg.roundRestMinutes,
      phase: 'opening_wave',
      phaseStartedAt: now,
      totalApprovedClicks: 0,
      totalApprovedWorkers: 0,
      totalAskedCount: 0,
      totalRepliedCount: 0,
      totalWavesCompleted: 0,
      groupId: payload?.groupId,
      currentWaveWorkers: [],
      recentLogs: [],
    };

    const modeDesc =
      cfg.stopMode === 'rounds'
        ? `共 ${cfg.maxRounds} 轮`
        : cfg.stopMode === 'hours'
          ? `值班 ${cfg.maxHours} 小时`
          : '持续值班直到手动停止';
    this.pushPatrolLog({
      round: 1,
      waveIndex: 1,
      kind: 'info',
      detail: `🤖 值班轮巡启动：共 ${targets.length} 名员工，每批 ${cfg.waveSize} 个浏览器，驻留满 ${cfg.stayMinutes} 分钟才关窗切换（${modeDesc}）`,
    });

    const st = await this.getState();
    IPC.send('musePoolStateChange', st);

    void this.runPatrolLoop(targets, cfg, payload?.groupId).catch((err) => {
      console.error('[MusePool] runPatrolLoop fatal error:', err);
      if (this.patrolJob) {
        this.patrolJob.running = false;
        this.patrolJob.phase = 'stopped';
        this.patrolJob.finishedAt = Date.now();
      }
      this.patrolStageByKey.clear();
      this.scheduleEmit();
    });

    return { started: true, state: st };
  }

  async controlPatrol(payload: {
    action: 'stop' | 'pause' | 'resume' | 'next_wave_now';
    closeCurrentWave?: boolean;
  }): Promise<MusePoolState> {
    const job = this.patrolJob;
    if (!job || !job.running) {
      return this.getState();
    }

    if (payload.action === 'pause') {
      if (!job.paused && !job.stopping) {
        job.paused = true;
        this.pushPatrolLog({
          round: job.currentRound,
          waveIndex: job.currentWaveIndex,
          kind: 'info',
          detail: '⏸️ 已暂停轮巡倒计时（当前已开浏览器保持开启，点击继续即可恢复）',
        });
      }
    } else if (payload.action === 'resume') {
      if (job.paused) {
        job.paused = false;
        this.pushPatrolLog({
          round: job.currentRound,
          waveIndex: job.currentWaveIndex,
          kind: 'info',
          detail: '▶️ 已恢复值班轮巡倒计时与自动授权盯梢',
        });
      }
    } else if (payload.action === 'next_wave_now') {
      job.paused = false;
      this.patrolSkipWaveNow = true;
      this.pushPatrolLog({
        round: job.currentRound,
        waveIndex: job.currentWaveIndex,
        kind: 'info',
        detail: '⏭️ 已触发提前结束本批驻留，准备关窗并切换下一批…',
      });
    } else {
      job.paused = false;
      job.stopping = true;
      this.patrolAbort = true;
      this.patrolCloseOnStop = payload.closeCurrentWave !== false;
      this.pushPatrolLog({
        round: job.currentRound,
        waveIndex: job.currentWaveIndex,
        kind: 'info',
        detail: this.patrolCloseOnStop
          ? '⏹️ 正在停止值班轮巡，并自动关闭本批新打开的浏览器…'
          : '⏹️ 正在停止值班轮巡（按选择保留当前已打开的浏览器不关）…',
      });
    }

    this.scheduleEmit();
    return this.getState();
  }

  private async holdIfPatrolPaused(): Promise<void> {
    while (this.patrolJob?.running && this.patrolJob.paused && !this.patrolAbort && !this.patrolSkipWaveNow) {
      const pauseTickStart = Date.now();
      await sleep(500);
      const delta = Date.now() - pauseTickStart;
      if (this.patrolJob) {
        if (this.patrolJob.waveCloseAt) this.patrolJob.waveCloseAt += delta;
        if (this.patrolJob.nextRoundAt) this.patrolJob.nextRoundAt += delta;
        if (this.patrolJob.endDeadlineAt) this.patrolJob.endDeadlineAt += delta;
      }
    }
  }

  private async runPatrolLoop(
    targets: Array<{ key: string; accountId?: number; email: string; employeeName?: string }>,
    initialCfg: MusePatrolConfig,
    groupId?: string,
  ): Promise<void> {
    const totalWaves = Math.max(1, Math.ceil(targets.length / initialCfg.waveSize));
    let round = 1;
    let stopSummaryReason = '已完成值班轮巡';

    while (!this.patrolAbort) {
      // 每轮读取最新配置（允许用户在运行中微调询问话术、优先始终允许、驻留分钟数等）
      const cfg = sanitizePatrolConfig(this.store.patrolConfig || initialCfg);
      const waveSize = initialCfg.waveSize;

      if (cfg.stopMode === 'rounds' && round > cfg.maxRounds) {
        stopSummaryReason = `已完成全部 ${cfg.maxRounds} 轮值班轮巡`;
        break;
      }
      if (cfg.stopMode === 'hours' && this.patrolJob?.endDeadlineAt && Date.now() >= this.patrolJob.endDeadlineAt) {
        stopSummaryReason = `已满设定值班时长（${cfg.maxHours} 小时）`;
        break;
      }

      for (let wIdx = 0; wIdx < totalWaves; wIdx++) {
        if (this.patrolAbort) break;
        if (
          cfg.stopMode === 'hours' &&
          this.patrolJob?.endDeadlineAt &&
          Date.now() >= this.patrolJob.endDeadlineAt
        ) {
          stopSummaryReason = `已满设定值班时长（${cfg.maxHours} 小时）`;
          break;
        }

        await this.holdIfPatrolPaused();
        if (this.patrolAbort) break;

        this.patrolSkipWaveNow = false;
        const waveItems = targets.slice(wIdx * waveSize, (wIdx + 1) * waveSize);
        if (waveItems.length === 0) continue;

        // 记录本批开始前哪些浏览器原本就已经手动开着（驻留结束时按配置保留不关）
        const preState = await this.getState({ includeAllAccounts: true });
        const preWorkerByKey = new Map(preState.workers.map((w) => [w.key, w]));

        const waveWorkerStates: MusePatrolWorkerState[] = waveItems.map((item) => {
          const live = preWorkerByKey.get(item.key);
          return {
            key: item.key,
            email: item.email,
            employeeName: live?.employeeName || item.employeeName,
            wasOpen: Boolean(live?.browserOpen),
            phase: 'queued',
            stageText: '排队打开中…',
            approvedCount: 0,
            asked: false,
            replied: false,
          };
        });
        const waveStateByKey = new Map(waveWorkerStates.map((ws) => [ws.key, ws]));
        const itemByKey = new Map(waveItems.map((it) => [it.key, it]));
        const lastApproveAtByKey = new Map<string, number>();
        const lastSilentCdpSweepAtByKey = new Map<string, number>();
        const askBaselineByKey = new Map<
          string,
          { sentAt: number; msgIds: Set<string>; count: number; lastAssistant: string }
        >();
        const readyGuardSet = new Set<string>();
        let waveApprovedClicks = 0;

        if (this.patrolJob) {
          this.patrolJob.currentRound = round;
          this.patrolJob.currentWaveIndex = wIdx + 1;
          this.patrolJob.stayMinutes = cfg.stayMinutes;
          this.patrolJob.roundRestMinutes = cfg.roundRestMinutes;
          this.patrolJob.phase = 'opening_wave';
          this.patrolJob.phaseStartedAt = Date.now();
          this.patrolJob.waveCloseAt = undefined;
          this.patrolJob.nextRoundAt = undefined;
          this.patrolJob.currentWaveWorkers = waveWorkerStates;
          this.scheduleEmit();
        }

        for (const ws of waveWorkerStates) {
          this.setPatrolWorkerStage(ws.key, `🤖 轮巡第${round}轮·第${wIdx + 1}/${totalWaves}批：排队打开…`);
        }

        const isWaveInterrupted = () =>
          this.patrolAbort ||
          this.patrolSkipWaveNow ||
          Boolean(
            cfg.stopMode === 'hours' &&
              this.patrolJob?.endDeadlineAt &&
              Date.now() >= this.patrolJob.endDeadlineAt,
          );

        const recordApprovalHit = (ws: MusePatrolWorkerState, buttonText: string, prefix = '') => {
          const nowTs = Date.now();
          lastApproveAtByKey.set(ws.key, nowTs);
          if (ws.approvedCount === 0 && this.patrolJob) {
            this.patrolJob.totalApprovedWorkers += 1;
          }
          ws.approvedCount += 1;
          waveApprovedClicks += 1;
          ws.lastActionAt = nowTs;
          if (this.patrolJob) {
            this.patrolJob.totalApprovedClicks += 1;
          }
          ws.stageText = `✅ 已帮点「${buttonText}」×${ws.approvedCount} · 持续驻留盯梢…`;
          this.setPatrolWorkerStage(
            ws.key,
            `🤖 轮巡已点允许×${ws.approvedCount} · 保持开窗盯梢中`,
          );
          this.pushPatrolLog({
            round,
            waveIndex: wIdx + 1,
            key: ws.key,
            email: ws.email,
            employeeName: ws.employeeName,
            kind: 'approved',
            detail: `${prefix}自动点击「${buttonText}」（本批第 ${ws.approvedCount} 次授权）`,
          });
        };

        // 单轮巡检扫描器：在分批打开期间及正式驻留期间持续对本批已就绪窗口盯梢点允许 + 检测回复
        const sweepReadyWaveWorkersOnce = async () => {
          if (readyGuardSet.size === 0 || isWaveInterrupted()) return;
          await this.maybeScanBridgeDuringAssign(1800);
          const chromes = await this.listRunningChromes();
          const remainSec = this.patrolJob?.waveCloseAt
            ? Math.max(0, Math.ceil((this.patrolJob.waveCloseAt - Date.now()) / 1000))
            : undefined;
          const remainLabel =
            remainSec !== undefined
              ? `${Math.floor(remainSec / 60)}分${String(remainSec % 60).padStart(2, '0')}秒`
              : '开窗中';

          for (const key of Array.from(readyGuardSet)) {
            if (isWaveInterrupted()) break;
            const ws = waveStateByKey.get(key);
            const item = itemByKey.get(key);
            if (!ws || !item) continue;

            const liveW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email).catch(
              () => null,
            );
            if (!liveW || (!liveW.browserOpen && !liveW.online)) continue;
            if (liveW.employeeName && !ws.employeeName) ws.employeeName = liveW.employeeName;

            const snap = liveW.clientId ? await this.snapshotOf(liveW.clientId) : null;
            const nowTs = Date.now();
            const hasHint = Boolean((snap ? snap.approvalHint : liveW.approvalHint) || '');
            const needPeriodicSweep = nowTs - (lastSilentCdpSweepAtByKey.get(key) || 0) >= 6000;
            const cooledDown = nowTs - (lastApproveAtByKey.get(key) || 0) >= 3200;

            if (cooledDown && (hasHint || needPeriodicSweep)) {
              if (!hasHint) lastSilentCdpSweepAtByKey.set(key, nowTs);
              const approveRes = await this.tryPatrolApproveWorker(
                liveW,
                cfg.preferAlwaysAllow,
                chromes,
              );
              if (approveRes.clicked) {
                recordApprovalHit(ws, approveRes.buttonText || '允许');
                continue;
              }
            }

            // 若之前发过主动询问，检查员工是否已回复（收到回复后绝不提前关窗，继续保持开启直到驻留时间结束！）
            if (ws.asked && !ws.replied) {
              const base = askBaselineByKey.get(key);
              const msgs: Array<{ id: string; role: string; text: string }> =
                (snap && Array.isArray(snap.messages) ? snap.messages : liveW.messages) || [];
              const isBusy = Boolean(snap ? snap.working || snap.typingBubble : liveW.working);
              if (base && msgs.length > 0) {
                const lastMsg = msgs[msgs.length - 1];
                let replyTxt = '';
                if (lastMsg?.role === 'assistant') {
                  if (!base.msgIds.has(lastMsg.id)) {
                    replyTxt = (lastMsg.text || '').trim();
                  } else if (
                    msgs.length > base.count &&
                    (lastMsg.text || '').trim() !== base.lastAssistant.trim()
                  ) {
                    replyTxt = (lastMsg.text || '').trim();
                  }
                }
                if (replyTxt && !isBusy) {
                  ws.replied = true;
                  ws.lastActionAt = nowTs;
                  if (this.patrolJob) this.patrolJob.totalRepliedCount += 1;
                  const shortPreview = replyTxt.replace(/\s+/g, ' ').slice(0, 48);
                  this.pushPatrolLog({
                    round,
                    waveIndex: wIdx + 1,
                    key: ws.key,
                    email: ws.email,
                    employeeName: ws.employeeName,
                    kind: 'replied_ok',
                    detail: `已回复（保持开窗至到点）：${shortPreview}`,
                  });
                }
              }
            }

            // 同步卡片展示的实时倒计时与状态
            const summaryPrefix =
              ws.approvedCount > 0
                ? `✅已点允许×${ws.approvedCount}`
                : ws.replied
                  ? '💬已回复'
                  : ws.asked
                    ? '👀已询问盯梢中'
                    : '👀静默盯梢中';
            ws.stageText = `${summaryPrefix} · 距本批关窗 ${remainLabel}`;
            this.setPatrolWorkerStage(key, `🤖 轮巡驻留(${remainLabel}) · ${summaryPrefix}`);
          }
          this.scheduleEmit();
        };

        // 第一阶段：受控并发启动本批浏览器（如 15 个窗口，每次拉起 4 个），就绪一个立即初检一个
        let openCursor = 0;
        const openSlotCount = Math.min(cfg.openConcurrency, waveItems.length);
        let bgGuardDuringOpenStop = false;
        const bgGuardDuringOpenTask = (async () => {
          while (!bgGuardDuringOpenStop && !isWaveInterrupted()) {
            await sleep(2200);
            if (bgGuardDuringOpenStop || isWaveInterrupted()) break;
            await this.holdIfPatrolPaused();
            await sweepReadyWaveWorkersOnce().catch(() => {});
          }
        })();

        const openWorkerTask = async () => {
          while (!isWaveInterrupted()) {
            await this.holdIfPatrolPaused();
            if (isWaveInterrupted()) break;
            const idx = openCursor++;
            if (idx >= waveItems.length) break;
            const item = waveItems[idx];
            const ws = waveStateByKey.get(item.key)!;

            ws.phase = 'opening';
            ws.stageText = '正在打开浏览器并连接 Muse…';
            this.setPatrolWorkerStage(item.key, '🤖 轮巡：正在打开浏览器…');
            this.scheduleEmit();

            let readyW = await this.findLiveWorkerForAssign(item.key, item.accountId, item.email).catch(
              () => null,
            );
            if (!(readyW?.online && readyW?.hasComposer && readyW?.clientId)) {
              const openRes = await this.openWorkerForAutoAssign(item.key, cfg.backgroundOpen);
              if (!openRes.opened && openRes.error) {
                ws.phase = 'failed';
                ws.stageText = `打开失败：${openRes.error || '未知原因'}`;
                this.setPatrolWorkerStage(item.key, `🤖 轮巡打开失败`);
                this.pushPatrolLog({
                  round,
                  waveIndex: wIdx + 1,
                  key: ws.key,
                  email: ws.email,
                  employeeName: ws.employeeName,
                  kind: 'failed',
                  detail: `打开浏览器失败：${openRes.error || '未知原因'}`,
                });
                continue;
              }
              await sleep(350);
              readyW = await this.waitWorkerComposerReady(
                item.key,
                item.accountId,
                item.email,
                cfg.readyTimeoutSec,
                isWaveInterrupted,
              );
            }

            if (isWaveInterrupted()) break;

            if (!readyW) {
              // 即使输入框未就绪（例如整屏处于权限弹窗锁定或页面较慢），仍尝试检查一次是否有允许按钮并纳入驻留盯梢！
              const fallbackW = await this.findLiveWorkerForAssign(
                item.key,
                item.accountId,
                item.email,
              ).catch(() => null);
              if (fallbackW && fallbackW.browserOpen) {
                const tryClick = await this.tryPatrolApproveWorker(fallbackW, cfg.preferAlwaysAllow);
                if (tryClick.clicked) {
                  recordApprovalHit(ws, tryClick.buttonText || '允许', '打开即发现授权锁 · ');
                } else {
                  ws.stageText = '页面未完全就绪，纳入驻留盯梢…';
                }
                ws.phase = 'guarding';
                readyGuardSet.add(item.key);
              } else {
                ws.phase = 'failed';
                ws.stageText = `等待 ${cfg.readyTimeoutSec}s 页面未就绪`;
                this.pushPatrolLog({
                  round,
                  waveIndex: wIdx + 1,
                  key: ws.key,
                  email: ws.email,
                  employeeName: ws.employeeName,
                  kind: 'failed',
                  detail: `等待 ${cfg.readyTimeoutSec}s 未检测到 Muse 输入框`,
                });
              }
              this.scheduleEmit();
              continue;
            }

            if (readyW.employeeName) ws.employeeName = readyW.employeeName;
            ws.phase = 'inspecting';
            ws.stageText = '已就绪，正在检查是否有待点允许…';
            this.setPatrolWorkerStage(item.key, '🤖 轮巡：检查待点允许…');
            this.scheduleEmit();

            // 给刚打开的页面 2 秒水合对话记录与授权卡片 DOM
            await sleep(2000);
            if (isWaveInterrupted()) break;

            const freshW =
              (await this.findLiveWorkerForAssign(item.key, item.accountId, item.email).catch(
                () => null,
              )) || readyW;
            const snap = freshW.clientId ? await this.snapshotOf(freshW.clientId) : null;

            // 1) 打开即检查是否有现成「允许」按钮
            const initialApprove = await this.tryPatrolApproveWorker(freshW, cfg.preferAlwaysAllow);
            if (initialApprove.clicked) {
              recordApprovalHit(ws, initialApprove.buttonText || '允许', '打开即发现待批 · ');
              ws.phase = 'guarding';
              readyGuardSet.add(item.key);
              this.scheduleEmit();
              continue;
            }

            // 2) 当前没有待点允许时：按配置决定是否自动发消息询问
            const currentCfg = sanitizePatrolConfig(this.store.patrolConfig || cfg);
            if (currentCfg.autoAskEnabled && currentCfg.askPrompt.trim()) {
              const isBusyWorking = Boolean(
                snap ? snap.working || snap.typingBubble : freshW.working,
              );
              if (currentCfg.skipAskWhenWorking && isBusyWorking) {
                ws.phase = 'guarding';
                ws.stageText = '员工正在干活中(免打扰) · 驻留盯梢点允许…';
                this.setPatrolWorkerStage(item.key, '🤖 轮巡：干活中免打扰 · 盯梢待批');
                readyGuardSet.add(item.key);
                this.scheduleEmit();
                continue;
              }

              ws.phase = 'asking';
              ws.stageText = '正在发送授权询问消息…';
              this.setPatrolWorkerStage(item.key, '🤖 轮巡：正在发送询问…');
              this.scheduleEmit();

              const baseMsgs: Array<{ id: string; role: string; text: string }> =
                (snap && Array.isArray(snap.messages) ? snap.messages : freshW.messages) || [];
              askBaselineByKey.set(item.key, {
                sentAt: Date.now(),
                msgIds: new Set(baseMsgs.map((m) => m.id)),
                count: baseMsgs.length,
                lastAssistant: [...baseMsgs].reverse().find((m) => m.role === 'assistant')?.text || '',
              });

              const sendRes = await this.sendPromptPayloadToWorker(
                freshW,
                currentCfg.askPrompt.trim(),
                [],
              ).catch((e: any) => ({ ok: false, error: String(e?.message || e) }));

              if (sendRes?.ok) {
                ws.asked = true;
                ws.lastActionAt = Date.now();
                if (this.patrolJob) this.patrolJob.totalAskedCount += 1;
                ws.stageText = '已发送询问 · 保持开窗等待授权或回复…';
                this.pushPatrolLog({
                  round,
                  waveIndex: wIdx + 1,
                  key: ws.key,
                  email: ws.email,
                  employeeName: ws.employeeName,
                  kind: 'asked',
                  detail: '无现成授权锁，已发送询问并保持开窗驻留盯梢',
                });
              } else {
                // 若发送瞬间刚好弹出授权锁，立即顺手点允许
                const retryApprove = await this.tryPatrolApproveWorker(
                  freshW,
                  currentCfg.preferAlwaysAllow,
                );
                if (retryApprove.clicked) {
                  recordApprovalHit(ws, retryApprove.buttonText || '允许');
                } else {
                  ws.stageText = `未发出询问(${sendRes?.error || '忙'}) · 仍保持驻留盯梢`;
                }
              }
            } else {
              ws.stageText = '静默驻留盯梢中（出现允许将自动点击）…';
            }

            ws.phase = 'guarding';
            readyGuardSet.add(item.key);
            this.scheduleEmit();
          }
        };

        const openRunners: Promise<void>[] = [];
        for (let s = 0; s < openSlotCount; s++) {
          openRunners.push(openWorkerTask());
        }
        await Promise.all(openRunners);
        bgGuardDuringOpenStop = true;
        await bgGuardDuringOpenTask.catch(() => {});

        // 第二阶段：核心驻留盯梢期 —— 本批所有已开浏览器一直保持开启满 stayMinutes 分钟，绝不提前关窗！
        const latestCfgForStay = sanitizePatrolConfig(this.store.patrolConfig || cfg);
        const stayMs = Math.round(latestCfgForStay.stayMinutes * 60 * 1000);
        const waveCloseAt = Date.now() + stayMs;
        if (this.patrolJob && !isWaveInterrupted()) {
          this.patrolJob.stayMinutes = latestCfgForStay.stayMinutes;
          this.patrolJob.phase = 'guarding_wave';
          this.patrolJob.phaseStartedAt = Date.now();
          this.patrolJob.waveCloseAt = waveCloseAt;
          this.scheduleEmit();
        }

        while (!isWaveInterrupted() && this.patrolJob?.waveCloseAt && Date.now() < this.patrolJob.waveCloseAt) {
          await this.holdIfPatrolPaused();
          if (isWaveInterrupted()) break;
          await sweepReadyWaveWorkersOnce().catch(() => {});
          await sleep(2000);
        }

        // 第三阶段：到时间间隔结束（或用户点提前切下一批/停止）→ 统一平滑关闭本批新打开的浏览器
        if (this.patrolJob) {
          this.patrolJob.phase = 'closing_wave';
          this.patrolJob.phaseStartedAt = Date.now();
          this.patrolJob.waveCloseAt = undefined;
          this.scheduleEmit();
        }

        // 若关窗前最后 5 秒内刚帮某个员工点过允许，给 5 秒缓冲确保工具调用请求已提交到服务端
        if (!this.patrolAbort) {
          let latestClickAt = 0;
          for (const ts of lastApproveAtByKey.values()) {
            if (ts > latestClickAt) latestClickAt = ts;
          }
          const sinceLastClick = Date.now() - latestClickAt;
          if (latestClickAt > 0 && sinceLastClick < 5000) {
            await sleep(5000 - sinceLastClick);
          }
        }

        const shouldCloseOpened = !this.patrolAbort || this.patrolCloseOnStop;
        const postCfg = sanitizePatrolConfig(this.store.patrolConfig || cfg);
        const keysToClose = shouldCloseOpened
          ? waveWorkerStates
              .filter((ws) => !ws.wasOpen || !postCfg.keepAlreadyOpenWindows)
              .map((ws) => ws.key)
          : [];

        let closedCount = 0;
        if (keysToClose.length > 0) {
          for (const k of keysToClose) {
            const ws = waveStateByKey.get(k);
            if (ws) {
              ws.phase = 'closing';
              ws.stageText = '驻留时间到，正在关闭浏览器…';
            }
            this.setPatrolWorkerStage(k, '🤖 轮巡到点：正在关闭窗口…');
          }
          this.scheduleEmit();

          // 分小块每次关 4 个窗口，避免一次性强杀 15 个进程造成桌面闪烁或系统卡顿
          for (let ci = 0; ci < keysToClose.length; ci += 4) {
            const chunk = keysToClose.slice(ci, ci + 4);
            const closeRes = await this.closeSingleBatchChunk(chunk, false).catch(() => ({
              closed: 0,
              closedTabsOnly: 0,
              skippedOtherWork: 0,
            }));
            closedCount += closeRes.closed + closeRes.closedTabsOnly;
            if (ci + 4 < keysToClose.length) {
              await sleep(350);
            }
          }
        }

        for (const ws of waveWorkerStates) {
          if (ws.phase !== 'failed') ws.phase = 'done';
          this.setPatrolWorkerStage(ws.key, undefined);
        }

        if (this.patrolJob) {
          this.patrolJob.totalWavesCompleted += 1;
        }
        this.pushPatrolLog({
          round,
          waveIndex: wIdx + 1,
          kind: 'wave_summary',
          detail: `第 ${round} 轮 · 第 ${wIdx + 1}/${totalWaves} 批结束：巡检 ${waveItems.length} 人，帮点允许 ${waveApprovedClicks} 次，到点关窗 ${closedCount} 个`,
        });

        if (groupId) {
          this.appendGroupAutomationLog(
            groupId,
            `[🤖值班轮巡 第${round}轮第${wIdx + 1}/${totalWaves}批] 帮点允许 ${waveApprovedClicks} 次`,
            waveItems,
            waveItems.filter((it) => waveStateByKey.get(it.key)?.phase !== 'failed').length,
          );
        }

        await sleep(600);
      }

      if (this.patrolAbort) {
        stopSummaryReason = '已手动停止值班轮巡';
        break;
      }

      const endRoundCfg = sanitizePatrolConfig(this.store.patrolConfig || initialCfg);
      if (endRoundCfg.stopMode === 'rounds' && round >= endRoundCfg.maxRounds) {
        stopSummaryReason = `已完成全部 ${endRoundCfg.maxRounds} 轮值班轮巡`;
        break;
      }
      if (
        endRoundCfg.stopMode === 'hours' &&
        this.patrolJob?.endDeadlineAt &&
        Date.now() >= this.patrolJob.endDeadlineAt
      ) {
        stopSummaryReason = `已满设定值班时长（${endRoundCfg.maxHours} 小时）`;
        break;
      }

      // 整轮结束后的可选轮间休息
      if (endRoundCfg.roundRestMinutes > 0) {
        const restUntil = Date.now() + Math.round(endRoundCfg.roundRestMinutes * 60 * 1000);
        if (this.patrolJob) {
          this.patrolJob.phase = 'round_rest';
          this.patrolJob.phaseStartedAt = Date.now();
          this.patrolJob.nextRoundAt = restUntil;
          this.patrolJob.currentWaveWorkers = [];
          this.scheduleEmit();
        }
        this.pushPatrolLog({
          round,
          waveIndex: totalWaves,
          kind: 'info',
          detail: `☕ 第 ${round} 轮全部巡完，休息 ${endRoundCfg.roundRestMinutes} 分钟后进入第 ${round + 1} 轮…`,
        });
        this.patrolSkipWaveNow = false;
        while (
          !this.patrolAbort &&
          !this.patrolSkipWaveNow &&
          this.patrolJob?.nextRoundAt &&
          Date.now() < this.patrolJob.nextRoundAt
        ) {
          if (
            endRoundCfg.stopMode === 'hours' &&
            this.patrolJob?.endDeadlineAt &&
            Date.now() >= this.patrolJob.endDeadlineAt
          ) {
            break;
          }
          await this.holdIfPatrolPaused();
          await sleep(1000);
        }
        if (this.patrolJob) {
          this.patrolJob.nextRoundAt = undefined;
        }
      }

      round += 1;
    }

    this.patrolStageByKey.clear();
    if (this.patrolJob) {
      this.pushPatrolLog({
        round: this.patrolJob.currentRound,
        waveIndex: this.patrolJob.currentWaveIndex,
        kind: 'info',
        detail: `🏁 ${stopSummaryReason}（累计巡检 ${this.patrolJob.totalWavesCompleted} 批，共帮点允许 ${this.patrolJob.totalApprovedClicks} 次）`,
      });
      this.patrolJob.running = false;
      this.patrolJob.paused = false;
      this.patrolJob.stopping = false;
      this.patrolJob.phase = 'stopped';
      this.patrolJob.waveCloseAt = undefined;
      this.patrolJob.nextRoundAt = undefined;
      this.patrolJob.finishedAt = Date.now();
    }

    this.chromesCache = null;
    await this.scanAndBridgeOpenBrowsers().catch(() => {});
    const finalState = await this.getState();
    IPC.send('musePoolStateChange', finalState);
  }

  /**
   * 发现共享 Google 工作总表全部分页名称及对应 gid（5 分钟缓存，含内置兜底映射）
   */
  async discoverPublicSheetTabs(
    sheetUrl: string,
    timeoutMs = 8500,
    forceRefresh = false,
  ): Promise<{ ok: boolean; sheetId: string; tabs: Array<{ title: string; gid: string }>; error?: string }> {
    const KNOWN_WORKBOOK_TAB_GIDS: Array<{ title: string; gid: string }> = [
      { title: '08-智能合拍批次配置', gid: '108' },
      { title: '09-智能合拍成品与审核总表', gid: '109' },
      { title: '12-固定配对合拍任务', gid: '112' },
      { title: '14-观众片段生成任务', gid: '114' },
      { title: '15-观众片段分配结果', gid: '115' },
      { title: '17-短口播任务表', gid: '117' },
      { title: '18-短口播结果', gid: '118' },
      { title: '19-自媒体任务表', gid: '119' },
      { title: '20-自媒体基础结果', gid: '120' },
      { title: '21-自媒体高级分镜结果', gid: '121' },
      { title: '23-观众片段分配结果-正常版', gid: '225810817' },
      { title: '24-授权处理总表', gid: '409732216' },
      { title: '25-总管汇报给负责人', gid: '125' },
    ];

    const cleanUrl = String(sheetUrl || '').trim();
    const idMatch = cleanUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!idMatch) {
      return {
        ok: false,
        sheetId: '',
        tabs: KNOWN_WORKBOOK_TAB_GIDS,
        error: '总表链接格式无法识别（未包含 /spreadsheets/d/...）',
      };
    }
    const sheetId = idMatch[1];
    const cached = this.sheetTabGidCache.get(sheetId);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return { ok: true, sheetId, tabs: cached.tabs };
    }

    const htmlUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/htmlview`;
    const res = await this.fetchHttpsTextWithRedirects(htmlUrl, timeoutMs);
    const merged: Array<{ title: string; gid: string }> = [];
    const seenTitle = new Set<string>();

    if (res.ok && res.body) {
      const re = /items\.push\(\{name:\s*"((?:\\.|[^"\\])*)"[\s\S]*?gid:\s*"(\d+)"/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(res.body)) !== null) {
        let decodedTitle = m[1];
        try {
          decodedTitle = JSON.parse(`"${m[1]}"`);
        } catch {}
        const title = String(decodedTitle || '').trim();
        const gid = String(m[2] || '').trim();
        if (title && gid && !seenTitle.has(title)) {
          seenTitle.add(title);
          merged.push({ title, gid });
        }
      }
    }

    if (merged.length === 0) {
      return {
        ok: false,
        sheetId,
        tabs: KNOWN_WORKBOOK_TAB_GIDS,
        error: res.error || '未能从 htmlview 解析分页目录，已使用内置目录兜底',
      };
    }

    for (const fallbackItem of KNOWN_WORKBOOK_TAB_GIDS) {
      if (!seenTitle.has(fallbackItem.title)) {
        seenTitle.add(fallbackItem.title);
        merged.push(fallbackItem);
      }
    }

    this.sheetTabGidCache.set(sheetId, { fetchedAt: Date.now(), tabs: merged });
    return { ok: true, sheetId, tabs: merged };
  }

  /**
   * 公共读取共享 Google 工作总表任意分页 CSV（优先使用 export?format=csv&gid=... 绕过网页筛选器隐藏行；失败时回退 gviz）
   */
  async fetchPublicSheetTabCsv(
    sheetUrl: string,
    tabName: string,
    timeoutMs = 8500,
  ): Promise<{ ok: boolean; sheetId: string; rows: string[][]; error?: string }> {
    const cleanUrl = String(sheetUrl || '').trim();
    const idMatch = cleanUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!idMatch) {
      return {
        ok: false,
        sheetId: '',
        rows: [],
        error: '总表链接格式无法识别（未包含 /spreadsheets/d/...）',
      };
    }
    const sheetId = idMatch[1];
    const cleanTab = String(tabName || '').trim();
    if (!cleanTab) {
      return { ok: false, sheetId, rows: [], error: '分页名称为空' };
    }

    const discovered = await this.discoverPublicSheetTabs(cleanUrl, Math.min(timeoutMs, 6500)).catch(
      () => null,
    );
    const cleanNormalized = cleanTab.replace(/\s+/g, '');
    const gid =
      discovered?.tabs.find((t) => t.title === cleanTab)?.gid ||
      discovered?.tabs.find((t) => t.title.replace(/\s+/g, '') === cleanNormalized)?.gid ||
      (/总管汇报/.test(cleanTab)
        ? discovered?.tabs.find((t) => /总管汇报/.test(t.title))?.gid
        : undefined);

    if (gid) {
      const exportUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${encodeURIComponent(gid)}`;
      const expRes = await this.fetchHttpsTextWithRedirects(exportUrl, timeoutMs);
      if (expRes.ok && expRes.body && !/^\s*<!doctype\s+html|^\s*<html/i.test(expRes.body)) {
        return {
          ok: true,
          sheetId,
          rows: this.parseCsvTable(expRes.body),
        };
      }
    }

    const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(cleanTab)}`;
    const res = await this.fetchHttpsTextWithRedirects(csvUrl, timeoutMs);
    if (!res.ok || !res.body || /^\s*<!doctype\s+html|^\s*<html/i.test(res.body)) {
      return {
        ok: false,
        sheetId,
        rows: [],
        error: res.error || `无法读取「${cleanTab}」（HTTP ${res.status || 0}，请确认总表可读）`,
      };
    }
    return {
      ok: true,
      sheetId,
      rows: this.parseCsvTable(res.body),
    };
  }

  /**
   * 读取当前已连接且正处于「需要批准」阻塞的员工（供桌面宠物在未开启自动允许时提醒用）
   */
  async getOpenApprovalAlertWorkers(): Promise<
    Array<{
      key: string;
      employeeName: string;
      email: string;
      approvalHint: string;
      approvalDetail?: string;
    }>
  > {
    if (!this.started || this.store.settings?.autoApproveRequests) {
      return [];
    }
    const st = await this.getState({ onlyRemembered: true }).catch(() => null);
    if (!st) return [];
    const out: Array<{
      key: string;
      employeeName: string;
      email: string;
      approvalHint: string;
      approvalDetail?: string;
    }> = [];
    for (const w of st.workers) {
      if (w.online && w.approvalHint && !w.archiveKind) {
        out.push({
          key: w.key,
          employeeName: w.employeeName || w.email || w.key,
          email: w.email || '',
          approvalHint: w.approvalHint,
          approvalDetail: w.approvalDetail,
        });
      }
    }
    return out;
  }

  /**
   * 仅针对单个员工精准开窗 -> 唤起审批弹窗 -> 自动点允许 -> 收尾关窗（服务于「24-授权处理总表」）
   */
  async executeTargetedEmployeeAuth(params: {
    employeeId: string;
    sheetUrl: string;
    wakePrompt: string;
    readyTimeoutSec: number;
    guardAfterPromptSec: number;
    preferAlwaysAllow: boolean;
    backgroundOpen: boolean;
    autoCloseOpenedWindow: boolean;
    onStage?: (
      phase: 'opening' | 'prompting' | 'guarding' | 'closing',
      detail: string,
      meta?: { workerKey?: string; email?: string },
    ) => void;
    onApproved?: (info: { approvedCount: number; buttonText: string; manualDetected?: boolean }) => void;
    isCancelled?: () => boolean;
  }): Promise<{
    ok: boolean;
    workerKey?: string;
    email?: string;
    employeeName?: string;
    wasOpen: boolean;
    promptSent: boolean;
    approvedCount: number;
    manualApproved?: boolean;
    buttonTexts: string[];
    closedWindow: boolean;
    error?: string;
  }> {
    await this.ensureStarted();
    const isInterrupted = () => Boolean(params.isCancelled?.());
    const empNorm = this.normalizeEmployeeId(params.employeeId);
    if (!empNorm) {
      return {
        ok: false,
        wasOpen: false,
        promptSent: false,
        approvedCount: 0,
        buttonTexts: [],
        closedWindow: false,
        error: `无法识别员工号：${params.employeeId || '(空)'}`,
      };
    }

    let candidates = await this.resolveScopeTargets({ targetEmployeeIds: [empNorm] });
    if (candidates.length === 0) {
      const roster = await this.fetchOnlineSheetRoster(params.sheetUrl).catch(() => null);
      if (roster?.ok && roster.emailToEmployee.size > 0) {
        const matchedEmails: string[] = [];
        for (const [em, emp] of roster.emailToEmployee.entries()) {
          if (emp === empNorm) matchedEmails.push(em);
        }
        if (matchedEmails.length > 0) {
          const allState = await this.getState({ includeAllAccounts: true });
          const emailSet = new Set(matchedEmails.map((e) => e.toLowerCase()));
          const hits = allState.workers.filter(
            (w) => !w.archiveKind && w.email && emailSet.has(w.email.toLowerCase()),
          );
          if (hits.length > 0) {
            await this.setEmployeeName(hits[0].key, empNorm).catch(() => {});
            candidates = hits;
          }
        }
      }
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        employeeName: empNorm,
        wasOpen: false,
        promptSent: false,
        approvedCount: 0,
        buttonTexts: [],
        closedWindow: false,
        error: `本地账号池及「01-员工名单」均未匹配到 ${empNorm} 对应的浏览器账号`,
      };
    }

    const sortedCandidates = [...candidates].sort((a, b) => {
      const score = (w: MuseWorkerCard) =>
        (w.online ? 100 : 0) + (w.browserOpen ? 40 : 0) + (w.everConnected ? 10 : 0);
      return score(b) - score(a);
    });
    const target = sortedCandidates[0];
    const wasOpen = Boolean(target.browserOpen);

    params.onStage?.('opening', `正在${wasOpen ? '接入已开窗口' : '精准拉起浏览器'}（${target.email || target.key}）…`, {
      workerKey: target.key,
      email: target.email,
    });

    let liveW: MuseWorkerCard | null =
      (await this.findLiveWorkerForAssign(
        target.key,
        target.accountId,
        target.email,
      ).catch(() => null)) ?? null;

    if (!(liveW?.online && liveW?.hasComposer && liveW?.clientId)) {
      if (!liveW?.browserOpen) {
        const openRes = await this.openWorkerForAutoAssign(target.key, params.backgroundOpen);
        if (!openRes.opened && openRes.error) {
          return {
            ok: false,
            workerKey: target.key,
            email: target.email,
            employeeName: empNorm,
            wasOpen,
            promptSent: false,
            approvedCount: 0,
            buttonTexts: [],
            closedWindow: false,
            error: `打开浏览器失败：${openRes.error}`,
          };
        }
        await sleep(400);
      } else {
        await this.openWorkerForAutoAssign(target.key, params.backgroundOpen).catch(() => {});
        await sleep(300);
      }
      liveW = await this.waitWorkerComposerReady(
        target.key,
        target.accountId,
        target.email,
        params.readyTimeoutSec,
        isInterrupted,
      );
    }

    if (isInterrupted()) {
      return {
        ok: false,
        workerKey: target.key,
        email: target.email,
        employeeName: empNorm,
        wasOpen,
        promptSent: false,
        approvedCount: 0,
        buttonTexts: [],
        closedWindow: false,
        error: '任务已取消',
      };
    }

    if (!liveW) {
      const fallbackW = await this.findLiveWorkerForAssign(
        target.key,
        target.accountId,
        target.email,
      ).catch(() => null);
      if (fallbackW && fallbackW.browserOpen) {
        liveW = fallbackW;
      } else {
        let closedWindow = false;
        if (!wasOpen && params.autoCloseOpenedWindow) {
          await this.closeWorkersBrowsers([target.key], { protectOtherWork: true }).catch(() => {});
          closedWindow = true;
        }
        return {
          ok: false,
          workerKey: target.key,
          email: target.email,
          employeeName: empNorm,
          wasOpen,
          promptSent: false,
          approvedCount: 0,
          buttonTexts: [],
          closedWindow,
          error: `等待 ${params.readyTimeoutSec}s 页面未就绪（未连接 Muse 输入框）`,
        };
      }
    }

    // 等待网页水合聊天记录与审批卡 DOM
    await sleep(1800);
    if (isInterrupted()) {
      return {
        ok: false,
        workerKey: target.key,
        email: target.email,
        employeeName: empNorm,
        wasOpen,
        promptSent: false,
        approvedCount: 0,
        buttonTexts: [],
        closedWindow: false,
        error: '任务已取消',
      };
    }

    liveW =
      (await this.findLiveWorkerForAssign(target.key, target.accountId, target.email).catch(() => null)) ||
      liveW;

    let approvedCount = 0;
    let manualApprovedCount = 0;
    const buttonTexts: string[] = [];
    let promptSent = false;
    let lastApprovedAt = 0;
    let sawApprovalLock = Boolean(String(target.approvalHint || liveW?.approvalHint || '').trim());
    let manualApproveDetected = false;
    let internalClicking = false;
    let activeClientId = liveW?.clientId || target.clientId || '';

    const probeLiveState = async (
      w: MuseWorkerCard | null | undefined,
    ): Promise<{ hasApprovalLock: boolean; working: boolean; approvalHint: string }> => {
      if (!w) {
        return { hasApprovalLock: false, working: false, approvalHint: '' };
      }
      if (w.clientId) {
        const snap = await this.snapshotOf(w.clientId);
        if (snap) {
          const hint = String(snap.approvalHint || '').trim();
          return {
            hasApprovalLock: Boolean(hint),
            working: Boolean(snap.working || snap.typingBubble),
            approvalHint: hint,
          };
        }
      }
      const chromes = await this.listRunningChromes().catch(() => []);
      const wsUrl = await this.findMusePageWsUrlForWorker(w, chromes).catch(() => null);
      if (wsUrl) {
        const probed = (await evaluate(
          wsUrl,
          `(() => {
            const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
            let hint = lockEl ? (lockEl.innerText || lockEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
            if (!hint) {
              const cRoot = document.querySelector('[data-hatch-composer-root="true"]') || document.querySelector('[data-hatch-composer-chrome="true"]');
              if (cRoot) {
                const ct = (cRoot.innerText || cRoot.textContent || '').replace(/\\s+/g, ' ').trim();
                const lm = ct.match(/((?:\\d+|一|两|兩|二|三|多)\\s*[项項]?(?:任务|任務|工作|操作|请求|請求)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|(?:任务|任務|工作)?需要(?:审核|審核|检阅|檢閱|审阅|審閱|批准|核准)|(?:tasks?|items?|jobs?)\\s+needs?\\s+(?:review|approval)|approval\\s+required)/i);
                if (lm) hint = lm[0];
              }
            }
            if (!hint) {
              const allowRe = /^(允许|允許|核准|批准|准许|准許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|Allow|Allow once|Approve)$|^(始终允许|始終允許|总是允许|總是允許|一律允许|一律允許|永远允许|永遠允許|始终核准|始終核准|Always allow)/i;
              const roots = [
                document.querySelector('[data-hatch-composer-root="true"]'),
                document.querySelector('[data-hatch-chat-content="true"]'),
                document.querySelector('[role="dialog"]'),
              ].filter(Boolean);
              for (const root of roots) {
                const btns = Array.from(root.querySelectorAll('button, [role="button"]')).reverse();
                for (const b of btns) {
                  if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
                  const txt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
                  if (!txt || txt.length > 48 || !allowRe.test(txt)) continue;
                  const r = b.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) { hint = txt; break; }
                }
                if (hint) break;
              }
            }
            const typingEl = document.querySelector('[data-testid="hatch-chat-typing-indicator"], [aria-label*="正在输入"], [aria-label*="is typing"]');
            let typingBubble = false;
            if (typingEl) {
              const tr = typingEl.getBoundingClientRect();
              if (tr.width > 0 && tr.height > 0) typingBubble = true;
            }
            let composerStop = false;
            const cr = document.querySelector('[data-hatch-composer-chrome="true"]');
            if (cr) {
              for (const b of cr.querySelectorAll('button, [role="button"]')) {
                if (b.disabled) continue;
                const pel = (b.dataset && b.dataset.pelClick ? b.dataset.pelClick : '').trim();
                const aria = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
                if (pel === 'chat_stop_response' || /^(停止|停止任务|停止生成|停止回复|停止响应|Stop|Stop task|Stop generating|Stop response)$/i.test(aria)) {
                  const r = b.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) { composerStop = true; break; }
                }
              }
            }
            return { hasApprovalLock: Boolean(hint), working: typingBubble || composerStop, approvalHint: hint };
          })()`,
          2200,
        ).catch(() => null)) as {
          hasApprovalLock?: boolean;
          working?: boolean;
          approvalHint?: string;
        } | null;
        if (probed) {
          const hint = String(probed.approvalHint || '').trim();
          return {
            hasApprovalLock: Boolean(probed.hasApprovalLock || hint),
            working: Boolean(probed.working),
            approvalHint: hint,
          };
        }
      }
      const fallbackHint = String(w.approvalHint || '').trim();
      return {
        hasApprovalLock: Boolean(fallbackHint),
        working: Boolean(w.working || w.typingBubble),
        approvalHint: fallbackHint,
      };
    };

    const recordHit = (btnText: string, manualDetected = false) => {
      approvedCount += 1;
      if (manualDetected) manualApprovedCount += 1;
      buttonTexts.push(btnText || '允许');
      lastApprovedAt = Date.now();
      sawApprovalLock = false;
      manualApproveDetected = false;
      params.onApproved?.({
        approvedCount,
        buttonText: btnText || '允许',
        manualDetected,
      });
    };

    const onWsUpdate = (c: MusePluginClient) => {
      const matches =
        (activeClientId && c.id === activeClientId) ||
        (empNorm && (c.assignedEmployeeName === empNorm || c.detectedEmployee === empNorm));
      if (!matches) return;
      if (String(c.approvalHint || '').trim()) {
        sawApprovalLock = true;
      } else if (!internalClicking && sawApprovalLock && (c.working || c.typingBubble)) {
        manualApproveDetected = true;
      }
    };
    this.server.on('update', onWsUpdate);

    try {
      // 1) 打开后先立即检查一次是否已挂着现成「允许」弹窗
      internalClicking = true;
      const initialApprove = await this.tryPatrolApproveWorker(liveW, params.preferAlwaysAllow);
      internalClicking = false;
      if (initialApprove.clicked) {
        recordHit(initialApprove.buttonText || '允许', false);
      } else {
        const initLive = await probeLiveState(liveW);
        if (initLive.hasApprovalLock) {
          sawApprovalLock = true;
        } else if (manualApproveDetected || (sawApprovalLock && !initLive.hasApprovalLock && initLive.working)) {
          recordHit('手动点击允许（自动识别）', true);
        }
      }

      // 2) 若当前无现成弹窗，发送「E列唤醒话术」促使员工重新发起工具调用弹出审批卡
      const cleanPrompt = String(params.wakePrompt || '').trim();
      if (approvedCount === 0 && cleanPrompt) {
        // 如果员工刚好忙着，最多等 20 秒让其闲下来并同步盯梢弹窗
        const busyDeadline = Date.now() + 20_000;
        while (!isInterrupted() && Date.now() < busyDeadline) {
          const curLive = await probeLiveState(liveW);
          if (curLive.hasApprovalLock) sawApprovalLock = true;
          if (!curLive.working) break;
          internalClicking = true;
          const hitDuringWait = await this.tryPatrolApproveWorker(liveW, params.preferAlwaysAllow);
          internalClicking = false;
          if (hitDuringWait.clicked) {
            recordHit(hitDuringWait.buttonText || '允许', false);
            break;
          }
          if (manualApproveDetected || (sawApprovalLock && !curLive.hasApprovalLock && curLive.working)) {
            recordHit('手动点击允许（自动识别）', true);
            break;
          }
          await sleep(1500);
        }

        if (approvedCount === 0 && !isInterrupted()) {
          params.onStage?.('prompting', `正在发送唤醒消息以重新触发审批弹窗…`, {
            workerKey: target.key,
            email: target.email,
          });
          const sendRes = await this.sendPromptPayloadToWorker(liveW, cleanPrompt, []).catch((e: any) => ({
            ok: false,
            error: String(e?.message || e),
          }));
          if (sendRes.ok) {
            promptSent = true;
          } else {
            // 也许发送瞬间已被权限卡锁住输入框，再补一次点允许尝试
            internalClicking = true;
            const lockApprove = await this.tryPatrolApproveWorker(liveW, params.preferAlwaysAllow);
            internalClicking = false;
            if (lockApprove.clicked) {
              recordHit(lockApprove.buttonText || '允许', false);
            } else {
              const postSendLive = await probeLiveState(liveW);
              if (postSendLive.hasApprovalLock) {
                sawApprovalLock = true;
              } else if (
                manualApproveDetected ||
                (sawApprovalLock && !postSendLive.hasApprovalLock && postSendLive.working)
              ) {
                recordHit('手动点击允许（自动识别）', true);
              } else {
                let closedWindow = false;
                if (!wasOpen && params.autoCloseOpenedWindow) {
                  await this.closeWorkersBrowsers([target.key], { protectOtherWork: true }).catch(() => {});
                  closedWindow = true;
                }
                return {
                  ok: false,
                  workerKey: target.key,
                  email: target.email,
                  employeeName: empNorm,
                  wasOpen,
                  promptSent: false,
                  approvedCount: 0,
                  buttonTexts,
                  closedWindow,
                  error: `发送唤醒话术失败：${sendRes.error || '输入框未就绪'}`,
                };
              }
            }
          }
        }
      }

      // 3) 驻留盯梢循环：持续扫描「允许 / 始终允许」并识别手动抢点允许 + 连环审批卡
      const guardWindowMs =
        approvedCount > 0 && !promptSent ? 20_000 : Math.max(20, params.guardAfterPromptSec) * 1000;
      let guardDeadline = Date.now() + guardWindowMs;
      params.onStage?.(
        'guarding',
        approvedCount > 0
          ? `${manualApprovedCount > 0 ? '已识别手动允许' : '已点允许'}×${approvedCount}，继续盯梢连环弹窗…`
          : `已发送唤醒消息，盯梢等待弹窗出现（最长 ${Math.round(guardWindowMs / 1000)}s）…`,
        { workerKey: target.key, email: target.email },
      );

      while (!isInterrupted() && Date.now() < guardDeadline) {
        await sleep(1500);
        if (isInterrupted()) break;
        await this.maybeScanBridgeDuringAssign(1500);
        const curW =
          (await this.findLiveWorkerForAssign(target.key, target.accountId, target.email).catch(
            () => null,
          )) || liveW;
        if (curW?.clientId) activeClientId = curW.clientId;

        const cooledDown = Date.now() - lastApprovedAt >= 2800;
        if (cooledDown) {
          internalClicking = true;
          const res = await this.tryPatrolApproveWorker(curW, params.preferAlwaysAllow);
          internalClicking = false;
          if (res.clicked) {
            recordHit(res.buttonText || '允许', false);
            guardDeadline = Math.max(guardDeadline, Date.now() + 18_000);
            params.onStage?.('guarding', `✅ 已点击「${res.buttonText || '允许'}」×${approvedCount}，观察后续执行…`, {
              workerKey: target.key,
              email: target.email,
            });
            continue;
          }
        }

        const liveState = await probeLiveState(curW);
        if (liveState.hasApprovalLock || String(curW?.approvalHint || '').trim()) {
          sawApprovalLock = true;
        } else if (
          manualApproveDetected ||
          (sawApprovalLock && !liveState.hasApprovalLock && liveState.working)
        ) {
          recordHit('手动点击允许（自动识别）', true);
          guardDeadline = Math.max(guardDeadline, Date.now() + 12_000);
          params.onStage?.(
            'guarding',
            '✅ 检测到已手动点允许且员工开始干活，观察后续执行…',
            {
              workerKey: target.key,
              email: target.email,
            },
          );
          continue;
        }

        // 若已经成功授权且距离上次处理超过 10 秒、员工也已空闲，则可提前结束盯梢进入收尾
        if (approvedCount > 0 && Date.now() - lastApprovedAt >= 10_000) {
          if (!liveState.working) {
            break;
          }
        }
      }

      // 4) 收尾等待执行完毕 & 按配置关闭本次新打开的浏览器
      let closedWindow = false;
      if (params.autoCloseOpenedWindow && !wasOpen && !isInterrupted()) {
        if (approvedCount > 0) {
          params.onStage?.('closing', '已批准授权，等待员工完成收尾与回填后关闭窗口…', {
            workerKey: target.key,
            email: target.email,
          });
          const settleDeadline = Date.now() + 75_000;
          while (!isInterrupted() && Date.now() < settleDeadline) {
            await sleep(2000);
            const curW = await this.findLiveWorkerForAssign(
              target.key,
              target.accountId,
              target.email,
            ).catch(() => null);
            if (!curW) break;
            if (curW.clientId) activeClientId = curW.clientId;
            if (Date.now() - lastApprovedAt >= 2800) {
              internalClicking = true;
              const lateApprove = await this.tryPatrolApproveWorker(curW, params.preferAlwaysAllow);
              internalClicking = false;
              if (lateApprove.clicked) {
                recordHit(lateApprove.buttonText || '允许', false);
              }
            }
            const settleLive = await probeLiveState(curW);
            if (settleLive.hasApprovalLock || String(curW.approvalHint || '').trim()) {
              sawApprovalLock = true;
            } else if (
              manualApproveDetected ||
              (sawApprovalLock && !settleLive.hasApprovalLock && settleLive.working)
            ) {
              recordHit('手动点击允许（自动识别）', true);
            }
            if (!settleLive.working && Date.now() - lastApprovedAt >= 6000) {
              break;
            }
          }
          await sleep(3000);
        } else {
          await sleep(2000);
        }
        await this.closeWorkersBrowsers([target.key], { protectOtherWork: true }).catch(() => {});
        closedWindow = true;
      }

      return {
        ok: approvedCount > 0,
        workerKey: target.key,
        email: target.email,
        employeeName: empNorm,
        wasOpen,
        promptSent,
        approvedCount,
        manualApproved: manualApprovedCount > 0,
        buttonTexts,
        closedWindow,
        error:
          approvedCount > 0
            ? undefined
            : `已打开窗口${promptSent ? '并发出唤醒话术' : ''}，但等待期内未检测到「允许」弹窗`,
      };
    } finally {
      this.server.off('update', onWsUpdate);
    }
  }
}

export const musePoolManager = new MusePoolManager();

