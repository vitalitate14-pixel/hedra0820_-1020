import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { imageOutputPathFor } from './assets';
import { completeGoogleOauthOnPort } from './cdpGoogleOauth';
import { CdpSession } from './imageCdpRunner';
import type { FlowRow, GptCollageMode, GptImageAspectRatio } from './types';

/**
 * Chrome CDP 原生 ChatGPT 生图执行器（对标 G生图_Mac开发纯净源码_v1.1.1）
 *
 * 完整支持：
 * - 纯文生图（0 参考图）与单/多参考图（同对话去重、优先从 ChatGPT 资料库复用、免费号智能拼图与 >15MB 压缩）
 * - React Fiber `onSystemHintsChange(['picture_v2'] / ['search', 'picture_v2'])` + `+` 菜单兜底
 * - 同对话复用（每对话最多 N 条自动开新对话）、每步随机停顿与发送前缓冲
 * - 只回文字未出图自动补一句「请直接生成图片」再等一轮（Nudge）
 * - 精准解析限额恢复时间（「明天 10:32」「17 小时后」等，读不出按 24h）；上传受限独立标记 24h（仍可接纯文生图）
 * - 同源 fetch 拿原图二进制 + 魔数校验 + 重试 3 次 + 刷新原对话补取 1 次
 * - 遇到 Cloudflare 人机验证绝不绕过，暂停提示人工处理或自动换号
 */

export interface GptImageTaskItem {
  row: FlowRow;
  refPaths: string[];
  outputDir: string;
  keepOld: boolean;
}

export interface GptImageConfig {
  perChat: number;
  actionPauseSec: number;
  preSendDelaySec: number;
  taskIntervalSec: number;
  maxMessageChars: number;
  nudgeTextOnly: boolean;
  useLibraryFirst: boolean;
  collageMode: GptCollageMode;
  webSearch: boolean;
  searchHint: string;
  aspectRatio: GptImageAspectRatio;
  tmpDir: string;
}

export interface GptImageRowResult {
  rowId: string;
  ok: boolean;
  savedPaths: string[];
  error?: string;
  errorKind?: 'quota' | 'upload_limited' | 'refused' | 'too_long' | 'no_image' | 'download' | 'human_check' | 'not_logged_in' | 'other';
  notSubmitted?: boolean;
}

export interface GptImageBatchResult {
  stopReason: 'completed' | 'quota_exhausted' | 'upload_limited' | 'human_check' | 'not_logged_in' | 'cdp_lost' | 'aborted';
  stopMessage?: string;
  quotaResetAt?: number;
  quotaResetHint?: string;
  libraryFiles?: string[];
  results: GptImageRowResult[];
}

export interface GptImageRunnerCallbacks {
  accountEmail: string;
  debugPort?: number;
  knownLibraryFiles?: string[];
  isAborted: () => boolean;
  onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  onProgress: (msg: string) => void;
  onLibraryUpdated?: (files: string[]) => void;
  onRowStarted: (rowId: string, msg: string) => void;
  onRowProgress: (rowId: string, msg: string) => void;
  onRowSettled: (res: GptImageRowResult) => void;
}

const CHATGPT_URL = 'https://chatgpt.com/';
const MAX_DIRECT_ATTACH = 10;
const MAX_SINGLE_BYTES = 15 * 1024 * 1024;

const UPLOAD_FAIL_WORDS = [
  '上传未成功',
  '上传失败',
  '无法上传',
  'upload failed',
  'failed to upload',
  'file upload limit',
  'reached your file upload limit',
  '上传次数已达上限',
  '文件上传上限',
];

const QUOTA_LIMIT_WORDS = ['限额', '上限', 'limit', 'quota'];
const QUOTA_IMAGE_WORDS = [
  '图片生成', '图像生成', '生成图片', '生成图像', '图像创建', '创建图像', '图片创建', '创建图片',
  'image generation', 'generate images', 'generating images', 'image creation', 'create images', 'creating images',
  'more images',
];
const QUOTA_RESET_RE =
  /(明天|今天|今晚|\d+\s*(?:小时|分钟)|\d{1,2}[:：]\d{2}|\d{1,2}\s*点|tomorrow|\d+\s*(?:hours?|minutes?)|\d{1,2}:\d{2}\s*(?:am|pm)?)[^。.!！\n]{0,24}(恢复|重置|再试|可用|resets?|available|try again)|(恢复|重置|resets?|available again|try again)[^。.!！\n]{0,24}(明天|今天|今晚|\d+\s*(?:小时|分钟)|\d{1,2}[:：]\d{2}|\d{1,2}\s*点|tomorrow|\d+\s*(?:hours?|minutes?)|\d{1,2}:\d{2})/i;
const QUOTA_TIME_RE = /(明天|\d{1,2}[:：]\d{2}|\d{1,2}\s*点|\d+\s*(?:小时|分钟)|tomorrow|\d+\s*(?:hours?|minutes?))/i;
const QUOTA_MORE_RE = /(more images|更多图片|更多图像|再生成|再创建|继续生成)/i;

const REFUSE_KEYWORDS = [
  '违反我们的内容政策',
  '违反了关于',
  '防护限制',
  '内容政策',
  '无法生成这张图片',
  '非常抱歉，生成的图片',
  '抱歉，我无法生成',
  'violates our content policies',
  'content policy',
  'cannot generate',
  "i can't generate",
];

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

async function jitterPause(baseSec: number, isAborted: () => boolean) {
  if (!baseSec || baseSec <= 0) return;
  const factor = 0.6 + Math.random() * 0.8;
  const ms = Math.max(150, Math.round(baseSec * factor * 1000));
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (isAborted()) return;
    await sleep(Math.min(300, end - Date.now()));
  }
}

export function isGptImageQuotaExhausted(text: string): boolean {
  const low = String(text || '').toLowerCase();
  if (!low) return false;
  if (!QUOTA_IMAGE_WORDS.some((w) => low.includes(w))) return false;
  if (QUOTA_LIMIT_WORDS.some((w) => low.includes(w)) || QUOTA_RESET_RE.test(low)) return true;
  return QUOTA_TIME_RE.test(low) && QUOTA_MORE_RE.test(low);
}

export function parseGptQuotaReset(text: string, nowMs = Date.now()): { hint: string; resetAt: number } {
  const t = String(text || '');
  const mHr = t.match(/(\d+)\s*(?:小时|hours?|hrs?)/i);
  const mMin = t.match(/(\d+)\s*(?:分钟|minutes?|mins?)/i);
  if (mHr || mMin) {
    const secs = Math.max(60, (mHr ? parseInt(mHr[1], 10) * 3600 : 0) + (mMin ? parseInt(mMin[1], 10) * 60 : 0));
    const target = new Date(nowMs + secs * 1000);
    const hh = String(target.getHours()).padStart(2, '0');
    const mm = String(target.getMinutes()).padStart(2, '0');
    return { hint: `约 ${hh}:${mm}`, resetAt: nowMs + secs * 1000 };
  }
  const m = t.match(/(上午|下午|晚上|凌晨|中午)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|点\s*(半|\d{1,2}\s*分?)?)\s*(am|pm)?/i);
  if (m) {
    let hh = parseInt(m[2], 10);
    let mm = 0;
    if (m[3]) mm = parseInt(m[3], 10);
    else if (m[4]) mm = m[4] === '半' ? 30 : parseInt(m[4].replace(/\D/g, '') || '0', 10);
    const ap = `${m[1] || ''}${m[5] || ''}`.toLowerCase();
    if ((ap.includes('下午') || ap.includes('晚上') || ap.includes('pm')) && hh < 12) hh += 12;
    if ((ap.includes('凌晨') || ap.includes('am')) && hh === 12) hh = 0;
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      const target = new Date(nowMs);
      target.setHours(hh, mm, 0, 0);
      if (/明天|tomorrow/i.test(t) || target.getTime() <= nowMs) {
        target.setDate(target.getDate() + 1);
      }
      const isTomorrow = target.getDate() !== new Date(nowMs).getDate();
      const label = `${isTomorrow ? '明天 ' : ''}${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      return { hint: `约 ${label}`, resetAt: Math.max(nowMs + 60_000, target.getTime()) };
    }
  }
  return { hint: '24 小时后', resetAt: nowMs + 24 * 3600_000 };
}

function detectImageExt(buf: Buffer): '.png' | '.jpg' | '.webp' | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return '.webp';
  }
  return null;
}

function normRefStem(nameOrPath: string): string {
  const b = basename(String(nameOrPath || ''));
  return b
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/\(\d+\)$/, '')
    .trim()
    .toLowerCase();
}

function mimeOf(filePath: string): string {
  const e = extname(filePath).toLowerCase();
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.webp') return 'image/webp';
  if (e === '.gif') return 'image/gif';
  return 'image/png';
}

const JS_HUMAN_CHECK = `(() => {
  const t = (document.title || '') + ' ' + ((document.body && document.body.innerText) || '').slice(0, 2000);
  if (/Just a moment|请验证您是真人|Verify you are human|确认您是真人|人机验证/i.test(t)) return true;
  return !!document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running, .cf-turnstile');
})()`;

const JS_CHECK_PAGE_STATE = `(async () => {
  const isVis = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const composerCandidates = Array.from(document.querySelectorAll('#prompt-textarea, form [contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], form textarea'));
  const composer = composerCandidates.find(isVis) || null;
  const hasComposer = Boolean(composer);
  const loginBtns = Array.from(document.querySelectorAll('button, a')).filter((el) => {
    if (!isVis(el)) return false;
    const txt = (el.innerText || '').trim();
    return /^(登录|登入|免费注册|Log in|Sign in|Sign up for free)$/i.test(txt);
  });
  const hasLoginBtn = loginBtns.length > 0;
  const href = location.href || '';
  const isAuthPage = /auth\\.openai\\.com|auth0\\.openai\\.com|chatgpt\\.com\\/auth/i.test(href);
  let sessionLoggedIn = null;
  try {
    const r = await fetch('/api/auth/session', { credentials: 'include' });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      sessionLoggedIn = Boolean(j && (j.user?.email || j.user?.id || j.accessToken));
    }
  } catch {}
  return { hasComposer, hasLoginBtn, isAuthPage, sessionLoggedIn, href };
})()`;

const JS_KEEP_AWAKE = `(() => {
  try {
    if (window.__hedraGptKeepAwake) return true;
    window.__hedraGptKeepAwake = true;
    if (navigator.locks && navigator.locks.request) {
      navigator.locks.request('hedra_gpt_keep_awake', () => new Promise(() => {})).catch(() => {});
    }
    try {
      const pc1 = new RTCPeerConnection();
      const pc2 = new RTCPeerConnection();
      const dc = pc1.createDataChannel('ka');
      pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
      pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };
      pc1.createOffer().then((o) => pc1.setLocalDescription(o).then(() => pc2.setRemoteDescription(o)))
        .then(() => pc2.createAnswer()).then((a) => pc2.setLocalDescription(a).then(() => pc1.setRemoteDescription(a)))
        .catch(() => {});
      window.__hedraGptPc = [pc1, pc2, dc];
    } catch {}
    return true;
  } catch { return false; }
})()`;

const JS_TURN_STATE = `(() => {
  const minW = 256;
  const isVis = (el) => {
    if (!el) return false;
    const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0)) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !!(el.offsetParent !== null || (r && r.width > 0 && r.height > 0));
  };
  const users = document.querySelectorAll('[data-user-message-bubble], [data-message-author-role="user"]');
  const userTurns = users.length ? users : document.querySelectorAll('[data-conversation-role="user"]');
  const lastUser = userTurns.length ? userTurns[userTurns.length - 1] : null;
  const after = (el) => !lastUser || !!(lastUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  const assistants = Array.from(document.querySelectorAll(
    '[data-conversation-role="assistant"], [data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], article[data-turn="assistant"]'
  )).filter(after);
  const turnBox = (el) => {
    if (!el) return null;
    return el.closest('article, [data-testid^="conversation-turn"], [data-content-search-unit-key]') || el.parentElement || el;
  };
  const lastA = assistants[assistants.length - 1] || null;
  const lastBox = turnBox(lastA);
  const rawAssistantText = String((lastBox && lastBox.innerText) || '').trim();
  const cleanAssistantText = rawAssistantText
    .replace(/^(?:ChatGPT\s*说[：:]?|ChatGPT\s*said[：:]?)\s*/i, '')
    .trim();
  const loadingDom = Array.from(document.querySelectorAll('[data-testid="image-gen-loading-game-board"], [data-testid*="image-gen-loading"]')).some(isVis);
  const loadingText = /(?:正在创建图像|正在生成|正在绘制|正在处理|正在思考|思考中|Creating image|Generating image|Getting started|Thinking)/i.test(cleanAssistantText);
  const loading = loadingDom || loadingText;
  const stop = Array.from(document.querySelectorAll('#stop, [data-testid="stop-button"], button[aria-label*="停止"], button[aria-label*="Stop" i]')).some(isVis);
  const anchor = Array.from(document.querySelectorAll(
    '[data-chatgpt-agent-turn-start], [data-conversation-role="assistant"], [data-message-author-role="assistant"], [data-content-search-unit-key$=":assistant"], article[data-turn="assistant"]'
  )).find(after);
  const afterAnchor = (el) => anchor && (anchor === el || !!(anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
  const genSel = '[data-testid="generated-image-gallery"] img, [data-testid="generated-image-preview"] img, img[alt^="已生成图像"], img[alt^="Generated image"]';
  const beforeSrcs = new Set(Array.from(document.querySelectorAll('img')).filter(i => !afterAnchor(i)).map(i => i.currentSrc || i.src));
  let pool = Array.from(document.querySelectorAll(genSel));
  if (!pool.length) pool = Array.from(document.querySelectorAll('img'));
  const imgs = [], seen = new Set();
  for (const img of pool) {
    if (!lastUser || !after(img) || !afterAnchor(img)) continue;
    if (img.closest('form, [data-composer-attachments], [data-user-message-bubble], [class*="user-message"], nav, aside, header, [aria-label*="参考"], [aria-label*="reference"], [aria-label*="用户附件"]')) continue;
    const alt = img.getAttribute('alt') || '';
    if (alt.startsWith('用户附件')) continue;
    const src = img.currentSrc || img.src || '';
    if (!src || seen.has(src) || beforeSrcs.has(src)) continue;
    if (!img.complete || img.naturalWidth < minW || img.naturalHeight < minW) continue;
    const isExplicitGen = !!img.closest('[data-testid="generated-image-gallery"], [data-testid="generated-image-preview"]') ||
                          alt.startsWith('已生成图像') || alt.startsWith('Generated image');
    const isTrustedUrl = src.startsWith('blob:') || src.startsWith('data:image/') ||
                         src.includes('estuary/content') || src.includes('oaiusercontent');
    if (!isExplicitGen && !isTrustedUrl) continue;
    seen.add(src);
    imgs.push(src);
  }
  return { users: userTurns.length, assistants: assistants.length, loading, stop, imgs, text: cleanAssistantText.slice(0, 800), path: location.pathname };
})()`;

const JS_PAGE_ALERT_TEXT = `(() => {
  const skip = new Set();
  document.querySelectorAll('nav, #prompt-textarea, [contenteditable="true"], textarea').forEach(el => skip.add(el));
  const parts = [];
  const walk = (node) => {
    if (!node || skip.has(node)) return;
    if (node.nodeType === 3) {
      const s = (node.nodeValue || '').trim();
      if (s) parts.push(s);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'NOSCRIPT') return;
    for (const ch of node.childNodes) walk(ch);
  };
  if (document.body) walk(document.body);
  return parts.join('\\n').slice(-4000);
})()`;

const JS_PILL_STATE = `(() => {
  const f = document.querySelector('form[data-chatgpt-composer], form');
  if (!f) return { search: false, image: false };
  let fiberSearch = false, fiberImage = false;
  const ctxBtn = f.querySelector('button[data-composer-navigation-target="add-context"], button[aria-expanded]');
  if (ctxBtn) {
    const fk = Object.keys(ctxBtn).find(k => k.startsWith('__reactFiber'));
    let cur = fk ? ctxBtn[fk] : null;
    for (let i = 0; i < 18 && cur; i++) {
      const mp = cur.memoizedProps || {};
      if (Array.isArray(mp.selectedSystemHints)) {
        fiberSearch = mp.selectedSystemHints.includes('search');
        fiberImage = mp.selectedSystemHints.includes('picture_v2') || mp.selectedSystemHints.includes('image');
        break;
      }
      cur = cur.return;
    }
  }
  const fTxt = f.innerText || '';
  const btns = Array.from(f.querySelectorAll('button, [role=button]'));
  const hasSearch = fiberSearch || /(?:^|\\n)\\s*(网页搜索|Web search)\\s*(?:\\n|$)/i.test(fTxt) || btns.some(b => {
    const dp = b.getAttribute('data-pill') || '';
    const txt = (b.innerText || '').trim();
    const al = b.getAttribute('aria-label') || '';
    return dp === 'search' || /^(搜索|网页搜索|Search|Web search)$/.test(txt) ||
           (/(搜索|Search)/.test(al) && !/(添加|Add)/.test(al));
  });
  const hasImage = fiberImage || /(?:^|\\n)\\s*(创建图像|Create image)\\s*(?:\\n|$)/i.test(fTxt) || btns.some(b => {
    const dp = b.getAttribute('data-pill') || '';
    const txt = (b.innerText || '').trim();
    const al = b.getAttribute('aria-label') || '';
    return dp === 'image' || /^(图像|创建图像|Image|Create image)$/.test(txt) ||
           (/(图像|Create image|Image)/.test(al) && !/(添加|Add|附加)/.test(al));
  });
  return { search: hasSearch, image: hasImage };
})()`;

const JS_CLICK_SEND_BTN = `(() => {
  const sel = '[data-testid="send-button"], #composer-submit-button, form button[type="submit"][aria-label*="发送"], form button[type="submit"][aria-label*="Send"], button[aria-label*="发送"], button[aria-label*="Send"], form button#send';
  const all = Array.from(document.querySelectorAll(sel));
  if (!all.length) return 'missing';
  const isDisabled = (b) => !!b.disabled || b.getAttribute('aria-disabled') === 'true';
  const isVis = (b) => {
    const st = window.getComputedStyle ? window.getComputedStyle(b) : null;
    if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
    const r = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
    return !!(b.offsetParent !== null || (r && r.width > 0 && r.height > 0));
  };
  const enabled = all.filter(b => !isDisabled(b));
  if (!enabled.length) return 'disabled';
  const score = (b) => (isVis(b) ? 4 : 0) + (b.type === 'submit' ? 2 : 0) + (b.closest('form') ? 1 : 0);
  enabled.sort((a, b) => score(b) - score(a));
  enabled[0].click();
  return 'clicked';
})()`;

/**
 * 利用当前 Chrome 页面内置 Canvas 将多张参考图合成为带「图N 文件名」标签的拼图（绝不修改原图）
 * 同时处理单图 >15MB 自动压缩为 JPEG 临时副本。
 */
async function buildCollageOrCompressedFiles(
  cdp: CdpSession,
  refPaths: string[],
  refNumMap: Map<string, number>,
  collageMode: GptCollageMode,
  tmpDir: string,
  rowId: string,
): Promise<{ uploadFiles: string[]; collagedPaths: Set<string> }> {
  mkdirSync(tmpDir, { recursive: true });
  const shouldCollage =
    collageMode === 'on'
      ? refPaths.length >= 2
      : collageMode === 'smart'
        ? refPaths.length >= 4
        : refPaths.length > MAX_DIRECT_ATTACH;

  if (shouldCollage && refPaths.length >= 2) {
    const items = refPaths.map((p) => {
      const buf = readFileSync(p);
      const num = refNumMap.get(p) || 1;
      return {
        num,
        name: basename(p),
        dataUrl: `data:${mimeOf(p)};base64,${buf.toString('base64')}`,
      };
    });
    const b64: string | null = await cdp.evaluate(
      `(async (items) => {
        try {
          const imgs = await Promise.all(items.map((it) => new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => res({ ...it, img });
            img.onerror = () => rej(new Error('load fail'));
            img.src = it.dataUrl;
          })));
          const n = imgs.length;
          const cols = n <= 4 ? 2 : 3;
          const rows = Math.ceil(n / cols);
          const cellW = 720, cellH = 720, labelH = 44, pad = 16;
          const canvas = document.createElement('canvas');
          canvas.width = cols * cellW + (cols + 1) * pad;
          canvas.height = rows * (cellH + labelH) + (rows + 1) * pad;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          for (let i = 0; i < n; i++) {
            const c = i % cols;
            const r = Math.floor(i / cols);
            const x = pad + c * (cellW + pad);
            const y = pad + r * (cellH + labelH + pad);
            ctx.fillStyle = '#111827';
            ctx.fillRect(x, y, cellW, labelH);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
            const title = ('图' + imgs[i].num + ' ' + imgs[i].name).slice(0, 42);
            ctx.fillText(title, x + 12, y + 30);
            const im = imgs[i].img;
            const scale = Math.min(cellW / im.naturalWidth, cellH / im.naturalHeight);
            const dw = Math.round(im.naturalWidth * scale);
            const dh = Math.round(im.naturalHeight * scale);
            const dx = x + Math.round((cellW - dw) / 2);
            const dy = y + labelH + Math.round((cellH - dh) / 2);
            ctx.fillStyle = '#f3f4f6';
            ctx.fillRect(x, y + labelH, cellW, cellH);
            ctx.drawImage(im, dx, dy, dw, dh);
          }
          const outUrl = canvas.toDataURL('image/jpeg', 0.9);
          return outUrl.split(',')[1] || null;
        } catch {
          return null;
        }
      })(${JSON.stringify(items)})`,
      30_000,
    ).catch(() => null);

    if (b64) {
      const outPath = join(tmpDir, `collage_${rowId.slice(-8)}_${Date.now()}.jpg`);
      writeFileSync(outPath, Buffer.from(b64, 'base64'));
      return { uploadFiles: [outPath], collagedPaths: new Set(refPaths) };
    }
  }

  // 非拼图模式：逐张检查 >15MB 自动压缩临时副本
  const outFiles: string[] = [];
  for (const p of refPaths.slice(0, MAX_DIRECT_ATTACH)) {
    const st = statSync(p);
    if (st.size <= MAX_SINGLE_BYTES) {
      outFiles.push(p);
      continue;
    }
    const buf = readFileSync(p);
    const dataUrl = `data:${mimeOf(p)};base64,${buf.toString('base64')}`;
    const b64: string | null = await cdp.evaluate(
      `(async (src) => {
        try {
          const im = await new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => res(img);
            img.onerror = rej;
            img.src = src;
          });
          const maxSide = 2048;
          const scale = Math.min(1, maxSide / Math.max(im.naturalWidth, im.naturalHeight));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(im.naturalWidth * scale));
          c.height = Math.max(1, Math.round(im.naturalHeight * scale));
          c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
          return c.toDataURL('image/jpeg', 0.88).split(',')[1] || null;
        } catch { return null; }
      })(${JSON.stringify(dataUrl)})`,
      20_000,
    ).catch(() => null);
    if (b64) {
      const tmpPath = join(tmpDir, `cmp_${Date.now()}_${basename(p).replace(/\.[^.]+$/, '')}.jpg`);
      writeFileSync(tmpPath, Buffer.from(b64, 'base64'));
      outFiles.push(tmpPath);
    } else {
      outFiles.push(p);
    }
  }
  return { uploadFiles: outFiles, collagedPaths: new Set() };
}

async function waitComposerReady(
  cdp: CdpSession,
  cbs: GptImageRunnerCallbacks,
  timeoutMs = 30_000,
): Promise<'ready' | 'human_check' | 'not_logged_in' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  let humanNotified = false;
  while (Date.now() < deadline) {
    if (cbs.isAborted()) return 'timeout';
    const isHuman = await cdp.evaluate(JS_HUMAN_CHECK, 5000).catch(() => false);
    if (isHuman) {
      if (!humanNotified) {
        humanNotified = true;
        cbs.onLog(`🛡 ${cbs.accountEmail} ChatGPT 触发人机验证，请手动处理或等待自动换号`, 'warn');
        cbs.onProgress('🛡 检测到人机验证，等待手动通过…');
      }
      return 'human_check';
    }
    const st = await cdp.evaluate(JS_CHECK_PAGE_STATE, 8000).catch(() => null);
    if (st?.isAuthPage || st?.sessionLoggedIn === false) {
      return 'not_logged_in';
    }
    if (st?.hasComposer && !st?.hasLoginBtn && st?.sessionLoggedIn !== false) return 'ready';
    if (st?.hasLoginBtn && Date.now() > deadline - timeoutMs + 5000) {
      return 'not_logged_in';
    }
    await sleep(600);
  }
  return 'timeout';
}

async function selectGptTools(cdp: CdpSession, webSearch: boolean): Promise<void> {
  // 1. React Fiber onSystemHintsChange（与 G生图 实测一致，可稳定点亮 picture_v2 + search）
  await cdp.evaluate(
    `((wantSearch) => {
      const f = document.querySelector('form[data-chatgpt-composer], form');
      if (!f) return false;
      const candidates = Array.from(f.querySelectorAll('button[data-composer-navigation-target="add-context"], button'));
      for (const el of candidates) {
        const fk = Object.keys(el).find(k => k.startsWith('__reactFiber'));
        let cur = fk ? el[fk] : null;
        for (let i = 0; i < 18 && cur; i++) {
          const mp = cur.memoizedProps || {};
          if (typeof mp.onSystemHintsChange === 'function') {
            mp.onSystemHintsChange(wantSearch ? ['search', 'picture_v2'] : ['picture_v2']);
            return true;
          }
          cur = cur.return;
        }
      }
      return false;
    })(${webSearch ? 'true' : 'false'})`,
    5000,
  ).catch(() => false);
  await sleep(160);

  const clickPlusMenu = async (keywords: string[]) => {
    const opened = await cdp.evaluate(
      `(() => {
        const plus = document.querySelector('form button[data-composer-navigation-target="add-context"], form button[data-testid="composer-plus-btn"], form button[aria-label*="添加"], form button[aria-label*="Add"]');
        if (!plus) return false;
        plus.click();
        return true;
      })()`,
      4000,
    ).catch(() => false);
    if (!opened) return false;
    await sleep(220);
    const clicked = await cdp.evaluate(
      `((kws) => {
        const items = Array.from(document.querySelectorAll('[role^="menuitem"], button[data-list-navigation-item="true"]'));
        for (const kw of kws) {
          const hit = items.find(el => (el.innerText || el.textContent || '').includes(kw));
          if (hit) { hit.click(); return true; }
        }
        return false;
      })(${JSON.stringify(keywords)})`,
      4000,
    ).catch(() => false);
    await sleep(180);
    if (!clicked) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, 3000).catch(() => {});
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }, 3000).catch(() => {});
    }
    return Boolean(clicked);
  };

  let st = await cdp.evaluate(JS_PILL_STATE, 4000).catch(() => ({ search: false, image: false }));
  if (!st?.image) {
    await clickPlusMenu(['创建图像', 'Create image', '图像']);
    st = await cdp.evaluate(JS_PILL_STATE, 4000).catch(() => ({ search: false, image: false }));
  }
  if (webSearch && !st?.search) {
    await clickPlusMenu(['网页搜索', 'Web search', '搜索']);
    const st2 = await cdp.evaluate(JS_PILL_STATE, 4000).catch(() => ({ search: false, image: false }));
    if (!st2?.image) {
      await clickPlusMenu(['创建图像', 'Create image', '图像']);
    }
  } else if (!webSearch && st?.search) {
    await cdp.evaluate(
      `(() => {
        const pill = document.querySelector('form [data-pill="search"], form button[aria-label*="搜索"]');
        if (pill) pill.click();
      })()`,
      3000,
    ).catch(() => {});
  }
}

async function tryAttachFromLibrary(
  cdp: CdpSession,
  refs: string[],
  knownLibFiles: string[],
): Promise<{ matched: Set<string>; libraryFiles: string[] }> {
  if (!refs.length) return { matched: new Set(), libraryFiles: knownLibFiles };
  try {
    const opened = await cdp.evaluate(
      `(() => {
        const existing = document.querySelector('div[role="dialog"].codex-dialog') ||
          Array.from(document.querySelectorAll('[role=dialog]')).find(el => (el.innerText || '').includes('从资料库添加') || (el.innerText || '').includes('Add from library'));
        if (existing) return true;
        const ed = document.querySelector('#prompt-textarea, form [contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"]');
        if (ed) ed.focus();
        const f = document.querySelector('form[data-chatgpt-composer], form');
        const ctxBtn = f && f.querySelector('button[data-composer-navigation-target="add-context"]');
        if (!ctxBtn) return false;
        const fk = Object.keys(ctxBtn).find(k => k.startsWith('__reactFiber'));
        let cur = fk ? ctxBtn[fk] : null;
        for (let i = 0; i < 15 && cur; i++) {
          const mp = cur.memoizedProps || {};
          if (typeof mp.onOpen === 'function') { mp.onOpen(); return true; }
          cur = cur.return;
        }
        ctxBtn.click();
        return true;
      })()`,
      5000,
    ).catch(() => false);
    if (!opened) return { matched: new Set(), libraryFiles: knownLibFiles };
    await sleep(300);

    const clickedLib = await cdp.evaluate(
      `(() => {
        const btns = Array.from(document.querySelectorAll('button[data-list-navigation-item="true"], [role^="menuitem"]'));
        const libBtn = btns.find(b => /从资料库添加|Add from library/i.test(b.textContent || ''));
        if (libBtn) { libBtn.click(); return true; }
        return false;
      })()`,
      4000,
    ).catch(() => false);
    if (!clickedLib) return { matched: new Set(), libraryFiles: knownLibFiles };
    await sleep(550);

    const targets = refs.map((p) => ({
      path: p,
      name: basename(p),
      stem: normRefStem(p),
    }));
    const res = await cdp.evaluate(
      `((targets) => {
        const d = document.querySelector('div[role="dialog"].codex-dialog') ||
          Array.from(document.querySelectorAll('[role=dialog]'))
            .find(el => (el.innerText || '').includes('从资料库添加') || (el.innerText || '').includes('Add from library'));
        if (!d) return { opened: false, matched: [], library_files: [] };
        const norm = (s) => String(s || '').replace(/\\.[a-z0-9]{2,5}$/i, '').replace(/\\(\\d+\\)$/, '').trim().toLowerCase();
        const fileBtns = Array.from(d.querySelectorAll('button[aria-label]'));
        const libraryFiles = [], seenLib = new Set(), btnEntries = [];
        for (const b of fileBtns) {
          const al = b.getAttribute('aria-label') || '';
          if (!al || al.includes('拼图') || al.includes('列表视图') || al.includes('网格视图')) continue;
          let fbName = al;
          const fk = Object.keys(b).find(k => k.startsWith('__reactFiber'));
          let cur = fk ? b[fk] : null;
          for (let i = 0; i < 6 && cur; i++) {
            const mp = cur.memoizedProps || {};
            if (mp.file && mp.file.file_name) { fbName = mp.file.file_name; break; }
            cur = cur.return;
          }
          const cleanName = String(fbName || al).replace(/\\(\\d+\\)(?=\\.[a-z0-9]{2,5}$|$)/i, '').trim();
          const stemKey = norm(cleanName);
          if (stemKey && !seenLib.has(stemKey)) { seenLib.add(stemKey); libraryFiles.push(cleanName); }
          btnEntries.push({ btn: b, stem: norm(fbName), alStem: norm(al) });
        }
        const matchedPaths = [];
        for (const t of (targets || [])) {
          const want = norm(t.stem || t.name);
          if (!want) continue;
          const hit = btnEntries.find(e => e.stem === want || e.alStem === want);
          if (hit) {
            if (hit.btn.getAttribute('aria-pressed') !== 'true') hit.btn.click();
            matchedPaths.push(t.path);
          }
        }
        const allBtns = Array.from(d.querySelectorAll('button'));
        if (matchedPaths.length > 0) {
          const addBtn = allBtns.find(b => /添加到聊天|Add to chat/i.test((b.innerText || '').trim()));
          if (addBtn) { addBtn.click(); return { opened: true, matched: matchedPaths, library_files: libraryFiles }; }
        }
        const closeBtn = allBtns.find(b => /^(关闭|取消|Close|Cancel)$/i.test((b.innerText || '').trim()));
        if (closeBtn) closeBtn.click();
        return { opened: true, matched: [], library_files: libraryFiles };
      })(${JSON.stringify(targets)})`,
      8000,
    ).catch(() => null);

    if (res?.opened) {
      const matched = new Set<string>(Array.isArray(res.matched) ? res.matched : []);
      const libFiles = Array.isArray(res.library_files) ? res.library_files : knownLibFiles;
      if (matched.size > 0) await sleep(400);
      return { matched, libraryFiles: libFiles };
    }
  } catch {}
  return { matched: new Set(), libraryFiles: knownLibFiles };
}

async function uploadFilesToChatGpt(cdp: CdpSession, filePaths: string[]): Promise<void> {
  if (!filePaths.length) return;
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, 10_000);
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type="file"]' }, 8000);
  if (!Array.isArray(nodeIds) || !nodeIds.length) {
    throw new Error('找不到 ChatGPT 上传文件控件');
  }
  const scored: Array<{ nodeId: number; multiple: boolean; score: number }> = [];
  for (const nid of nodeIds) {
    const { attributes } = await cdp.send('DOM.getAttributes', { nodeId: nid }, 4000).catch(() => ({ attributes: [] }));
    const attrMap: Record<string, string> = {};
    for (let i = 0; i < (attributes?.length || 0); i += 2) {
      attrMap[String(attributes[i]).toLowerCase()] = String(attributes[i + 1] ?? '');
    }
    if ('capture' in attrMap) continue;
    const multiple = 'multiple' in attrMap;
    const accept = (attrMap.accept || '').toLowerCase();
    const score = (multiple ? 4 : 0) + (accept.includes('image') || accept.includes('*') || !accept ? 2 : 0);
    scored.push({ nodeId: nid, multiple, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best) throw new Error('未找到可用的非拍照文件上传控件');

  if (best.multiple) {
    await cdp.send('DOM.setFileInputFiles', { nodeId: best.nodeId, files: filePaths }, 15_000);
  } else {
    for (const fp of filePaths) {
      await cdp.send('DOM.setFileInputFiles', { nodeId: best.nodeId, files: [fp] }, 15_000);
      await sleep(350);
    }
  }
  await sleep(1000);
  // 检测上传失败/受限提示
  const alertTxt: string = await cdp.evaluate(JS_PAGE_ALERT_TEXT, 4000).catch(() => '');
  const low = alertTxt.toLowerCase();
  const hitFail = UPLOAD_FAIL_WORDS.find((w) => low.includes(w.toLowerCase()));
  if (hitFail) {
    throw Object.assign(new Error(`ChatGPT 参考图上传受限或失败（${hitFail}）`), { code: 'UPLOAD_LIMITED' });
  }
}

async function fetchImageViaPage(cdp: CdpSession, src: string): Promise<Buffer> {
  if (src.startsWith('data:')) {
    return Buffer.from(src.split(',', 2)[1] || '', 'base64');
  }
  const b64: string = await cdp.evaluate(
    `(async (u) => {
      const r = await fetch(u, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      return await new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result).split(',')[1] || '');
        fr.onerror = () => rej(new Error('FileReader error'));
        fr.readAsDataURL(blob);
      });
    })(${JSON.stringify(src)})`,
    45_000,
  );
  return Buffer.from(b64, 'base64');
}

function buildFinalPrompt(
  rawPrompt: string,
  refPaths: string[],
  refNumMap: Map<string, number>,
  collagedPaths: Set<string>,
  cfg: GptImageConfig,
): string {
  const sections: string[] = [];
  if (refPaths.length > 0) {
    const lines = refPaths.map((p) => {
      const idx = refNumMap.get(p) || 1;
      const mark = collagedPaths.has(p) ? '（见拼图）' : '';
      return `- 图${idx}：${basename(p)}${mark}`;
    });
    if (refPaths.length > 1 || collagedPaths.size > 0) {
      sections.push(`【参考图对应关系】\n${lines.join('\n')}`);
    }
  }
  if (cfg.webSearch && cfg.searchHint.trim()) {
    sections.push(`【网页搜索要求】\n${cfg.searchHint.trim()}`);
  }
  sections.push(rawPrompt.trim());
  if (cfg.aspectRatio && cfg.aspectRatio !== 'auto') {
    const hasRatio = /\b(9:16|16:9|2:3|3:2|1:1|3:4|4:3)\b/.test(rawPrompt);
    if (!hasRatio) {
      sections.push(`画幅比例：${cfg.aspectRatio}`);
    }
  }
  return sections.join('\n\n');
}

export async function runGptImageBatchOnSlot(
  pageWsUrl: string,
  tasks: GptImageTaskItem[],
  cfg: GptImageConfig,
  cbs: GptImageRunnerCallbacks,
): Promise<GptImageBatchResult> {
  const results: GptImageRowResult[] = [];
  let knownLibFiles = [...(cbs.knownLibraryFiles || [])];

  const cdp = new CdpSession(pageWsUrl);
  try {
    await cdp.connect(12_000);
    await cdp.send('Page.enable', {}, 5000).catch(() => {});
    await cdp.send('DOM.enable', {}, 5000).catch(() => {});
    await cdp.evaluate(JS_KEEP_AWAKE, 4000).catch(() => {});
  } catch (e: any) {
    return {
      stopReason: 'cdp_lost',
      stopMessage: e?.message || 'ChatGPT 页面 CDP 连接失败',
      libraryFiles: knownLibFiles,
      results,
    };
  }

  const chatRefs = new Map<string, number>();
  let sentInChat = 0;
  const tmpFilesToClean: string[] = [];

  const startNewChat = async () => {
    await cdp.send('Page.navigate', { url: CHATGPT_URL }, 15_000);
    await sleep(1800);
    await cdp.evaluate(JS_KEEP_AWAKE, 4000).catch(() => {});
    chatRefs.clear();
    sentInChat = 0;
  };

  try {
    // 确认已进入 ChatGPT 且已登录（未登录且有 Google 会话时自动尝试一键 Google 登录）
    let initReady = await waitComposerReady(cdp, cbs, 25_000);
    if (initReady === 'not_logged_in' && cbs.debugPort) {
      cbs.onProgress(`🔐 ChatGPT 未登录，尝试用 Chrome 已登录的 Google 账号一键登录…`);
      cbs.onLog(`🔐 ${cbs.accountEmail} ChatGPT 未登录，尝试自动点击「Google 登录」…`, 'info');
      for (let step = 0; step < 6; step++) {
        if (cbs.isAborted()) break;
        const acted: string = await cdp.evaluate(
          `(() => {
            const isVis = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return r.width > 2 && r.height > 2 && s.display !== 'none' && s.visibility !== 'hidden';
            };
            const btns = Array.from(document.querySelectorAll('button, a')).filter(isVis);
            const gBtn = btns.find(b => /继续使用\\s*Google|使用\\s*Google|Continue\\s+with\\s+Google|Google\\s*继续/i.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim()));
            if (gBtn) { gBtn.click(); return 'clicked_google'; }
            const loginBtn = btns.find(b => /^(登录|登入|Log\\s*in|Sign\\s*in)$/i.test((b.innerText || b.textContent || '').trim()));
            if (loginBtn) { loginBtn.click(); return 'clicked_login'; }
            return 'waiting';
          })()`,
          5000,
        ).catch(() => 'waiting');
        if (acted === 'clicked_google') {
          const authRes = await completeGoogleOauthOnPort(cbs.debugPort, cbs.accountEmail, {
            timeoutMs: 30_000,
            isAborted: cbs.isAborted,
            isDone: async () => {
              const st: any = await cdp.evaluate(
                `({ href: location.href, hasAge: Boolean(document.querySelector('input[name="age"], input[name="birthday"]')) })`,
                3000,
              ).catch(() => null);
              if (!st) return false;
              if (/auth\.openai\.com\/about-you/i.test(st.href || '') || st.hasAge) return true;
              const p = await cdp.evaluate(JS_CHECK_PAGE_STATE, 4000).catch(() => null);
              return Boolean(p?.sessionLoggedIn);
            },
            onLog: (m) => cbs.onLog(`${cbs.accountEmail} ${m}`, 'info'),
          });
          if (authRes !== 'need_manual') {
            // 若首次 Google 登录进入 auth.openai.com/about-you（姓名/年龄补全页），自动填写真实成人年龄并点击「继续」
            for (let ob = 0; ob < 8; ob++) {
              if (cbs.isAborted()) break;
              await sleep(1500);
              const obStep: any = await cdp.evaluate(
                `(() => {
                  const href = location.href || '';
                  const ageInp = document.querySelector('input[name="age"]');
                  const bdayInp = document.querySelector('input[name="birthday"], input[placeholder*="YYYY"], input[placeholder*="MM/DD"]');
                  const nameInp = document.querySelector('input[name="name"]');
                  const submitBtn = document.querySelector('button[type="submit"]');
                  if (!/about-you/i.test(href) && !ageInp && !bdayInp) return { mode: 'none', href };
                  const setNative = (el, val) => {
                    const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
                    if (desc && desc.set) desc.set.call(el, val);
                    else el.value = val;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  };
                  if (nameInp && !String(nameInp.value || '').trim()) {
                    setNative(nameInp, 'Alex Lin');
                  }
                  if (ageInp && !String(ageInp.value || '').trim()) {
                    const r = ageInp.getBoundingClientRect();
                    return { mode: 'type_age', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                  if (bdayInp && !String(bdayInp.value || '').trim()) {
                    const r = bdayInp.getBoundingClientRect();
                    return { mode: 'type_bday', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                  if (submitBtn && !submitBtn.disabled) {
                    const r = submitBtn.getBoundingClientRect();
                    return { mode: 'submit', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                  return { mode: 'waiting', href };
                })()`,
                4000,
              ).catch(() => ({ mode: 'none' }));

              if (obStep?.mode === 'type_age' && obStep.x > 0) {
                cbs.onLog(`🎂 ${cbs.accountEmail} 首次注册 ChatGPT，自动补全年龄信息…`, 'info');
                await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await sleep(200);
                await cdp.send('Input.insertText', { text: '28' }, 4000).catch(() => {});
                continue;
              }
              if (obStep?.mode === 'type_bday' && obStep.x > 0) {
                cbs.onLog(`🎂 ${cbs.accountEmail} 首次注册 ChatGPT，自动补全生日信息…`, 'info');
                await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await sleep(200);
                await cdp.send('Input.insertText', { text: '1995-05-15' }, 4000).catch(() => {});
                continue;
              }
              if (obStep?.mode === 'submit' && obStep.x > 0) {
                await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: obStep.x, y: obStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
                await sleep(2500);
                continue;
              }
              if (obStep?.mode === 'none') break;
            }
            await sleep(2000);
            initReady = await waitComposerReady(cdp, cbs, 25_000);
          }
          break;
        }
        await sleep(1500);
      }
    }
    if (initReady === 'human_check') {
      return {
        stopReason: 'human_check',
        stopMessage: 'ChatGPT 触发 Cloudflare 人机验证（不自动绕过，请手动通过或换号）',
        libraryFiles: knownLibFiles,
        results,
      };
    }
    if (initReady === 'not_logged_in') {
      return {
        stopReason: 'not_logged_in',
        stopMessage: '该账号尚未登录 ChatGPT，请先登录或切换下一个账号',
        libraryFiles: knownLibFiles,
        results,
      };
    }
    if (initReady !== 'ready') {
      return {
        stopReason: 'cdp_lost',
        stopMessage: '等待 ChatGPT 输入框加载超时',
        libraryFiles: knownLibFiles,
        results,
      };
    }

    for (let ti = 0; ti < tasks.length; ti++) {
      if (cbs.isAborted()) {
        return { stopReason: 'aborted', libraryFiles: knownLibFiles, results };
      }
      const item = tasks[ti];
      const { row } = item;

      // 超过每对话上限自动开新对话
      if (sentInChat >= Math.max(1, cfg.perChat)) {
        cbs.onProgress(`💬 已达每对话 ${cfg.perChat} 条上限，新开 ChatGPT 对话…`);
        await startNewChat();
        const rdy = await waitComposerReady(cdp, cbs, 20_000);
        if (rdy !== 'ready') {
          const stopReason = rdy === 'human_check' ? 'human_check' : rdy === 'not_logged_in' ? 'not_logged_in' : 'cdp_lost';
          return { stopReason, stopMessage: `新开对话失败（${rdy}）`, libraryFiles: knownLibFiles, results };
        }
      }

      cbs.onRowStarted(row.id, `🤖 ChatGPT 准备生成（${cbs.accountEmail}）…`);
      cbs.onProgress(`🤖 ChatGPT 生图 ${ti + 1}/${tasks.length}：${row.groupName}`);

      // 1) 上传本条尚未在当前对话传过的参考图
      const validRefs = item.refPaths.filter((p) => p && existsSync(p));
      const newRefs = validRefs.filter((p) => !chatRefs.has(p));
      const addedKeys: string[] = [];
      let collagedPaths = new Set<string>();
      for (const p of newRefs) {
        chatRefs.set(p, chatRefs.size + 1);
        addedKeys.push(p);
      }

      if (newRefs.length > 0) {
        try {
          cbs.onRowProgress(row.id, `📎 处理 ${newRefs.length} 张参考图…`);
          let remaining = [...newRefs];
          if (cfg.useLibraryFirst) {
            const libRes = await tryAttachFromLibrary(cdp, remaining, knownLibFiles);
            knownLibFiles = libRes.libraryFiles;
            cbs.onLibraryUpdated?.(knownLibFiles);
            if (libRes.matched.size > 0) {
              cbs.onLog(`📚 ${cbs.accountEmail} 从 ChatGPT 资料库复用了 ${libRes.matched.size} 张参考图`, 'info');
              remaining = remaining.filter((p) => !libRes.matched.has(p));
            }
          }
          if (remaining.length > 0) {
            const prep = await buildCollageOrCompressedFiles(
              cdp,
              remaining,
              chatRefs,
              cfg.collageMode,
              cfg.tmpDir,
              row.id,
            );
            collagedPaths = prep.collagedPaths;
            for (const f of prep.uploadFiles) {
              if (f.startsWith(cfg.tmpDir)) tmpFilesToClean.push(f);
            }
            cbs.onRowProgress(row.id, `📤 上传 ${prep.uploadFiles.length} 个参考图文件…`);
            await uploadFilesToChatGpt(cdp, prep.uploadFiles);
            await jitterPause(cfg.actionPauseSec, cbs.isAborted);
          }
        } catch (e: any) {
          for (const k of addedKeys) chatRefs.delete(k);
          if (e?.code === 'UPLOAD_LIMITED') {
            const rowRes: GptImageRowResult = {
              rowId: row.id,
              ok: false,
              savedPaths: [],
              error: e.message,
              errorKind: 'upload_limited',
              notSubmitted: true,
            };
            results.push(rowRes);
            cbs.onRowSettled(rowRes);
            return {
              stopReason: 'upload_limited',
              stopMessage: e.message,
              libraryFiles: knownLibFiles,
              results,
            };
          }
          const rowRes: GptImageRowResult = {
            rowId: row.id,
            ok: false,
            savedPaths: [],
            error: e?.message || '参考图上传失败',
            errorKind: 'other',
            notSubmitted: true,
          };
          results.push(rowRes);
          cbs.onRowSettled(rowRes);
          continue;
        }
      }

      // 2) 组装提示词并检查字数上限
      const finalPrompt = buildFinalPrompt(row.prompt, validRefs, chatRefs, collagedPaths, cfg);
      if (cfg.maxMessageChars > 0 && finalPrompt.length > cfg.maxMessageChars) {
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: `提示词 ${finalPrompt.length} 字超过上限 ${cfg.maxMessageChars} 字`,
          errorKind: 'too_long',
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        continue;
      }

      // 3) 填入提示词 + 点亮「创建图像」与可选「网页搜索」 + 发送前缓冲 + 点击发送
      const sendPromptOnce = async (msgText: string, preDelaySec: number): Promise<'sent' | 'quota' | 'too_long' | 'failed'> => {
        const beforeState = await cdp.evaluate(JS_TURN_STATE, 5000).catch(() => ({ users: 0 }));
        const usersBefore = Number(beforeState?.users || 0);

        const typedPos: { ok: boolean; x?: number; y?: number; len?: number } = await cdp.evaluate(
          `((txt) => {
            const isVis = (el) => {
              if (!el) return false;
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const el = Array.from(document.querySelectorAll('#prompt-textarea, form [contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], form textarea')).find(isVis);
            if (!el) return { ok: false };
            const r = el.getBoundingClientRect();
            el.focus();
            if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
              const desc = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
                || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
              if (desc && desc.set) desc.set.call(el, txt);
              else el.value = txt;
            } else {
              el.innerText = txt;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            const cur = String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || '').trim();
            return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), len: cur.length };
          })(${JSON.stringify(msgText)})`,
          6000,
        ).catch(() => ({ ok: false }));
        if (!typedPos?.ok) return 'failed';
        if (!typedPos.len && typedPos.x && typedPos.y) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: typedPos.x, y: typedPos.y, button: 'left', clickCount: 1 }, 3000).catch(() => {});
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: typedPos.x, y: typedPos.y, button: 'left', clickCount: 1 }, 3000).catch(() => {});
          await sleep(120);
          await cdp.send('Input.insertText', { text: msgText }, 5000).catch(() => {});
        }
        await sleep(220);

        // 在输入文字后再点亮工具，防止 ProseMirror 清掉 systemHints
        await selectGptTools(cdp, cfg.webSearch);

        if (preDelaySec > 0) {
          const endAt = Date.now() + preDelaySec * 1000;
          while (Date.now() < endAt) {
            if (cbs.isAborted()) return 'failed';
            const rem = Math.max(1, Math.ceil((endAt - Date.now()) / 1000));
            cbs.onRowProgress(row.id, `⏳ 发送缓冲 ${rem}s…`);
            await sleep(Math.min(500, endAt - Date.now()));
          }
          await selectGptTools(cdp, cfg.webSearch);
        }

        const clickRes = await cdp.evaluate(JS_CLICK_SEND_BTN, 5000).catch(() => 'missing');
        if (clickRes !== 'clicked') {
          // 兜底按 Enter
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 3000).catch(() => {});
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 3000).catch(() => {});
        }

        // 等待用户消息气泡数 +1 或新对话已跳转 /c/
        const pathBefore = String(beforeState?.path || '');
        const waitSendUntil = Date.now() + 20_000;
        while (Date.now() < waitSendUntil) {
          await sleep(350);
          const stNow = await cdp.evaluate(JS_TURN_STATE, 5000).catch(() => null);
          if (Number(stNow?.users || 0) > usersBefore) return 'sent';
          if (!pathBefore.startsWith('/c/') && String(stNow?.path || '').startsWith('/c/')) return 'sent';
          const tooLong = await cdp.evaluate(
            `(() => /消息过长|message (?:is )?too long|too long.*message/i.test(((document.body && document.body.innerText) || '').slice(-4000)))()`,
            3000,
          ).catch(() => false);
          if (tooLong) return 'too_long';
        }

        const alertTxt: string = await cdp.evaluate(JS_PAGE_ALERT_TEXT, 4000).catch(() => '');
        if (isGptImageQuotaExhausted(alertTxt)) return 'quota';
        return 'failed';
      };

      const sendRes = await sendPromptOnce(finalPrompt, cfg.preSendDelaySec);
      if (sendRes === 'quota') {
        const alertTxt: string = await cdp.evaluate(JS_PAGE_ALERT_TEXT, 4000).catch(() => '');
        const parsed = parseGptQuotaReset(alertTxt);
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: `ChatGPT 生图额度已用完（预计 ${parsed.hint} 恢复）`,
          errorKind: 'quota',
          notSubmitted: true,
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        return {
          stopReason: 'quota_exhausted',
          stopMessage: rowRes.error,
          quotaResetAt: parsed.resetAt,
          quotaResetHint: parsed.hint,
          libraryFiles: knownLibFiles,
          results,
        };
      }
      if (sendRes === 'too_long') {
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: 'ChatGPT 提示消息过长，未发送',
          errorKind: 'too_long',
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        continue;
      }
      if (sendRes !== 'sent') {
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: '发送后页面未出现新消息',
          errorKind: 'other',
          notSubmitted: true,
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        await startNewChat().catch(() => {});
        continue;
      }
      sentInChat++;

      // 4) 等待生成结果（支持只回文字自动补一句 Nudge）
      const waitForImages = async (timeoutMs = 300_000): Promise<{
        kind: 'ok' | 'quota' | 'refused' | 'no_image' | 'timeout' | 'aborted';
        imgs: string[];
        text: string;
      }> => {
        const start = Date.now();
        let idleSince = 0;
        let busyImgsSince = 0;
        let lastImgs: string[] = [];
        let lastText = '';
        let stable = 0;

        while (true) {
          if (cbs.isAborted()) return { kind: 'aborted', imgs: [], text: '' };
          const elapsed = Date.now() - start;
          if (elapsed > timeoutMs) {
            if (lastImgs.length) return { kind: 'ok', imgs: lastImgs, text: lastText };
            return { kind: 'timeout', imgs: [], text: lastText };
          }
          const st = await cdp.evaluate(JS_TURN_STATE, 10_000).catch(() => null);
          if (!st) {
            // 页面渲染繁忙时 evaluate 偶发超时，绝不误判为 idle / 空回复
            await sleep(1000);
            continue;
          }
          const busy = Boolean(st.loading || st.stop);
          const imgs: string[] = Array.isArray(st.imgs) ? st.imgs : [];
          const text = String(st.text || '').trim();
          lastText = text;

          const sec = Math.floor(elapsed / 1000);
          cbs.onRowProgress(
            row.id,
            imgs.length
              ? `🎨 已出图 ${imgs.length} 张，等待完成（${sec}s）…`
              : `🎨 ChatGPT 生成中（${sec}s · ${cbs.accountEmail}）…`,
          );

          if (busy) {
            idleSince = 0;
            stable = 0;
            if (imgs.length) {
              if (JSON.stringify(imgs) === JSON.stringify(lastImgs)) {
                if (!busyImgsSince) busyImgsSince = Date.now();
                else if (Date.now() - busyImgsSince >= 25_000) {
                  return { kind: 'ok', imgs, text };
                }
              } else {
                busyImgsSince = Date.now();
              }
            } else {
              busyImgsSince = 0;
            }
            lastImgs = imgs;
            await sleep(800);
            continue;
          }

          busyImgsSince = 0;
          if (!idleSince) idleSince = Date.now();

          if (imgs.length) {
            if (JSON.stringify(imgs) === JSON.stringify(lastImgs)) stable++;
            else stable = 1;
            lastImgs = imgs;
            if (stable >= 2) return { kind: 'ok', imgs, text };
          } else {
            if (isGptImageQuotaExhausted(text)) {
              return { kind: 'quota', imgs: [], text };
            }
            const low = text.toLowerCase();
            if (REFUSE_KEYWORDS.some((k) => low.includes(k.toLowerCase()))) {
              return { kind: 'refused', imgs: [], text };
            }
            const imagePendingHint = /图像已生成|图片已生成|image created|image generated/i.test(text);
            const idleWaitMs = imagePendingHint ? 20_000 : text.length > 0 ? 5000 : 90_000;
            if (Date.now() - idleSince >= idleWaitMs && (text.length > 0 || elapsed >= 90_000)) {
              return { kind: 'no_image', imgs: [], text };
            }
          }
          await sleep(700);
        }
      };

      let turnRes = await waitForImages(300_000);
      if (turnRes.kind === 'no_image' && cfg.nudgeTextOnly) {
        cbs.onLog(`💬 ${cbs.accountEmail}「${row.groupName}」只回了文字未出图，自动补发「请直接生成图片」再等一次`, 'warn');
        cbs.onRowProgress(row.id, '💬 只回文字，自动补发「请直接生成图片」…');
        const nudgeSend = await sendPromptOnce('请直接生成图片，不要只回复文字。', 0);
        if (nudgeSend === 'sent') {
          sentInChat++;
          turnRes = await waitForImages(240_000);
        }
      }

      if (turnRes.kind === 'aborted') {
        return { stopReason: 'aborted', libraryFiles: knownLibFiles, results };
      }
      if (turnRes.kind === 'quota') {
        const parsed = parseGptQuotaReset(turnRes.text);
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: `ChatGPT 额度用完（预计 ${parsed.hint} 恢复）：${turnRes.text.slice(0, 80)}`,
          errorKind: 'quota',
          notSubmitted: true,
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        return {
          stopReason: 'quota_exhausted',
          stopMessage: rowRes.error,
          quotaResetAt: parsed.resetAt,
          quotaResetHint: parsed.hint,
          libraryFiles: knownLibFiles,
          results,
        };
      }
      if (turnRes.kind === 'refused') {
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: `ChatGPT 拒绝生成：${turnRes.text.slice(0, 90)}`,
          errorKind: 'refused',
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        continue;
      }
      if (turnRes.kind !== 'ok' || !turnRes.imgs.length) {
        const rowRes: GptImageRowResult = {
          rowId: row.id,
          ok: false,
          savedPaths: [],
          error: turnRes.kind === 'timeout' ? '等待 ChatGPT 出图超时（300s）' : `未返回图片：${turnRes.text.slice(0, 80) || '空回复'}`,
          errorKind: 'no_image',
        };
        results.push(rowRes);
        cbs.onRowSettled(rowRes);
        continue;
      }

      // 5) 下载图片 + 魔数校验 + 失败重试 3 次 + 刷新原对话补取 1 次
      mkdirSync(item.outputDir, { recursive: true });
      const savedPaths: string[] = [];
      let dlErr = '';
      for (let i = 0; i < turnRes.imgs.length; i++) {
        const src = turnRes.imgs[i];
        let buf: Buffer | null = null;
        let ext: '.png' | '.jpg' | '.webp' | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const raw = await fetchImageViaPage(cdp, src);
            const det = detectImageExt(raw);
            if (det) { buf = raw; ext = det; break; }
          } catch (e: any) {
            dlErr = e?.message || '下载失败';
          }
          await sleep(500);
        }
        // 刷新原对话补取 1 次（不花额外额度）
        if (!buf) {
          try {
            await cdp.send('Page.reload', {}, 15_000);
            await sleep(2500);
            const reSt = await cdp.evaluate(JS_TURN_STATE, 6000).catch(() => null);
            const reImgs: string[] = Array.isArray(reSt?.imgs) ? reSt.imgs : [];
            const targetSrc = reImgs[i] || reImgs[0] || src;
            const raw = await fetchImageViaPage(cdp, targetSrc);
            const det = detectImageExt(raw);
            if (det) { buf = raw; ext = det; }
          } catch (e: any) {
            dlErr = e?.message || dlErr;
          }
        }
        if (buf && ext) {
          let outPath = imageOutputPathFor(item.outputDir, row.groupName, i + 1, turnRes.imgs.length, ext);
          mkdirSync(join(outPath, '..'), { recursive: true });
          if (item.keepOld && existsSync(outPath)) {
            const stem = outPath.slice(0, -ext.length);
            let n = 1;
            while (existsSync(`${stem} (${n})${ext}`)) n++;
            outPath = `${stem} (${n})${ext}`;
          } else if (!item.keepOld && i === 0) {
            // 覆盖模式下清理同 stem 旧扩展名文件，避免残图混杂
            for (const altExt of ['.png', '.jpg', '.jpeg', '.webp']) {
              if (altExt === ext) continue;
              const altPath = outPath.replace(/\.[^.]+$/, altExt);
              if (existsSync(altPath)) {
                try { unlinkSync(altPath); } catch {}
              }
            }
          }
          writeFileSync(outPath, buf);
          savedPaths.push(outPath);
        }
      }

      const rowRes: GptImageRowResult = savedPaths.length > 0
        ? { rowId: row.id, ok: true, savedPaths }
        : { rowId: row.id, ok: false, savedPaths: [], error: `ChatGPT 成图下载失败：${dlErr || '格式校验未通过'}`, errorKind: 'download' };
      results.push(rowRes);
      cbs.onRowSettled(rowRes);

      if (ti < tasks.length - 1 && cfg.taskIntervalSec > 0) {
        await jitterPause(cfg.taskIntervalSec, cbs.isAborted);
      }
    }

    return { stopReason: 'completed', libraryFiles: knownLibFiles, results };
  } finally {
    cdp.close();
    for (const tf of tmpFilesToClean) {
      try { if (existsSync(tf)) unlinkSync(tf); } catch {}
    }
  }
}
