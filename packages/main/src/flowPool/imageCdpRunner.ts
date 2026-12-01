import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import WebSocket from 'ws';
import {
  findGeneratedImagePaths,
  groupFolderName,
  imageOutputPathFor,
} from './assets';
import type {
  FlowImageAspectRatio,
  FlowImageDownloadRes,
  FlowImageModel,
  FlowImageThinkingLevel,
  FlowRow,
} from './types';

/**
 * Chrome CDP 原生 Flow 生图执行器（不依赖 FlowCue 插件）
 *
 * 实测协议（flow.google.com ?hl=zh-CN）：
 * - 生图模式切换：设置触发器 → 模式「图片」→ 宽高比(9:16等) → 模型(Nano Banana 2.1/Pro/2 Lite) → 思考等级(仅2.1) → 输出数量(x1~x4)
 * - 参考图支持：0 张（纯文生图）/ 1 张 / 多张（2～9+ 张，通过 + → 上传媒体 fileChooser 多选 或 搜索资源添加到提示）
 * - 核心生图 RPC：batchexecute?rpcids=ogiZ0b（同步长连接约 12~25s）+ as29s（返回 mediaId/workflowId/prompt/lh3 1K原图URL）
 * - 高清下载：1K 直接拉取原图 URL；2K/4K 触发卡片/详情页「下载 → 2K/4K」（SPrCad），落盘文件名自带 mediaId 前 8 位，100% 不串图
 * - 额度与风控：生图面板恒显 0 点数，持续运行直到实际触发限额/异常活动报错，自动退回未开始任务并切换下一账号
 */

const MODEL_LABEL_MAP: Record<FlowImageModel, string> = {
  nano_banana_2_1: 'Nano Banana 2.1',
  nano_banana_pro: 'Nano Banana Pro',
  nano_banana_2_lite: 'Nano Banana 2 Lite',
};

const THINKING_LABEL_MAP: Record<FlowImageThinkingLevel, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

const THINKING_MATCH_MAP: Record<FlowImageThinkingLevel, string[]> = {
  low: ['低', 'low'],
  medium: ['中', 'medium'],
  high: ['高', 'high'],
};

const ABNORMAL_RE = /异常活动|異常活動|unusual\s+activity|安全限制|suspicious\s+activity|verify\s+it'?s\s+you|账号受限|帳號受限/i;
const QUOTA_EXHAUSTED_RE =
  /RESOURCE_EXHAUSTED|已达到.*上限|已達到.*上限|达到每日.*上限|達到每日.*上限|额度已用完|額度已用完|暂时无法生成更多|暫時無法生成更多|reached\s+(?:your\s+)?(?:daily\s+)?limit|daily\s+limit|generation\s+limit|quota\s+exceeded|too\s+many\s+requests|try\s+again\s+(?:tomorrow|later)|out\s+of\s+(?:credits|quota)|点数不足|點數不足|积分不足|積分不足/i;
const POLICY_REJECT_RE =
  /拒绝上传|拒絕上傳|违反|違反|政策|名人|公众人物|公眾人物|未成年|儿童|兒童|有害内容|有害內容|无法使用此图片|無法使用此圖片|无法生成此类|無法生成此類|violat|policy|prominent|unsafe|harmful|safety\s+filter/i;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LH3_URL_RE = /https:\/\/lh3\.googleusercontent\.com\/asb\/[A-Za-z0-9_=-]+/g;
const FLOW_CONTENT_IMAGE_URL_RE = /https:\/\/flow-content\.google\/image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?[^"'\s\\<>]*)?/gi;

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function normPromptKey(p: string) {
  return String(p || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 持久化的单页 CDP 会话（支持 Network / Page / DOM 事件监听 + 命令收发） */
export class CdpSession {
  private ws: any = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private listeners = new Map<string, Set<(params: any) => void>>();
  public closed = false;

  constructor(public readonly wsUrl: string) {}

  async connect(timeoutMs = 10_000): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws: any = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch { }
          reject(new Error('CDP 连接超时'));
        }
      }, timeoutMs);
      ws.on('open', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', (err: any) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      ws.on('close', () => {
        this.closed = true;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP 会话已断开'));
          this.pending.delete(id);
        }
      });
      ws.on('message', (raw: any) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP 命令报错'));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          const set = this.listeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) {
              try { fn(msg.params); } catch { }
            }
          }
        }
      });
    });
  }

  on(event: string, fn: (params: any) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return () => set?.delete(fn);
  }

  send(method: string, params: any = {}, timeoutMs = 20_000): Promise<any> {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP 会话未连接（${method}）`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async eval(expression: string, timeoutMs = 20_000): Promise<any> {
    const r = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      timeoutMs,
    );
    if (r?.exceptionDetails) {
      throw new Error(r.exceptionDetails?.exception?.description || r.exceptionDetails.text || '页面脚本执行异常');
    }
    return r?.result?.value;
  }

  evaluate(expression: string, timeoutMs = 20_000): Promise<any> {
    return this.eval(expression, timeoutMs);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP 会话已关闭'));
      this.pending.delete(id);
    }
    this.listeners.clear();
  }
}

export interface FlowImageGenConfig {
  model: FlowImageModel;
  thinkingLevel: FlowImageThinkingLevel;
  aspectRatio: FlowImageAspectRatio;
  count: 1 | 2 | 3 | 4;
  downloadRes: FlowImageDownloadRes;
  /** 2K/4K 下载失败时是否降级保底保存 1K 原图（默认 false：不兜底，原地重试 2K/4K 下载） */
  fallback1k?: boolean;
  perAccountConcurrency: number;
  submitDelaySec: number;
  autoFlipOnReject: boolean;
}

export interface FlowImageTaskItem {
  row: FlowRow;
  /** 本行实际需要挂载的参考图本地上传副本路径列表（0 张 = []，1 张 = [p1]，多张 = [p1, p2, ...]） */
  refUploadPaths: string[];
  /** 输出目录（已含日期/批次目录，方法内部再按 groupFolderName 分组，与视频完全一致） */
  outputDir: string;
  /** 若为重跑/补跑且保留旧版，不覆盖已有文件 */
  keepOld: boolean;
}

export interface FlowImageTaskResult {
  rowId: string;
  ok: boolean;
  savedPaths: string[];
  error?: string;
  errorKind?: 'quota_exhausted' | 'abnormal' | 'policy' | 'upload_policy' | 'timeout' | 'other';
  /** 是否未真正提交成功（可无损换号重试，不扣重试次数） */
  notSubmitted?: boolean;
}

export interface FlowImageChunkCallbacks {
  accountEmail: string;
  projectUrl: string;
  slotDownloadDir: string;
  knownUploadedNames: Set<string>;
  /** 当前账号本次会话已累计触发的异常提醒次数（达到阈值才切换账号，默认 20） */
  initialAbnormalHits?: number;
  abnormalSwitchThreshold?: number;
  onAbnormalHit?: (totalHits: number) => void;
  isAborted: () => boolean;
  onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  onProgress: (message: string) => void;
  onUploadedNames: (names: string[]) => void;
  onRowStarted: (rowId: string, msg: string) => void;
  onRowProgress: (rowId: string, msg: string) => void;
  onRowSettled: (res: FlowImageTaskResult) => void;
}

interface CapturedMedia {
  mediaId: string;
  workflowId?: string;
  projectId?: string;
  prompt?: string;
  url1k?: string;
  capturedAt: number;
}

interface TrackedSubmit {
  rowId: string;
  prompt: string;
  promptKey: string;
  reqId?: string;
  /** 从 ogiZ0b 请求体 f.req 提取的前端唯一 v4 UUID（与响应/as29s 双向死绑，并发零串图） */
  requestUuids: string[];
  submittedAt: number;
  expectedCount: number;
  mediaIds: string[];
  status: 'submitting' | 'generating' | 'completed' | 'failed';
  error?: string;
  errorKind?: FlowImageTaskResult['errorKind'];
  resolveGen?: () => void;
}

const UUID_V4_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

/** 从 batchexecute POST 数据（f.req）中提取本次提交专属的 v4 UUID（排除 projectId、参考图 ID 与历史已用 UUID） */
function extractRequestUuidsFromPostData(
  postData: string | undefined,
  projectIdHint: string,
  excludedIds: Set<string>,
  seenReqUuids: Set<string>,
): string[] {
  if (!postData) return [];
  let payload = postData;
  try {
    const fReq = new URLSearchParams(postData).get('f.req');
    if (fReq) payload = fReq;
  } catch { }
  const decoded = unescapeBatchexecuteString(payload);
  const matches = decoded.match(UUID_V4_RE) ?? [];
  const pidLower = projectIdHint.toLowerCase();
  const out: string[] = [];
  for (const raw of matches) {
    const low = raw.toLowerCase();
    if (!low || low === pidLower || excludedIds.has(low) || seenReqUuids.has(low)) continue;
    seenReqUuids.add(low);
    out.push(low);
  }
  return out;
}

/** 无痕后台防休眠保活（Web Lock 禁止后台冻结 + 本地环回 WebRTC DataChannel 防止 Chrome 降频，完全不改 Flow 页面原型零风控） */
async function startPageKeepAwake(cdp: CdpSession): Promise<void> {
  await cdp.eval(`(() => {
    if (window.__flowCdpKeepAwake) return true;
    const st = { lockCtrl: null, releaseLock: null, pc1: null, pc2: null, dc: null, timer: null };
    try {
      if (navigator.locks && navigator.locks.request) {
        st.lockCtrl = new AbortController();
        navigator.locks.request('__flow_cdp_keep_awake__', { mode: 'exclusive', signal: st.lockCtrl.signal }, () => new Promise(r => { st.releaseLock = r; })).catch(() => {});
      }
    } catch {}
    try {
      if (window.RTCPeerConnection) {
        st.pc1 = new RTCPeerConnection();
        st.pc2 = new RTCPeerConnection();
        st.pc1.onicecandidate = (e) => { if (e.candidate && st.pc2) st.pc2.addIceCandidate(e.candidate).catch(() => {}); };
        st.pc2.onicecandidate = (e) => { if (e.candidate && st.pc1) st.pc1.addIceCandidate(e.candidate).catch(() => {}); };
        st.dc = st.pc1.createDataChannel('__flow_keep_awake_dc__');
        st.dc.onopen = () => {
          st.timer = setInterval(() => {
            try { if (st.dc && st.dc.readyState === 'open') st.dc.send('ping'); } catch {}
          }, 25000);
        };
        st.pc1.createOffer()
          .then(offer => st.pc1.setLocalDescription(offer).then(() => st.pc2.setRemoteDescription(offer)))
          .then(() => st.pc2.createAnswer())
          .then(ans => st.pc2.setLocalDescription(ans).then(() => st.pc1.setRemoteDescription(ans)))
          .catch(() => {});
      }
    } catch {}
    window.__flowCdpKeepAwake = {
      stop() {
        try { if (st.timer) clearInterval(st.timer); } catch {}
        try { if (st.releaseLock) st.releaseLock(); else if (st.lockCtrl) st.lockCtrl.abort(); } catch {}
        try { st.dc?.close(); st.pc1?.close(); st.pc2?.close(); } catch {}
        try { delete window.__flowCdpKeepAwake; } catch {}
      }
    };
    return true;
  })()`, 5_000).catch(() => {});
}

async function stopPageKeepAwake(cdp: CdpSession): Promise<void> {
  await cdp.eval(`(() => { try { window.__flowCdpKeepAwake?.stop?.(); } catch {} })()`, 2_000).catch(() => {});
}

function unescapeBatchexecuteString(raw: string): string {
  // batchexecute 外层 JSON 字符串内常嵌套二次转义的 JSON，统一解码方便提取 URL/UUID/报错信息
  return raw
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"');
}

function extractErrorKind(text: string, httpStatus?: number): { kind: 'quota_exhausted' | 'abnormal' | 'policy' | null; detail?: string } {
  const s = String(text || '');
  if (ABNORMAL_RE.test(s)) return { kind: 'abnormal', detail: '触发 Google Flow 异常活动安全限制' };
  if (httpStatus === 429 || QUOTA_EXHAUSTED_RE.test(s)) return { kind: 'quota_exhausted', detail: '该账号今日生图额度已耗尽或触发限流' };
  if (POLICY_REJECT_RE.test(s)) return { kind: 'policy', detail: '提示词或参考图触发 Flow 内容政策拦截' };
  return { kind: null };
}

function isUploadedAssetLabel(label: string): boolean {
  const s = String(label || '').trim();
  if (!s) return false;
  if (/^HF\d{2,}_[0-9a-f]{4,}/i.test(s)) return true;
  if (/\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(s) && s.length < 120) return true;
  return false;
}

function parseMediaFromBody(
  body: string,
  projectIdHint: string,
  excludedMediaIds?: Set<string>,
  excludedUrls?: Set<string>,
): CapturedMedia[] {
  const decoded = unescapeBatchexecuteString(body);
  const out: CapturedMedia[] = [];
  const seen = new Set<string>();

  // 1) 新版 Flow 生图响应：https://flow-content.google/image/<mediaId>?Expires=...
  FLOW_CONTENT_IMAGE_URL_RE.lastIndex = 0;
  let fcMatch: RegExpExecArray | null;
  while ((fcMatch = FLOW_CONTENT_IMAGE_URL_RE.exec(decoded)) !== null) {
    const url = fcMatch[0];
    const mediaId = fcMatch[1];
    if (!mediaId) continue;
    const key = mediaId.toLowerCase();
    if (key === projectIdHint.toLowerCase() || seen.has(key) || excludedMediaIds?.has(key) || excludedUrls?.has(url)) continue;
    const tightAround = decoded.slice(Math.max(0, fcMatch.index - 220), Math.min(decoded.length, fcMatch.index + url.length + 220));
    if (/HF\d{2,}_[0-9a-f]{4,}\.(?:png|jpe?g|webp)/i.test(tightAround)) continue;
    seen.add(key);
    out.push({
      mediaId,
      projectId: projectIdHint || undefined,
      url1k: url,
      capturedAt: Date.now(),
    });
  }

  const urls: string[] = decoded.match(LH3_URL_RE) ?? [];
  const rawUuids: string[] = decoded.match(UUID_RE) ?? [];
  const uuids = rawUuids.filter((u) => u.toLowerCase() !== projectIdHint.toLowerCase());

  // 针对 as29s / ogiZ0b 的响应提取新生成成图：严格过滤已知参考图 ID/URL 与上传文件名（HFxxx_xxxxxx.png）
  for (const url of urls) {
    if (excludedUrls?.has(url)) continue;
    const idx = decoded.indexOf(url);
    const windowBefore = decoded.slice(Math.max(0, idx - 1800), idx);
    const tightAround = decoded.slice(Math.max(0, idx - 220), Math.min(decoded.length, idx + 220));
    // 仅当紧邻该 URL 的同一对象字段内（±220 字符）出现上传副本名（HF029_xxxxxx.png）时才判定为上传原图跳过，避免大窗口误伤同回包里紧跟的新成图！
    if (/HF\d{2,}_[0-9a-f]{4,}\.(?:png|jpe?g|webp)/i.test(tightAround)) continue;
    const localRawUuids: string[] = windowBefore.match(UUID_RE) ?? [];
    const localUuids = localRawUuids.filter(
      (u) => u.toLowerCase() !== projectIdHint.toLowerCase() && !excludedMediaIds?.has(u.toLowerCase()),
    );
    const mediaId = localUuids[0] || uuids.find((u) => !seen.has(u.toLowerCase()) && !excludedMediaIds?.has(u.toLowerCase()));
    if (!mediaId) continue;
    const key = mediaId.toLowerCase();
    if (seen.has(key) || excludedMediaIds?.has(key)) continue;
    seen.add(key);
    out.push({
      mediaId,
      projectId: projectIdHint || undefined,
      url1k: url,
      capturedAt: Date.now(),
    });
  }
  return out;
}

function extractProjectIdFromUrl(u: string): string {
  const m = String(u || '').match(/\/project\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

/** 1) 配置 Flow 页面为「图片」模式并应用全部用户选定参数（模型 / 思考等级 / 比例 / 张数） */
async function configureFlowImageSettings(cdp: CdpSession, cfg: FlowImageGenConfig): Promise<{ ok: boolean; summary?: string; error?: string }> {
  const targetModel = MODEL_LABEL_MAP[cfg.model] || 'Nano Banana 2.1';
  const targetThinkingList = THINKING_MATCH_MAP[cfg.thinkingLevel] || ['低', 'low'];
  const targetAspect = cfg.aspectRatio || '9:16';
  const targetCount = `x${cfg.count || 1}`;

  const expr = `(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const vis = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0.05;
    };
    const rawTxt = (el) => (el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
    const labelTxt = (el) => {
      if (!el) return '';
      const parts = [];
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const s = (node.nodeValue || '').trim();
          if (s) parts.push(s);
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = (node.tagName || '').toUpperCase();
        if (tag === 'MAT-ICON' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT') return;
        if (node.getAttribute('aria-hidden') === 'true') return;
        const cls = String(node.className || '');
        if (/\\b(mat-icon|material-icons|material-symbols|google-symbols)\\b/i.test(cls)) return;
        for (const ch of node.childNodes) walk(ch);
      };
      walk(el);
      const clean = parts.join(' ').replace(/\\s+/g, ' ').trim();
      return clean || (el.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
    };
    const realClick = (el) => {
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
      try {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerType: 'mouse' }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        el.click();
        return true;
      } catch {
        try { el.click(); return true; } catch { return false; }
      }
    };
    const isChecked = (el) => {
      if (!el) return false;
      if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true') return true;
      if (el.getAttribute('data-state') === 'checked' || el.getAttribute('data-state') === 'on') return true;
      const host = el.closest('mat-button-toggle');
      if (host && host.classList.contains('mat-button-toggle-checked')) return true;
      return false;
    };

    // 1. 确保关闭「Flow 智能体」开关（避免界面变成非标准生图面板）
    const agentBtn = document.querySelector('button[aria-label="Flow 智能体"], button[aria-label*="Flow Agent" i]');
    if (agentBtn && vis(agentBtn) && agentBtn.getAttribute('aria-pressed') === 'true') {
      realClick(agentBtn);
      await sleep(350);
    }

    // 2. 按严格优先级定位底部「设置触发器」按钮（绝不能误点右上角顶部导航栏的账号「设置/Settings」按钮！）
    const findTrigger = () => {
      const c1 = Array.from(document.querySelectorAll('button.settings-trigger-button')).find(vis);
      if (c1) return c1;
      const c2 = Array.from(document.querySelectorAll('button[aria-label="设置触发器"], button[aria-label="Settings trigger" i]')).find(vis);
      if (c2) return c2;
      const allBtns = Array.from(document.querySelectorAll('button')).filter(b => {
        if (!vis(b)) return false;
        if (b.closest('header, [role="banner"], nav')) return false;
        const r = b.getBoundingClientRect();
        if (r.top < window.innerHeight * 0.4) return false;
        const t = labelTxt(b) + ' ' + (b.getAttribute('aria-label') || '');
        return /Nano Banana|Veo|Imagen|设置触发器|Settings trigger|\\bx[1-4]\\b/i.test(t);
      });
      return allBtns[0] || null;
    };

    const trigger = findTrigger();
    if (!trigger) {
      return { ok: false, error: '未找到底部模型设置触发按钮（settings-trigger-button）' };
    }

    const isImgRadioEl = (b) => {
      const t = labelTxt(b);
      const al = (b.getAttribute?.('aria-label') || '').trim();
      return /^(图片|圖片|Image|Images)$/i.test(t) || /^(图片|圖片|Image|Images)$/i.test(al);
    };
    const isVidRadioEl = (b) => {
      const t = labelTxt(b);
      const al = (b.getAttribute?.('aria-label') || '').trim();
      return /^(视频|視頻|Video|Videos)$/i.test(t) || /^(视频|視頻|Video|Videos)$/i.test(al);
    };

    const findSettingsContainer = () => {
      const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [popover]')).filter(vis);
      for (let i = panes.length - 1; i >= 0; i--) {
        const p = panes[i];
        const btns = Array.from(p.querySelectorAll('[role="radio"], button.mat-button-toggle-button, button')).filter(vis);
        if (btns.some(isImgRadioEl) && btns.some(isVidRadioEl)) return p;
      }
      // 兜底：若设置面板不在 .cdk-overlay-pane 内，直接找包含「图片 + 视频」的 radiogroup 的最近公共容器
      const groups = Array.from(document.querySelectorAll('[role="radiogroup"], mat-button-toggle-group')).filter(vis);
      for (const g of groups) {
        const btns = Array.from(g.querySelectorAll('[role="radio"], button.mat-button-toggle-button, button')).filter(vis);
        if (btns.some(isImgRadioEl) && btns.some(isVidRadioEl)) {
          return g.closest('.cdk-overlay-pane, [role="dialog"], [popover]') || g.parentElement?.parentElement || document.body;
        }
      }
      return null;
    };

    // 先检查是否已打开，否则点击底部设置触发器并轮询等待弹出（最多重试 2 次点击、共等 4.5s）
    let pane = findSettingsContainer();
    for (let attempt = 0; attempt < 2 && !pane; attempt++) {
      realClick(trigger);
      for (let w = 0; w < 12; w++) {
        await sleep(180);
        pane = findSettingsContainer();
        if (pane) break;
      }
    }
    if (!pane) {
      const trigInfo = (trigger.className || '') + ' | ' + (trigger.getAttribute('aria-label') || '') + ' | ' + labelTxt(trigger);
      const overlaySnippets = Array.from(document.querySelectorAll('.cdk-overlay-pane')).filter(vis).map(p => rawTxt(p).slice(0, 60));
      return { ok: false, error: '点击底部设置按钮后未找到模式面板（trigger=' + trigInfo.slice(0, 80) + '，overlays=' + overlaySnippets.join(' ; ') + '）' };
    }

    // 3. 切换模式为「图片」
    const getButtons = (root) => Array.from((root || pane).querySelectorAll('[role="radio"], button.mat-button-toggle-button, button')).filter(vis);
    const imgRadio = getButtons(pane).find(isImgRadioEl);
    if (!imgRadio) {
      return { ok: false, error: '设置面板中未找到「图片」模式切换按钮' };
    }
    if (!isChecked(imgRadio)) {
      realClick(imgRadio);
      await sleep(500);
      pane = findSettingsContainer() || pane;
    }

    // 4. 选择图片模型
    const modelBtn = Array.from(pane.querySelectorAll('button[aria-label="选择模型系列"], button[aria-haspopup="menu"], button')).find(
      b => vis(b) && (/选择模型|模型系列|Nano Banana|Imagen|Select model/i.test(labelTxt(b)) || /选择模型|Select model/i.test(b.getAttribute('aria-label') || ''))
    );
    if (modelBtn && !labelTxt(modelBtn).includes(${JSON.stringify(targetModel)})) {
      realClick(modelBtn);
      await sleep(450);
      const menuItems = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).filter(vis);
      const targetItem = menuItems.find(m => labelTxt(m).includes(${JSON.stringify(targetModel)}) || rawTxt(m).includes(${JSON.stringify(targetModel)}));
      if (!targetItem) {
        return { ok: false, error: '模型下拉菜单中未找到：' + ${JSON.stringify(targetModel)} + '（可见：' + menuItems.map(labelTxt).join(' / ') + '）' };
      }
      realClick(targetItem);
      await sleep(500);
      pane = findSettingsContainer() || pane;
    }

    // 5. 选择画幅比例（默认 9:16）
    const aspectBtn = getButtons(pane).find(b => labelTxt(b) === ${JSON.stringify(targetAspect)});
    if (aspectBtn && !isChecked(aspectBtn)) {
      realClick(aspectBtn);
      await sleep(260);
    }

    // 6. 若为 Nano Banana 2.1，选择思考等级（低/Low · 中/Medium · 高/High；免费号显示「方案专属」无单选按钮时自动跳过）
    if (${JSON.stringify(cfg.model)} === 'nano_banana_2_1') {
      const thinkTargets = ${JSON.stringify(targetThinkingList)};
      const thinkBtn = getButtons(pane).find(b => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const isRadio = b.getAttribute('role') === 'radio' || b.classList.contains('mat-button-toggle-button');
        if (!isRadio) return false;
        const lt = labelTxt(b).toLowerCase();
        return thinkTargets.some(t => lt === t || lt.startsWith(t + ' '));
      });
      if (thinkBtn && !isChecked(thinkBtn)) {
        realClick(thinkBtn);
        await sleep(260);
      }
    }

    // 7. 选择输出数量（x1 / x2 / x3 / x4）
    const countBtn = getButtons(pane).find(b => labelTxt(b).toLowerCase() === ${JSON.stringify(targetCount.toLowerCase())});
    if (countBtn && !isChecked(countBtn)) {
      realClick(countBtn);
      await sleep(260);
    }

    // 8. 关闭设置浮层
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(260);
    if (findSettingsContainer()) {
      realClick(trigger);
      await sleep(260);
    }
    return { ok: true, summary: labelTxt(trigger) };
  })()`;

  return await cdp.eval(expr, 25_000);
}

/** 2) 清空输入框文字和所有已挂载的参考图 chip */
async function clearComposer(cdp: CdpSession): Promise<void> {
  const expr = `(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const vis = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const clearBtn = document.querySelector('button[aria-label="清除提示"], button[aria-label*="Clear prompt" i]');
    if (clearBtn && vis(clearBtn)) {
      clearBtn.click();
      await sleep(250);
    }
    // 兜底：逐个清除残留的参考图 chip
    for (let guard = 0; guard < 16; guard++) {
      const chip = document.querySelector('flow-image-ingredient-chip');
      if (!chip) break;
      chip.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      chip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await sleep(120);
      const cancelBtn = chip.querySelector('.hover-icon-overlay, mat-icon, button');
      if (cancelBtn) cancelBtn.click();
      await sleep(160);
    }
    // 兜底清空 ProseMirror 文本（优先使用 FlowCue 验证过的 ProseMirror View 原生事务清空）
    const pm = document.querySelector('flow-rich-text-editor div.ProseMirror, .ProseMirror[contenteditable="true"], [role="textbox"][contenteditable="true"]');
    if (pm) {
      try { pm.focus(); } catch {}
      if (pm.pmViewDesc && pm.pmViewDesc.view) {
        try {
          const view = pm.pmViewDesc.view;
          if (view.state.doc.content.size > 0) {
            view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
          }
        } catch {}
      }
      if ((pm.textContent || '').trim().length > 0) {
        try {
          document.execCommand('selectAll', false, undefined);
          document.execCommand('delete', false, undefined);
        } catch {}
      }
    }
    // 确保关闭可能打开的弹窗
    if (document.querySelector('flow-add-menu-popover-content')) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(200);
    }
    return true;
  })()`;
  await cdp.eval(expr, 12_000).catch(() => {});
}

/** 检查页面 Toast 是否弹出错误（异常活动 / 额度耗尽 / 内容政策拦截），不包含残留在画布上的历史失败卡片 */
async function inspectPageToastError(cdp: CdpSession): Promise<{ kind: 'quota_exhausted' | 'abnormal' | 'policy' | null; text?: string }> {
  const text: string = await cdp.eval(`(() => {
    const nodes = Array.from(document.querySelectorAll(
      '[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar, .cdk-overlay-pane, [aria-live]'
    ));
    return nodes
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' | ');
  })()`, 4_000).catch(() => '');
  if (!text) return { kind: null };
  const hit = extractErrorKind(text);
  return { kind: hit.kind, text: hit.kind ? text.slice(0, 220) : undefined };
}

/** 统计画布上可见的「异常活动」失败卡片数量（去重父子嵌套，用于精确识别本次新出现的异常卡片，避免重复计旧卡） */
async function countCanvasAbnormalCards(cdp: CdpSession): Promise<number> {
  return Number(await cdp.eval(`(() => {
    const candidates = Array.from(document.querySelectorAll('flow-image-tile, [role="group"], .mat-mdc-card, [class*="tile"], [class*="error"]'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        return t.length > 0 && t.length <= 420 && /我们发现了一些异常活动|異常活動|unusual\\s+activity/i.test(t);
      });
    // 只统计最内层/互不包含的独立失败卡片
    const leaf = candidates.filter(el => !candidates.some(other => other !== el && el.contains(other)));
    return leaf.length;
  })()`, 4_000).catch(() => 0)) || 0;
}

/** 统计画布上其他类型的「失败」卡片（非异常活动，如内容政策/服务器拒绝/未能生成），避免死等 120 秒 */
async function countCanvasGenericFailedCards(cdp: CdpSession): Promise<{ count: number; sample: string }> {
  const res = await cdp.eval(`(() => {
    const candidates = Array.from(document.querySelectorAll('flow-image-tile, [role="group"], .mat-mdc-card, [class*="tile"], [class*="error"]'))
      .filter(el => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (!t || t.length > 420) return false;
        if (/我们发现了一些异常活动|異常活動|unusual\\s+activity/i.test(t)) return false;
        return /(?:^|\\s)(?:失败|失敗|生成失败|未能生成|无法生成|Failed|Generation failed|Unable to generate|Something went wrong)(?:\\s|$|[。.!！])/i.test(t);
      });
    const leaf = candidates.filter(el => !candidates.some(other => other !== el && el.contains(other)));
    const sample = leaf.length ? (leaf[0].innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : '';
    return { count: leaf.length, sample };
  })()`, 4_000).catch(() => ({ count: 0, sample: '' }));
  return { count: Number(res?.count || 0), sample: String(res?.sample || '') };
}

/** 跨 Chrome 浏览器全局参考图新上传串行锁：避免多个并发 Chrome 同一毫秒齐发 2~3MB PNG 上传把代理和 Flow 打成无限转圈 */
let chromeUploadSerializeLock: Promise<void> = Promise.resolve();
async function withChromeUploadLock<T>(
  fn: () => Promise<T>,
  onWaiting?: (waitedSec: number) => void,
): Promise<T> {
  const prev = chromeUploadSerializeLock;
  let release!: () => void;
  chromeUploadSerializeLock = new Promise<void>((r) => {
    release = r;
  });
  const waitStart = Date.now();
  let hb: ReturnType<typeof setInterval> | null = null;
  if (onWaiting) {
    hb = setInterval(() => {
      try {
        onWaiting(Math.max(1, Math.round((Date.now() - waitStart) / 1000)));
      } catch {}
    }, 5_000);
  }
  try {
    await prev;
  } finally {
    if (hb) clearInterval(hb);
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

const UPLOAD_WAIT_TIMEOUT_MS = 120_000;
const UPLOAD_FAIL_TOAST_RE = /上传失败|无法上传|上传出错|文件过大|不支持.*格式|Failed to upload|Upload failed|Unable to upload|File too large/i;

/** 检查页面 Toast 是否弹出明确上传失败提示（区分于正常慢速「正在上传」） */
async function inspectUploadFailToast(cdp: CdpSession): Promise<string | null> {
  const text: string = await cdp
    .eval(
      `(() => {
        const nodes = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar, [aria-live]'));
        return nodes
          .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
          .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ');
      })()`,
      4_000,
    )
    .catch(() => '');
  if (text && UPLOAD_FAIL_TOAST_RE.test(text)) {
    return text.slice(0, 180);
  }
  return null;
}

/** 3) 挂载 0 / 1 / 多张参考图（先复用素材库，识别转圈占位严禁重复上传，新图跨浏览器串行 + 120s 耐心等待与实时心跳 + 错误秒退） */
async function attachReferenceImages(
  cdp: CdpSession,
  refUploadPaths: string[],
  knownUploadedNames: Set<string>,
  onUploadedNames: (names: string[]) => void,
  onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void,
  onProgress?: (msg: string) => void,
): Promise<{ ok: boolean; error?: string; errorKind?: FlowImageTaskResult['errorKind'] }> {
  if (!refUploadPaths.length) return { ok: true };

  const openAddPopover = async (): Promise<boolean> => {
    return Boolean(await cdp.eval(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      if (document.querySelector('flow-add-menu-popover-content')) return true;
      const btn = document.querySelector('button.add-menu-trigger, button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-haspopup]');
      if (!btn) return false;
      btn.click();
      for (let i = 0; i < 15; i++) {
        if (document.querySelector('flow-add-menu-popover-content')) return true;
        await sleep(150);
      }
      return false;
    })()`, 8_000));
  };

  const closeAddPopover = async () => {
    await cdp.eval(`(async () => {
      if (document.querySelector('flow-add-menu-popover-content')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      }
    })()`, 3_000).catch(() => {});
    await sleep(200);
  };

  const getChipCount = async (): Promise<number> => {
    return Number(await cdp.eval(`document.querySelectorAll('flow-image-ingredient-chip').length`, 4_000).catch(() => 0)) || 0;
  };

  /**
   * 在 + 弹窗的「搜索资源」里按文件名查找并挂载：
   * - attached：已挂载成 chip（免上传直接复用）
   * - loading：素材库里已有同名转圈条目，原地等待最多 120 秒仍未就绪（严禁降级重复上传！）
   * - not_found：素材库确实无此图，允许进入单次上传通道
   */
  const tryPickFromProjectLibrary = async (
    fileName: string,
  ): Promise<{ status: 'attached' | 'loading' | 'not_found'; error?: string; errorKind?: FlowImageTaskResult['errorKind'] }> => {
    const opened = await openAddPopover();
    if (!opened) return { status: 'not_found' };
    const stem = basename(fileName, extname(fileName));

    const scanOnce = async (typeSearch: boolean): Promise<'attached' | 'loading' | 'not_found'> => {
      const r = await cdp
        .eval(
          `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const pop = document.querySelector('flow-add-menu-popover-content');
            if (!pop) return 'not_found';
            const beforeChips = document.querySelectorAll('flow-image-ingredient-chip').length;
            if (${typeSearch ? 'true' : 'false'}) {
              const search = pop.querySelector('input[placeholder*="搜索"], input[aria-label*="搜索"], input[type="search"], input[type="text"]');
              if (search) {
                search.focus();
                search.value = '';
                search.dispatchEvent(new Event('input', { bubbles: true }));
                await sleep(120);
                search.value = ${JSON.stringify(stem)};
                search.dispatchEvent(new Event('input', { bubbles: true }));
                search.dispatchEvent(new Event('change', { bubbles: true }));
                await sleep(550);
              }
            }
            const stemLow = ${JSON.stringify(stem.toLowerCase())};
            const isTileReady = (el) => {
              const img = el.querySelector?.('img');
              const spin = el.querySelector?.('mat-spinner, mat-progress-spinner, [role="progressbar"], [class*="spinner"]');
              return Boolean(img && /^https?:\\/\\//i.test(img.getAttribute('src') || img.src || '') && !spin);
            };
            const isAddBtnEnabled = (b) => Boolean(
              b && !b.disabled && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled')
            );
            const tiles = Array.from(pop.querySelectorAll('button.asset-item, [role="option"], [role="listitem"], [role="button"], .asset-item, .media-item, img'))
              .map(el => el.closest('button.asset-item, button, [role="option"], [role="listitem"], .asset-item, .media-item') || el)
              .filter((el, idx, arr) => el && arr.indexOf(el) === idx && !el.closest('.sidebar-upload-btn') && !el.closest('.side-nav-list'));
            const matched = tiles.filter(el => {
              const t = ((el.innerText || '') + ' ' + (el.getAttribute?.('aria-label') || '') + ' ' + (el.querySelector?.('img')?.getAttribute('alt') || '')).toLowerCase();
              return t.includes(stemLow);
            });
            if (!matched.length) return 'not_found';
            const ready = matched.find(isTileReady) || null;
            if (!ready) return 'loading';
            ready.click();
            await sleep(320);
            if (document.querySelectorAll('flow-image-ingredient-chip').length > beforeChips) return 'attached';
            const curPop = document.querySelector('flow-add-menu-popover-content');
            const scopes = [curPop, ...Array.from(document.querySelectorAll('.cdk-overlay-pane'))].filter(Boolean);
            let addBtn = null;
            for (const sc of scopes) {
              addBtn = Array.from(sc.querySelectorAll('button')).find(
                b => /添加到提示|Add to prompt/i.test((b.innerText || b.textContent || '').trim()) && isAddBtnEnabled(b)
              );
              if (addBtn) break;
            }
            if (!addBtn) return document.querySelectorAll('flow-image-ingredient-chip').length > beforeChips ? 'attached' : 'loading';
            addBtn.click();
            for (let w = 0; w < 14; w++) {
              if (document.querySelectorAll('flow-image-ingredient-chip').length > beforeChips) return 'attached';
              await sleep(150);
            }
            return document.querySelectorAll('flow-image-ingredient-chip').length > beforeChips ? 'attached' : 'loading';
          })()`,
          12_000,
        )
        .catch(() => 'loading' as const);
      return r === 'attached' || r === 'not_found' ? r : 'loading';
    };

    const first = await scanOnce(true);
    if (first === 'attached') return { status: 'attached' };
    if (first === 'not_found') return { status: 'not_found' };

    // 已存在同名条目（正在转圈上传中）：绝不重传，原地最多等 120 秒待缩略图与「添加到提示」就绪，每 5 秒刷心跳进度
    const startedAt = Date.now();
    const deadline = startedAt + UPLOAD_WAIT_TIMEOUT_MS;
    let lastReportAt = 0;
    while (Date.now() < deadline && !cdp.closed) {
      await sleep(1_000);
      const toastErr = await inspectPageToastError(cdp);
      if (toastErr.kind === 'policy') {
        return { status: 'loading', error: toastErr.text || '参考图上传被 Flow 政策拒绝', errorKind: 'upload_policy' };
      }
      if (toastErr.kind === 'abnormal') {
        return { status: 'loading', error: toastErr.text || '触发 Flow 异常活动限制', errorKind: 'abnormal' };
      }
      const failToast = await inspectUploadFailToast(cdp);
      if (failToast) {
        return { status: 'loading', error: `Flow 提示参考图上传失败：${failToast}`, errorKind: 'other' };
      }
      const cur = await scanOnce(false);
      if (cur === 'attached') return { status: 'attached' };
      const nowMs = Date.now();
      if (nowMs - lastReportAt >= 5_000) {
        lastReportAt = nowMs;
        const sec = Math.max(1, Math.round((nowMs - startedAt) / 1000));
        onProgress?.(`⏳ 等待参考图上传就绪（${fileName} · 已等 ${sec}s / 120s）…`);
      }
    }
    return { status: 'loading', error: `参考图已在素材库持续转圈超时（120秒未就绪，已禁止重复上传）：${fileName}` };
  };

  // A) 统一先查项目素材库：无论是否登记在 knownUploadedNames，只要项目里已有就绪或转圈中的同名图，绝不重复上传！
  const toUpload: string[] = [];
  for (const fp of refUploadPaths) {
    const fileName = basename(fp);
    const pick = await tryPickFromProjectLibrary(fileName);
    if (pick.status === 'attached') {
      knownUploadedNames.add(fileName.toLowerCase());
      onUploadedNames([fileName.toLowerCase()]);
    } else if (pick.status === 'loading') {
      await closeAddPopover();
      return {
        ok: false,
        error: pick.error || `参考图持续上传转圈未就绪（已禁止重复上传）：${fileName}`,
        errorKind: pick.errorKind || 'other',
      };
    } else {
      toUpload.push(fp);
    }
  }

  // B) 跨浏览器串行上传真正缺失的新参考图（通过 Page.fileChooserOpened + DOM.setFileInputFiles，完全静默不弹系统框）
  if (toUpload.length > 0) {
    const uploadLabel = toUpload.map((fp) => basename(fp)).join('、');
    const uploadOutcome = await withChromeUploadLock(
      async (): Promise<{ ok: boolean; error?: string; errorKind?: FlowImageTaskResult['errorKind'] }> => {
        const beforeChips = await getChipCount();
        const opened = await openAddPopover();
        if (!opened) {
          return { ok: false, error: '无法打开「在提示框中添加素材」弹窗', errorKind: 'other' };
        }

        // 上传前先清空搜索框，避免残留搜索词隐藏刚上传的新条目
        await cdp.eval(`(() => {
          const pop = document.querySelector('flow-add-menu-popover-content');
          const search = pop?.querySelector('input[placeholder*="搜索"], input[aria-label*="搜索"], input[type="search"], input[type="text"]');
          if (search && search.value) {
            search.value = '';
            search.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()`, 3_000).catch(() => {});

        let resolveChooser: ((ev: any) => void) | null = null;
        const chooserPromise = new Promise<any>((resolve) => {
          resolveChooser = resolve;
          setTimeout(() => resolve(null), 10_000);
        });
        const offChooser = cdp.on('Page.fileChooserOpened', (params) => {
          if (resolveChooser) {
            const fn = resolveChooser;
            resolveChooser = null;
            fn(params);
          }
        });

        // 监听上传阶段的真实网络失败（HTTP 4xx/5xx 或连接中断），避免真失败还傻等 120 秒
        let networkUploadErr: string | null = null;
        const uploadReqUrls = new Map<string, string>();
        const isUploadUrl = (u: string) =>
          /(?:flow\.google\.com|aisandbox-pa\.googleapis\.com)/i.test(u) &&
          /(?:upload|userMedia|media|WuwhI)/i.test(u);
        const offReqWillSend = cdp.on('Network.requestWillBeSent', (params: any) => {
          const u = String(params?.request?.url || '');
          const m = String(params?.request?.method || '').toUpperCase();
          if (m === 'POST' && isUploadUrl(u) && params?.requestId) {
            uploadReqUrls.set(params.requestId, u);
          }
        });
        const offRespRecv = cdp.on('Network.responseReceived', (params: any) => {
          const reqId = params?.requestId;
          if (!reqId || !uploadReqUrls.has(reqId)) return;
          const st = Number(params?.response?.status || 0);
          if (st >= 400) {
            networkUploadErr = `参考图上传接口返回 HTTP ${st}`;
          }
        });
        const offLoadFail = cdp.on('Network.loadingFailed', (params: any) => {
          const reqId = params?.requestId;
          if (!reqId || !uploadReqUrls.has(reqId)) return;
          const et = String(params?.errorText || 'network_error');
          if (et !== 'net::ERR_ABORTED') {
            networkUploadErr = `参考图上传网络中断（${et}）`;
          }
        });

        try {
          try {
            const clickedUpload = await cdp.eval(`(() => {
              const pop = document.querySelector('flow-add-menu-popover-content');
              const btn = pop?.querySelector('button.sidebar-upload-btn') || Array.from(document.querySelectorAll('button')).find(b => /上传媒体|Upload/i.test((b.innerText || b.textContent || '').trim()));
              if (!btn) return false;
              btn.click();
              return true;
            })()`, 6_000);
            if (!clickedUpload) {
              return { ok: false, error: '未找到「上传媒体」按钮', errorKind: 'other' };
            }

            const ev = await chooserPromise;
            if (ev?.backendNodeId) {
              await cdp.send('DOM.setFileInputFiles', {
                backendNodeId: ev.backendNodeId,
                files: toUpload,
              }, 15_000);
            } else {
              const doc = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, 10_000);
              const q = await cdp.send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type="file"]' }, 8_000);
              const lastNodeId = q?.nodeIds?.[q.nodeIds.length - 1];
              if (!lastNodeId) {
                return { ok: false, error: '点击上传媒体后未捕获到文件选择器', errorKind: 'other' };
              }
              await cdp.send('DOM.setFileInputFiles', { nodeId: lastNodeId, files: toUpload }, 15_000);
            }
          } finally {
            offChooser();
          }

          onProgress?.(`📤 正在上传参考图 ${uploadLabel}（最长等待 120s）…`);

          // 等待上传完成（最长 120 秒）：自动点首次上传权利确认框、每 5 秒刷进度防误判卡死、遇政策/HTTP失败秒退
          const uploadStartAt = Date.now();
          const uploadDeadline = uploadStartAt + UPLOAD_WAIT_TIMEOUT_MS;
          const targetChips = beforeChips + toUpload.length;
          const stemsLow = toUpload.map((fp) => basename(fp, extname(fp)).toLowerCase());
          const attachedStems = new Set<string>();
          let lastReportAt = uploadStartAt;
          let netErrSeenAt = 0;

          while (Date.now() < uploadDeadline && !cdp.closed) {
            await sleep(850);
            // 自动确认可能弹出的上传权利/条款确认框
            await cdp.eval(`(() => {
              const btns = Array.from(document.querySelectorAll('[role="dialog"] button, mat-dialog-container button, .cdk-overlay-pane button'));
              const hit = btns.find(b => b.offsetParent && /^(我同意|同意|继续|I agree|Agree|Continue|Accept)$/i.test((b.innerText || b.textContent || '').trim()));
              if (hit) { hit.click(); return true; }
              return false;
            })()`, 3_000).catch(() => {});

            const toastErr = await inspectPageToastError(cdp);
            if (toastErr.kind === 'policy') {
              await closeAddPopover();
              return { ok: false, error: toastErr.text || '参考图上传被 Flow 政策拒绝', errorKind: 'upload_policy' };
            }
            if (toastErr.kind === 'abnormal') {
              await closeAddPopover();
              return { ok: false, error: toastErr.text || '触发 Flow 异常活动限制', errorKind: 'abnormal' };
            }
            const failToast = await inspectUploadFailToast(cdp);
            if (failToast) {
              await closeAddPopover();
              return { ok: false, error: `Flow 提示参考图上传失败：${failToast}`, errorKind: 'other' };
            }
            const curChips = await getChipCount();
            if (curChips >= targetChips) {
              return { ok: true };
            }
            // 在已打开的 + 弹窗里检测刚上传完毕（已有 https 缩略图且无转圈）的条目并点可用的「添加到提示」
            const pendingStems = stemsLow.filter((st) => !attachedStems.has(st));
            if (pendingStems.length > 0) {
              const picked: string[] = await cdp
                .eval(
                  `(async () => {
                    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
                    const pop = document.querySelector('flow-add-menu-popover-content');
                    if (!pop) return [];
                    const isTileReady = (el) => {
                      const img = el.querySelector?.('img');
                      const spin = el.querySelector?.('mat-spinner, mat-progress-spinner, [role="progressbar"], [class*="spinner"]');
                      return Boolean(img && /^https?:\\/\\//i.test(img.getAttribute('src') || img.src || '') && !spin);
                    };
                    const isAddBtnEnabled = (b) => Boolean(
                      b && !b.disabled && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled')
                    );
                    const tiles = Array.from(pop.querySelectorAll('button.asset-item, [role="option"], [role="listitem"], [role="button"], .asset-item, .media-item, img'))
                      .map(el => el.closest('button.asset-item, button, [role="option"], [role="listitem"], .asset-item, .media-item') || el)
                      .filter((el, idx, arr) => el && arr.indexOf(el) === idx && !el.closest('.sidebar-upload-btn') && !el.closest('.side-nav-list'));
                    const done = [];
                    for (const st of ${JSON.stringify(pendingStems)}) {
                      const readyTile = tiles.find(el => {
                        const t = ((el.innerText || '') + ' ' + (el.getAttribute?.('aria-label') || '') + ' ' + (el.querySelector?.('img')?.getAttribute('alt') || '')).toLowerCase();
                        return t.includes(st) && isTileReady(el);
                      });
                      if (!readyTile) continue;
                      const before = document.querySelectorAll('flow-image-ingredient-chip').length;
                      readyTile.click();
                      await sleep(320);
                      if (document.querySelectorAll('flow-image-ingredient-chip').length > before) {
                        done.push(st);
                        continue;
                      }
                      const scopes = [pop, ...Array.from(document.querySelectorAll('.cdk-overlay-pane'))];
                      let addBtn = null;
                      for (const sc of scopes) {
                        addBtn = Array.from(sc.querySelectorAll('button')).find(
                          b => /添加到提示|Add to prompt/i.test((b.innerText || b.textContent || '').trim()) && isAddBtnEnabled(b)
                        );
                        if (addBtn) break;
                      }
                      if (addBtn) {
                        addBtn.click();
                        for (let w = 0; w < 10; w++) {
                          if (document.querySelectorAll('flow-image-ingredient-chip').length > before) {
                            done.push(st);
                            break;
                          }
                          await sleep(150);
                        }
                      }
                    }
                    return done;
                  })()`,
                  10_000,
                )
                .catch(() => []);
              for (const st of picked || []) attachedStems.add(st);
              if ((await getChipCount()) >= targetChips) {
                return { ok: true };
              }
            }
            // 若底层捕获到上传接口 HTTP 4xx/5xx 或网络断开，宽限 3 秒确认未自愈后立刻失败不再傻等 120 秒
            if (networkUploadErr) {
              if (!netErrSeenAt) netErrSeenAt = Date.now();
              else if (Date.now() - netErrSeenAt >= 3_000) {
                return { ok: false, error: `${networkUploadErr}（${uploadLabel}）`, errorKind: 'other' };
              }
            }
            const nowMs = Date.now();
            if (nowMs - lastReportAt >= 5_000) {
              lastReportAt = nowMs;
              const sec = Math.max(1, Math.round((nowMs - uploadStartAt) / 1000));
              onProgress?.(`📤 正在上传参考图 ${uploadLabel}（已等 ${sec}s / 120s）…`);
            }
          }
          return {
            ok: false,
            error: `上传参考图持续转圈超时（120秒未就绪，已禁止重复上传）：${uploadLabel}`,
            errorKind: 'other',
          };
        } finally {
          offReqWillSend();
          offRespRecv();
          offLoadFail();
        }
      },
      (waitedSec) => {
        onProgress?.(`⏳ 排队等待参考图上传通道（${uploadLabel} · 已排 ${waitedSec}s）…`);
      },
    );

    if (!uploadOutcome.ok) {
      await closeAddPopover();
      return uploadOutcome;
    }
    const uploadedNames = toUpload.map((fp) => basename(fp).toLowerCase());
    uploadedNames.forEach((n) => knownUploadedNames.add(n));
    onUploadedNames(uploadedNames);
  }

  await closeAddPopover();
  const finalChips = await getChipCount();
  if (finalChips < refUploadPaths.length) {
    onLog(`⚠️ 预期挂载 ${refUploadPaths.length} 张参考图，当前提示框显示 ${finalChips} 张`, 'warn');
    if (finalChips === 0) {
      return { ok: false, error: `参考图未能挂载到提示框（0/${refUploadPaths.length}）`, errorKind: 'other' };
    }
  }
  return { ok: true };
}

/** 通过 CDP 发送浏览器级真实鼠标点击（后台聚焦模拟 + 自然轨迹微偏移 + isTrusted=true + buttons=1/0） */
async function cdpRealClick(cdp: CdpSession, x: number, y: number): Promise<void> {
  const jitterX = Math.round((Math.random() - 0.5) * 6);
  const jitterY = Math.round((Math.random() - 0.5) * 6);
  const rx = Math.max(1, Math.round(x) + jitterX);
  const ry = Math.max(1, Math.round(y) + jitterY);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000).catch(() => {});
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(1, rx - 18), y: Math.max(1, ry - 10), button: 'none', buttons: 0 }, 5_000).catch(() => {});
  await sleep(35 + Math.floor(Math.random() * 40));
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry, button: 'none', buttons: 0 }, 5_000).catch(() => {});
  await sleep(40 + Math.floor(Math.random() * 50));
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button: 'left', buttons: 1, clickCount: 1 }, 5_000);
  await sleep(45 + Math.floor(Math.random() * 45));
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button: 'left', buttons: 0, clickCount: 1 }, 5_000);
}

/** 通过 CDP 发送浏览器级真实鼠标悬停（与 FlowCue background.js dispatchNativeHover 完全一致，触发真实 CSS :hover） */
async function cdpRealHover(cdp: CdpSession, x: number, y: number): Promise<void> {
  const rx = Math.round(x);
  const ry = Math.round(y);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000).catch(() => {});
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(1, rx - 12), y: Math.max(1, ry - 12), button: 'none', buttons: 0 }, 5_000).catch(() => {});
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry, button: 'none', buttons: 0 }, 5_000).catch(() => {});
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx + 3, y: ry + 2, button: 'none', buttons: 0 }, 5_000).catch(() => {});
}

/** 通过 CDP 发送真实键盘 Enter（isTrusted = true） */
async function cdpPressEnter(cdp: CdpSession): Promise<void> {
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000).catch(() => {});
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  }, 5_000).catch(() => {});
  await sleep(40);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  }, 5_000).catch(() => {});
}

/** 4) 输入提示词并点击「开始生成」（完全沿用 FlowCue 实测方案：ProseMirror EditorView 原生事务注入 + arrow_forward 精准定位 + 后台聚焦模拟真实硬件点击） */
async function typePromptAndSubmit(
  cdp: CdpSession,
  prompt: string,
  hasFiredRpc?: () => boolean,
): Promise<{ ok: boolean; error?: string; debugInfo?: string }> {
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000).catch(() => {});
  const inserted = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const editor = document.querySelector('flow-rich-text-editor div.ProseMirror')
      || document.querySelector('div.ProseMirror[contenteditable="true"]')
      || document.querySelector('[role="textbox"][contenteditable="true"]');
    if (!editor) return { ok: false, reason: 'no_editor' };
    try { editor.focus(); } catch {}
    await sleep(50);

    const finalPrompt = ${JSON.stringify(prompt)}.trim();
    let textInjected = false;
    let method = 'none';

    // 策略 A（FlowCue 主力方案）：ProseMirror EditorView.dispatch 原生多行段落事务注入，直接同步内部模型与 Angular 表单状态
    if (editor.pmViewDesc && editor.pmViewDesc.view) {
      try {
        const view = editor.pmViewDesc.view;
        const schema = view.state.schema;
        const pType = schema.nodes.paragraph;
        const lines = finalPrompt.split('\\n');
        const paragraphs = lines.map(line => line ? pType.create(null, schema.text(line)) : pType.create());
        const docNode = schema.nodes.doc.create(null, paragraphs);
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, docNode.content);
        view.dispatch(tr);
        textInjected = true;
        method = 'pmViewDesc';
      } catch {}
    }

    // 策略 B：DOM Selection + execCommand('insertText')
    if (!textInjected) {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel?.removeAllRanges();
        sel?.addRange(range);
        textInjected = document.execCommand('insertText', false, finalPrompt);
        if (textInjected) method = 'execCommand';
      } catch {}
    }

    // 策略 C：兜底段落 DOM 写入
    const curLen = (editor.textContent || '').trim().length;
    if (!textInjected || curLen === 0) {
      try {
        const paragraphs = finalPrompt.split('\\n').map(l => {
          const p = document.createElement('p');
          p.textContent = l || '';
          return p;
        });
        if (typeof editor.replaceChildren === 'function') editor.replaceChildren(...paragraphs);
        else editor.textContent = finalPrompt;
        method = 'dom_paragraphs';
      } catch {}
    }

    // 派发 FlowCue 完整事件序列，通知 Angular 表单立即激活提交按钮
    try {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertFromPaste', data: finalPrompt }));
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      window.promptBoxStore?.getState?.().actions?.setText?.(finalPrompt);
      window.promptBoxStore?.getState?.().actions?.setPrompt?.(finalPrompt);
    } catch {}
    await sleep(250);
    return { ok: true, len: (editor.textContent || '').trim().length, method };
  })()`, 12_000);
  if (!inserted?.ok) return { ok: false, error: '未找到 ProseMirror 提示词输入框' };

  if (!inserted.len) {
    await cdp.send('Input.insertText', { text: prompt }, 30_000);
    await sleep(300);
  }

  // 按 FlowCue findFlowGenerateButton() 完全一致的优先级定位底部发送按钮（含 arrow_forward 图标）
  const btnInfo = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
    };
    const isBtnReady = (b) => b && !b.disabled && !b.hasAttribute('disabled')
      && b.getAttribute('aria-disabled') !== 'true'
      && !b.classList.contains('mat-mdc-button-disabled')
      && !b.classList.contains('flow-icon-button-disabled');

    const findFlowGenerateButton = () => {
      const editor = document.querySelector('flow-rich-text-editor div.ProseMirror')
        || document.querySelector('div.ProseMirror[contenteditable="true"]');
      const promptRoot = editor?.closest('flow-prompt-box, .prompt-box-container, .prompt-box, form')
        || document.querySelector('flow-prompt-box, .prompt-box-container, .prompt-box')
        || document;

      // 优先级 1：button.generate-icon-button / flow-generate-icon-button button（优先带 arrow_forward）
      const direct = [
        ...Array.from(promptRoot.querySelectorAll('button.generate-icon-button, flow-generate-icon-button button')),
        ...Array.from(document.querySelectorAll('button.generate-icon-button, flow-generate-icon-button button')),
      ];
      const visDirect = direct.find(b => isVisible(b) && Array.from(b.querySelectorAll('mat-icon, .google-symbols')).some(ic => (ic.textContent || '').trim() === 'arrow_forward'))
        || direct.find(isVisible);
      if (visDirect) return visDirect;

      // 优先级 2：页面底部带 arrow_forward 图标的 button（跨简/繁/英通用）
      const arrowBtns = Array.from(document.querySelectorAll('mat-icon, .google-symbols'))
        .filter(ic => (ic.textContent || '').trim() === 'arrow_forward')
        .map(ic => ic.closest('button'))
        .filter(b => b && isVisible(b));
      if (arrowBtns.length) {
        arrowBtns.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
        return arrowBtns[0];
      }

      // 优先级 3：精确 aria-label
      for (const sel of [
        'button[type="submit"][aria-label="开始生成"]',
        'button[aria-label="开始生成"]',
        'button[aria-label="開始產生"]',
        'button[aria-label="Start generating" i]',
        'button[aria-label="Generate" i]',
      ]) {
        const hit = Array.from(promptRoot.querySelectorAll(sel)).filter(isVisible);
        if (hit.length) return hit[hit.length - 1];
      }
      return null;
    };

    let lastState = 'not_found';
    for (let i = 0; i < 20; i++) {
      const btn = findFlowGenerateButton();
      if (btn) {
        if (isBtnReady(btn)) {
          try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
          await sleep(80);
          const arrowIcon = Array.from(btn.querySelectorAll('mat-icon, .google-symbols'))
            .find(ic => (ic.textContent || '').trim() === 'arrow_forward') || btn.querySelector('mat-icon');
          const clickEl = arrowIcon || btn;
          const rect = clickEl.getBoundingClientRect();
          const cx = rect.width > 0 ? rect.left + rect.width / 2 : btn.getBoundingClientRect().left + btn.getBoundingClientRect().width / 2;
          const cy = rect.height > 0 ? rect.top + rect.height / 2 : btn.getBoundingClientRect().top + btn.getBoundingClientRect().height / 2;
          const topEl = document.elementFromPoint(cx, cy);
          const blockedBy = topEl && !btn.contains(topEl) && topEl !== btn
            ? (topEl.tagName + '.' + String(topEl.className || '').slice(0, 40))
            : '';
          return {
            ok: true,
            cx,
            cy,
            ariaLabel: btn.getAttribute('aria-label') || '',
            cls: String(btn.className || '').slice(0, 60),
            blockedBy,
          };
        }
        lastState = 'disabled';
      }
      await sleep(250);
    }
    const pm = document.querySelector('flow-rich-text-editor div.ProseMirror, .ProseMirror[contenteditable="true"]');
    const pmLen = (pm?.textContent || '').trim().length;
    return { ok: false, error: '「开始生成」按钮不可点击（状态=' + lastState + '，输入框字数=' + pmLen + '，写入=' + ${JSON.stringify(inserted.method || '')} + '）' };
  })()`, 12_000);

  if (!btnInfo?.ok) {
    return { ok: false, error: btnInfo?.error || '未找到可点击的「开始生成」按钮' };
  }

  const debugInfo = `inject=${inserted.method} btn(${Math.round(btnInfo.cx)},${Math.round(btnInfo.cy)} ${btnInfo.ariaLabel || btnInfo.cls}${btnInfo.blockedBy ? ` coveredBy=${btnInfo.blockedBy}` : ''})`;

  // 第 1 招（FlowCue 后台聚焦模拟 + 真实硬件级点击 isTrusted=true）
  await cdpRealClick(cdp, btnInfo.cx, btnInfo.cy);

  // 等待 2.5 秒看是否已发出 ogiZ0b、出现 spinner 或输入框已被清空/禁用
  for (let w = 0; w < 10; w++) {
    await sleep(250);
    if (hasFiredRpc?.()) return { ok: true, debugInfo };
    const stateNow = await cdp.eval(`(() => {
      const spinner = !!document.querySelector('flow-generate-icon-button mat-spinner, flow-generate-icon-button .mat-mdc-progress-spinner');
      const pm = document.querySelector('flow-rich-text-editor div.ProseMirror, .ProseMirror[contenteditable="true"]');
      const len = (pm?.textContent || '').trim().length;
      const btn = document.querySelector('button.generate-icon-button, flow-generate-icon-button button, button[aria-label="开始生成"]');
      const disabled = !btn || Boolean(btn.disabled || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true');
      return { spinner, len, disabled };
    })()`, 3_000).catch(() => null);
    if (stateNow && (stateNow.spinner || stateNow.len === 0 || stateNow.disabled)) {
      return { ok: true, debugInfo };
    }
  }

  // 第 2 招兜底（完全沿用 FlowCue ui.js:6978-6986）：派发带 composed:true 的 PointerEvent/MouseEvent 到 arrow_forward + button.click()
  await cdp.eval(`(() => {
    const btn = document.querySelector('button.generate-icon-button, flow-generate-icon-button button, button[aria-label="开始生成"]');
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    const arrowIcon = Array.from(btn.querySelectorAll('mat-icon, .google-symbols')).find(ic => (ic.textContent || '').trim() === 'arrow_forward') || btn.querySelector('mat-icon');
    const clickEl = arrowIcon || btn;
    const rect = clickEl.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    try {
      clickEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 1 }));
      clickEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0, buttons: 0 }));
      clickEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
      clickEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
    } catch {}
    btn.click();
    return true;
  })()`, 4_000).catch(() => {});

  return { ok: true, debugInfo };
}

/** 校验字节流是否为真实图片（JPEG / PNG / WebP / GIF），彻底杜绝把 Google 登录页 HTML 当成 .jpg 落盘！ */
function detectImageExtFromBuffer(buf: Buffer): '.jpg' | '.png' | '.webp' | '.gif' | null {
  if (!buf || buf.length < 16) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  // GIF: GIF8
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  return null;
}

/** 5a) 1K 原图直接拉取并落盘（携带当前 Chrome 会话 Cookie 由 Node.js 直拉零 CORS + 严格校验真实图片文件头） */
async function download1kDirect(cdp: CdpSession, url: string, destPath: string): Promise<string | null> {
  try {
    // 1. 通过 CDP 读取当前浏览器账号的真实 Google Cookie，由 Node.js 带 Cookie 直拉 lh3 图片（零 CORS 且带登录态）
    let cookieHeader = '';
    try {
      const ck = await cdp.send('Network.getCookies', {
        urls: [url, 'https://flow.google.com/', 'https://flow-content.google/', 'https://lh3.googleusercontent.com/', 'https://labs.google/', 'https://accounts.google.com/'],
      }, 6_000);
      if (Array.isArray(ck?.cookies) && ck.cookies.length > 0) {
        const seenCk = new Set<string>();
        const pairs: string[] = [];
        for (const c of ck.cookies) {
          if (!c?.name || seenCk.has(c.name)) continue;
          seenCk.add(c.name);
          pairs.push(`${c.name}=${c.value}`);
        }
        cookieHeader = pairs.join('; ');
      }
    } catch { }

    const tryWriteValid = (raw: Buffer): string | null => {
      if (!raw || raw.length < 4 * 1024) return null;
      const realExt = detectImageExtFromBuffer(raw);
      if (!realExt) return null; // 严禁写入 <!doctype html> 等非图片内容！
      const finalDest = destPath.replace(/\.(jpe?g|png|webp|gif)$/i, realExt);
      mkdirSync(dirname(finalDest), { recursive: true });
      writeFileSync(finalDest, raw);
      return finalDest;
    };

    try {
      const resp = await fetch(url, {
        headers: {
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          Referer: 'https://flow.google.com/',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        redirect: 'follow',
      });
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && !ct.includes('text/html')) {
        const ab = await resp.arrayBuffer();
        const saved = tryWriteValid(Buffer.from(ab));
        if (saved) return saved;
      }
    } catch { }

    // 2. 兜底：在页面上下文先带 credentials 再无 credentials 拉取并校验图片魔数
    const res = await cdp.eval(`(async () => {
      for (const cred of ['include', 'omit']) {
        try {
          const r = await fetch(${JSON.stringify(url)}, { credentials: cred });
          if (!r.ok) continue;
          const ct = (r.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) continue;
          const buf = await r.arrayBuffer();
          if (!buf || buf.byteLength < 4096) continue;
          const bytes = new Uint8Array(buf);
          let bin = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
          }
          return { ok: true, mime: ct || 'image/jpeg', b64: btoa(bin) };
        } catch {}
      }
      return { ok: false };
    })()`, 30_000);
    if (res?.ok && res?.b64) {
      const saved = tryWriteValid(Buffer.from(res.b64, 'base64'));
      if (saved) return saved;
    }
    return null;
  } catch {
    return null;
  }
}

/** 扫描账号专属隔离下载目录，找回带有 mediaId 前 8 位（或触发后最新落盘）的已完成图片 */
function findDownloadedImageInSlotDir(
  slotDownloadDir: string,
  mediaId: string,
  minMtimeMs: number,
  seenFiles: Set<string>,
): string | null {
  if (!existsSync(slotDownloadDir)) return null;
  const shortId = String(mediaId || '').slice(0, 8).toLowerCase();
  const candidates: Array<{ path: string; mtime: number; exact: boolean }> = [];
  try {
    for (const ent of readdirSync(slotDownloadDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (ent.name.endsWith('.crdownload') || ent.name.endsWith('.tmp') || ent.name.startsWith('.')) continue;
      if (!/\.(jpe?g|png|webp)$/i.test(ent.name)) continue;
      const full = join(slotDownloadDir, ent.name);
      if (seenFiles.has(full)) continue;
      if (existsSync(`${full}.crdownload`)) continue;
      try {
        const st = statSync(full);
        if (st.size < 4 * 1024) continue;
        const exact = Boolean(shortId && ent.name.toLowerCase().includes(shortId));
        if (exact || st.mtimeMs >= minMtimeMs - 1500) {
          candidates.push({ path: full, mtime: st.mtimeMs, exact });
        }
      } catch { }
    }
  } catch { }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.exact !== b.exact ? (a.exact ? -1 : 1) : b.mtime - a.mtime));
  return candidates[0].path;
}

/** 5b) 触发 Flow 图卡的「更多选项 → 下载 → 2K / 4K」并结合高清重塑 Toast + 零注入 SPrCad 回包直抓捕获落盘文件 */
type HighResDownloadResult = {
  file: string | null;
  reason: 'ok' | 'res_locked_for_tier' | 'menu_not_found' | 'upscale_failed' | 'no_trigger_toast' | 'timeout' | 'uploaded_ref';
  waitedSec?: number;
};

type SPrCadEvent =
  | { kind: 'start'; ts: number }
  | { kind: 'done'; ok: boolean; url?: string; base64?: string; reason?: 'res_locked_for_tier' | 'upscale_failed'; ts: number };

const HIGHRES_URL_RE = /https:\/\/(?:flow-content\.google|lh3\.googleusercontent\.com|storage\.googleapis\.com|storage\.cloud\.google\.com|[a-z0-9-]+\.googleusercontent\.com)\/[^"'\s\\<>]+/gi;

function parseSPrCadResponse(
  body: string,
  httpStatus: number | undefined,
  excludedUrls: Set<string>,
  url1k?: string,
): SPrCadEvent {
  const decoded = unescapeBatchexecuteString(body);
  const rpcErrMatch = decoded.match(/"wrb\.fr"\s*,\s*"SPrCad"\s*,\s*null\s*,\s*null\s*,\s*null\s*,\s*\[(\d+)\]/);
  const isPermErr =
    httpStatus === 403 ||
    rpcErrMatch?.[1] === '7' ||
    /PERMISSION_DENIED|方案专属|Plan exclusive|Upgrade to/i.test(decoded);
  if (isPermErr) {
    return { kind: 'done', ok: false, reason: 'res_locked_for_tier', ts: Date.now() };
  }
  if ((httpStatus && httpStatus >= 400) || rpcErrMatch) {
    return { kind: 'done', ok: false, reason: 'upscale_failed', ts: Date.now() };
  }
  const urls = decoded.match(HIGHRES_URL_RE) ?? [];
  const cleanUrl = urls.find((u) => {
    if (!u || excludedUrls.has(u) || (url1k && u === url1k)) return false;
    if (/=s(?:32|48|64|96|128)\b|\/a\/ACg8oc|photo\.jpg/i.test(u)) return false;
    return true;
  });
  if (cleanUrl) {
    return { kind: 'done', ok: true, url: cleanUrl, ts: Date.now() };
  }
  const b64Hit = decoded.match(/(?:iVBORw0KGgo|\/9j\/4AAQ|UklGR)[A-Za-z0-9+/=]{20000,}/);
  if (b64Hit) {
    return { kind: 'done', ok: true, base64: b64Hit[0], ts: Date.now() };
  }
  return { kind: 'done', ok: true, ts: Date.now() };
}

async function inspectUpscaleToastState(cdp: CdpSession): Promise<'upscaling' | 'done' | 'failed' | 'none'> {
  const res = await cdp.eval(`(() => {
    const nodes = Array.from(document.querySelectorAll(
      '[role="status"], [role="alert"], .mat-mdc-snack-bar-container, simple-snack-bar, .cdk-overlay-pane'
    ));
    let txt = '';
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      txt += ' ' + (el.innerText || el.textContent || '');
    }
    if (/已完成高清重塑|图片已下载|圖片已下載|Upscaling complete|Image downloaded|Upscale complete/i.test(txt)) return 'done';
    if (/正在对图片进行高清重塑|正在對圖片進行高清重塑|系统随后会自动开始下载|Upscaling image|will download automatically/i.test(txt)) return 'upscaling';
    if (/高清重塑失败|高清重塑失敗|重塑失败|下载失败|下載失敗|无法下载|Upscale failed|Failed to upscale|Download failed|Unable to download/i.test(txt)) return 'failed';
    return 'none';
  })()`, 3_000).catch(() => 'none');
  return (res === 'upscaling' || res === 'done' || res === 'failed') ? res : 'none';
}

async function dismissOldUpscaleToasts(cdp: CdpSession): Promise<void> {
  await cdp.eval(`(() => {
    const nodes = Array.from(document.querySelectorAll(
      '[role="status"], [role="alert"], .mat-mdc-snack-bar-container, simple-snack-bar, .cdk-overlay-pane'
    ));
    for (const el of nodes) {
      const t = (el.innerText || el.textContent || '');
      if (!/高清重塑|图片已下载|Upscal|downloaded/i.test(t)) continue;
      const closeBtn = Array.from(el.querySelectorAll('button')).find(
        b => /^(关闭|關閉|Close|Dismiss)$/i.test((b.innerText || b.textContent || b.getAttribute('aria-label') || '').trim())
      );
      if (closeBtn) closeBtn.click();
    }
  })()`, 3_000).catch(() => {});
}

function hasAnyActiveDownloadInDir(slotDownloadDir: string, minMtimeMs: number): boolean {
  if (!existsSync(slotDownloadDir)) return false;
  try {
    for (const ent of readdirSync(slotDownloadDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith('.crdownload') && !ent.name.endsWith('.tmp')) continue;
      try {
        const st = statSync(join(slotDownloadDir, ent.name));
        if (st.mtimeMs >= minMtimeMs - 2000) return true;
      } catch { }
    }
  } catch { }
  return false;
}

async function triggerAndCaptureHighResDownload(
  cdp: CdpSession,
  media: CapturedMedia,
  res: FlowImageDownloadRes,
  projectUrl: string,
  slotDownloadDir: string,
  seenDlFiles: Set<string>,
  onStatus?: (msg: string) => void,
  subscribeSPrCad?: (fn: (ev: SPrCadEvent) => void) => () => void,
): Promise<HighResDownloadResult> {
  const resLabel = res === '4K' ? '4K' : res === '2K' ? '2K' : '1K';
  await dismissOldUpscaleToasts(cdp);
  const startTs = Date.now();
  let sawSPrCadStart = false;
  let sprDoneEvent: Extract<SPrCadEvent, { kind: 'done' }> | null = null;
  const offSpr = subscribeSPrCad
    ? subscribeSPrCad((ev) => {
        if (ev.kind === 'start') {
          sawSPrCadStart = true;
        } else if (ev.kind === 'done') {
          sprDoneEvent = ev;
        }
      })
    : () => {};
  try {

  // 方式 1：在当前项目画布上通过 data-media-id 精准找卡片坐标；若项目内图片较多被虚拟滚动移出可视区，自动回顶并逐屏滚动扫描寻回，且严格校验绝不是上传参考图！
  const cardMeta = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const sel = 'img[data-media-id="' + ${JSON.stringify(media.mediaId)} + '"]';
    let img = document.querySelector(sel);
    if (!img) {
      // 找到画布真实可滚动容器（Flow 新成图通常在顶部，先回顶再逐屏向下扫最多 18 屏，兼容上百张图的虚拟滚动列表）
      const findScroller = () => {
        const sample = document.querySelector('flow-image-tile, [role="group"], main');
        let cur = sample ? sample.parentElement : document.querySelector('main');
        while (cur && cur !== document.body) {
          const st = getComputedStyle(cur);
          if (/(auto|scroll|overlay)/.test(st.overflowY || '') && cur.scrollHeight > cur.clientHeight + 40) return cur;
          cur = cur.parentElement;
        }
        return document.scrollingElement || document.documentElement || document.body;
      };
      const scroller = findScroller();
      const origTop = scroller.scrollTop || 0;
      const step = Math.max(460, Math.floor((scroller.clientHeight || window.innerHeight || 720) * 0.72));
      scroller.scrollTop = 0;
      await sleep(240);
      img = document.querySelector(sel);
      for (let i = 0; !img && i < 18; i++) {
        const prevTop = scroller.scrollTop;
        scroller.scrollTop = prevTop + step;
        await sleep(220);
        img = document.querySelector(sel);
        if (img || scroller.scrollTop === prevTop) break;
      }
      if (!img) {
        try { scroller.scrollTop = origTop; } catch {}
      }
    }
    if (!img) return null;
    const card = img.closest('[role="group"], flow-image-tile') || img.parentElement;
    if (!card) return null;
    const label = (card.getAttribute?.('aria-label') || img.getAttribute?.('alt') || card.innerText || '').replace(/\\s+/g, ' ').trim();
    try { card.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    await sleep(260);
    const r = card.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { cx: r.left + r.width / 2, cy: r.top + r.height / 2, label } : null;
  })()`, 14_000).catch(() => null);
  if (cardMeta?.label && isUploadedAssetLabel(cardMeta.label)) {
    return { file: null, reason: 'uploaded_ref' };
  }
  if (cardMeta) {
    await cdpRealHover(cdp, cardMeta.cx, cardMeta.cy);
    await sleep(320);
  }
  const triggeredOnGrid = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const vis = (el) => {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    };
    const txt = (el) => (el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
    const img = document.querySelector('img[data-media-id="' + ${JSON.stringify(media.mediaId)} + '"]');
    if (!img) return { ok: false, reason: 'no_card' };
    const card = img.closest('[role="group"], flow-image-tile') || img.parentElement;
    if (!card) return { ok: false, reason: 'no_group' };
    try { card.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    await sleep(250);
    card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    card.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    await sleep(350);

    const moreBtn = Array.from(card.querySelectorAll('button')).find(
      b => vis(b) && (/更多选项|More options|more_vert/i.test(txt(b)) || /更多选项|More options/i.test(b.getAttribute('aria-label') || ''))
    );
    if (!moreBtn) return { ok: false, reason: 'no_more_btn' };
    moreBtn.click();
    await sleep(350);

    const dlItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(
      m => vis(m) && /下载|下載|Download/i.test(txt(m))
    );
    if (!dlItem) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return { ok: false, reason: 'no_dl_item' };
    }
    dlItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    dlItem.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    dlItem.click();
    await sleep(400);

    const subItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(
      m => vis(m) && txt(m).toUpperCase().includes(${JSON.stringify(resLabel)})
    );
    if (!subItem || subItem.disabled || subItem.getAttribute('aria-disabled') === 'true' || /升级|方案专属|Upgrade|Plan exclusive/i.test(txt(subItem))) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return { ok: false, reason: subItem ? 'res_locked_for_tier' : 'no_res_item' };
    }
    subItem.click();
    return { ok: true };
  })()`, 15_000).catch(() => ({ ok: false, reason: 'eval_err' }));

  // 免费号明确锁定 2K/4K：立刻秒退，不再点进详情页浪费时间
  if (triggeredOnGrid?.reason === 'res_locked_for_tier') {
    return { file: null, reason: 'res_locked_for_tier' };
  }

  let triggered = Boolean(triggeredOnGrid?.ok);
  let detailReason = triggeredOnGrid?.reason || 'menu_not_found';

  // 方式 2（窄屏布局兜底）：只允许直接点击已确认的新生成图卡进入详情页（绝不再跳猜测的 workflowId 误开参考图！）
  let openedDetail = false;
  if (!triggered && cardMeta && !isUploadedAssetLabel(cardMeta.label)) {
    await cdpRealClick(cdp, cardMeta.cx, cardMeta.cy);
    await sleep(1600);
    openedDetail = true;
    const detailCheck = await cdp.eval(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const vis = (el) => {
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const txt = (el) => (el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();
      // 二次安全校验：若详情页顶部文件名是上传原图（如 HF029_5631e3.png），立刻中止绝不下载！
      const headerTxt = txt(document.querySelector('header, [role="banner"], .header, .top-bar') || document.body).slice(0, 120);
      if (/HF\\d{2,}_[0-9a-f]{4,}\\.(?:png|jpe?g|webp)/i.test(headerTxt)) {
        return { ok: false, reason: 'uploaded_ref' };
      }
      for (let i = 0; i < 12; i++) {
        const moreBtn = Array.from(document.querySelectorAll('button')).find(
          b => vis(b) && (/更多选项|More options/i.test(b.getAttribute('aria-label') || '') || /更多选项|More options/i.test(txt(b)))
        );
        if (moreBtn) {
          moreBtn.click();
          await sleep(350);
          const dlItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(
            m => vis(m) && /下载|下載|Download/i.test(txt(m))
          );
          if (dlItem) {
            dlItem.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            dlItem.click();
            await sleep(400);
            const subItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(
              m => vis(m) && txt(m).toUpperCase().includes(${JSON.stringify(resLabel)})
            );
            if (!subItem || subItem.disabled || subItem.getAttribute('aria-disabled') === 'true' || /升级|方案专属|Upgrade|Plan exclusive/i.test(txt(subItem))) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
              return { ok: false, reason: subItem ? 'res_locked_for_tier' : 'no_res_item' };
            }
            subItem.click();
            return { ok: true };
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
          break;
        }
        await sleep(350);
      }
      return { ok: false, reason: 'menu_not_found' };
    })()`, 18_000).catch(() => ({ ok: false, reason: 'menu_not_found' }));
    triggered = Boolean(detailCheck?.ok);
    detailReason = detailCheck?.reason || 'menu_not_found';
  }

  if (!triggered) {
    if (openedDetail && projectUrl) {
      await cdp.send('Page.navigate', { url: projectUrl }, 12_000).catch(() => {});
      await sleep(1000);
    }
    const mappedReason =
      detailReason === 'res_locked_for_tier'
        ? 'res_locked_for_tier'
        : detailReason === 'uploaded_ref'
          ? 'uploaded_ref'
          : 'menu_not_found';
    return { file: null, reason: mappedReason };
  }

  // 等待 2K/4K 高清重塑并下载完成：
  // 结合 Flow 真实 Toast 状态（「正在对图片进行高清重塑…」→「已完成高清重塑，图片已下载！」）+ 隔离目录扫描精准判定
  let deadline = Date.now() + 75_000;
  let capturedFile: string | null = null;
  let sawUpscalingToast = false;
  let sawDoneToastAt = 0;
  let failReason: HighResDownloadResult['reason'] = 'timeout';

  while (Date.now() < deadline) {
    await sleep(700);
    const hit = findDownloadedImageInSlotDir(slotDownloadDir, media.mediaId, startTs, seenDlFiles);
    if (hit) {
      seenDlFiles.add(hit);
      capturedFile = hit;
      break;
    }

    // 通道 2：零注入 SPrCad 网络层回包监控（报错秒停不死等 75s；拿到高清 URL 后若浏览器 2.8s 未落盘则带 Cookie 直拉真 2K/4K 图！）
    if (sawSPrCadStart && !sawUpscalingToast) {
      sawUpscalingToast = true;
      deadline = Math.max(deadline, startTs + 90_000);
      onStatus?.(`✨ Flow 正在高清重塑 ${resLabel}（SPrCad 已受理）…`);
    }
    if (sprDoneEvent) {
      const doneEv: Extract<SPrCadEvent, { kind: 'done' }> = sprDoneEvent;
      if (!doneEv.ok) {
        failReason = doneEv.reason || 'upscale_failed';
        break;
      }
      if ((doneEv.url || doneEv.base64) && Date.now() - doneEv.ts >= 2800) {
        const directTarget = join(slotDownloadDir, `${media.mediaId.slice(0, 8)}_${resLabel}_spr.png`);
        if (doneEv.base64) {
          try {
            const raw = Buffer.from(doneEv.base64, 'base64');
            const ext = detectImageExtFromBuffer(raw);
            if (ext && raw.length >= 120 * 1024) {
              const p = directTarget.replace(/\.png$/i, ext);
              writeFileSync(p, raw);
              seenDlFiles.add(p);
              capturedFile = p;
              break;
            }
          } catch {}
        } else if (doneEv.url) {
          onStatus?.(`⚡ 已从 SPrCad 截获 ${resLabel} 直链，正在高速直拉保存…`);
          const savedDirect = await download1kDirect(cdp, doneEv.url, directTarget);
          if (savedDirect && existsSync(savedDirect) && statSync(savedDirect).size >= 120 * 1024) {
            seenDlFiles.add(savedDirect);
            capturedFile = savedDirect;
            break;
          }
          // 防止反复直拉同一 URL
          sprDoneEvent = { kind: 'done', ok: true, ts: doneEv.ts };
        }
      }
    }

    const toastState = await inspectUpscaleToastState(cdp);
    if (toastState === 'upscaling') {
      if (!sawUpscalingToast) {
        sawUpscalingToast = true;
        // 确认服务端已在高清重塑，最长宽限到 90s（防止高峰期重塑稍慢被误判超时）
        deadline = Math.max(deadline, startTs + 90_000);
        onStatus?.(`✨ Flow 正在高清重塑 ${resLabel}，完成后自动下载…`);
      }
    } else if (toastState === 'done') {
      if (!sawDoneToastAt) {
        sawDoneToastAt = Date.now();
        onStatus?.(`⬇️ ${resLabel} 高清重塑完成，正在等待文件落盘…`);
      }
      // 已提示「已完成高清重塑，图片已下载！」后最多再给 14s 让 Chrome 写完磁盘（.crdownload -> 完整文件）
      deadline = Math.min(deadline, sawDoneToastAt + 14_000);
    } else if (toastState === 'failed') {
      failReason = 'upscale_failed';
      break;
    }

    // 若点完 2K 超过 18s 既没弹出「正在对图片进行高清重塑」/「已完成」，也没看到 SPrCad 请求或 .crdownload 写入，提前结束不再傻等 75s
    if (!sawUpscalingToast && !sawDoneToastAt && !sawSPrCadStart && Date.now() - startTs >= 18_000 && !hasAnyActiveDownloadInDir(slotDownloadDir, startTs)) {
      failReason = 'no_trigger_toast';
      break;
    }
  }

  // 若走了详情页兜底，下载完立刻切回项目主页面
  if (openedDetail && projectUrl) {
    await cdp.send('Page.navigate', { url: projectUrl }, 15_000).catch(() => {});
    await sleep(1500);
  }

  if (capturedFile) {
    return { file: capturedFile, reason: 'ok', waitedSec: Math.round((Date.now() - startTs) / 1000) };
  }
  return { file: null, reason: failReason, waitedSec: Math.round((Date.now() - startTs) / 1000) };
  } finally {
    offSpr();
  }
}

/**
 * 照搬 FlowCue v1.2.2 成熟清空逻辑（Ctrl/Cmd+A → Delete/Backspace → 自动点 1~2 层回收站确认框）：
 * 在原生 Chrome CDP 生图进入项目页后自动清理旧媒体，防止老项目积压几十张旧图导致页面变卡或找不到菜单。
 */
export async function clearFlowMediaOnImagePage(pageWsUrl: string): Promise<{
  ok: boolean;
  before: number;
  after: number;
  confirmed: boolean;
  note?: string;
}> {
  const cdp = new CdpSession(pageWsUrl);
  try {
    await cdp.connect(12_000);
    await cdp.send('Runtime.enable', {}, 6_000).catch(() => {});
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 4_000).catch(() => {});

    const countMediaJs = `(() => {
      const main = document.querySelector('main') || document.body;
      const imgs = Array.from(main.querySelectorAll('img')).filter(i => {
        const r = i.getBoundingClientRect();
        return r.width > 60 && r.height > 60 && !i.closest('#flow-batch-overlay');
      });
      const vids = Array.from(main.querySelectorAll('video')).filter(v => !v.closest('#flow-batch-overlay'));
      const txt = (main.innerText || '').trim();
      const isEmptyHint = /开始创建|拖放媒体|Start creating|Drag and drop media/i.test(txt);
      return { count: imgs.length + vids.length, isEmptyHint };
    })()`;

    // 先取消任何输入框焦点，防止全选误选中输入框文字
    await cdp.eval(`(() => {
      try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch {}
      try { window.focus(); } catch {}
    })()`, 4_000).catch(() => {});
    await sleep(250);

    let snap = await cdp.eval(countMediaJs, 5_000).catch(() => ({ count: 0, isEmptyHint: true }));
    let before = Number(snap?.count || 0);
    if (before === 0 && !snap?.isEmptyHint) {
      for (let w = 0; w < 5 && before === 0; w++) {
        await sleep(400);
        snap = await cdp.eval(countMediaJs, 5_000).catch(() => ({ count: 0, isEmptyHint: true }));
        before = Number(snap?.count || 0);
        if (snap?.isEmptyHint) break;
      }
    }
    if (before === 0) {
      return { ok: true, before: 0, after: 0, confirmed: false, note: '当前页面没有媒体' };
    }

    // 方式 1：严格复刻 FlowCue 的 fireKey(Cmd/Ctrl+A -> Delete -> Backspace)
    const runFireKeysAndConfirm = async (useCdpKeys: boolean) => {
      if (!useCdpKeys) {
        await cdp.eval(`(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const isMac = /Mac/i.test(navigator.platform || navigator.userAgent || '');
          const fireKey = (type, key, code, keyCode, ctrl) => {
            const makeEv = (useMeta, useCtrl) => {
              const ev = new KeyboardEvent(type, {
                key, code, ctrlKey: !!useCtrl, metaKey: !!useMeta,
                bubbles: true, cancelable: true, composed: true, view: window,
              });
              try {
                Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
                Object.defineProperty(ev, 'which', { get: () => keyCode });
              } catch {}
              return ev;
            };
            const target = document.querySelector('flow-project-page, main') || document.body;
            if (ctrl) {
              target.dispatchEvent(makeEv(isMac, !isMac));
              document.dispatchEvent(makeEv(isMac, !isMac));
            } else {
              target.dispatchEvent(makeEv(false, false));
              document.dispatchEvent(makeEv(false, false));
            }
          };
          fireKey('keydown', 'a', 'KeyA', 65, true);
          fireKey('keyup', 'a', 'KeyA', 65, true);
          await sleep(650);
          fireKey('keydown', 'Delete', 'Delete', 46, false);
          fireKey('keyup', 'Delete', 'Delete', 46, false);
          await sleep(150);
          fireKey('keydown', 'Backspace', 'Backspace', 8, false);
          fireKey('keyup', 'Backspace', 'Backspace', 8, false);
        })()`, 6_000).catch(() => {});
      } else {
        // 方式 2 兜底：原生 CDP 按键事件（后台静默窗口下更可靠）
        const isMac = process.platform === 'darwin';
        const mod = isMac ? 4 : 2; // 4 = Meta, 2 = Control
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod }, 3_000).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod }, 3_000).catch(() => {});
        await sleep(650);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 }, 3_000).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 }, 3_000).catch(() => {});
        await sleep(150);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, 3_000).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, 3_000).catch(() => {});
      }

      // 轮询点击确认删除/移至回收站弹窗（支持连续 2 层确认弹窗）
      return await cdp.eval(`(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const findConfirmBtn = () => {
          const btns = Array.from(document.querySelectorAll(
            "[role='dialog'] button, mat-dialog-container button, .cdk-overlay-pane button, [role='alertdialog'] button"
          ));
          return btns.find(b => {
            if (!b.offsetParent || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
            const t = (b.textContent || '').trim();
            if (!t || /^(取消|关闭|關閉|Cancel|Close|Dismiss)$/i.test(t)) return false;
            return /^(删除|刪除|永久删除|永久刪除|移至回收站|移到回收站|移至垃圾桶|移到垃圾桶|将所有内容移至回收站|將所有內容移至回收站|将所有内容移到回收站|將所有內容移至垃圾桶|全部移至回收站|确定|確定|确认|確認|Delete|Move to trash|Move all to trash|Confirm)$/i.test(t)
              || /(移至回收站|移到回收站|移至垃圾桶|移到垃圾桶|Move.*to trash)/i.test(t);
          });
        };
        let confirmCount = 0;
        let idleAfterConfirm = 0;
        for (let i = 0; i < 16; i++) {
          await sleep(280);
          const b = findConfirmBtn();
          if (b) {
            b.click();
            confirmCount++;
            idleAfterConfirm = 0;
            await sleep(320);
          } else if (confirmCount > 0) {
            idleAfterConfirm++;
            if (idleAfterConfirm >= 4) break;
          }
        }
        return confirmCount;
      })()`, 12_000).catch(() => 0);
    };

    let confirmCount = await runFireKeysAndConfirm(false);
    let after = Number((await cdp.eval(countMediaJs, 5_000).catch(() => ({ count: before })))?.count ?? before);
    if (after >= before && confirmCount === 0) {
      confirmCount = await runFireKeysAndConfirm(true);
    }

    for (let i = 0; i < 15 && after > 0; i++) {
      await sleep(400);
      after = Number((await cdp.eval(countMediaJs, 5_000).catch(() => ({ count: after })))?.count ?? after);
    }
    return {
      ok: after < before,
      before,
      after,
      confirmed: confirmCount > 0,
      note: after >= before ? 'Cmd/Ctrl+A + Delete 未生效' : undefined,
    };
  } catch (e: any) {
    return { ok: false, before: 0, after: 0, confirmed: false, note: e?.message || String(e) };
  } finally {
    await stopPageKeepAwake(cdp);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }, 2_000).catch(() => {});
    cdp.close();
  }
}

/**
 * 在单个已就绪的 Flow 项目页上执行一整批生图任务（支持页内多条流水线并发提交 + 唯一 ID 防串图 + 2K/4K 下载归位）
 */
export async function runFlowImageBatchOnSlot(
  pageWsUrl: string,
  items: FlowImageTaskItem[],
  cfg: FlowImageGenConfig,
  cb: FlowImageChunkCallbacks,
): Promise<{
  results: FlowImageTaskResult[];
  stopReason?: 'quota_exhausted' | 'abnormal' | 'res_locked' | 'aborted' | 'cdp_lost';
  stopMessage?: string;
}> {
  if (!items.length) return { results: [] };
  mkdirSync(cb.slotDownloadDir, { recursive: true });

  const cdp = new CdpSession(pageWsUrl);
  const results: FlowImageTaskResult[] = [];
  const settledRowIds = new Set<string>();
  const settleOnce = (res: FlowImageTaskResult) => {
    if (settledRowIds.has(res.rowId)) return;
    settledRowIds.add(res.rowId);
    results.push(res);
    cb.onRowSettled(res);
  };
  let stopReason: 'quota_exhausted' | 'abnormal' | 'res_locked' | 'aborted' | 'cdp_lost' | undefined;
  let stopMessage: string | undefined;

  try {
    await cdp.connect(12_000);
    await cdp.send('Network.enable', {}, 8_000);
    await cdp.send('Page.enable', {}, 8_000);
    await cdp.send('DOM.enable', {}, 8_000);
    await cdp.send('Runtime.enable', {}, 8_000);
    // 沿用 FlowCue 核心经验：开启后台聚焦模拟，并启用无痕 Web Lock + 本地 WebRTC 保活，确保「后台静默」窗口绝不被 Chrome 冻结或降频
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 5_000).catch(() => {});
    await startPageKeepAwake(cdp);
    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, 8_000).catch(() => {});
    await cdp
      .send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: cb.slotDownloadDir }, 8_000)
      .catch(() =>
        cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: cb.slotDownloadDir }, 8_000).catch(() => {}),
      );

    // 1) 配置生图模式与参数（图片 / 比例 / 模型 / 思考等级 / 输出张数）
    cb.onProgress(`⚙️ 正在切换 Flow 图片模式（${MODEL_LABEL_MAP[cfg.model]} · ${cfg.aspectRatio} · x${cfg.count} · ${cfg.downloadRes}）…`);
    const cfgRes = await configureFlowImageSettings(cdp, cfg);
    if (!cfgRes?.ok) {
      throw new Error(cfgRes?.error || '切换 Flow 生图设置失败');
    }
    cb.onLog(`🎨 ${cb.accountEmail} 已就绪生图参数：${cfgRes.summary || MODEL_LABEL_MAP[cfg.model]} · ${cfg.aspectRatio} · x${cfg.count} · 下载 ${cfg.downloadRes}`, 'info');

    // 2) 建立网络回包追踪器（ogiZ0b 核心生图 + as29s 媒体元数据），并严格记录所有非成图（参考图/历史图）ID 防止误认原图
    const projectId = extractProjectIdFromUrl(cb.projectUrl);
    const mediaById = new Map<string, CapturedMedia>();
    const nonOutputMediaIds = new Set<string>();
    const nonOutputUrls = new Set<string>();
    const claimedOutputMediaIds = new Set<string>();
    let highResLockedForAccount = false;
    const abnormalThreshold = Math.max(1, Math.floor(cb.abnormalSwitchThreshold ?? 20));
    let abnormalHits = Math.max(0, Math.floor(cb.initialAbnormalHits ?? 0));
    let baselineAbnormalCards = await countCanvasAbnormalCards(cdp);
    let baselineOtherFailCards = (await countCanvasGenericFailedCards(cdp)).count;
    const recordAbnormalHit = (detail?: string) => {
      abnormalHits++;
      cb.onAbnormalHit?.(abnormalHits);
      if (abnormalHits >= abnormalThreshold) {
        if (!stopReason) {
          stopReason = 'abnormal';
          stopMessage = `累计触发 ${abnormalHits} 次异常提醒（已达 ${abnormalThreshold} 次上限）`;
          cb.onLog(
            `🚨 ${cb.accountEmail} 已累计触发 ${abnormalHits}/${abnormalThreshold} 次异常提醒，停止派发新任务，等待本号已生成/进行中的图片全部下载完成后切换账号`,
            'warn',
          );
        }
      } else {
        cb.onLog(
          `⚠️ ${cb.accountEmail} 触发异常提醒（累计 ${abnormalHits}/${abnormalThreshold}${detail ? ` · ${detail.slice(0, 40)}` : ''}），不中断账号，正常继续生成下一条`,
          'warn',
        );
      }
    };
    const snapshotDomMediaToExclude = async (referencesOnly = false) => {
      const snap = await cdp.eval(`(() => {
        const ids = [];
        const urls = [];
        for (const img of Array.from(document.querySelectorAll(${JSON.stringify(referencesOnly ? 'flow-image-ingredient-chip img' : 'img[data-media-id], flow-image-ingredient-chip img')}))) {
          const mid = img.getAttribute('data-media-id');
          if (mid) ids.push(mid.toLowerCase());
          const src = img.getAttribute('src') || '';
          if (src.includes('flow-content.google/image/') || src.includes('lh3.googleusercontent.com/asb/') || src.includes('flow.google.com/asb/')) urls.push(src);
        }
        return { ids, urls };
      })()`, 5_000).catch(() => ({ ids: [], urls: [] }));
      for (const id of snap?.ids || []) nonOutputMediaIds.add(String(id).toLowerCase());
      for (const u of snap?.urls || []) nonOutputUrls.add(String(u));
    };
    await snapshotDomMediaToExclude();
    const reqTypeById = new Map<string, { rpc: 'ogiZ0b' | 'as29s' | 'SPrCad'; httpStatus?: number; postData?: string }>();
    const trackedByReqId = new Map<string, TrackedSubmit>();
    const trackedList: TrackedSubmit[] = [];
    const seenReqUuids = new Set<string>();
    const sprCadListeners = new Set<(ev: SPrCadEvent) => void>();
    const subscribeSPrCad = (fn: (ev: SPrCadEvent) => void) => {
      sprCadListeners.add(fn);
      return () => sprCadListeners.delete(fn);
    };
    const emitSPrCad = (ev: SPrCadEvent) => {
      for (const fn of [...sprCadListeners]) {
        try { fn(ev); } catch {}
      }
    };
    let activeUpsampleUrl1k: string | undefined;
    let awaitingReqBind: ((reqId: string, postData?: string, hasPostData?: boolean) => void) | null = null;
    const seenDlFiles = new Set<string>();
    try {
      for (const f of readdirSync(cb.slotDownloadDir)) {
        seenDlFiles.add(join(cb.slotDownloadDir, f));
      }
    } catch { }

    const attachMediaToSubmit = (sub: TrackedSubmit, m: CapturedMedia) => {
      const key = m.mediaId.toLowerCase();
      if (trackedList.some((other) => other !== sub && other.mediaIds.some((id) => id.toLowerCase() === key))) return;
      const prev = mediaById.get(key);
      mediaById.set(key, {
        mediaId: m.mediaId,
        workflowId: m.workflowId || prev?.workflowId,
        projectId: m.projectId || prev?.projectId || projectId,
        prompt: m.prompt || prev?.prompt || sub.prompt,
        url1k: m.url1k || prev?.url1k,
        capturedAt: m.capturedAt,
      });
      if (!sub.mediaIds.some((id) => id.toLowerCase() === key)) {
        sub.mediaIds.push(m.mediaId);
      }
    };

    const recentRpcs: string[] = [];
    cdp.on('Network.requestWillBeSent', (params: any) => {
      const url = String(params?.request?.url || '');
      if (!url.includes('batchexecute')) return;
      const rpcMatch = url.match(/[?&]rpcids=([^&]+)/);
      const rpcRaw = rpcMatch ? decodeURIComponent(rpcMatch[1]) : '';
      const rpcs = rpcRaw.split(',').map((x) => x.trim()).filter(Boolean);
      if (rpcRaw) {
        recentRpcs.push(rpcRaw);
        if (recentRpcs.length > 20) recentRpcs.shift();
      }
      const matchedRpc: 'ogiZ0b' | 'as29s' | 'SPrCad' | null =
        rpcs.includes('ogiZ0b') ? 'ogiZ0b' : rpcs.includes('as29s') ? 'as29s' : rpcs.includes('SPrCad') ? 'SPrCad' : null;
      if (matchedRpc) {
        const postData = typeof params?.request?.postData === 'string' ? params.request.postData : undefined;
        reqTypeById.set(params.requestId, {
          rpc: matchedRpc,
          postData,
        });
        if (matchedRpc === 'ogiZ0b' && awaitingReqBind) {
          const fn = awaitingReqBind;
          awaitingReqBind = null;
          fn(params.requestId, postData, Boolean(params?.request?.hasPostData));
        } else if (matchedRpc === 'SPrCad') {
          emitSPrCad({ kind: 'start', ts: Date.now() });
        }
      }
    });

    cdp.on('Network.responseReceived', (params: any) => {
      const meta = reqTypeById.get(params.requestId);
      if (meta) {
        meta.httpStatus = Number(params?.response?.status) || 200;
      }
    });

    cdp.on('Network.loadingFinished', async (params: any) => {
      const meta = reqTypeById.get(params.requestId);
      if (!meta) return;
      reqTypeById.delete(params.requestId);
      let body = '';
      try {
        const res = await cdp.send('Network.getResponseBody', { requestId: params.requestId }, 12_000);
        body = res?.base64Encoded ? Buffer.from(res.body || '', 'base64').toString('utf8') : String(res?.body || '');
      } catch {
        return;
      }

      if (meta.rpc === 'ogiZ0b') {
        const sub = trackedByReqId.get(params.requestId);
        if (!sub) return;
        const errHit = extractErrorKind(body, meta.httpStatus);
        if (errHit.kind || (meta.httpStatus && meta.httpStatus >= 400)) {
          sub.status = 'failed';
          sub.errorKind = errHit.kind || 'other';
          sub.error = errHit.detail || `Flow 生图接口返回 HTTP ${meta.httpStatus}`;
          sub.resolveGen?.();
          return;
        }
        const medias = parseMediaFromBody(body, projectId, nonOutputMediaIds, nonOutputUrls);
        for (const m of medias) attachMediaToSubmit(sub, m);
        if (sub.mediaIds.length >= sub.expectedCount) {
          sub.status = 'completed';
          sub.resolveGen?.();
        } else {
          // 检查 ogiZ0b 是否明确返回了 batchexecute RPC 错误码（如 ["wrb.fr","ogiZ0b",null,null,null,[7],"generic"]）
          const decodedErr = unescapeBatchexecuteString(body);
          const rpcErrMatch = decodedErr.match(/"wrb\.fr"\s*,\s*"ogiZ0b"\s*,\s*null\s*,\s*null\s*,\s*null\s*,\s*\[(\d+)\]/);
          if (rpcErrMatch) {
            sub.status = 'failed';
            sub.errorKind = rpcErrMatch[1] === '8' ? 'quota_exhausted' : 'other';
            sub.error = `Flow 生图接口返回错误码 ${rpcErrMatch[1]}（未生成图片）`;
            sub.resolveGen?.();
            return;
          }
        }
      } else if (meta.rpc === 'as29s') {
        const medias = parseMediaFromBody(body, projectId, nonOutputMediaIds, nonOutputUrls);
        const decoded = unescapeBatchexecuteString(body);
        const decodedLower = decoded.toLowerCase();
        // 若当前没有正在生成的任务，说明这是上传参考图或页面预载返回的历史/参考图元数据，直接记入排除表
        const hasGenerating = trackedList.some((s) => s.status === 'generating');
        if (!hasGenerating) {
          for (const m of medias) {
            if (mediaById.has(m.mediaId.toLowerCase())) continue;
            nonOutputMediaIds.add(m.mediaId.toLowerCase());
            if (m.url1k) nonOutputUrls.add(m.url1k);
          }
          return;
        }
        for (const m of medias) {
          const mk = m.mediaId.toLowerCase();
          let owner = trackedList.find((sub) => sub.mediaIds.some((id) => id.toLowerCase() === mk));
          if (!owner && m.url1k) {
            const urlPos = decoded.indexOf(m.url1k);
            if (urlPos >= 0) {
              const local = decodedLower.slice(Math.max(0, urlPos - 2400), urlPos + 1200);
              const matches = trackedList.filter((sub) => sub.requestUuids.some((uuid) => local.includes(uuid)));
              if (matches.length === 1 && matches[0].status === 'generating') owner = matches[0];
            }
          }
          if (owner) {
            attachMediaToSubmit(owner, m);
            if (owner.mediaIds.length >= owner.expectedCount && owner.status === 'generating') {
              owner.status = 'completed';
              owner.resolveGen?.();
            }
          }
        }
      } else if (meta.rpc === 'SPrCad') {
        emitSPrCad(parseSPrCadResponse(body, meta.httpStatus, nonOutputUrls, activeUpsampleUrl1k));
      }
    });

    cdp.on('Network.loadingFailed', (params: any) => {
      const meta = reqTypeById.get(params.requestId);
      if (!meta) return;
      reqTypeById.delete(params.requestId);
      if (meta.rpc === 'SPrCad') {
        emitSPrCad({ kind: 'done', ok: false, reason: 'upscale_failed', ts: Date.now() });
        return;
      }
      if (meta.rpc !== 'ogiZ0b') return;
      const sub = trackedByReqId.get(params.requestId);
      if (sub && sub.status === 'generating') {
        sub.status = 'failed';
        sub.errorKind = 'other';
        sub.error = `网络请求中断：${params?.errorText || 'unknown'}`;
        sub.resolveGen?.();
      }
    });

    // 3) 流水线并发调度：最多 perAccountConcurrency 条同时在谷歌后台画，串行操作输入框与下载菜单（0 冲突）
    const maxInFlight = Math.max(1, Math.min(6, Math.floor(cfg.perAccountConcurrency || 2)));
    const submitDelayMs = Math.max(0, Math.min(120, cfg.submitDelaySec ?? 20)) * 1000;
    let uiLock: Promise<void> = Promise.resolve();
    const withUiLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      const prev = uiLock;
      let release!: () => void;
      uiLock = new Promise<void>((r) => { release = r; });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    const queue = [...items];
    const inFlightPromises = new Set<Promise<void>>();
    let lastSubmitAt = 0;
    let consecutiveUploadFails = 0;
    const failedUploadRefKeys = new Set<string>();

    const runOneItem = async (item: FlowImageTaskItem) => {
      const row = item.row;
      if (stopReason || cb.isAborted() || cdp.closed) {
        const res: FlowImageTaskResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          notSubmitted: true,
          error: stopMessage || '任务已中断，退回队列',
        };
        settleOnce(res);
        return;
      }

      const sub: TrackedSubmit = {
        rowId: row.id,
        prompt: row.prompt,
        promptKey: normPromptKey(row.prompt),
        requestUuids: [],
        submittedAt: Date.now(),
        expectedCount: cfg.count || 1,
        mediaIds: [],
        status: 'submitting',
      };
      let genDonePromise!: Promise<void>;
      genDonePromise = new Promise<void>((resolve) => {
        sub.resolveGen = resolve;
      });

      // 阶段 A：独占输入框提交任务（约 1~4 秒拿到 ogiZ0b 回执即释放输入框给下一条！）
      const submitOutcome = await withUiLock(async (): Promise<{ ok: boolean; err?: string; kind?: FlowImageTaskResult['errorKind']; notSubmitted?: boolean }> => {
        if (stopReason || cb.isAborted() || cdp.closed) {
          return { ok: false, err: stopMessage || '已停止', notSubmitted: true };
        }
        const waitGap = lastSubmitAt > 0
          ? Math.max(0, submitDelayMs + Math.floor(Math.random() * 1400) - (Date.now() - lastSubmitAt))
          : 0;
        if (waitGap > 0) await sleep(waitGap);

        cb.onRowStarted(
          row.id,
          item.refUploadPaths.length > 0
            ? `📤 挂载 ${item.refUploadPaths.length} 张参考图并提交生图（${cb.accountEmail}）…`
            : `✍️ 提交纯文生图（${cb.accountEmail}）…`,
        );

        await clearComposer(cdp);
        const att = await attachReferenceImages(
          cdp,
          item.refUploadPaths,
          cb.knownUploadedNames,
          cb.onUploadedNames,
          cb.onLog,
          (msg) => cb.onRowProgress(row.id, `${msg}（${cb.accountEmail}）`),
        );
        if (!att.ok) {
          if (att.errorKind === 'upload_policy') {
            return { ok: false, err: att.error || 'Flow 拒绝上传参考图', kind: 'upload_policy', notSubmitted: false };
          }
          consecutiveUploadFails++;
          const refKey = item.refUploadPaths.map((p) => basename(p).toLowerCase()).sort().join('|');
          const errText = att.error || '挂载参考图失败';
          const isStuckUpload = /转圈|未就绪|超时|禁止重复上传|未能挂载到提示框/.test(errText);
          if (isStuckUpload || (refKey && failedUploadRefKeys.has(refKey)) || consecutiveUploadFails >= 2) {
            if (!stopReason) {
              stopReason = 'cdp_lost';
              stopMessage = `${errText}，已熔断停止本号防重复堆图，自动换号继续`;
              cb.onLog(`🛑 ${cb.accountEmail} ${stopMessage}`, 'warn');
            }
          } else if (refKey) {
            failedUploadRefKeys.add(refKey);
          }
          return { ok: false, err: errText, kind: att.errorKind || 'other', notSubmitted: true };
        }
        if (item.refUploadPaths.length > 0) {
          consecutiveUploadFails = 0;
        }

        // 只排除本次挂载的参考图，画布上可能已有其他任务的新结果。
        await snapshotDomMediaToExclude(true);

        // 准备捕获 ogiZ0b requestId（含 reCAPTCHA 耗时，最长等 18 秒）
        recentRpcs.length = 0;
        let capturedReqId = '';
        let earlyFired = false;
        let cancelReqBind = () => {};
        const reqBindPromise = new Promise<string>((resolve) => {
          const bind = (id: string, postData?: string, hasPostData?: boolean) => {
            clearTimeout(timer);
            earlyFired = true;
            // 同步立刻绑定 trackedByReqId，并提取 f.req 里的唯一 v4 UUID（彻底消除回包竞态与并发串图）
            sub.reqId = id;
            sub.status = 'generating';
            if (postData) {
              sub.requestUuids.push(...extractRequestUuidsFromPostData(postData, projectId, nonOutputMediaIds, seenReqUuids));
            } else if (hasPostData) {
              cdp.send('Network.getRequestPostData', { requestId: id }, 4_000)
                .then((r) => {
                  if (typeof r?.postData === 'string') {
                    sub.requestUuids.push(...extractRequestUuidsFromPostData(r.postData, projectId, nonOutputMediaIds, seenReqUuids));
                  }
                })
                .catch(() => {});
            }
            trackedByReqId.set(id, sub);
            if (!trackedList.includes(sub)) trackedList.push(sub);
            resolve(id);
          };
          cancelReqBind = () => {
            clearTimeout(timer);
            if (awaitingReqBind === bind) awaitingReqBind = null;
            resolve('');
          };
          const timer = setTimeout(cancelReqBind, 18_000);
          awaitingReqBind = bind;
        });

        const typed = await typePromptAndSubmit(cdp, row.prompt, () => earlyFired);
        if (!typed.ok) {
          cancelReqBind();
          return { ok: false, err: typed.error || '提交失败', kind: 'other', notSubmitted: false };
        }

        capturedReqId = await reqBindPromise;
        lastSubmitAt = Date.now();
        if (!capturedReqId) {
          // 检查是不是立刻弹了额度耗尽 / 异常 / 政策报错 Toast
          await sleep(600);
          const toast = await inspectPageToastError(cdp);
          if (toast.kind) {
            return {
              ok: false,
              err: toast.text || '提交被拦截',
              kind: toast.kind,
              notSubmitted: toast.kind === 'quota_exhausted' || toast.kind === 'abnormal',
            };
          }
          const rpcHint = recentRpcs.length ? `（近期RPC: ${recentRpcs.slice(-5).join(',')}）` : '';
          const dbgHint = typed.debugInfo ? ` [${typed.debugInfo}]` : '';
          const lenHint = row.prompt.length > 4000 ? `（提示词长达 ${row.prompt.length} 字，请检查是否整批粘贴到了同一行）` : '';
          return { ok: false, err: `点击生成后未捕获到 ogiZ0b 生图请求${lenHint}${rpcHint}${dbgHint}`, kind: 'other', notSubmitted: false };
        }

        cb.onRowProgress(row.id, `🎨 生成中（订单 ${capturedReqId.slice(-6)} · ${cb.accountEmail}）…`);
        return { ok: true };
      });

      if (!submitOutcome.ok) {
        if (submitOutcome.kind === 'quota_exhausted') {
          stopReason = 'quota_exhausted';
          stopMessage = submitOutcome.err || '生图额度已耗尽';
          cb.onLog(`🪫 ${cb.accountEmail} 提交「${row.groupName}」命中额度耗尽：${stopMessage}（等待在途图片下载完后换号）`, 'warn');
        } else if (submitOutcome.kind === 'abnormal') {
          recordAbnormalHit(submitOutcome.err);
        } else {
          cb.onLog(`⚠️ ${cb.accountEmail} 提交「${row.groupName}」未成功：${submitOutcome.err || '未知原因'}`, 'warn');
        }
        const res: FlowImageTaskResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: submitOutcome.err,
          errorKind: submitOutcome.kind,
          notSubmitted: submitOutcome.notSubmitted,
        };
        settleOnce(res);
        return;
      }

      // 阶段 B：异步等待本条 ogiZ0b + as29s 完成（即使触发换号条件也不强杀在途任务，确保已发出去的图画完并下载完！）
      const genWaitDeadline = Date.now() + 120_000;
      while (sub.status === 'generating' && Date.now() < genWaitDeadline && !cb.isAborted() && !cdp.closed) {
        await Promise.race([genDonePromise, sleep(4_000)]);
        if (sub.status !== 'generating') break;
        const curAbnCards = await countCanvasAbnormalCards(cdp);
        if (curAbnCards > baselineAbnormalCards) {
          baselineAbnormalCards = curAbnCards;
          sub.status = 'failed';
          sub.errorKind = 'abnormal';
          sub.error = '画布提示异常活动（不计费）';
          break;
        }
        const curOtherFail = await countCanvasGenericFailedCards(cdp);
        if (curOtherFail.count > baselineOtherFailCards) {
          baselineOtherFailCards = curOtherFail.count;
          const kindHit = extractErrorKind(curOtherFail.sample);
          sub.status = 'failed';
          sub.errorKind = kindHit.kind || 'other';
          sub.error = curOtherFail.sample || '画布显示生成失败';
          break;
        }
        const liveErr = await inspectPageToastError(cdp);
        if (liveErr.kind === 'quota_exhausted') {
          sub.status = 'failed';
          sub.errorKind = 'quota_exhausted';
          sub.error = liveErr.text || '今日生图额度已耗尽';
          break;
        }
      }
      if (sub.status === 'generating') {
        // 再次检查页面是否弹了限额或异常 Toast
        const toast = await inspectPageToastError(cdp);
        if (toast.kind) {
          sub.status = 'failed';
          sub.errorKind = toast.kind;
          sub.error = toast.text || '生成失败';
        } else if (sub.mediaIds.length === 0) {
          sub.status = 'failed';
          sub.errorKind = 'timeout';
          sub.error = '等待生图结果超时（120秒）';
        } else {
          sub.status = 'completed';
        }
      }

      if (sub.status === 'failed') {
        if (sub.errorKind === 'quota_exhausted') {
          stopReason = 'quota_exhausted';
          stopMessage = sub.error;
        } else if (sub.errorKind === 'abnormal') {
          recordAbnormalHit(sub.error);
        }
        const res: FlowImageTaskResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: sub.error || '生图失败',
          errorKind: sub.errorKind || 'other',
          notSubmitted: sub.errorKind === 'quota_exhausted' || sub.errorKind === 'abnormal',
        };
        settleOnce(res);
        return;
      }

      // 阶段 C：只匹配已归属到本次请求的图片 ID。
      const expectedNum = Math.max(1, sub.expectedCount || cfg.count || 1);
      const domDiscovered: CapturedMedia[] = [];
      for (let waitDom = 0; waitDom < 12; waitDom++) {
        const cards: Array<{ mediaId: string; src: string; label: string }> = await cdp.eval(`(() => {
          const out = [];
          for (const img of Array.from(document.querySelectorAll('img[data-media-id]'))) {
            const mediaId = (img.getAttribute('data-media-id') || '').trim();
            if (!mediaId) continue;
            const card = img.closest('[role="group"], flow-image-tile') || img.parentElement;
            const label = (card?.getAttribute?.('aria-label') || img.getAttribute?.('alt') || card?.innerText || '').replace(/\\s+/g, ' ').trim();
            const src = img.getAttribute('src') || '';
            out.push({ mediaId, src, label });
          }
          return out;
        })()`, 5_000).catch(() => []);
        const ownMediaIds = new Set(sub.mediaIds.map((id) => id.toLowerCase()));
        const uniqueCards = new Map<string, (typeof cards)[number]>();
        for (const card of cards || []) {
          const id = card.mediaId.toLowerCase();
          if (!ownMediaIds.has(id) || nonOutputMediaIds.has(id) || claimedOutputMediaIds.has(id)) continue;
          if (!isUploadedAssetLabel(card.label)) uniqueCards.set(id, card);
        }
        const picked = [...uniqueCards.values()].slice(0, expectedNum);
        if (picked.length < expectedNum && waitDom < 11) {
          await sleep(600);
          continue;
        }
        if (picked.length > 0) {
          for (const c of picked) {
            const k = c.mediaId.toLowerCase();
            claimedOutputMediaIds.add(k);
            const netInfo = mediaById.get(k);
            domDiscovered.push({
              mediaId: c.mediaId,
              projectId: netInfo?.projectId || projectId || undefined,
              url1k: (c.src && (c.src.includes('flow-content.google') || c.src.includes('lh3.googleusercontent.com'))) ? c.src : netInfo?.url1k,
              capturedAt: Date.now(),
            });
          }
          break;
        }
        await sleep(600);
      }

      // 合并 DOM 实测卡片（保证 100% 能在画布上找到并点 2K）与网络层解析结果（作为兜底）
      const mergedMap = new Map<string, CapturedMedia>();
      for (const m of domDiscovered) {
        mergedMap.set(m.mediaId.toLowerCase(), m);
      }
      for (const id of sub.mediaIds) {
        const k = id.toLowerCase();
        if (nonOutputMediaIds.has(k) || mergedMap.has(k)) continue;
        const netM = mediaById.get(k);
        if (netM && mergedMap.size < expectedNum) {
          claimedOutputMediaIds.add(k);
          mergedMap.set(k, netM);
        }
      }
      const medias = [...mergedMap.values()];

      if (!medias.length) {
        const res: FlowImageTaskResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: '生成完成但未在页面解析到新生成图片',
          errorKind: 'other',
        };
        settleOnce(res);
        return;
      }

      cb.onRowProgress(row.id, `⬇️ 正在下载 ${medias.length} 张 ${highResLockedForAccount ? '1K' : cfg.downloadRes} 图片（${cb.accountEmail}）…`);
      const existingBefore = item.keepOld ? findGeneratedImagePaths(item.outputDir, row.groupName) : [];
      const baseIndexOffset = item.keepOld ? existingBefore.length : 0;
      const totalOutCount = baseIndexOffset + expectedNum;
      const savedPaths: string[] = [];
      let lastDlErr = '';

      const moveCapturedToDest = async (srcFile: string, idx1: number): Promise<string> => {
        const ext = extname(srcFile) || '.jpg';
        const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, ext);
        mkdirSync(dirname(dest), { recursive: true });
        if (!item.keepOld) {
          // 替换旧图模式：连同同名的其他后缀（如旧的 .jpg / .png / .webp）一并清掉，避免残留坏图或重复显示
          for (const oldExt of ['.jpg', '.jpeg', '.png', '.webp']) {
            const oldPath = dest.replace(/\.(jpe?g|png|webp|gif)$/i, oldExt);
            try { if (existsSync(oldPath)) unlinkSync(oldPath); } catch { }
          }
        } else {
          try { if (existsSync(dest)) unlinkSync(dest); } catch { }
        }
        try {
          renameSync(srcFile, dest);
        } catch {
          const buf = await import('node:fs').then((fs) => fs.readFileSync(srcFile));
          writeFileSync(dest, buf);
          try { unlinkSync(srcFile); } catch { }
        }
        return dest;
      };

      const allowFallback1k = Boolean(cfg.fallback1k ?? false);
      const wantHighRes = cfg.downloadRes === '2K' || cfg.downloadRes === '4K';
      const maxHighResRetries = allowFallback1k ? 2 : 3;
      let resLockedSwitch = false;

      for (let i = 0; i < medias.length; i++) {
        if (i > 0) await sleep(800);
        const m = medias[i];
        const idx1 = baseIndexOffset + i + 1;
        let savedPath: string | null = null;

        if (!wantHighRes || (highResLockedForAccount && allowFallback1k)) {
          if (m.url1k) {
            const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, '.jpg');
            const saved1k = await download1kDirect(cdp, m.url1k, dest);
            if (saved1k) savedPath = saved1k;
            else lastDlErr = '1K 直拉未返回有效图片';
          }
          if (!savedPath) {
            const ui1k = await withUiLock(async () =>
              triggerAndCaptureHighResDownload(
                cdp, m, '1K', cb.projectUrl, cb.slotDownloadDir, seenDlFiles,
                (stMsg) => cb.onRowProgress(row.id, `${stMsg}（${cb.accountEmail}）`),
              ),
            );
            if (ui1k.file && existsSync(ui1k.file)) savedPath = await moveCapturedToDest(ui1k.file, idx1);
            else lastDlErr = `1K:${ui1k.reason}`;
          }
        } else if (highResLockedForAccount && !allowFallback1k) {
          resLockedSwitch = true;
          lastDlErr = `账号不支持 ${cfg.downloadRes}（未开启 1K 兜底）`;
          break;
        } else {
          // 2K / 4K 高清重塑下载：支持原地多次重试重新下载（默认关闭 1K 兜底时最多原地重下 3 次，不降级凑数！）
          let dlRes: HighResDownloadResult = { file: null, reason: 'timeout' };
          for (let tryIdx = 1; tryIdx <= maxHighResRetries; tryIdx++) {
            if (tryIdx > 1) {
              cb.onRowProgress(row.id, `🔁 ${cfg.downloadRes} 重新下载（第 ${tryIdx}/${maxHighResRetries} 次 · ${cb.accountEmail}）…`);
              cb.onLog(`🔁 ${row.groupName} 第 ${i + 1} 张 ${cfg.downloadRes} 首次未下成（${dlRes.reason}），原地重新下载第 ${tryIdx}/${maxHighResRetries} 次…`, 'warn');
              await sleep(2500);
            }
            dlRes = await withUiLock(async () => {
              await sleep(tryIdx === 1 ? 700 : 400);
              activeUpsampleUrl1k = m.url1k;
              try {
                return await triggerAndCaptureHighResDownload(
                  cdp,
                  m,
                  cfg.downloadRes,
                  cb.projectUrl,
                  cb.slotDownloadDir,
                  seenDlFiles,
                  (stMsg) => cb.onRowProgress(row.id, `${stMsg}（${cb.accountEmail}）`),
                  subscribeSPrCad,
                );
              } finally {
                activeUpsampleUrl1k = undefined;
              }
            });
            if (dlRes.file && existsSync(dlRes.file)) {
              savedPath = await moveCapturedToDest(dlRes.file, idx1);
              break;
            }
            // 免费号明确锁定 2K/4K 或误命中参考图：无需原地重复点 3 次
            if (dlRes.reason === 'res_locked_for_tier' || dlRes.reason === 'uploaded_ref') {
              break;
            }
          }

          if (!savedPath) {
            if (dlRes.reason === 'uploaded_ref') {
              lastDlErr = '命中上传参考图已拦截';
            } else if (dlRes.reason === 'res_locked_for_tier') {
              highResLockedForAccount = true;
              if (!allowFallback1k) {
                resLockedSwitch = true;
                if (!stopReason) {
                  stopReason = 'res_locked';
                  stopMessage = `当前账号方案不支持 ${cfg.downloadRes}（未开启 1K 兜底）`;
                }
                lastDlErr = stopMessage || `当前账号方案不支持 ${cfg.downloadRes}（未开启 1K 兜底）`;
                break;
              }
            }

            if (!resLockedSwitch && dlRes.reason !== 'uploaded_ref') {
              if (allowFallback1k) {
                // 仅当用户手动开启「2K/4K 失败降级 1K 兜底」时才走 1K 兜底
                if (m.url1k) {
                  const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, '.jpg');
                  const saved1k = await download1kDirect(cdp, m.url1k, dest);
                  if (saved1k) savedPath = saved1k;
                }
                if (!savedPath) {
                  const ui1k = await withUiLock(async () =>
                    triggerAndCaptureHighResDownload(
                      cdp, m, '1K', cb.projectUrl, cb.slotDownloadDir, seenDlFiles,
                      (stMsg) => cb.onRowProgress(row.id, `${stMsg}（${cb.accountEmail}）`),
                    ),
                  );
                  if (ui1k.file && existsSync(ui1k.file)) savedPath = await moveCapturedToDest(ui1k.file, idx1);
                  else lastDlErr = `${cfg.downloadRes}:${dlRes.reason}, 1K:${ui1k.reason}`;
                }
                if (savedPath) {
                  const reasonText =
                    dlRes.reason === 'res_locked_for_tier'
                      ? `当前账号不支持 ${cfg.downloadRes}（方案锁定，后续图片直接走 1K）`
                      : dlRes.reason === 'upscale_failed'
                        ? `Flow ${cfg.downloadRes} 高清重塑失败`
                        : dlRes.reason === 'no_trigger_toast'
                          ? `点击 ${cfg.downloadRes} 后 ${dlRes.waitedSec || 18}s 未收到高清重塑提示`
                          : dlRes.reason === 'menu_not_found'
                            ? `未找到卡片的 ${cfg.downloadRes} 下载菜单`
                            : `${cfg.downloadRes} 高清重塑等待 ${dlRes.waitedSec || 75}s 超时未落盘`;
                  cb.onLog(`⚠️ ${row.groupName} 第 ${i + 1} 张：${reasonText}，已按选项降级保存 1K 原图`, 'warn');
                }
              } else {
                const reasonDesc =
                  dlRes.reason === 'upscale_failed'
                    ? 'Flow 高清重塑失败'
                    : dlRes.reason === 'no_trigger_toast'
                      ? `点击后 ${dlRes.waitedSec || 18}s 无重塑提示`
                      : dlRes.reason === 'menu_not_found'
                        ? '画布未找到下载菜单'
                        : `重塑等待 ${dlRes.waitedSec || 75}s 超时`;
                lastDlErr = `${cfg.downloadRes} 原地重试 ${maxHighResRetries} 次均失败（${reasonDesc}，未开 1K 兜底）`;
                cb.onLog(`⚠️ ${row.groupName} 第 ${i + 1} 张：${lastDlErr}`, 'warn');
              }
            }
          }
        }

        if (savedPath) savedPaths.push(savedPath);
      }

      const finalRes: FlowImageTaskResult = savedPaths.length === expectedNum
        ? { rowId: row.id, ok: true, savedPaths }
        : resLockedSwitch && savedPaths.length === 0
          ? { rowId: row.id, ok: false, savedPaths: [], notSubmitted: true, error: lastDlErr || `账号不支持 ${cfg.downloadRes}，自动换号重试`, errorKind: 'other' }
          : { rowId: row.id, ok: false, savedPaths, error: `应保存 ${expectedNum} 张，实际保存 ${savedPaths.length} 张${lastDlErr ? `（${lastDlErr}）` : ''}`, errorKind: 'other' };
      settleOnce(finalRes);
    };

    // 4) 泵送队列，维持最多 maxInFlight 条页内同时生成
    while (queue.length > 0 && !stopReason && !cb.isAborted() && !cdp.closed) {
      while (inFlightPromises.size < maxInFlight && queue.length > 0 && !stopReason && !cb.isAborted() && !cdp.closed) {
        const nextItem = queue.shift()!;
        const p = runOneItem(nextItem).finally(() => inFlightPromises.delete(p));
        inFlightPromises.add(p);
        // 稍微让出事件循环，让 submit 互斥锁按序起跑
        await sleep(150);
      }
      if (inFlightPromises.size > 0) {
        await Promise.race([...inFlightPromises]);
      }
    }

    // 等待本批已经发出去的任务全部画完落盘
    if (inFlightPromises.size > 0) {
      await Promise.allSettled([...inFlightPromises]);
    }

    // 把因限额/异常/中断而没来得及取出的剩余任务也无损退回
    for (const leftover of queue) {
      settleOnce({
        rowId: leftover.row.id,
        ok: false,
        savedPaths: [],
        notSubmitted: true,
        error: stopMessage || '本号已停止，退回队列换号继续',
      });
    }

    if (cb.isAborted() && !stopReason) stopReason = 'aborted';
    if (cdp.closed && !stopReason) stopReason = 'cdp_lost';
    return { results, stopReason, stopMessage };
  } catch (e: any) {
    const errMsg = e?.message || String(e);
    const kindHit = extractErrorKind(errMsg);
    if (kindHit.kind) {
      stopReason = kindHit.kind === 'abnormal' ? 'abnormal' : kindHit.kind === 'quota_exhausted' ? 'quota_exhausted' : undefined;
      stopMessage = errMsg;
    }
    for (const it of items) {
      settleOnce({
        rowId: it.row.id,
        ok: false,
        savedPaths: [],
        notSubmitted: true,
        error: stopMessage || errMsg || '页面初始化中断，已退回队列换号重试',
      });
    }
    return { results, stopReason: stopReason || 'cdp_lost', stopMessage: stopMessage || errMsg };
  } finally {
    await stopPageKeepAwake(cdp);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }, 2_000).catch(() => {});
    cdp.close();
  }
}

export function getImageGroupFolderSummary(groupName: string) {
  return groupFolderName(groupName);
}
