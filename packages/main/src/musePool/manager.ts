import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { dialog } from 'electron';
import WebSocket from 'ws';
import { IPC } from '@main/IPC';
import { db } from '@main/db/DBServer';
import { lowDb } from '@main/lowdb';
import { getAccountMeta } from '@main/helpers/metaStore';
import { ensureBaseDataPath, getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { closeChromeProcess, emailToPidMap, isPidAlive, spawnFallbackOpen } from '@main/helpers/chromeOperator';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import { isBrowserPidProtected, protectBrowserPid, unprotectBrowserPid } from '@main/helpers/focusGuard';
import { isBackgroundLoginEnabled } from '@main/helpers/bringToFrontHelper';
import { autoOpenBrowserSwitcher } from '@main/helpers/browserSwitcherManager';
import { taskManager } from '@main/modules/taskManager';
import { listPages, evaluate, cdpSend, dismissChromeSigninModals } from '@main/flowPool/cdp';
import { MusePluginServer, MUSE_PLUGIN_PORT, type MusePluginClient } from './pluginServer';
import { MUSE_BRIDGE_SCRIPT, MUSE_BRIDGE_HOTPATCH_SCRIPT } from './museBridgeScript';
import { taskRecords } from './taskRecords';
import {
  DEFAULT_AUTO_ASSIGN_CONFIG,
  DEFAULT_BATCH_SEND_CONFIG,
  buildDefaultEmployeeOptions,
  computeNextTaskRunAt,
  loadMusePoolStore,
  normalizeDailyTime,
  sanitizeAutoAssignConfig,
  sanitizeBatchSendConfig,
  saveMusePoolStore,
  type MusePendingVerifyRecord,
  type MusePoolPersisted,
} from './store';
import {
  MUSE_UNGROUPED_ID,
  type MuseAccountGroup,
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
  const map = new Map<number, number>();
  if (process.platform === 'win32') return map;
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

function stripHiddenTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.filter((t) => t && typeof t === 'string' && !/^[\s\u200B]*ord:/i.test(t) && !t.startsWith('__ord_'));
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

function buildRespondApprovalExpr(decision: 'allow' | 'reject'): string {
  const mode = decision === 'reject' ? 'reject' : 'allow';
  return `(() => {
    const mode = ${JSON.stringify(mode)};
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
        if (!txt || txt.length > 28) continue;
        candidates.push({ btn: b, txt });
      }
    }
    const negRe = /(不允许|不允許|拒绝|拒絕|驳回|駁回|禁止|disallow|don't allow|deny|reject|decline)/i;
    if (mode === 'allow') {
      const primaryRe = /^(允许|允許|本次允许|本次允許|允许一次|允許一次|仅允许一次|僅允許一次|批准|同意|确认|確認|Allow|Allow once|Approve|Confirm)$/i;
      const alwaysRe = /^(始终允许|始終允許|总是允许|總是允許|Always allow)$/i;
      const containsAllowRe = /(允许|允許|\\ballow\\b)/i;
      const hit =
        candidates.find((c) => primaryRe.test(c.txt)) ||
        candidates.find((c) => alwaysRe.test(c.txt)) ||
        candidates.find((c) => containsAllowRe.test(c.txt) && !negRe.test(c.txt));
      if (hit) {
        hit.btn.click();
        return { ok: true, buttonText: hit.txt };
      }
      return { ok: false, error: '页面上未找到可点击的「允许」按钮（可能已处理）' };
    } else {
      const rejectRe = /^(拒绝|拒絕|不允许|不允許|驳回|駁回|Deny|Reject|Decline|Don't allow)$/i;
      const hit = candidates.find((c) => rejectRe.test(c.txt)) || candidates.find((c) => negRe.test(c.txt));
      if (hit) {
        hit.btn.click();
        return { ok: true, buttonText: hit.txt };
      }
      return { ok: false, error: '页面上未找到可点击的「拒绝」按钮（可能已处理）' };
    }
  })()`;
}

async function cdpUploadAndSendToMuse(
  wsUrl: string,
  localFiles: string[],
  text: string,
  timeoutMs = 24_000,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const finish = (res: { ok: boolean; error?: string }) => {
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

            const findComposer = () => {
              const sels = [
                'textarea[data-hatch-composer-prehydration-input="true"]',
                '[data-hatch-composer-chrome="true"] textarea',
                '[data-hatch-composer-chrome="true"] [contenteditable="true"]',
                'textarea',
                '[role="textbox"][contenteditable="true"]',
              ];
              for (const s of sels) {
                const list = document.querySelectorAll(s);
                for (const el of list) {
                  const r = el.getBoundingClientRect();
                  if (r.width > 40 && r.height > 12) return el;
                }
              }
              return null;
            };

            const input = findComposer();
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
                  /附加|上传|添加文件|图片|语音|麦克风|录音|停止|移除|删除|关闭|取消|Attach|Upload|Voice|Mic|Stop|Remove|Delete|Close|Cancel/i.test(label)
                ) {
                  continue;
                }
                if (pel === 'chat_tap_send' || b.type === 'submit' || /发送|Send|Submit/i.test(label)) {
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

            let sendBtn = null;
            for (let attempt = 0; attempt < 65; attempt++) {
              sendBtn = findReadySendBtn(attempt >= 4);
              if (sendBtn) break;
              await sleepMs(200);
            }

            if (!sendBtn) {
              const lockEl = document.querySelector('[data-hatch-composer-lock-status]');
              if (lockEl && (lockEl.innerText || '').trim()) {
                return { ok: false, error: '当前窗口处于「需要批准」暂停状态，请先点击允许后再发图' };
              }
              return { ok: false, error: '图片已填入，但等待发送按钮解锁超时（可切窗口查看）' };
            }

            sendBtn.click();
            await sleepMs(260);
            if (cleanText && input && (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') && input.value.trim() === cleanText.trim()) {
              const evInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
              input.dispatchEvent(new KeyboardEvent('keydown', evInit));
              input.dispatchEvent(new KeyboardEvent('keyup', evInit));
            }
            return { ok: true };
          })()`,
        });

        const val = evalRes?.result?.value;
        if (val?.ok) {
          finish({ ok: true });
        } else {
          finish({ ok: false, error: val?.error || evalRes?.exceptionDetails?.text || '图片发送未确认' });
        }
      } catch (e: any) {
        finish({ ok: false, error: String(e?.message || e || '图片上传失败') });
      }
    });
  });
}

class MusePoolManager {
  private server = new MusePluginServer();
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

  constructor() {
    taskRecords.setOnChange(() => this.scheduleEmit());
    this.hydrateInstanceMapFromBindings();
    this.server.on('connect', (c: MusePluginClient) => {
      this.resolvingClients.add(c.id);
      this.scheduleBatchResolveClients();
      this.scheduleEmit();
    });
    this.server.on('update', (c: MusePluginClient) => {
      const meta = this.clientMeta.get(c.id);
      if (!meta || (!meta.accountId && !meta.userDataDir)) {
        this.tryFastBindClient(c);
        if (!this.clientMeta.get(c.id)?.pid) {
          this.scheduleBatchResolveClients();
        }
      }
      this.syncSavedEmployeeToClient(c);
      void this.tryAutoConfirmPendingVerifyForClient(c);
      this.scheduleEmit();
    });
    this.server.on('disconnect', (c: MusePluginClient) => {
      this.resolvingClients.delete(c.id);
      this.clientMeta.delete(c.id);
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

  async ensureStarted(): Promise<void> {
    if (!this.started) {
      this.started = true;
      const res = await this.server.start();
      this.serverError = res.ok ? '' : (res.error || '启动失败');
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
    }
    await this.scanAndBridgeOpenBrowsers().catch(() => {});
  }

  private scheduleEmit() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(async () => {
      this.emitTimer = null;
      try {
        const st = await this.getState();
        IPC.send('musePoolStateChange', st);
      } catch {}
    }, 260);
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
    if (process.platform === 'win32') return [];
    const now = Date.now();
    if (!forceRefresh && this.chromesCache && now - this.chromesCache.at < 3000) {
      return this.chromesCache.list;
    }
    if (this.chromesPending) return this.chromesPending;

    this.chromesPending = (async () => {
      try {
        const out = await execText('/bin/ps', ['-ax', '-o', 'pid=,command='], 6000);
        const list = this.parseChromesFromPsLines(out.split('\n'));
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
                const approvalHint = lockEl ? (lockEl.innerText || lockEl.textContent || '').replace(/\\s+/g, ' ').trim() : '';
                let approvalDetail = '';
                if (approvalHint) {
                  const allowRe = /^(允许|本次允许|允许一次|仅允许一次|始终允许|批准|同意|Allow|Allow once|Always allow|Approve)$/i;
                  const chatRoot = document.querySelector('[data-hatch-chat-content="true"]') || document.body;
                  const allBtns = Array.from(chatRoot.querySelectorAll('button, [role="button"]')).reverse();
                  for (const b of allBtns) {
                    const br = b.getBoundingClientRect();
                    if (br.width <= 0 || br.height <= 0) continue;
                    const bt = (b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
                    if (bt && bt.length <= 18 && allowRe.test(bt)) {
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
              if (this.store.settings.autoApproveRequests && now - (this.lastAutoApproveAtByPid.get(ch.pid) || 0) >= 4500) {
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
        const data = { accounts, metaMap, categories, dirToAcc, dirLowerToAcc, folderToAcc, emailToAcc };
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

        const [portToHelperPid, psOut, lookup] = await Promise.all([
          listClientPidsOnMusePort(),
          process.platform === 'win32'
            ? Promise.resolve('')
            : execText('/bin/ps', ['-ax', '-o', 'pid=,ppid=,command='], 8000),
          this.buildAccountLookup(),
        ]);

        const psLines = psOut ? psOut.split('\n') : [];
        if (psLines.length > 0) {
          this.chromesCache = { at: Date.now(), list: this.parseChromesFromPsLines(psLines) };
        }

        const procMap = new Map<number, { ppid: number; cmd: string }>();
        for (const line of psLines) {
          const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
          if (!m) continue;
          const pid = Number(m[1]);
          const ppid = Number(m[2]);
          if (pid > 0) {
            procMap.set(pid, { ppid, cmd: m[3] || '' });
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
              userDataDir = (dirMatch[1] || dirMatch[2] || dirMatch[3] || '').trim().replace(/\/+$/, '');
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
    const saved = (lowDb.get('groups').value() as string[]) || [];
    const set = new Set<string>();
    for (const g of saved) {
      if (g && typeof g === 'string' && !/^[\s\u200B]*ord:/i.test(g) && !g.startsWith('__ord_')) {
        set.add(g);
      }
    }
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

  async getState(opts?: { includeAllKnownOffline?: boolean; includeAllAccounts?: boolean }): Promise<MusePoolState> {
    if (!this.started) {
      await this.ensureStarted();
    }
    const includeAllOffline = Boolean(opts?.includeAllKnownOffline || opts?.includeAllAccounts);
    const includeAllAccounts = Boolean(opts?.includeAllAccounts);

    const [{ accounts, metaMap, categories, dirToAcc, dirLowerToAcc, folderToAcc }, chromes] = await Promise.all([
      this.buildAccountLookup(),
      this.listRunningChromes(),
    ]);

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
      // 刚连入且正在异步批量解析归属进程的新标签页（<4秒内）若尚未匹配上账号，暂不作为独立「外部浏览器」吐出，彻底杜绝闪烁与假冲突
      const meta = this.clientMeta.get(c.id);
      const resolvedAccId =
        meta?.accountId ??
        (meta?.userDataDir ? dirToResolvedAccId.get(meta.userDataDir.toLowerCase()) : undefined) ??
        (meta?.pid ? pidToAccId.get(meta.pid) : undefined) ??
        (c.instanceId ? instToAccId.get(c.instanceId) : undefined);

      if (resolvedAccId != null) {
        const arr = tabsByAccountId.get(resolvedAccId) || [];
        arr.push(c);
        tabsByAccountId.set(resolvedAccId, arr);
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

    const { sourceMode, selectedCategory, showOfflineInCategory, sortBy } = this.store.settings;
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
      const pid = cMeta?.pid || openPidByAccId.get(acc.id);
      const browserOpen = !!pid;
      const online = !!c;
      const remembered = this.store.rememberedWorkers[key];

      // 在分类模式下，若用户关闭了「显示未打开账号」且该账号既未在线也未打开浏览器，则跳过
      if (!forceIncludeOffline && !online && sourceMode === 'category' && !showOfflineInCategory && !browserOpen) {
        return;
      }

      const accMeta = metaMap[acc.id] || { tags: [], note: '' };
      const tags = stripHiddenTags(accMeta.tags);
      const noteText = cleanHtmlNote(accMeta.note);

      const manual = this.getManualEmployeeFor({
        accountId: acc.id,
        email: acc.email,
        instanceId: c?.instanceId,
        userDataDir: cMeta?.userDataDir,
      });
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
        noteText,
        pid,
        online,
        browserOpen,
        working: act.working,
        typingBubble: act.typingBubble,
        workingSince: act.workingSince,
        approvalHint: act.approvalHint,
        approvalDetail: act.approvalDetail,
        hasComposer: c?.hasComposer || false,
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
        autoAssignStage: this.autoAssignStageByKey.get(key) || this.batchSendStageByKey.get(key),
        messages: c?.messages || [],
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
        const manual = this.getManualEmployeeFor({
          instanceId: c.instanceId,
          userDataDir: meta?.userDataDir,
        });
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
          noteText: '',
          online: true,
          browserOpen: true,
          working: act.working,
          typingBubble: act.typingBubble,
          workingSince: act.workingSince,
          approvalHint: act.approvalHint,
          approvalDetail: act.approvalDetail,
          hasComposer: c.hasComposer,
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
          autoAssignStage: this.autoAssignStageByKey.get(key) || this.batchSendStageByKey.get(key),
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
          const manual = this.getManualEmployeeFor({ userDataDir: rem.userDataDir });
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
            noteText: '',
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
            autoAssignStage: this.autoAssignStageByKey.get(rem.key),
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

    const catStatsMap = new Map<string, { total: number; online: number }>();
    for (const acc of accounts) {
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
        total: accounts.length,
        online: accounts.filter((a) => tabsByAccountId.has(a.id)).length,
      },
      ...categories.map((cat) => ({
        name: cat,
        total: catStatsMap.get(cat)?.total || 0,
        online: catStatsMap.get(cat)?.online || 0,
      })),
    ];

    return {
      serverListening: this.server.listening,
      serverPort: MUSE_PLUGIN_PORT,
      serverError: this.serverError || undefined,
      settings: { ...this.store.settings },
      groups: [...(this.store.groups || [])],
      groupSentLogs: clonedSentLogs,
      categories,
      softwareCategoryStats,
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

      // 编辑已有分组时：原先在本组但此次未勾选的账号，移回「未分组」
      if (existingIdx >= 0) {
        for (const w of currentState.workers) {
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
    targetWorkers: MuseWorkerCard[],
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
      const rem = this.store.rememberedWorkers?.[key];
      let ch = w.pid ? chromes.find((c) => c.pid === w.pid) : undefined;
      if (!ch && rem?.userDataDir) {
        ch = chromes.find((c) => c.userDataDir === rem.userDataDir);
      }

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
      const state = await this.getState({ includeAllKnownOffline: true });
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
        const state = await this.getState({ includeAllKnownOffline: true });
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
    const groupWorkers = state.workers.filter((w) => (w.groupId || MUSE_UNGROUPED_ID) === taskGroupId);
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
  ): Promise<{
    okCount: number;
    results: Array<{ key: string; employeeName: string; ok: boolean; buttonText?: string; error?: string }>;
  }> {
    const state = await this.getState();
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const chromes = await this.listRunningChromes();
    const mode: 'allow' | 'reject' = decision === 'reject' ? 'reject' : 'allow';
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
          clickRes = await evaluate(wsUrl, buildRespondApprovalExpr(mode), 5000);
        } else if (w.clientId) {
          clickRes = await this.server.call(w.clientId, 'respond_approval', { decision: mode }, 8000);
        } else {
          clickRes = { ok: false, error: '该窗口未在线或无法连接调试通道' };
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
        if (w.clientId) {
          const targetClient = this.server.clients.get(w.clientId);
          if (targetClient) targetClient.lastActiveAt = Date.now();
        }
        taskRecords.setStage(runId, key, '正在发送消息…');
        const baseSnap = await this.snapshotOf(w.clientId);
        const baseMsgs: Array<{ id: string; role: string; text: string }> =
          (baseSnap && Array.isArray(baseSnap.messages) ? baseSnap.messages : w.messages) || [];

        let res: { ok?: boolean; error?: string } | null = null;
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
            res = await this.server.call(
              w.clientId,
              'send_prompt',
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
          res = await this.server.call(w.clientId, 'send_prompt', { text: cleanText }, 15_000);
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
          // 三步确认（后台进行，不拖慢群发）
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
            baselineMsgIds: new Set(baseMsgs.map((m) => m.id)),
            baselineCount: baseMsgs.length,
          })
            .then((conf) => {
              const steps = { cleared: true, appeared: conf.appeared || conf.started, started: conf.started };
              if (conf.started) taskRecords.update(runId, key, { status: 'started', steps });
              else if (conf.appeared)
                taskRecords.update(runId, key, {
                  status: 'sent_no_response',
                  reason: '对话里已出现这条消息，但 15 秒内 Muse 没开始执行',
                  steps,
                });
              else taskRecords.update(runId, key, { status: 'failed', reason: '输入框清空了，但对话里没出现这条消息', steps });
            })
            .catch(() => {});
        } else {
          const nowSnap = await this.snapshotOf(w.clientId);
          const museBusy = Boolean(nowSnap ? nowSnap.working || nowSnap.typingBubble : w.working);
          let err = String(res?.error || '发送未确认');
          if (museBusy && preparedImages.length === 0 && cleanText) {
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
      // 2. macOS 原生激活对应进程窗口到最前
      if (process.platform === 'darwin') {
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

    let openedMap: Record<number, number> = {};
    if (opts?.background) {
      // 批量/定时后台打开：隐藏启动 + 焦点保安，不铺满屏幕、不抢焦点
      try {
        await db.Account.updateAccountsInBulk(validIds.map((id) => ({ id, lastOpenedTimestamp: Date.now() }))).catch(() => {});
        const res = await spawnFallbackOpen(validIds, emailOf, urlMap, { background: true });
        if (res) Object.assign(openedMap, res);
        for (const [id, pid] of Object.entries(openedMap)) {
          taskManager.registerExternalBrowser(accById.get(Number(id)), pid);
        }
      } catch {}
    } else {
      try {
        const res = await taskManager.openBrowsersByIds(validIds, urlMap);
        if (res) Object.assign(openedMap, res);
      } catch {}

      const missed = validIds.filter((id) => !openedMap[id]);
      if (missed.length) {
        await sleep(1000);
        const fb = await spawnFallbackOpen(missed, emailOf, urlMap);
        if (fb) Object.assign(openedMap, fb);
      }
    }

    const openedCount = Object.keys(openedMap).length;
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

    const state = await this.getState({ includeAllKnownOffline: true });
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
            if (activateOsWindow && process.platform === 'darwin') {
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
      if (userDataDir && process.platform === 'darwin') {
        try {
          const child = spawn(
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            [`--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', targetUrl],
            { detached: true, stdio: 'ignore' },
          );
          child.unref();
          opened++;
          openedKeys.push(key);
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

    const state = await this.getState({ includeAllKnownOffline: true });
    const workerByKey = new Map(state.workers.map((w) => [w.key, w]));
    const chromes = await this.listRunningChromes(true);

    const accIdsToClose = new Set<number>();
    const pidsToClose = new Set<number>();
    const emailsClosed = new Map<number, string>();
    let closedTabsOnly = 0;
    let skippedOtherWork = 0;

    for (const key of chunkKeys) {
      const w = workerByKey.get(key);
      const rem = this.store.rememberedWorkers?.[key];
      const accId = w?.accountId ?? rem?.accountId ?? (key.startsWith('acc:') ? Number(key.slice(4)) : undefined);
      const email = (w?.email || rem?.email || '').trim();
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
      closed: Math.max(pidsToClose.size, accIdsToClose.size),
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

  /** 从「已记住员工」记录中移除某个不再需要的离线记录（不影响软件原账号库） */
  async forgetRememberedWorker(key: string): Promise<MusePoolState> {
    if (this.store.rememberedWorkers && key in this.store.rememberedWorkers) {
      delete this.store.rememberedWorkers[key];
      saveMusePoolStore(this.store);
    }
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
              if (totalBytes <= 2 * 1024 * 1024) {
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
        if (w.manualEmployeeName || w.pendingVerifyEmployeeName) continue;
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

  private async findLiveWorkerForAssign(
    key: string,
    accountId?: number,
    email?: string,
  ): Promise<MuseWorkerCard | undefined> {
    const st = await this.getState({ includeAllAccounts: true });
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
          if (!background && process.platform === 'darwin') {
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
    if (userDataDir && process.platform === 'darwin') {
      try {
        const port = await (await import('get-port')).default();
        const child = spawn(
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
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
      if (!w) continue;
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

          const baseSnap = await this.server
            .call(readyClientId, 'get_snapshot', {}, 2800)
            .catch(() => null);
          const baseMessages: Array<{ id: string; role: string; text: string }> =
            (baseSnap?.ok && Array.isArray(baseSnap.data?.messages) ? baseSnap.data.messages : curW?.messages) || [];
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
              return snapMsgs.some((m) => {
                if (m.role !== 'user') return false;
                const txt = String(m.text || '');
                if (!txt.includes(assignedEmp)) return false;
                return !baselineMsgIds.has(m.id) || snapMsgs.length > baseMessages.length;
              });
            } catch {
              return false;
            }
          };

          let sendRes = await this.server
            .call(readyClientId, 'send_prompt', { text: promptText }, 15_000)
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
              sendRes = await this.server
                .call(retryClientId, 'send_prompt', { text: promptText }, 15_000)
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
            const isWorking = Boolean(snap ? snap.working : liveW?.working);
            const isTyping = Boolean(snap ? snap.typingBubble : liveW?.typingBubble);
            const hasApproval = Boolean((snap ? snap.approvalHint : liveW?.approvalHint) || '');

            // 查找发送之后新增的最新一条 assistant 回复
            let newAssistantText = '';
            const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
            if (lastMsg?.role === 'assistant') {
              if (!baselineMsgIds.has(lastMsg.id)) {
                newAssistantText = (lastMsg.text || '').trim();
              } else if (
                msgs.length > baseMessages.length &&
                (lastMsg.text || '').trim() !== baselineLastAssistant.trim()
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
          if (!replyConfirmed && !isInterrupted() && cfg.reloadAndFollowupOnTimeout !== false) {
            didReloadFollowup = true;
            updateStage(
              'reloading',
              `超过 ${cfg.replyTimeoutSec}s 未回复，正在刷新页面并追问 ${assignedEmp} 是否收到…`,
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
            );

            if (reloadedW?.clientId && !isInterrupted()) {
              updateStage(
                'waiting_followup',
                `页面已刷新，正在追问是否收到 ${assignedEmp}…`,
                assignedEmp,
              );
              const snapAfterReload = await this.server
                .call(reloadedW.clientId, 'get_snapshot', {}, 2500)
                .catch(() => null);
              const postMsgs: Array<{ id: string; role: string; text: string }> =
                (snapAfterReload?.ok && Array.isArray(snapAfterReload.data?.messages)
                  ? snapAfterReload.data.messages
                  : reloadedW.messages) || [];
              const postBaselineIds = new Set(postMsgs.map((m) => m.id));
              const postLastAssistant =
                [...postMsgs].reverse().find((m) => m.role === 'assistant')?.text || '';

              const followPrompt = `请问你收到我刚才发给你的固定工号 ${assignedEmp} 了吗？如果收到了请立即回复确认一下（只需要回复：“记住了，我是${assignedEmp}”）。`;
              const followSendRes = await this.server
                .call(reloadedW.clientId, 'send_prompt', { text: followPrompt }, 15_000)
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
                  isInterrupted,
                  onProgress: (msg) =>
                    updateStage('waiting_followup', `[刷新追问 ${assignedEmp}] ${msg}`, assignedEmp),
                });
                if (followRes.replied) {
                  replyConfirmed = true;
                  confirmedPreview = `刷新追问后已回复：${followRes.preview || '（已确认）'}`;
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
    if (
      (entry.status === 'timeout_closed' ||
        entry.status === 'failed' ||
        entry.status === 'skipped' ||
        entry.status === 'no_response') &&
      entry.key
    ) {
      const list = this.batchSendJob.retryableKeys || [];
      if (!list.includes(entry.key)) {
        this.batchSendJob.retryableKeys = [...list, entry.key];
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
    switch (entry.status) {
      case 'replied':
      case 'followup_replied':
        taskRecords.update(runId, entry.key, {
          status: 'replied',
          reply: detail.replace(/^(刷新追问后已回复|已收到回复)[：:]\s*/, '').slice(0, 160),
          steps: { cleared: true, appeared: true, started: true },
        });
        break;
      case 'started':
        taskRecords.update(runId, entry.key, { status: 'started', steps: { cleared: true, appeared: true, started: true } });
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
    baselineMsgIds: Set<string>;
    baselineCount: number;
    waitMs?: number;
    isInterrupted?: () => boolean;
  }): Promise<{ appeared: boolean; started: boolean }> {
    const norm = (s: string) => String(s || '').replace(/\s+/g, '');
    const needle = norm(params.text).slice(0, 16);
    const deadline = Date.now() + (params.waitMs ?? 15_000);
    let appeared = false;
    while (Date.now() < deadline && !params.isInterrupted?.()) {
      await sleep(800);
      const live = await this.findLiveWorkerForAssign(params.key, params.accountId, params.email).catch(() => null);
      const snap = await this.snapshotOf(live?.clientId || params.clientId);
      const msgs: Array<{ id: string; role: string; text: string }> =
        (snap && Array.isArray(snap.messages) ? snap.messages : live?.messages) || [];
      const grew = msgs.length > params.baselineCount;
      const newMsgs = msgs.filter((m) => !params.baselineMsgIds.has(m.id));
      if (!appeared) {
        appeared = msgs.some((m, idx) => {
          if (m.role !== 'user') return false;
          const isNew = !params.baselineMsgIds.has(m.id) || (grew && idx >= params.baselineCount);
          if (!isNew) return false;
          if (!needle) return true;
          const t = norm(m.text);
          return t.includes(needle) || needle.includes(t.slice(0, 16));
        });
      }
      // 必须先真正确认「② 对话里出现这条新消息」，才能认定「③ Muse 开始执行」；
      // 且不能回退到 live?.working（其中包含 optimisticWorkingUntilByKey 假状态）
      const pageWorking = Boolean(snap && (snap.working || snap.typingBubble));
      const newAssistant = newMsgs.some((m) => m.role === 'assistant');
      const started = appeared && (pageWorking || newAssistant);
      if (started) return { appeared: true, started: true };
    }
    return { appeared, started: false };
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
  }): Promise<{
    status: 'started' | 'sent_no_response' | 'failed';
    reason?: string;
    clientId?: string;
    sentAt?: number;
    baselineMsgIds: Set<string>;
    baselineCount: number;
    baselineLastAssistant: string;
  }> {
    const stage = (s: string) => {
      params.onStage?.(s);
      taskRecords.update(params.runId, params.key, { status: 'running', stage: s });
    };
    let w = params.w;
    let baseSnap = await this.snapshotOf(w.clientId);
    let baseMsgs: Array<{ id: string; role: string; text: string }> =
      (baseSnap && Array.isArray(baseSnap.messages) ? baseSnap.messages : w.messages) || [];
    const makeBaseline = () => ({
      baselineMsgIds: new Set(baseMsgs.map((m) => m.id)),
      baselineCount: baseMsgs.length,
      baselineLastAssistant: [...baseMsgs].reverse().find((m) => m.role === 'assistant')?.text || '',
    });

    stage('正在发送消息…');
    let res = await this.sendPromptPayloadToWorker(w, params.text, params.preparedImages).catch((e: any) => ({
      ok: false,
      error: String(e?.message || e),
    }));

    if (!res?.ok) {
      const nowSnap = await this.snapshotOf(w.clientId);
      const busy = Boolean(nowSnap ? nowSnap.working || nowSnap.typingBubble : w.working);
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
        if (!res?.ok) {
          return { status: 'failed', reason: this.friendlySendError(res?.error, false), clientId: w.clientId, ...makeBaseline() };
        }
      } else {
        return { status: 'failed', reason: this.friendlySendError(res?.error, busy), clientId: w.clientId, ...makeBaseline() };
      }
    }

    // 第 ① 步通过：输入框已清空
    const sentAt = Date.now();
    taskRecords.update(params.runId, params.key, {
      status: 'running',
      stage: '已发送，确认对话里是否出现消息…',
      steps: { cleared: true, appeared: false, started: false },
    });
    params.onStage?.('已发送，确认对话里是否出现消息…');
    const baseline = makeBaseline();
    const conf = await this.confirmMuseSendStarted({
      key: params.key,
      accountId: params.accountId,
      email: params.email,
      clientId: w.clientId || '',
      text: params.text,
      baselineMsgIds: baseline.baselineMsgIds,
      baselineCount: baseline.baselineCount,
      waitMs: params.confirmWaitMs,
      isInterrupted: params.isInterrupted,
    });
    const steps = { cleared: true, appeared: conf.appeared, started: conf.started };
    if (conf.started) {
      this.optimisticWorkingUntilByKey.set(params.key, Date.now() + 3500);
      taskRecords.update(params.runId, params.key, { status: 'started', steps });
      return { status: 'started', clientId: w.clientId, sentAt, ...baseline };
    }
    if (conf.appeared) {
      const reason = `对话里已出现这条消息，但 ${Math.round((params.confirmWaitMs ?? 15_000) / 1000)} 秒内 Muse 没开始执行`;
      taskRecords.update(params.runId, params.key, { status: 'sent_no_response', reason, steps });
      return { status: 'sent_no_response', reason, clientId: w.clientId, sentAt, ...baseline };
    }
    const reason = '输入框清空了，但对话里没出现这条消息';
    taskRecords.update(params.runId, params.key, { steps });
    return { status: 'failed', reason, clientId: w.clientId, sentAt, ...baseline };
  }

  /** 获取某个账号卡片的执行记录（展开时调用） */
  getTaskHistory(key: string) {
    return taskRecords.getHistory(String(key || ''));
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
        if (hit && !seenKeys.has(hit.key)) {
          seenKeys.add(hit.key);
          rawTargets.push(hit);
        }
      }
      for (const empTok of cleanEmployeeIds) {
        const normalized = empTok.replace(/^员工\s+/, '员工');
        const hits = workerByEmpToken.get(normalized) || workerByEmpToken.get(empTok) || [];
        for (const hit of hits) {
          if (!seenKeys.has(hit.key)) {
            seenKeys.add(hit.key);
            rawTargets.push(hit);
          }
        }
      }
    } else if (cleanCategories.length > 0) {
      const wantAll = cleanCategories.includes('__ALL__');
      rawTargets = state.workers.filter((w) =>
        wantAll ? w.accountId != null : cleanCategories.some((cat) => w.tags.includes(cat)),
      );
    } else {
      const dedupKeys = Array.from(
        new Set((Array.isArray(payload?.targetKeys) ? payload.targetKeys : []).filter(Boolean)),
      );
      rawTargets = dedupKeys
        .map((k) => workerByKey.get(k))
        .filter((w): w is MuseWorkerCard => Boolean(w));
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
      sourceLabel: payload?.source === 'resend' ? '重发' : cfg.noWaitReply ? '滑窗群发·发完就走' : '滑窗群发',
    });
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
      message: `已启动滑动并发群发（共 ${queue.length} 个账号，并发 ${cfg.concurrency} 个窗口）`,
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

  private async waitWorkerComposerReady(
    key: string,
    accountId: number | undefined,
    email: string,
    readyTimeoutSec: number,
    isInterrupted: () => boolean,
  ): Promise<MuseWorkerCard | null> {
    const deadline = Date.now() + readyTimeoutSec * 1000;
    while (Date.now() < deadline && !isInterrupted()) {
      await this.maybeScanBridgeDuringAssign(1500);
      const w = await this.findLiveWorkerForAssign(key, accountId, email);
      if (w?.online && w?.hasComposer && w?.clientId) {
        return w;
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
        return this.server.call(
          w.clientId,
          'send_prompt',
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
      return this.server.call(w.clientId, 'send_prompt', { text }, 15_000);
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
    isInterrupted: () => boolean;
    onProgress: (text: string) => void;
  }): Promise<{ replied: boolean; preview: string }> {
    const {
      key,
      accountId,
      email,
      initialClientId,
      sentAt,
      waitSec,
      baselineMsgIds,
      baselineCount,
      baselineLastAssistant,
      isInterrupted,
      onProgress,
    } = params;

    const deadline = sentAt + waitSec * 1000;
    let trackedReplyText = '';
    let replyStableSince = 0;

    await sleep(1200);

    while (Date.now() < deadline && !isInterrupted()) {
      await this.maybeScanBridgeDuringAssign(2200);
      const liveW = await this.findLiveWorkerForAssign(key, accountId, email);
      const activeClientId = liveW?.clientId || initialClientId;
      const snapRes = activeClientId
        ? await this.server.call(activeClientId, 'get_snapshot', {}, 2500).catch(() => null)
        : null;
      const snap = snapRes?.ok && snapRes.data ? snapRes.data : null;

      const msgs: Array<{ id: string; role: string; text: string }> =
        (snap && Array.isArray(snap.messages) ? snap.messages : liveW?.messages) || [];
      const isWorking = Boolean(snap ? snap.working : liveW?.working);
      const isTyping = Boolean(snap ? snap.typingBubble : liveW?.typingBubble);
      const hasApproval = Boolean((snap ? snap.approvalHint : liveW?.approvalHint) || '');

      if (hasApproval && this.store.settings.autoApproveRequests) {
        await this.respondToApproval([key], 'allow').catch(() => {});
      }

      let newAssistantText = '';
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      if (lastMsg?.role === 'assistant') {
        if (!baselineMsgIds.has(lastMsg.id)) {
          newAssistantText = (lastMsg.text || '').trim();
        } else if (
          msgs.length > baselineCount &&
          (lastMsg.text || '').trim() !== baselineLastAssistant.trim()
        ) {
          newAssistantText = (lastMsg.text || '').trim();
        }
      }

      const elapsedSec = Math.max(1, Math.round((Date.now() - sentAt) / 1000));
      if (newAssistantText) {
        if (newAssistantText !== trackedReplyText) {
          trackedReplyText = newAssistantText;
          replyStableSince = Date.now();
        }
        const stableMs = Date.now() - replyStableSince;
        if (!isWorking && !isTyping && !hasApproval) {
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
    queue: Array<{ key: string; accountId?: number; email: string; employeeName?: string; wasOpen: boolean }>,
    allTargets: MuseWorkerCard[],
    text: string,
    preparedImages: PreparedMuseImage[],
    groupId: string | undefined,
    cfg: MuseBatchSendConfig,
  ): Promise<void> {
    const slotCount = Math.min(cfg.concurrency, queue.length);
    const runId = this.batchSendJob?.runId;
    const promptSummary =
      preparedImages.length > 0
        ? `${preparedImages.length > 1 ? `[🖼️ 图片×${preparedImages.length}]` : '[🖼️ 图片]'}${text ? ` ${text}` : ''}`
        : text;

    const runSlotWorker = async (slotIndex: number) => {
      if (slotIndex > 1) {
        await sleep((slotIndex - 1) * 750);
      }

      while (!this.batchSendAbort) {
        const item = queue.shift();
        if (!item) break;
        taskRecords.refreshQueuePositions(runId, queue.map((q) => q.key));

        this.batchSendSkipKeys.delete(item.key);
        const slotStartedAt = Date.now();
        const isInterrupted = () => this.batchSendAbort || this.batchSendSkipKeys.has(item.key);

        const updateStage = (
          phase: MuseBatchSendSlotStatus['phase'],
          stageText: string,
        ) => {
          this.setBatchSendWorkerStage(item.key, stageText);
          taskRecords.setStage(runId, item.key, stageText);
          this.upsertBatchSendSlot(
            {
              slotIndex,
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              wasOpen: item.wasOpen,
              phase,
              stageText,
              startedAt: slotStartedAt,
            },
            slotIndex,
          );
        };

        try {
          // 阶段 1：确保窗口打开并就绪
          updateStage('opening', item.wasOpen ? '检查已打开窗口…' : '正在后台打开浏览器并等待就绪…');
          let readyW: MuseWorkerCard | null | undefined = await this.findLiveWorkerForAssign(
            item.key,
            item.accountId,
            item.email,
          );
          if (!readyW?.online || !readyW?.hasComposer || !readyW?.clientId) {
            const openRes = await this.openWorkerForAutoAssign(item.key, cfg.backgroundOpen);
            if (!openRes.opened) {
              if (this.batchSendJob) {
                this.batchSendJob.done++;
                this.batchSendJob.failedCount++;
              }
              this.pushBatchSendLog({
                key: item.key,
                email: item.email,
                employeeName: item.employeeName,
                status: 'failed',
                detail: openRes.error || '打开窗口失败',
              });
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
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              if (wasSkipped) this.batchSendJob.skippedCount++;
              else this.batchSendJob.failedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: wasSkipped ? 'skipped' : 'failed',
              detail: wasSkipped ? '已跳过等待就绪' : `等待网页输入框就绪超时 (${cfg.readyTimeoutSec}s)`,
            });
            if (!item.wasOpen && cfg.closeOnFinalTimeout) {
              updateStage('closing', '未就绪超时，自动关闭窗口…');
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
            continue;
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
            isInterrupted,
            onStage: (st) => updateStage('sending', st),
          });
          if (sendResult.status === 'failed') {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.failedCount++;
            }
            this.sendStatusMap.set(item.key, {
              lastSendError: sendResult.reason || '发送失败',
              lastSentAt: Date.now(),
            });
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'failed',
              detail: `发送失败：${sendResult.reason || '未知错误'}`,
            });
            if (!item.wasOpen && cfg.closeOnFinalTimeout) {
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
            continue;
          }

          const sentAt = sendResult.sentAt || Date.now();
          this.sendStatusMap.set(item.key, {
            lastSentText: promptSummary.slice(0, 120),
            lastSentAt: sentAt,
          });

          // 发完就走：已确认 Muse 开始执行（或消息已出现在对话里）就关窗换下一个，不等回复
          if (cfg.noWaitReply) {
            const startedOk = sendResult.status === 'started';
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              if (startedOk) this.batchSendJob.startedCount = (this.batchSendJob.startedCount || 0) + 1;
              else this.batchSendJob.noResponseCount = (this.batchSendJob.noResponseCount || 0) + 1;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: startedOk ? 'started' : 'no_response',
              detail: startedOk ? '已确认 Muse 开始执行（发完就走）' : sendResult.reason || '消息已出现，但 Muse 没开始执行',
            });
            if (!item.wasOpen || !cfg.keepAlreadyOpenWindows) {
              updateStage('closing', startedOk ? '已确认开始执行，自动关闭窗口…' : '已发出未响应，自动关闭窗口…');
              await sleep(1200);
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(400);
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
            isInterrupted,
            onProgress: (msg) => updateStage('waiting_reply', msg),
          });

          if (firstWait.replied) {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.repliedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'replied',
              detail: `已收到回复：${firstWait.preview || '（已回复）'}`,
            });
            if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
              updateStage('closing', '已收到回复，自动关闭窗口…');
              await sleep(800);
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
            continue;
          }

          if (isInterrupted()) {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.skippedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'skipped',
              detail: '已发送后手动跳过/停止',
            });
            continue;
          }

          // 阶段 4：卡住未回复 -> 刷新网页并再次询问是否收到，再等 2 分钟（默认 120s），仍不回则自动关窗
          updateStage('reloading', `超过 ${cfg.firstReplyWaitSec}s 未回复，正在刷新页面并准备追问…`);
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
          );

          if (!reloadedW?.clientId) {
            const wasSkipped = isInterrupted();
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              if (wasSkipped) this.batchSendJob.skippedCount++;
              else this.batchSendJob.timeoutClosedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: wasSkipped ? 'skipped' : 'timeout_closed',
              detail: wasSkipped ? '刷新后已跳过' : '刷新后页面未就绪，已自动关闭窗口',
            });
            if (!wasSkipped && cfg.closeOnFinalTimeout && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
              updateStage('closing', '刷新后未就绪，自动关闭窗口…');
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
            continue;
          }

          updateStage('waiting_followup', '页面已刷新，正在发送追问确认消息…');
          const snapAfterReload = await this.server
            .call(reloadedW.clientId, 'get_snapshot', {}, 2500)
            .catch(() => null);
          const postReloadMsgs: Array<{ id: string; role: string; text: string }> =
            (snapAfterReload?.ok && Array.isArray(snapAfterReload.data?.messages)
              ? snapAfterReload.data.messages
              : reloadedW.messages) || [];
          const postReloadBaselineIds = new Set(postReloadMsgs.map((m) => m.id));
          const postReloadLastAssistant =
            [...postReloadMsgs].reverse().find((m) => m.role === 'assistant')?.text || '';

          const followRes = await this.sendPromptPayloadToWorker(reloadedW, cfg.followUpPrompt, []);
          if (!followRes?.ok) {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.timeoutClosedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'timeout_closed',
              detail: `刷新后追问发送失败（${followRes?.error || '未知错误'}），已自动关闭`,
            });
            if (cfg.closeOnFinalTimeout && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
            continue;
          }

          const followSentAt = Date.now();
          this.optimisticWorkingUntilByKey.set(item.key, followSentAt + 3500);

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
            isInterrupted,
            onProgress: (msg) => updateStage('waiting_followup', `[刷新追问] ${msg}`),
          });

          if (followWait.replied) {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.followupRepliedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'followup_replied',
              detail: `刷新追问后已回复：${followWait.preview || '（已回复）'}`,
            });
            if (cfg.closeOnReply && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
              updateStage('closing', '追问后已回复，自动关闭窗口…');
              await sleep(800);
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
          } else if (isInterrupted()) {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.skippedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'skipped',
              detail: '追问等待期间已手动跳过/停止',
            });
          } else {
            if (this.batchSendJob) {
              this.batchSendJob.done++;
              this.batchSendJob.timeoutClosedCount++;
            }
            this.pushBatchSendLog({
              key: item.key,
              email: item.email,
              employeeName: item.employeeName,
              status: 'timeout_closed',
              detail: `刷新追问等待 ${cfg.followupWaitSec}s 仍无回复，已自动关闭窗口`,
            });
            if (cfg.closeOnFinalTimeout && (!item.wasOpen || !cfg.keepAlreadyOpenWindows)) {
              updateStage('closing', `等待 ${cfg.followupWaitSec}s 仍无回复，自动关闭窗口…`);
              await this.closeSingleBatchChunk([item.key], false).catch(() => {});
              await sleep(500);
            }
          }
        } finally {
          this.setBatchSendWorkerStage(item.key, undefined);
          this.upsertBatchSendSlot(null, slotIndex);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let s = 1; s <= slotCount; s++) {
      workers.push(runSlotWorker(s));
    }
    await Promise.all(workers);
    taskRecords.finishRun(runId, this.batchSendAbort ? '群发已手动停止，未执行' : '未执行');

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
}

export const musePoolManager = new MusePoolManager();
