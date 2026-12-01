import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import {
  findGeneratedImagePaths,
  imageOutputPathFor,
} from './assets';
import type {
  FirefoxFlowBridge,
  FirefoxFlowDownloadEvent,
  FirefoxFlowRpcEvent,
} from './firefoxFlowBridge';
import type {
  FlowImageChunkCallbacks,
  FlowImageGenConfig,
  FlowImageTaskItem,
  FlowImageTaskResult,
} from './imageCdpRunner';
import type {
  FlowImageDownloadRes,
  FlowImageModel,
  FlowImageThinkingLevel,
} from './types';

/**
 * 火狐多容器原生 Flow 生图执行器（单火狐窗口多容器并发，零页面原型篡改）：
 * - 网络捕获：Firefox MV2 原生 webRequest.filterResponseData（按 tabId 物理隔离，捕获 ogiZ0b / as29s / SPrCad 与 f.req 唯一 v4 UUID）
 * - 参考图上传：支持 0 / 1 / 多张参考图（先复用项目素材库，新图通过 DataTransfer 粘贴/拖放 + hidden input[type="file"] 注入，零系统弹窗）
 * - 高清下载：支持 2K / 4K 高清重塑 Toast 状态机 + 18 屏虚拟列表滚动寻卡 + browser.downloads 实时落盘捕获 + 可选 1K 降级兜底（默认不兜底原地重下 3 次）
 */

const MODEL_LABEL_MAP: Record<FlowImageModel, string> = {
  nano_banana_2_1: 'Nano Banana 2.1',
  nano_banana_pro: 'Nano Banana Pro',
  nano_banana_2_lite: 'Nano Banana 2 Lite',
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
const UUID_V4_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const LH3_URL_RE = /https:\/\/lh3\.googleusercontent\.com\/asb\/[A-Za-z0-9_=-]+/g;
const FLOW_CONTENT_IMAGE_URL_RE = /https:\/\/flow-content\.google\/image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?[^"'\s\\<>]*)?/gi;

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function unescapeBatchexecuteString(raw: string): string {
  return String(raw || '')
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

function extractProjectIdFromUrl(u: string): string {
  const m = String(u || '').match(/\/project\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

function detectImageExtFromBuffer(buf: Buffer): '.jpg' | '.png' | '.webp' | '.gif' | null {
  if (!buf || buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return '.gif';
  return null;
}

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
  } catch {}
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

interface CapturedMedia {
  mediaId: string;
  projectId?: string;
  prompt?: string;
  url1k?: string;
  capturedAt: number;
}

interface TrackedSubmit {
  rowId: string;
  prompt: string;
  reqId?: string;
  requestUuids: string[];
  submittedAt: number;
  expectedCount: number;
  mediaIds: string[];
  status: 'submitting' | 'generating' | 'completed' | 'failed';
  error?: string;
  errorKind?: FlowImageTaskResult['errorKind'];
  resolveGen?: () => void;
}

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

function parseMediaFromBody(
  body: string,
  projectIdHint: string,
  excludedMediaIds?: Set<string>,
  excludedUrls?: Set<string>,
): CapturedMedia[] {
  const decoded = unescapeBatchexecuteString(body);
  const out: CapturedMedia[] = [];
  const seen = new Set<string>();

  // 1) 新版 Flow 生图响应：https://flow-content.google/image/<mediaId>?Expires=...（URL 路径自带精准 mediaId）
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

  // 2) 兼容旧版 lh3.googleusercontent.com/asb/...
  const urls: string[] = decoded.match(LH3_URL_RE) ?? [];
  const rawUuids: string[] = decoded.match(UUID_RE) ?? [];
  const uuids = rawUuids.filter((u) => u.toLowerCase() !== projectIdHint.toLowerCase());

  for (const url of urls) {
    if (excludedUrls?.has(url)) continue;
    const idx = decoded.indexOf(url);
    const windowBefore = decoded.slice(Math.max(0, idx - 1800), idx);
    const tightAround = decoded.slice(Math.max(0, idx - 220), Math.min(decoded.length, idx + 220));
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

/** 照搬 FlowCue 清空项目旧媒体（支持火狐容器标签页） */
export async function clearFlowMediaOnFirefoxTab(
  bridge: FirefoxFlowBridge,
  tabId: number,
): Promise<{ ok: boolean; before: number; after: number; confirmed: boolean; note?: string }> {
  try {
    const res = await bridge.execInTab(
      tabId,
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const countTiles = () => {
          const main = document.querySelector('main') || document.body;
          const imgs = Array.from(main.querySelectorAll('img')).filter(i => {
            const r = i.getBoundingClientRect();
            return r.width > 60 && r.height > 60 && !i.closest('#flow-batch-overlay');
          });
          const vids = Array.from(main.querySelectorAll('video')).filter(v => !v.closest('#flow-batch-overlay'));
          const isEmptyHint = /开始创建|拖放媒体|Start creating|Drag and drop media/i.test(main.innerText || '');
          return { count: imgs.length + vids.length, isEmptyHint };
        };
        try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch {}
        await sleep(250);
        let snap = countTiles();
        if (snap.count === 0 && !snap.isEmptyHint) {
          for (let w = 0; w < 5 && snap.count === 0 && !snap.isEmptyHint; w++) {
            await sleep(400);
            snap = countTiles();
          }
        }
        const before = snap.count;
        if (before === 0) return { ok: true, before: 0, after: 0, confirmed: false, note: '当前页面没有媒体' };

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
        let idle = 0;
        for (let i = 0; i < 16; i++) {
          await sleep(280);
          const b = findConfirmBtn();
          if (b) {
            b.click();
            confirmCount++;
            idle = 0;
            await sleep(320);
          } else if (confirmCount > 0) {
            idle++;
            if (idle >= 4) break;
          }
        }
        let after = countTiles().count;
        for (let i = 0; i < 15 && after > 0; i++) {
          await sleep(400);
          after = countTiles().count;
        }
        return { ok: after < before, before, after, confirmed: confirmCount > 0 };
      })()`,
      30_000,
    );
    return res || { ok: false, before: 0, after: 0, confirmed: false, note: '脚本无返回' };
  } catch (e: any) {
    return { ok: false, before: 0, after: 0, confirmed: false, note: e?.message || String(e) };
  }
}

async function configureFlowImageSettingsFirefox(
  bridge: FirefoxFlowBridge,
  tabId: number,
  cfg: FlowImageGenConfig,
): Promise<{ ok: boolean; summary?: string; error?: string }> {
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
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerId: 1, button: 0, buttons: 1 }));
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
        el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerId: 1, button: 0, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 0 }));
      } catch {}
      el.click();
      return true;
    };
    const isChecked = (el) =>
      el?.getAttribute?.('aria-checked') === 'true' ||
      el?.getAttribute?.('aria-pressed') === 'true' ||
      el?.classList?.contains?.('mat-button-toggle-checked');

    const findTrigger = () => {
      const exact = Array.from(document.querySelectorAll('button.settings-trigger-button, flow-prompt-box button.settings-trigger-button')).filter(vis);
      if (exact.length) return exact[0];
      const promptBox = document.querySelector('flow-prompt-box') || document.body;
      const inBox = Array.from(promptBox.querySelectorAll('button[aria-haspopup="menu"], button[aria-haspopup="dialog"], button[aria-haspopup="listbox"], button')).filter(b => {
        if (!vis(b)) return false;
        const t = labelTxt(b);
        return /Nano Banana|Veo|Imagen|Omni|x[1-4]\\b/i.test(t) && !/添加|生成|创建|上传|设置/i.test(t);
      });
      return inBox[0] || null;
    };

    const trigger = findTrigger();
    if (!trigger) return { ok: false, error: '未找到底部模型设置触发按钮' };

    const isImgRadioEl = (b) => /^(图片|圖片|Image|Images)$/i.test(labelTxt(b)) || /^(图片|圖片|Image|Images)$/i.test((b.getAttribute?.('aria-label') || '').trim());
    const isVidRadioEl = (b) => /^(视频|視頻|Video|Videos)$/i.test(labelTxt(b)) || /^(视频|視頻|Video|Videos)$/i.test((b.getAttribute?.('aria-label') || '').trim());

    const findSettingsContainer = () => {
      const panes = Array.from(document.querySelectorAll('.cdk-overlay-pane, [role="dialog"], [popover]')).filter(vis);
      for (let i = panes.length - 1; i >= 0; i--) {
        const p = panes[i];
        const btns = Array.from(p.querySelectorAll('[role="radio"], button.mat-button-toggle-button, button')).filter(vis);
        if (btns.some(isImgRadioEl) && btns.some(isVidRadioEl)) return p;
      }
      return null;
    };

    let pane = findSettingsContainer();
    for (let attempt = 0; attempt < 2 && !pane; attempt++) {
      realClick(trigger);
      for (let w = 0; w < 12; w++) {
        await sleep(180);
        pane = findSettingsContainer();
        if (pane) break;
      }
    }
    if (!pane) return { ok: false, error: '点击底部设置按钮后未弹出模式面板' };

    const getButtons = (root) => Array.from((root || pane).querySelectorAll('[role="radio"], button.mat-button-toggle-button, button')).filter(vis);
    const imgRadio = getButtons(pane).find(isImgRadioEl);
    if (!imgRadio) return { ok: false, error: '设置面板未找到「图片」切换按钮' };
    if (!isChecked(imgRadio)) {
      realClick(imgRadio);
      await sleep(500);
      pane = findSettingsContainer() || pane;
    }

    const modelBtn = Array.from(pane.querySelectorAll('button[aria-label="选择模型系列"], button[aria-haspopup="menu"], button')).find(
      b => vis(b) && (/选择模型|模型系列|Nano Banana|Imagen|Select model/i.test(labelTxt(b)) || /选择模型|Select model/i.test(b.getAttribute('aria-label') || ''))
    );
    if (modelBtn && !labelTxt(modelBtn).includes(${JSON.stringify(targetModel)})) {
      realClick(modelBtn);
      await sleep(450);
      const menuItems = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).filter(vis);
      const targetItem = menuItems.find(m => labelTxt(m).includes(${JSON.stringify(targetModel)}) || rawTxt(m).includes(${JSON.stringify(targetModel)}));
      if (!targetItem) return { ok: false, error: '模型下拉菜单未找到：' + ${JSON.stringify(targetModel)} };
      realClick(targetItem);
      await sleep(500);
      pane = findSettingsContainer() || pane;
    }

    const aspectBtn = getButtons(pane).find(b => labelTxt(b) === ${JSON.stringify(targetAspect)});
    if (aspectBtn && !isChecked(aspectBtn)) {
      realClick(aspectBtn);
      await sleep(260);
    }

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

    const countBtn = getButtons(pane).find(b => labelTxt(b).toLowerCase() === ${JSON.stringify(targetCount.toLowerCase())});
    if (countBtn && !isChecked(countBtn)) {
      realClick(countBtn);
      await sleep(260);
    }

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(260);
    const updatedTrigger = findTrigger();
    return { ok: true, summary: updatedTrigger ? labelTxt(updatedTrigger) : '' };
  })()`;

  return await bridge.execInTab(tabId, expr, 22_000);
}

/** 挂载 0 / 1 / 多张参考图（火狐容器零系统弹窗：先复用素材库，新图跨容器串行 + 120s 耐心等待与实时心跳 + 防重复堆图） */
async function attachReferenceImagesFirefox(
  bridge: FirefoxFlowBridge,
  tabId: number,
  refUploadPaths: string[],
  knownUploadedNames: Set<string>,
  onUploadedNames: (names: string[]) => void,
  onProgress?: (msg: string) => void,
): Promise<{ ok: boolean; error?: string; errorKind?: FlowImageTaskResult['errorKind'] }> {
  if (!refUploadPaths.length) return { ok: true };

  const withHeartbeat = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const startAt = Date.now();
    const timer = onProgress
      ? setInterval(() => {
          const sec = Math.max(1, Math.round((Date.now() - startAt) / 1000));
          onProgress(`${label}（已等 ${sec}s / 120s）…`);
        }, 5_000)
      : null;
    try {
      return await fn();
    } finally {
      if (timer) clearInterval(timer);
    }
  };

  // 0) 优先走页面主世界 Angular Hook（零「+」弹窗、零重复上传、后台标签页同样稳定）
  //    对于当前账号尚未登记过的新参考图，走全局 uploadSerializeLock 串行 + pulseTab 唤醒，
  //    避免多并发火狐标签页在同一毫秒齐发 2MB+ 上传把 Flow 打成转圈假死！
  const fallbackPaths: string[] = [];
  for (const fp of refUploadPaths) {
    if (!existsSync(fp)) {
      return { ok: false, error: `参考图文件不存在：${fp}`, errorKind: 'other' };
    }
    const fileName = basename(fp);
    const fileKey = fileName.toLowerCase();
    const fileStem = fileKey.replace(/\.[^.]+$/, '');
    const alreadyKnown = knownUploadedNames.has(fileKey) || knownUploadedNames.has(fileStem);
    const ext = extname(fp).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png';
    const b64 = readFileSync(fp).toString('base64');

    const runHook = () =>
      withHeartbeat(`🦊 正在上传/等待参考图 ${fileName}`, () =>
        bridge
          .execInTab(
            tabId,
            `(async () => {
              const hook = window.wrappedJSObject?.__flowCueHook;
              if (!hook || typeof hook.attachOrUploadImageJson !== 'function') {
                return { ok: false, fallback: true, error: 'no_hook' };
              }
              try {
                const raw = await hook.attachOrUploadImageJson(${JSON.stringify(fileName)}, ${JSON.stringify(mime)}, ${JSON.stringify(b64)});
                return JSON.parse(String(raw || '{}'));
              } catch (e) {
                return { ok: false, fallback: false, error: String(e?.message || e) };
              }
            })()`,
            135_000,
          )
          .catch((e: any) => {
            const msg = String(e?.message || 'hook_exec_err');
            // 超时或执行异常绝不自动回退到 DOM 再传一遍，防止叠加转圈副本！
            return { ok: false, fallback: false, error: `参考图 Hook 挂载超时/异常（${fileName}）：${msg}` };
          }),
      );

    const hookRes = alreadyKnown
      ? await runHook()
      : await withHeartbeat(`⏳ 排队等待火狐上传通道 ${fileName}`, () =>
          bridge.withUploadLock(async () => {
            await bridge.pulseTab(tabId).catch(() => {});
            await sleep(220);
            return await runHook();
          }),
        );

    if (hookRes?.ok) {
      knownUploadedNames.add(fileKey);
      onUploadedNames([fileName]);
      continue;
    }
    if (hookRes && hookRes.fallback === false) {
      return {
        ok: false,
        error: hookRes.error || `挂载参考图失败：${fileName}`,
        errorKind: (hookRes.errorKind as FlowImageTaskResult['errorKind']) || 'other',
      };
    }
    fallbackPaths.push(fp);
  }
  if (!fallbackPaths.length) return { ok: true };

  const toUpload: string[] = [];
  // A) 兜底路径（仅当页面未注入 Hook 时）：先查项目素材库；
  //    若素材库已存在同名转圈项，原弹窗内等待其就绪，绝不再推入 toUpload 造成重复堆图！
  for (const fp of fallbackPaths) {
    const fileName = basename(fp);
    const stem = basename(fp, extname(fp));
    const reuseRes: { status: 'attached' | 'loading' | 'not_found'; error?: string; errorKind?: FlowImageTaskResult['errorKind'] } =
      await withHeartbeat(`🦊 等待火狐素材库就绪 ${fileName}`, () =>
        bridge
          .execInTab(
        tabId,
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const setVal = (inp, val) => {
            const raw = inp.wrappedJSObject || inp;
            try {
              const proto = (window.wrappedJSObject || window).HTMLInputElement?.prototype || window.HTMLInputElement?.prototype;
              const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(raw, val);
              else raw.value = val;
            } catch { inp.value = val; }
            raw.dispatchEvent(new Event('input', { bubbles: true }));
            raw.dispatchEvent(new Event('change', { bubbles: true }));
          };
          const closePop = async () => {
            if (document.querySelector('flow-add-menu-popover-content')) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
              await sleep(200);
            }
          };
          const before = document.querySelectorAll('flow-image-ingredient-chip').length;
          if (!document.querySelector('flow-add-menu-popover-content')) {
            const btn = document.querySelector('button.add-menu-trigger, button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-haspopup]');
            if (!btn) return { status: 'not_found' };
            btn.click();
            for (let i = 0; i < 15 && !document.querySelector('flow-add-menu-popover-content'); i++) await sleep(150);
          }
          const pop = document.querySelector('flow-add-menu-popover-content');
          if (!pop) return { status: 'not_found' };
          const search = pop.querySelector('input[placeholder*="搜索"], input[aria-label*="搜索"], input[type="search"], input[type="text"]');
          if (search) {
            search.focus();
            setVal(search, '');
            await sleep(120);
            setVal(search, ${JSON.stringify(stem)});
            await sleep(550);
          }
          const stemLow = ${JSON.stringify(stem.toLowerCase())};
          const scanMatched = () => {
            const p = document.querySelector('flow-add-menu-popover-content');
            if (!p) return { matched: [], ready: null };
            const tiles = Array.from(p.querySelectorAll('button.asset-item, [role="option"], [role="listitem"], [role="button"], .asset-item, .media-item, img'))
              .map(el => el.closest('button.asset-item, button, [role="option"], [role="listitem"], .asset-item, .media-item') || el)
              .filter((el, idx, arr) => el && arr.indexOf(el) === idx && !el.closest('.sidebar-upload-btn') && !el.closest('.side-nav-list'));
            const matched = tiles.filter(el => {
              const t = ((el.innerText || '') + ' ' + (el.getAttribute?.('aria-label') || '') + ' ' + (el.querySelector?.('img')?.getAttribute('alt') || '')).toLowerCase();
              return t.includes(stemLow);
            });
            const ready = matched.find(el => {
              const img = el.querySelector?.('img');
              const spin = el.querySelector?.('mat-spinner, mat-progress-spinner, [role="progressbar"], [class*="spinner"]');
              return Boolean(img && /^https?:\\/\\//i.test(img.getAttribute('src') || img.src || '') && !spin);
            }) || null;
            return { matched, ready };
          };
          const tryClickAttach = async (tile) => {
            tile.click();
            await sleep(320);
            if (document.querySelectorAll('flow-image-ingredient-chip').length > before) return true;
            const curPop = document.querySelector('flow-add-menu-popover-content');
            const scopes = [curPop, ...Array.from(document.querySelectorAll('.cdk-overlay-pane'))].filter(Boolean);
            let addBtn = null;
            for (const sc of scopes) {
              addBtn = Array.from(sc.querySelectorAll('button')).find(
                b => /添加到提示|Add to prompt/i.test((b.innerText || b.textContent || '').trim()) && !b.disabled && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled')
              );
              if (addBtn) break;
            }
            if (!addBtn) return document.querySelectorAll('flow-image-ingredient-chip').length > before;
            addBtn.click();
            for (let w = 0; w < 14; w++) {
              if (document.querySelectorAll('flow-image-ingredient-chip').length > before) return true;
              await sleep(150);
            }
            return document.querySelectorAll('flow-image-ingredient-chip').length > before;
          };

          let scan = scanMatched();
          if (!scan.matched.length) {
            return { status: 'not_found' };
          }
          if (scan.ready && (await tryClickAttach(scan.ready))) {
            await closePop();
            return { status: 'attached' };
          }
          // 已经存在同名素材（正在转圈上传中）：严禁重复上传，在原弹窗内最多等 120 秒待其完成
          const deadline = Date.now() + 120000;
          while (Date.now() < deadline) {
            await sleep(800);
            const toastTxt = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar'))
              .map(n => (n.innerText || n.textContent || '').trim()).join(' ');
            if (/拒绝上传|违反|政策|名人|公众人物|未成年|无法使用此图片|violat|policy|prominent|unsafe|harmful/i.test(toastTxt)) {
              await closePop();
              return { status: 'loading', errorKind: 'upload_policy', error: 'Flow 拒绝上传参考图：' + toastTxt.slice(0, 120) };
            }
            if (/上传失败|无法上传|上传出错|Failed to upload|Upload failed|Unable to upload/i.test(toastTxt)) {
              await closePop();
              return { status: 'loading', error: 'Flow 提示参考图上传失败：' + toastTxt.slice(0, 120) };
            }
            scan = scanMatched();
            if (scan.ready && (await tryClickAttach(scan.ready))) {
              await closePop();
              return { status: 'attached' };
            }
          }
          await closePop();
          return { status: 'loading', error: '参考图已在素材库持续转圈超时（120秒未就绪，已禁止重复上传）：' + ${JSON.stringify(fileName)} };
        })()`,
        135_000,
      )
      .catch((e: any) => ({ status: 'loading' as const, error: `检查素材库异常（已禁止重复上传）：${e?.message || e}` })),
      );

    if (reuseRes.status === 'attached') {
      knownUploadedNames.add(fileName.toLowerCase());
      onUploadedNames([fileName]);
    } else if (reuseRes.status === 'loading') {
      return {
        ok: false,
        error: reuseRes.error || `参考图持续上传转圈未就绪（已禁止重复上传）：${fileName}`,
        errorKind: reuseRes.errorKind || 'other',
      };
    } else {
      toUpload.push(fp);
    }
  }

  // B) 仅上传素材库确实没有的新参考图：跨容器串行 + 唤醒标签页 + 使用主世界 File 对象避免 Xray 隔离卡死
  if (toUpload.length > 0) {
    const uploadLabel = toUpload.map((fp) => basename(fp)).join('、');
    const filePayloads = toUpload.map((fp) => {
      const buf = readFileSync(fp);
      const ext = extname(fp).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      return { name: basename(fp), mime, b64: buf.toString('base64') };
    });

    const uploadRes = await withHeartbeat(`🦊 正在上传火狐参考图 ${uploadLabel}`, () =>
      bridge.withUploadLock(async () => {
        await bridge.pulseTab(tabId).catch(() => {});
        await sleep(220);
        return await bridge
        .execInTab(
          tabId,
          `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const payloads = ${JSON.stringify(filePayloads)};
            const beforeChips = document.querySelectorAll('flow-image-ingredient-chip').length;
            const targetChips = beforeChips + payloads.length;

            const acceptRights = () => {
              const btns = Array.from(document.querySelectorAll('[role="dialog"] button, mat-dialog-container button, .cdk-overlay-pane button'));
              const hit = btns.find(b => b.offsetParent && /^(我同意|同意|继续|I agree|Agree|Continue|Accept)$/i.test((b.innerText || b.textContent || '').trim()));
              if (hit) { hit.click(); return true; }
              return false;
            };

            const makeMainWorldDt = () => {
              const rawWin = window.wrappedJSObject;
              if (rawWin && rawWin.DataTransfer && rawWin.File && typeof cloneInto === 'function') {
                try {
                  const dt = new rawWin.DataTransfer();
                  for (const item of payloads) {
                    const bin = atob(item.b64);
                    const u8 = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                    const u8Main = cloneInto(u8, rawWin);
                    const f = new rawWin.File([u8Main], item.name, cloneInto({ type: item.mime, lastModified: Date.now() }, rawWin));
                    dt.items.add(f);
                  }
                  return { dt, mainWorld: true };
                } catch {}
              }
              const dt = new DataTransfer();
              for (const item of payloads) {
                const bin = atob(item.b64);
                const u8 = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                const f = new File([u8], item.name, { type: item.mime });
                dt.items.add(f);
              }
              return { dt, mainWorld: false };
            };

            // 唯一主通道：通过「+ → 上传媒体」拦截原生 input[type="file"] 注入一次（不弹系统框、严格只传 1 遍）
            if (!document.querySelector('flow-add-menu-popover-content')) {
              const addBtn = document.querySelector('button.add-menu-trigger, button[aria-label="在提示框中添加素材"], button[aria-label*="Add" i][aria-haspopup]');
              if (addBtn) {
                addBtn.click();
                for (let i = 0; i < 12 && !document.querySelector('flow-add-menu-popover-content'); i++) await sleep(150);
              }
            }
            const origClick = HTMLInputElement.prototype.click;
            const rawWin = window.wrappedJSObject;
            const rawProto = rawWin && rawWin.HTMLInputElement && rawWin.HTMLInputElement.prototype;
            const rawOrigClick = rawProto ? rawProto.click : null;
            let capturedInput = null;
            HTMLInputElement.prototype.click = function() {
              if (this.type === 'file') { capturedInput = this; return; }
              return origClick.apply(this, arguments);
            };
            if (rawProto && rawOrigClick && typeof exportFunction === 'function') {
              try {
                rawProto.click = exportFunction(function() {
                  if (this && this.type === 'file') {
                    capturedInput = typeof XPCNativeWrapper === 'function' ? XPCNativeWrapper(this) : this;
                    return;
                  }
                  return rawOrigClick.apply(this, arguments);
                }, rawWin);
              } catch {}
            }
            try {
              const pop = document.querySelector('flow-add-menu-popover-content');
              const upBtn = pop?.querySelector('button.sidebar-upload-btn') || Array.from(document.querySelectorAll('button')).find(b => /上传媒体|Upload/i.test((b.innerText || b.textContent || '').trim()));
              if (upBtn) upBtn.click();
              await sleep(350);
            } finally {
              HTMLInputElement.prototype.click = origClick;
              if (rawProto && rawOrigClick) {
                try { rawProto.click = rawOrigClick; } catch {}
              }
            }

            const fileInput = capturedInput || document.querySelector('input[type="file"]');
            let triggered = false;
            if (fileInput) {
              const built = makeMainWorldDt();
              try {
                const targetInp = built.mainWorld
                  ? (fileInput.wrappedJSObject || fileInput)
                  : (typeof XPCNativeWrapper === 'function' ? XPCNativeWrapper(fileInput) : fileInput);
                targetInp.files = built.dt.files;
                const EvCtor = built.mainWorld && rawWin?.Event ? rawWin.Event : Event;
                targetInp.dispatchEvent(new EvCtor('input', built.mainWorld && typeof cloneInto === 'function' ? cloneInto({ bubbles: true }, rawWin) : { bubbles: true }));
                targetInp.dispatchEvent(new EvCtor('change', built.mainWorld && typeof cloneInto === 'function' ? cloneInto({ bubbles: true }, rawWin) : { bubbles: true }));
                triggered = true;
              } catch {
                const targetInp = typeof XPCNativeWrapper === 'function' ? XPCNativeWrapper(fileInput) : fileInput;
                const dt = new DataTransfer();
                for (const item of payloads) {
                  const bin = atob(item.b64);
                  const u8 = new Uint8Array(bin.length);
                  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                  dt.items.add(new File([u8], item.name, { type: item.mime }));
                }
                targetInp.files = dt.files;
                targetInp.dispatchEvent(new Event('input', { bubbles: true }));
                targetInp.dispatchEvent(new Event('change', { bubbles: true }));
                triggered = true;
              }
            } else {
              // 仅当完全找不到 input[type="file"] 时才兜底触发一次 Drop
              if (document.querySelector('flow-add-menu-popover-content')) {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                await sleep(200);
              }
              const composer = document.querySelector('flow-prompt-box [contenteditable="true"], .ProseMirror, flow-prompt-box') || document.body;
              const dt = new DataTransfer();
              for (const item of payloads) {
                const bin = atob(item.b64);
                const u8 = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
                dt.items.add(new File([u8], item.name, { type: item.mime }));
              }
              composer.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
              composer.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
              composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
              triggered = true;
            }
            if (!triggered) {
              return { ok: false, errorKind: 'other', error: '未找到火狐上传入口' };
            }

            // 等待 chip 挂载完成（最长 120 秒）：若上传完后停留在素材库弹窗未自动贴成 chip，自动点中刚上传完成的条目并点「添加到提示」
            const stemsLow = payloads.map(p => p.name.replace(/\\.[^.]+$/, '').toLowerCase());
            const attachedStems = new Set();
            const deadline = Date.now() + 120000;
            while (Date.now() < deadline) {
              acceptRights();
              const curChips = document.querySelectorAll('flow-image-ingredient-chip').length;
              const toastNodes = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar'));
              const toastTxt = toastNodes.map(n => (n.innerText || n.textContent || '').trim()).join(' ');
              if (/拒绝上传|违反|政策|名人|公众人物|未成年|无法使用此图片|violat|policy|prominent|unsafe|harmful/i.test(toastTxt)) {
                return { ok: false, errorKind: 'upload_policy', error: 'Flow 拒绝上传参考图：' + toastTxt.slice(0, 120) };
              }
              if (/上传失败|无法上传|上传出错|文件过大|不支持.*格式|Failed to upload|Upload failed|Unable to upload|File too large/i.test(toastTxt)) {
                return { ok: false, errorKind: 'other', error: 'Flow 提示参考图上传失败：' + toastTxt.slice(0, 120) };
              }
              if (curChips >= targetChips) {
                await sleep(500);
                if (document.querySelector('flow-add-menu-popover-content')) {
                  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
                }
                return { ok: true, chips: curChips };
              }
              // 检查 + 弹窗内是否有已完成上传（出现缩略图且无转圈）的刚传素材，主动点「添加到提示」挂载为 chip
              const pop = document.querySelector('flow-add-menu-popover-content');
              if (pop) {
                const tiles = Array.from(pop.querySelectorAll('[role="option"], [role="listitem"], [role="button"], .asset-item, .media-item, img'))
                  .map(el => el.closest('button, [role="option"], [role="listitem"], .asset-item, .media-item') || el)
                  .filter((el, idx, arr) => el && arr.indexOf(el) === idx && !el.closest('.sidebar-upload-btn') && !el.closest('.side-nav-list'));
                for (const st of stemsLow) {
                  if (attachedStems.has(st)) continue;
                  const readyTile = tiles.find(el => {
                    const t = ((el.innerText || '') + ' ' + (el.getAttribute?.('aria-label') || '') + ' ' + (el.querySelector?.('img')?.getAttribute('alt') || '')).toLowerCase();
                    if (!t.includes(st)) return false;
                    const img = el.querySelector?.('img');
                    const spin = el.querySelector?.('mat-spinner, mat-progress-spinner, [role="progressbar"], [class*="spinner"]');
                    return Boolean(img && /^https?:\\/\\//i.test(img.getAttribute('src') || img.src || '') && !spin);
                  });
                  if (readyTile) {
                    const beforeOne = document.querySelectorAll('flow-image-ingredient-chip').length;
                    readyTile.click();
                    await sleep(320);
                    if (document.querySelectorAll('flow-image-ingredient-chip').length > beforeOne) {
                      attachedStems.add(st);
                      continue;
                    }
                    const scopes = [pop, ...Array.from(document.querySelectorAll('.cdk-overlay-pane'))];
                    let addBtn = null;
                    for (const sc of scopes) {
                      addBtn = Array.from(sc.querySelectorAll('button')).find(
                        b => /添加到提示|Add to prompt/i.test((b.innerText || b.textContent || '').trim()) && !b.disabled && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true' && !b.classList.contains('mat-mdc-button-disabled')
                      );
                      if (addBtn) break;
                    }
                    if (addBtn) {
                      addBtn.click();
                      attachedStems.add(st);
                      await sleep(500);
                    }
                  }
                }
              }
              await sleep(450);
            }
            if (document.querySelector('flow-add-menu-popover-content')) {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            }
            const finalChips = document.querySelectorAll('flow-image-ingredient-chip').length;
            return finalChips > beforeChips
              ? { ok: true, chips: finalChips }
              : { ok: false, errorKind: 'other', error: '火狐上传参考图超时（120秒未挂载到提示框，已禁止重复上传）' };
          })()`,
          135_000,
        )
        .catch((e: any) => ({ ok: false, errorKind: 'other', error: e?.message || '上传参考图异常' }));
      }),
    );

    if (!uploadRes?.ok) {
      return { ok: false, error: uploadRes?.error || '上传参考图失败', errorKind: uploadRes?.errorKind || 'other' };
    }
    const uploadedNames = toUpload.map((fp) => basename(fp));
    for (const n of uploadedNames) knownUploadedNames.add(n.toLowerCase());
    onUploadedNames(uploadedNames);
  }
  return { ok: true };
}

function findDownloadedImageInDir(
  dir: string,
  mediaId: string,
  minMtimeMs: number,
  seenFiles: Set<string>,
): string | null {
  if (!existsSync(dir)) return null;
  const shortId = String(mediaId || '').slice(0, 8).toLowerCase();
  const candidates: Array<{ path: string; mtime: number; exact: boolean }> = [];
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (ent.name.endsWith('.part') || ent.name.endsWith('.crdownload') || ent.name.endsWith('.tmp') || ent.name.startsWith('.')) continue;
      if (!/\.(jpe?g|png|webp)$/i.test(ent.name)) continue;
      const full = join(dir, ent.name);
      if (seenFiles.has(full)) continue;
      if (existsSync(`${full}.part`)) continue;
      try {
        const st = statSync(full);
        if (st.size < 4 * 1024) continue;
        const exact = Boolean(shortId && ent.name.toLowerCase().includes(shortId));
        if (exact || st.mtimeMs >= minMtimeMs - 1500) {
          candidates.push({ path: full, mtime: st.mtimeMs, exact });
        }
      } catch {}
    }
  } catch {}
  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.exact !== b.exact ? (a.exact ? -1 : 1) : b.mtime - a.mtime));
  return candidates[0].path;
}

function hasActivePartDownload(dir: string, minMtimeMs: number): boolean {
  if (!existsSync(dir)) return false;
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith('.part') && !ent.name.endsWith('.tmp')) continue;
      try {
        if (statSync(join(dir, ent.name)).mtimeMs >= minMtimeMs - 2000) return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function download1kDirectFirefox(
  bridge: FirefoxFlowBridge,
  cookieStoreId: string,
  url: string,
  destPath: string,
  tabId?: number,
): Promise<string | null> {
  try {
    const cookies = await bridge.getCookies(
      cookieStoreId,
      [
        url,
        'https://flow.google.com/',
        'https://flow-content.google/',
        'https://lh3.googleusercontent.com/',
        'https://labs.google/',
        'https://accounts.google.com/',
      ],
      tabId,
    );
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const resp = await fetch(url, {
      headers: {
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        Referer: 'https://flow.google.com/',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0',
      },
      redirect: 'follow',
    });
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && !ct.includes('text/html')) {
      const raw = Buffer.from(await resp.arrayBuffer());
      const ext = detectImageExtFromBuffer(raw);
      if (ext && raw.length >= 4 * 1024) {
        const finalDest = destPath.replace(/\.(jpe?g|png|webp|gif)$/i, ext);
        mkdirSync(dirname(finalDest), { recursive: true });
        writeFileSync(finalDest, raw);
        return finalDest;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function triggerAndCaptureHighResDownloadFirefox(
  bridge: FirefoxFlowBridge,
  tabId: number,
  cookieStoreId: string,
  media: CapturedMedia,
  res: FlowImageDownloadRes,
  projectUrl: string,
  downloadDir: string,
  seenDlFiles: Set<string>,
  onStatus?: (msg: string) => void,
  subscribeSPrCad?: (fn: (ev: SPrCadEvent) => void) => () => void,
): Promise<HighResDownloadResult> {
  const resLabel = res === '4K' ? '4K' : res === '2K' ? '2K' : '1K';
  const startTs = Date.now();
  let eventCapturedFile: string | null = null;
  let sawSPrCadStart = false;
  let sprDoneEvent: Extract<SPrCadEvent, { kind: 'done' }> | null = null;
  const offSpr = subscribeSPrCad
    ? subscribeSPrCad((ev) => {
        if (ev.kind === 'start') sawSPrCadStart = true;
        else if (ev.kind === 'done') sprDoneEvent = ev;
      })
    : () => {};
  const offDl = bridge.onDownloadDone((ev: FirefoxFlowDownloadEvent) => {
    if (!ev.filename || !existsSync(ev.filename)) return;
    if (seenDlFiles.has(ev.filename)) return;
    if (!/\.(jpe?g|png|webp)$/i.test(ev.filename)) return;
    const shortId = media.mediaId.slice(0, 8).toLowerCase();
    if (ev.filename.toLowerCase().includes(shortId) || ev.ts >= startTs - 1000) {
      eventCapturedFile = ev.filename;
    }
  });

  try {
    // 0) 优先通过页面主世界 UPSAMPLE_IMAGE mutationFn 直接获取 2K/4K 高清图（支持直链 URL 与 base64，无需悬停点菜单、零串文件、后台标签页可用）
    if (res === '2K' || res === '4K') {
      const upRes = await bridge.execInTab(
        tabId,
        `(async () => {
          const hook = window.wrappedJSObject?.__flowCueHook;
          if (!hook || typeof hook.upsampleImageJson !== 'function') {
            return { ok: false, error: 'no_hook' };
          }
          try {
            const raw = await hook.upsampleImageJson(${JSON.stringify(media.mediaId)}, ${JSON.stringify(resLabel)});
            return JSON.parse(String(raw || '{}'));
          } catch (e) {
            return { ok: false, error: String(e?.message || e) };
          }
        })()`,
        95_000,
      ).catch((e: any) => ({ ok: false, error: e?.message || 'upsample_exec_err' }));

      if (upRes?.ok && typeof upRes.base64 === 'string' && upRes.base64.length > 4000) {
        try {
          const rawBuf = Buffer.from(upRes.base64, 'base64');
          const ext = detectImageExtFromBuffer(rawBuf);
          if (ext && rawBuf.length >= 4 * 1024) {
            const tmpDest = join(downloadDir, `flow_upsample_${media.mediaId.slice(0, 8)}_${Date.now()}${ext}`);
            mkdirSync(dirname(tmpDest), { recursive: true });
            writeFileSync(tmpDest, rawBuf);
            onStatus?.(`✨ ${resLabel} 高清重塑完成（直出落盘）`);
            return { file: tmpDest, reason: 'ok', waitedSec: Math.round((Date.now() - startTs) / 1000) };
          }
        } catch {}
      }
      if (upRes?.ok && typeof upRes.url === 'string' && upRes.url.startsWith('https://')) {
        onStatus?.(`⬇️ ${resLabel} 高清重塑直链就绪，正在拉取保存…`);
        const tmpDest = join(downloadDir, `flow_upsample_${media.mediaId.slice(0, 8)}_${Date.now()}.png`);
        const saved = await download1kDirectFirefox(bridge, cookieStoreId, upRes.url, tmpDest, tabId);
        if (saved && existsSync(saved)) {
          return { file: saved, reason: 'ok', waitedSec: Math.round((Date.now() - startTs) / 1000) };
        }
      }
      if (upRes && !upRes.ok) {
        const upErr = String(upRes.error || 'unknown');
        onStatus?.(`⚠️ ${resLabel} 直调重塑未命中（${upErr}${upRes.sample ? ' ' + String(upRes.sample).slice(0, 60) : ''}），切换菜单下载…`);
        if (/PERMISSION_DENIED|方案专属|Plan exclusive|Upgrade to/i.test(upErr)) {
          return { file: null, reason: 'res_locked_for_tier', waitedSec: Math.round((Date.now() - startTs) / 1000) };
        }
      }
    }

    // 清理旧重塑 Toast，并通过 18 屏虚拟列表滚动寻卡 + 点击「更多选项 → 下载 → 2K/4K」
    const triggerRes = await bridge.execInTab(
      tabId,
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const vis = (el) => {
          if (!el || !el.isConnected) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
        };
        const txt = (el) => (el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim();

        // 关掉残留的旧重塑提示
        for (const el of Array.from(document.querySelectorAll('[role="status"], [role="alert"], .mat-mdc-snack-bar-container, .cdk-overlay-pane'))) {
          if (/高清重塑|图片已下载|Upscal|downloaded/i.test(el.innerText || '')) {
            const cb = Array.from(el.querySelectorAll('button')).find(b => /^(关闭|關閉|Close|Dismiss)$/i.test(txt(b)));
            if (cb) cb.click();
          }
        }

        const sel = 'img[data-media-id="' + ${JSON.stringify(media.mediaId)} + '"]';
        let img = document.querySelector(sel);
        if (!img) {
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
        }
        if (!img) return { ok: false, reason: 'no_card' };
        const card = img.closest('[role="group"], flow-image-tile') || img.parentElement;
        if (!card) return { ok: false, reason: 'no_card' };
        const label = (card.getAttribute?.('aria-label') || img.getAttribute?.('alt') || card.innerText || '').replace(/\\s+/g, ' ').trim();
        if (/^HF\\d{2,}_[0-9a-f]{4,}/i.test(label) || (/\\.(png|jpe?g|webp)$/i.test(label) && label.length < 120)) {
          return { ok: false, reason: 'uploaded_ref' };
        }
        try { card.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
        await sleep(280);
        const r = card.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
        card.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false, clientX: cx, clientY: cy }));
        card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: cx, clientY: cy }));
        card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
        card.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
        await sleep(360);

        const clickDownloadMenu = async (scopeEl) => {
          const moreBtn = Array.from(scopeEl.querySelectorAll('button')).find(
            b => vis(b) && (/更多选项|More options|more_vert/i.test(txt(b)) || /更多选项|More options/i.test(b.getAttribute('aria-label') || ''))
          );
          if (!moreBtn) return { ok: false, reason: 'no_more_btn' };
          moreBtn.click();
          await sleep(360);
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
          await sleep(420);
          const subItem = Array.from(document.querySelectorAll('[role="menuitem"], .mat-mdc-menu-item')).find(
            m => vis(m) && txt(m).toUpperCase().includes(${JSON.stringify(resLabel)})
          );
          if (!subItem || subItem.disabled || subItem.getAttribute('aria-disabled') === 'true' || /升级|方案专属|Upgrade|Plan exclusive/i.test(txt(subItem))) {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
            return { ok: false, reason: subItem ? 'res_locked_for_tier' : 'no_res_item' };
          }
          subItem.click();
          return { ok: true };
        };

        const gRes = await clickDownloadMenu(card);
        if (gRes.ok || gRes.reason === 'res_locked_for_tier') return { ...gRes, openedDetail: false };

        // 窄屏兜底：点开已核实的生成图详情页再点下载菜单
        card.click();
        await sleep(1500);
        const headerTxt = txt(document.querySelector('header, [role="banner"], .header, .top-bar') || document.body).slice(0, 120);
        if (/HF\\d{2,}_[0-9a-f]{4,}\\.(?:png|jpe?g|webp)/i.test(headerTxt)) {
          return { ok: false, reason: 'uploaded_ref', openedDetail: true };
        }
        for (let i = 0; i < 8; i++) {
          const dRes = await clickDownloadMenu(document);
          if (dRes.ok || dRes.reason === 'res_locked_for_tier') return { ...dRes, openedDetail: true };
          await sleep(350);
        }
        return { ok: false, reason: 'menu_not_found', openedDetail: true };
      })()`,
      24_000,
    ).catch(() => ({ ok: false, reason: 'menu_not_found', openedDetail: false }));

    const openedDetail = Boolean(triggerRes?.openedDetail);
    if (!triggerRes?.ok) {
      if (openedDetail && projectUrl) {
        await bridge.navigateTab(tabId, projectUrl).catch(() => {});
        await sleep(1200);
      }
      const mapped =
        triggerRes?.reason === 'res_locked_for_tier'
          ? 'res_locked_for_tier'
          : triggerRes?.reason === 'uploaded_ref'
            ? 'uploaded_ref'
            : 'menu_not_found';
      return { file: null, reason: mapped };
    }

    let deadline = Date.now() + 75_000;
    let capturedFile: string | null = null;
    let sawUpscaling = false;
    let sawDoneAt = 0;
    let failReason: HighResDownloadResult['reason'] = 'timeout';

    while (Date.now() < deadline) {
      await sleep(700);
      if (eventCapturedFile && existsSync(eventCapturedFile) && !seenDlFiles.has(eventCapturedFile)) {
        seenDlFiles.add(eventCapturedFile);
        capturedFile = eventCapturedFile;
        break;
      }
      const hit = findDownloadedImageInDir(downloadDir, media.mediaId, startTs, seenDlFiles);
      if (hit) {
        seenDlFiles.add(hit);
        capturedFile = hit;
        break;
      }

      // 通道 2：零注入 SPrCad 网络回包直抓（报错秒停不死等 75s；拿到高清直链后若 2.8s 浏览器未落盘则带火狐容器 Cookie 直拉真 2K/4K 图！）
      if (sawSPrCadStart && !sawUpscaling) {
        sawUpscaling = true;
        deadline = Math.max(deadline, startTs + 90_000);
        onStatus?.(`✨ [火狐] Flow 正在高清重塑 ${resLabel}（SPrCad 已受理）…`);
      }
      if (sprDoneEvent) {
        const doneEv: Extract<SPrCadEvent, { kind: 'done' }> = sprDoneEvent;
        if (!doneEv.ok) {
          failReason = doneEv.reason || 'upscale_failed';
          break;
        }
        if ((doneEv.url || doneEv.base64) && Date.now() - doneEv.ts >= 2800) {
          const directTarget = join(downloadDir, `${media.mediaId.slice(0, 8)}_${resLabel}_ffspr.png`);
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
            onStatus?.(`⚡ [火狐] 已从 SPrCad 截获 ${resLabel} 直链，正在高速直拉保存…`);
            const savedDirect = await download1kDirectFirefox(bridge, cookieStoreId, doneEv.url, directTarget, tabId);
            if (savedDirect && existsSync(savedDirect) && statSync(savedDirect).size >= 120 * 1024) {
              seenDlFiles.add(savedDirect);
              capturedFile = savedDirect;
              break;
            }
            sprDoneEvent = { kind: 'done', ok: true, ts: doneEv.ts };
          }
        }
      }

      const toastState = await bridge.execInTab(
        tabId,
        `(() => {
          const nodes = Array.from(document.querySelectorAll('[role="status"], [role="alert"], .mat-mdc-snack-bar-container, simple-snack-bar, .cdk-overlay-pane'));
          const txt = nodes.filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map(el => el.innerText || el.textContent || '').join(' ');
          if (/已完成高清重塑|图片已下载|圖片已下載|Upscaling complete|Image downloaded/i.test(txt)) return 'done';
          if (/正在对图片进行高清重塑|正在對圖片進行高清重塑|系统随后会自动开始下载|Upscaling image|will download automatically/i.test(txt)) return 'upscaling';
          if (/高清重塑失败|重塑失败|下载失败|无法下载|Upscale failed|Failed to upscale|Download failed/i.test(txt)) return 'failed';
          return 'none';
        })()`,
        4_000,
      ).catch(() => 'none');

      if (toastState === 'upscaling') {
        if (!sawUpscaling) {
          sawUpscaling = true;
          deadline = Math.max(deadline, startTs + 90_000);
          onStatus?.(`✨ Flow 正在高清重塑 ${resLabel}，完成后自动下载…`);
        }
      } else if (toastState === 'done') {
        if (!sawDoneAt) {
          sawDoneAt = Date.now();
          onStatus?.(`⬇️ ${resLabel} 高清重塑完成，正在等待文件落盘…`);
        }
        deadline = Math.min(deadline, sawDoneAt + 14_000);
      } else if (toastState === 'failed') {
        failReason = 'upscale_failed';
        break;
      }

      if (!sawUpscaling && !sawDoneAt && !sawSPrCadStart && Date.now() - startTs >= 18_000 && !hasActivePartDownload(downloadDir, startTs)) {
        failReason = 'no_trigger_toast';
        break;
      }
    }

    if (openedDetail && projectUrl) {
      await bridge.navigateTab(tabId, projectUrl).catch(() => {});
      await sleep(1400);
    }

    if (capturedFile) {
      return { file: capturedFile, reason: 'ok', waitedSec: Math.round((Date.now() - startTs) / 1000) };
    }
    return { file: null, reason: failReason, waitedSec: Math.round((Date.now() - startTs) / 1000) };
  } finally {
    offSpr();
    offDl();
  }
}

export async function runFlowImageBatchOnFirefoxTab(
  bridge: FirefoxFlowBridge,
  tabId: number,
  cookieStoreId: string,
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

  // 挂上无痕后台防休眠保活（Web Lock + 本地 WebRTC）
  await bridge.execInTab(
    tabId,
    `(() => {
      if (window.__flowFfKeepAwake) return true;
      const st = { ctrl: null, rel: null, pc1: null, pc2: null, dc: null, timer: null };
      try {
        if (navigator.locks?.request) {
          st.ctrl = new AbortController();
          navigator.locks.request('__flow_ff_keep_awake__', { mode: 'exclusive', signal: st.ctrl.signal }, () => new Promise(r => { st.rel = r; })).catch(() => {});
        }
      } catch {}
      try {
        if (window.RTCPeerConnection) {
          st.pc1 = new RTCPeerConnection(); st.pc2 = new RTCPeerConnection();
          st.pc1.onicecandidate = e => { if (e.candidate) st.pc2.addIceCandidate(e.candidate).catch(() => {}); };
          st.pc2.onicecandidate = e => { if (e.candidate) st.pc1.addIceCandidate(e.candidate).catch(() => {}); };
          st.dc = st.pc1.createDataChannel('__flow_ff_dc__');
          st.dc.onopen = () => { st.timer = setInterval(() => { try { if (st.dc?.readyState === 'open') st.dc.send('ping'); } catch {} }, 25000); };
          st.pc1.createOffer().then(o => st.pc1.setLocalDescription(o).then(() => st.pc2.setRemoteDescription(o)))
            .then(() => st.pc2.createAnswer()).then(a => st.pc2.setLocalDescription(a).then(() => st.pc1.setRemoteDescription(a))).catch(() => {});
        }
      } catch {}
      window.__flowFfKeepAwake = { stop() { try { clearInterval(st.timer); } catch {} try { st.rel ? st.rel() : st.ctrl?.abort(); } catch {} try { st.dc?.close(); st.pc1?.close(); st.pc2?.close(); } catch {} delete window.__flowFfKeepAwake; } };
      return true;
    })()`,
    5_000,
  ).catch(() => {});

  const projectId = extractProjectIdFromUrl(cb.projectUrl);
  const mediaById = new Map<string, CapturedMedia>();
  const nonOutputMediaIds = new Set<string>();
  const nonOutputUrls = new Set<string>();
  const claimedOutputMediaIds = new Set<string>();
  const seenReqUuids = new Set<string>();
  const trackedByReqId = new Map<string, TrackedSubmit>();
  const trackedList: TrackedSubmit[] = [];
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
  const seenDlFiles = new Set<string>();
  try {
    for (const f of readdirSync(cb.slotDownloadDir)) seenDlFiles.add(join(cb.slotDownloadDir, f));
  } catch {}

  let highResLockedForAccount = false;
  const abnormalThreshold = Math.max(1, Math.floor(cb.abnormalSwitchThreshold ?? 20));
  let abnormalHits = Math.max(0, Math.floor(cb.initialAbnormalHits ?? 0));
  let awaitingReqBind: ((reqId: string, postData?: string) => void) | null = null;
  const recentRpcs: string[] = [];

  const attachMediaToSubmit = (sub: TrackedSubmit, m: CapturedMedia) => {
    const key = m.mediaId.toLowerCase();
    if (trackedList.some((other) => other !== sub && other.mediaIds.some((id) => id.toLowerCase() === key))) return;
    const prev = mediaById.get(key);
    mediaById.set(key, {
      mediaId: m.mediaId,
      projectId: m.projectId || prev?.projectId || projectId,
      prompt: m.prompt || prev?.prompt || sub.prompt,
      url1k: m.url1k || prev?.url1k,
      capturedAt: m.capturedAt,
    });
    if (!sub.mediaIds.some((id) => id.toLowerCase() === key)) sub.mediaIds.push(m.mediaId);
  };

  const offRpc = bridge.onRpcEvent(tabId, (ev: FirefoxFlowRpcEvent) => {
    if (ev.type === 'flow_rpc_start') {
      if (ev.rpcRaw) {
        recentRpcs.push(ev.rpcRaw);
        if (recentRpcs.length > 20) recentRpcs.shift();
      }
      if (ev.rpc === 'ogiZ0b' && awaitingReqBind) {
        const fn = awaitingReqBind;
        awaitingReqBind = null;
        fn(ev.requestId, ev.postData);
      } else if (ev.rpc === 'SPrCad') {
        emitSPrCad({ kind: 'start', ts: Date.now() });
      }
      return;
    }
    if (ev.type === 'flow_rpc_error') {
      if (ev.rpc === 'SPrCad') {
        emitSPrCad({ kind: 'done', ok: false, reason: 'upscale_failed', ts: Date.now() });
        return;
      }
      if (ev.rpc === 'ogiZ0b') {
        const sub = trackedByReqId.get(ev.requestId);
        if (sub && sub.status === 'generating') {
          sub.status = 'failed';
          sub.errorKind = 'other';
          sub.error = `火狐网络请求失败：${ev.error || 'unknown'}`;
          sub.resolveGen?.();
        }
      }
      return;
    }
    if (ev.type === 'flow_rpc_done') {
      const body = String(ev.body || '');
      if (ev.rpc === 'ogiZ0b') {
        const sub = trackedByReqId.get(ev.requestId);
        if (!sub) return;
        const errHit = extractErrorKind(body, ev.statusCode);
        if (errHit.kind || (ev.statusCode && ev.statusCode >= 400)) {
          sub.status = 'failed';
          sub.errorKind = errHit.kind || 'other';
          sub.error = errHit.detail || `Flow 生图接口返回 HTTP ${ev.statusCode}`;
          sub.resolveGen?.();
          return;
        }
        const medias = parseMediaFromBody(body, projectId, nonOutputMediaIds, nonOutputUrls);
        for (const m of medias) attachMediaToSubmit(sub, m);
        if (sub.mediaIds.length >= sub.expectedCount) {
          sub.status = 'completed';
          sub.resolveGen?.();
        } else {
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
      } else if (ev.rpc === 'as29s') {
        const medias = parseMediaFromBody(body, projectId, nonOutputMediaIds, nonOutputUrls);
        const decoded = unescapeBatchexecuteString(body);
        const decodedLower = decoded.toLowerCase();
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
      } else if (ev.rpc === 'SPrCad') {
        emitSPrCad(parseSPrCadResponse(body, ev.statusCode, nonOutputUrls, activeUpsampleUrl1k));
      }
    }
  });

  try {
    // 1) 配置生图参数
    cb.onProgress(`⚙️ [火狐容器] 正在切换 Flow 图片模式（${MODEL_LABEL_MAP[cfg.model]} · ${cfg.aspectRatio} · x${cfg.count} · ${cfg.downloadRes}）…`);
    const cfgRes = await configureFlowImageSettingsFirefox(bridge, tabId, cfg);
    if (!cfgRes?.ok) {
      throw new Error(cfgRes?.error || '火狐切换 Flow 生图设置失败');
    }
    cb.onLog(`🦊 ${cb.accountEmail} [火狐容器] 已就绪生图参数：${cfgRes.summary || MODEL_LABEL_MAP[cfg.model]} · ${cfg.aspectRatio} · x${cfg.count} · 下载 ${cfg.downloadRes}`, 'info');

    const snapshotDomMediaToExclude = async (referencesOnly = false) => {
      const snap = await bridge.execInTab(
        tabId,
        `(() => {
          const ids = []; const urls = [];
          for (const img of Array.from(document.querySelectorAll(${JSON.stringify(referencesOnly ? 'flow-image-ingredient-chip img' : 'img[data-media-id], flow-image-ingredient-chip img')}))) {
            const mid = img.getAttribute('data-media-id');
            if (mid) ids.push(mid.toLowerCase());
            const src = img.getAttribute('src') || '';
            if (src.includes('flow-content.google/image/') || src.includes('lh3.googleusercontent.com/asb/') || src.includes('flow.google.com/asb/')) urls.push(src);
          }
          return { ids, urls };
        })()`,
        5_000,
      ).catch(() => ({ ids: [], urls: [] }));
      for (const id of snap?.ids || []) nonOutputMediaIds.add(String(id).toLowerCase());
      for (const u of snap?.urls || []) nonOutputUrls.add(String(u));
    };

    const countCanvasCards = async (): Promise<{ abnormal: number; otherFail: number; failSample: string }> => {
      const r = await bridge.execInTab(
        tabId,
        `(() => {
          const all = Array.from(document.querySelectorAll('flow-image-tile, [role="group"], .mat-mdc-card, [class*="tile"], [class*="error"]'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          const abn = all.filter(el => { const t = (el.innerText || '').trim(); return t.length > 0 && t.length <= 420 && /我们发现了一些异常活动|異常活動|unusual\\s+activity/i.test(t); });
          const abnLeaf = abn.filter(el => !abn.some(o => o !== el && el.contains(o)));
          const oth = all.filter(el => {
            const t = (el.innerText || '').trim();
            if (!t || t.length > 420 || /我们发现了一些异常活动|異常活動|unusual\\s+activity/i.test(t)) return false;
            return /(?:^|\\s)(?:失败|失敗|生成失败|未能生成|无法生成|Failed|Generation failed|Unable to generate|Something went wrong)(?:\\s|$|[。.!！])/i.test(t);
          });
          const othLeaf = oth.filter(el => !oth.some(o => o !== el && el.contains(o)));
          return { abnormal: abnLeaf.length, otherFail: othLeaf.length, failSample: othLeaf[0] ? (othLeaf[0].innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120) : '' };
        })()`,
        4_000,
      ).catch(() => ({ abnormal: 0, otherFail: 0, failSample: '' }));
      return { abnormal: Number(r?.abnormal || 0), otherFail: Number(r?.otherFail || 0), failSample: String(r?.failSample || '') };
    };

    const inspectToastError = async () => {
      const txt: string = await bridge.execInTab(
        tabId,
        `(() => {
          return Array.from(document.querySelectorAll('[role="alert"], [role="status"], .mat-mdc-snack-bar-container, simple-snack-bar, .cdk-overlay-pane'))
            .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
            .map(el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim())
            .filter(Boolean).join(' | ');
        })()`,
        4_000,
      ).catch(() => '');
      const hit = extractErrorKind(txt);
      return { kind: hit.kind, text: hit.kind ? txt.slice(0, 220) : undefined };
    };

    await snapshotDomMediaToExclude();
    const initCards = await countCanvasCards();
    let baselineAbnormalCards = initCards.abnormal;
    let baselineOtherFailCards = initCards.otherFail;

    const recordAbnormalHit = (detail?: string) => {
      abnormalHits++;
      cb.onAbnormalHit?.(abnormalHits);
      if (abnormalHits >= abnormalThreshold) {
        if (!stopReason) {
          stopReason = 'abnormal';
          stopMessage = `累计触发 ${abnormalHits} 次异常提醒（已达 ${abnormalThreshold} 次上限）`;
          cb.onLog(`🚨 ${cb.accountEmail} [火狐] 已累计触发 ${abnormalHits}/${abnormalThreshold} 次异常提醒，等待在途图下载完成后换号`, 'warn');
        }
      } else {
        cb.onLog(`⚠️ ${cb.accountEmail} [火狐] 触发异常提醒（累计 ${abnormalHits}/${abnormalThreshold}${detail ? ` · ${detail.slice(0, 40)}` : ''}），继续生成下一条`, 'warn');
      }
    };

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
    const inFlight = new Set<Promise<void>>();
    let lastSubmitAt = 0;
    let consecutiveUploadFails = 0;
    const failedUploadRefKeys = new Set<string>();

    const runOneItem = async (item: FlowImageTaskItem) => {
      const row = item.row;
      if (stopReason || cb.isAborted() || !bridge.isConnected()) {
        settleOnce({ rowId: row.id, ok: false, savedPaths: [], notSubmitted: true, error: stopMessage || '任务已中断，退回队列' });
        return;
      }

      const sub: TrackedSubmit = {
        rowId: row.id,
        prompt: row.prompt,
        requestUuids: [],
        submittedAt: Date.now(),
        expectedCount: cfg.count || 1,
        mediaIds: [],
        status: 'submitting',
      };
      const genDonePromise = new Promise<void>((resolve) => { sub.resolveGen = resolve; });

      // 阶段 A：独占输入框提交任务
      const submitOutcome = await withUiLock(async (): Promise<{ ok: boolean; err?: string; kind?: FlowImageTaskResult['errorKind']; notSubmitted?: boolean }> => {
        if (stopReason || cb.isAborted() || !bridge.isConnected()) {
          return { ok: false, err: stopMessage || '已停止', notSubmitted: true };
        }
        const waitGap = lastSubmitAt > 0
          ? Math.max(0, submitDelayMs + Math.floor(Math.random() * 1400) - (Date.now() - lastSubmitAt))
          : 0;
        if (waitGap > 0) await sleep(waitGap);

        cb.onRowStarted(
          row.id,
          item.refUploadPaths.length > 0
            ? `🦊 挂载 ${item.refUploadPaths.length} 张参考图并提交生图（${cb.accountEmail}）…`
            : `🦊 提交纯文生图（${cb.accountEmail}）…`,
        );

        // 清空输入框与旧参考图 chip（优先 Angular stateStore.clear()，兜底 DOM 点 ×）
        await bridge.execInTab(
          tabId,
          `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            try {
              const hook = window.wrappedJSObject?.__flowCueHook;
              if (hook && typeof hook.clearRefsJson === 'function') {
                hook.clearRefsJson();
                await sleep(120);
              }
            } catch {}
            for (let i = 0; i < 12; i++) {
              const rm = document.querySelector('flow-image-ingredient-chip button');
              if (!rm) break;
              rm.click();
              await sleep(120);
            }
            const pm = document.querySelector('flow-prompt-box [contenteditable="true"], .ProseMirror');
            if (pm && (pm.textContent || '').trim()) {
              pm.focus();
              try { document.execCommand('selectAll'); document.execCommand('delete'); } catch {}
            }
            return true;
          })()`,
          10_000,
        ).catch(() => {});

        const att = await attachReferenceImagesFirefox(
          bridge,
          tabId,
          item.refUploadPaths,
          cb.knownUploadedNames,
          cb.onUploadedNames,
          (msg) => cb.onRowProgress(row.id, `${msg}（${cb.accountEmail}）`),
        );
        if (!att.ok) {
          if (att.errorKind === 'upload_policy') {
            return { ok: false, err: att.error || 'Flow 拒绝上传参考图', kind: 'upload_policy', notSubmitted: false };
          }
          consecutiveUploadFails++;
          const refKey = item.refUploadPaths.map((p) => basename(p).toLowerCase()).sort().join('|');
          const errText = att.error || '挂载参考图失败';
          const isStuckUpload = /转圈|未就绪|超时|禁止重复上传|未挂载|未出现在素材库/.test(errText);
          if (isStuckUpload || (refKey && failedUploadRefKeys.has(refKey)) || consecutiveUploadFails >= 2) {
            if (!stopReason) {
              stopReason = 'cdp_lost';
              stopMessage = `${errText}，已熔断停止本号防重复堆图，自动换号继续`;
              cb.onLog(`🛑 ${cb.accountEmail} [火狐] ${stopMessage}`, 'warn');
            }
          } else if (refKey) {
            failedUploadRefKeys.add(refKey);
          }
          return { ok: false, err: errText, kind: att.errorKind || 'other', notSubmitted: true };
        }
        if (item.refUploadPaths.length > 0) {
          consecutiveUploadFails = 0;
        }
        await snapshotDomMediaToExclude(true);

        recentRpcs.length = 0;
        let earlyFired = false;
        let cancelReqBind = () => {};
        const reqBindPromise = new Promise<string>((resolve) => {
          const bind = (id: string, postData?: string) => {
            clearTimeout(timer);
            earlyFired = true;
            sub.reqId = id;
            sub.status = 'generating';
            if (postData) {
              sub.requestUuids.push(...extractRequestUuidsFromPostData(postData, projectId, nonOutputMediaIds, seenReqUuids));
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

        // 关键：在填入提示词与点击「开始生成」前，在火狐窗口内短暂激活该标签页（不抢前台焦点），
        // 避免 document.visibilityState==='hidden' 导致 ProseMirror / Angular / reCAPTCHA 提交无响应！
        await bridge.pulseTab(tabId).catch(() => {});
        await sleep(200);

        // 填入提示词并提交生图（优先 Angular 主世界 Hook：setPrompt + promptBoxInstance.submit({ isTrusted: true })）
        const typed = await bridge.execInTab(
          tabId,
          `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const promptText = ${JSON.stringify(row.prompt)};
            const pm = document.querySelector('flow-rich-text-editor div.ProseMirror')
              || document.querySelector('div.ProseMirror[contenteditable="true"]')
              || document.querySelector('flow-prompt-box [contenteditable="true"], .ProseMirror, [role="textbox"][contenteditable="true"]');
            if (!pm) return { ok: false, error: '未找到 Flow 提示词输入框' };

            const rawWin = window.wrappedJSObject;
            const hook = rawWin?.__flowCueHook || null;
            let hookStatus = null;
            if (hook && typeof hook.statusJson === 'function') {
              try { hookStatus = JSON.parse(String(hook.statusJson() || '{}')); } catch {}
            }

            // 顺手关掉可能遮挡底部的 Google Cookie 提示条
            try {
              const cookieBar = document.querySelector('.glue-cookie-notification-bar, [class*="cookie-notification-bar"]');
              if (cookieBar) {
                const okBtn = Array.from(cookieBar.querySelectorAll('button, a')).find(b =>
                  /^(知道了|好的|我同意|同意|接受|全部接受|Got it|OK|I agree|Agree|Accept|Accept all|Dismiss|Close)$/i.test((b.innerText || b.textContent || '').trim()),
                );
                if (okBtn) okBtn.click();
                else cookieBar.style.display = 'none';
                await sleep(120);
              }
            } catch {}

            let filled = false;
            let fillMethod = 'none';

            // 策略 0（首选）：直接写入 Angular 提示词 signal（同步更新 ProseMirror 与表单状态）
            if (hook && typeof hook.setPromptJson === 'function') {
              try {
                const sr = JSON.parse(String(hook.setPromptJson(promptText) || '{}'));
                if (sr?.ok) {
                  await sleep(220);
                  filled = (pm.textContent || '').trim().length >= Math.min(10, promptText.trim().length);
                  if (filled) fillMethod = 'angular_signal';
                }
              } catch {}
            }

            // 策略 1（兜底）：execCommand('insertText')
            if (!filled) {
              pm.focus();
              await sleep(100);
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(pm);
                sel?.removeAllRanges();
                sel?.addRange(range);
                document.execCommand('insertText', false, promptText);
                await sleep(220);
                filled = (pm.textContent || '').trim().length >= Math.min(10, promptText.trim().length);
                if (filled) fillMethod = 'execCommand';
              } catch {}
            }
            if (!filled) return { ok: false, error: '火狐填入提示词未生效（' + fillMethod + '）' };

            const vis = (el) => {
              if (!el || !el.isConnected) return false;
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            };
            const isBtnReady = (b) => Boolean(
              b &&
              !b.disabled &&
              !b.hasAttribute('disabled') &&
              b.getAttribute('aria-disabled') !== 'true' &&
              !b.classList.contains('mat-mdc-button-disabled') &&
              !b.classList.contains('flow-icon-button-disabled'),
            );
            const hasArrowIcon = (b) =>
              Array.from(b.querySelectorAll('mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, i, span'))
                .some(ic => (ic.textContent || '').trim() === 'arrow_forward');

            const findSubmit = () => {
              const promptRoot = pm.closest('flow-prompt-box, .prompt-box-container, .prompt-box, form')
                || document.querySelector('flow-prompt-box, .prompt-box-container, .prompt-box')
                || document;
              const direct = [
                ...Array.from(promptRoot.querySelectorAll('button.generate-icon-button, flow-generate-icon-button button')),
                ...Array.from(document.querySelectorAll('button.generate-icon-button, flow-generate-icon-button button')),
              ];
              const visDirect = direct.find(b => vis(b) && hasArrowIcon(b)) || direct.find(vis);
              if (visDirect) return visDirect;
              const arrowBtns = Array.from(document.querySelectorAll('mat-icon, .google-symbols, .material-icons, .material-symbols-outlined, i'))
                .filter(ic => (ic.textContent || '').trim() === 'arrow_forward')
                .map(ic => ic.closest('button'))
                .filter(b => b && vis(b));
              if (arrowBtns.length) {
                arrowBtns.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
                return arrowBtns[0];
              }
              return Array.from(promptRoot.querySelectorAll('button')).filter(vis).find(b =>
                /^(开始生成|開始產生|開始生成|创建|生成|Start generating|Create|Generate|Send)$/i.test((b.getAttribute('aria-label') || '').trim()),
              ) || null;
            };

            const isSubmittedNow = () => {
              const spinner = Boolean(document.querySelector('flow-generate-icon-button mat-spinner, flow-generate-icon-button .mat-mdc-progress-spinner'));
              const curLen = (pm.textContent || '').trim().length;
              const curBtn = findSubmit();
              const disabled = !curBtn || !isBtnReady(curBtn);
              return spinner || curLen === 0 || disabled;
            };

            const pmLenBefore = (pm.textContent || '').trim().length;

            // 提交策略 0（核心）：调用 promptBoxInstance.submit({ isTrusted: true })，彻底绕开 Firefox 合成点击 isTrusted=false 校验
            if (hook && typeof hook.submitJson === 'function') {
              try {
                const subRes = JSON.parse(String(hook.submitJson() || '{}'));
                if (subRes?.ok) {
                  for (let w = 0; w < 14; w++) {
                    await sleep(220);
                    if (isSubmittedNow()) {
                      return { ok: true, method: 'hook_submit_trusted', fillMethod, pmLenBefore, pmLenAfter: (pm.textContent || '').trim().length, hookStatus };
                    }
                  }
                  // 即使输入框未立即清空，也等待外层 reqBindPromise 确认 ogiZ0b 发出
                  return { ok: true, method: 'hook_submit_sent', fillMethod, pmLenBefore, pmLenAfter: (pm.textContent || '').trim().length, hookStatus };
                }
              } catch {}
            }

            // 提交兜底：如果该标签页早于 Hook 注入打开，尝试常规点击
            let btn = null;
            for (let i = 0; i < 12; i++) {
              btn = findSubmit();
              if (isBtnReady(btn)) break;
              await sleep(200);
            }
            if (!isBtnReady(btn)) {
              return { ok: false, error: '未找到可用的生成提交按钮（hookReady=' + Boolean(hookStatus?.hasSubmit) + '）' };
            }
            try { (btn.wrappedJSObject || btn).click(); } catch { try { btn.click(); } catch {} }
            await sleep(600);
            return { ok: true, method: 'dom_fallback_click', fillMethod, pmLenBefore, pmLenAfter: (pm.textContent || '').trim().length, hookStatus };
          })()`,
          20_000,
        ).catch((e: any) => ({ ok: false, error: e?.message || '提交脚本失败' }));

        if (typed && typed.method !== 'hook_submit_trusted') {
          cb.onLog(
            `🔎 ${cb.accountEmail} [火狐提交状态] method=${typed.method || '-'} fill=${typed.fillMethod || '-'} hook=${JSON.stringify(typed.hookStatus || null)}`,
            'info',
          );
        }

        if (!typed?.ok && !earlyFired) {
          cancelReqBind();
          return { ok: false, err: typed?.error || '提交失败', kind: 'other', notSubmitted: false };
        }

        const capturedReqId = await reqBindPromise;
        lastSubmitAt = Date.now();
        if (!capturedReqId) {
          await sleep(600);
          const toast = await inspectToastError();
          if (toast.kind) {
            return { ok: false, err: toast.text || '提交被拦截', kind: toast.kind, notSubmitted: toast.kind === 'quota_exhausted' || toast.kind === 'abnormal' };
          }
          const dbg = typed?.method ? ` · ${typed.method}${typed.aria ? `(${typed.aria})` : ''}${typeof typed.pmLenAfter === 'number' ? ` len=${typed.pmLenAfter}` : ''}` : '';
          return { ok: false, err: `点击生成后未捕获到 ogiZ0b 生图请求（近期RPC: ${recentRpcs.slice(-5).join(',')}${dbg}）`, kind: 'other', notSubmitted: false };
        }
        cb.onRowProgress(row.id, `🦊 生成中（订单 ${capturedReqId.slice(-6)} · ${cb.accountEmail}）…`);
        return { ok: true };
      });

      if (!submitOutcome.ok) {
        if (submitOutcome.kind === 'quota_exhausted') {
          stopReason = 'quota_exhausted';
          stopMessage = submitOutcome.err || '生图额度已耗尽';
        } else if (submitOutcome.kind === 'abnormal') {
          recordAbnormalHit(submitOutcome.err);
        }
        settleOnce({
          rowId: row.id, ok: false, savedPaths: [],
          error: submitOutcome.err, errorKind: submitOutcome.kind, notSubmitted: submitOutcome.notSubmitted,
        });
        return;
      }

      // 阶段 B：等待生成完成
      const genDeadline = Date.now() + 120_000;
      while (sub.status === 'generating' && Date.now() < genDeadline && !cb.isAborted() && bridge.isConnected()) {
        await Promise.race([genDonePromise, sleep(4_000)]);
        if (sub.status !== 'generating') break;
        const cState = await countCanvasCards();
        if (cState.abnormal > baselineAbnormalCards) {
          baselineAbnormalCards = cState.abnormal;
          sub.status = 'failed';
          sub.errorKind = 'abnormal';
          sub.error = '画布提示异常活动（不计费）';
          break;
        }
        if (cState.otherFail > baselineOtherFailCards) {
          baselineOtherFailCards = cState.otherFail;
          const kh = extractErrorKind(cState.failSample);
          sub.status = 'failed';
          sub.errorKind = kh.kind || 'other';
          sub.error = cState.failSample || '画布显示生成失败';
          break;
        }
        const liveErr = await inspectToastError();
        if (liveErr.kind === 'quota_exhausted') {
          sub.status = 'failed';
          sub.errorKind = 'quota_exhausted';
          sub.error = liveErr.text || '今日生图额度已耗尽';
          break;
        }
      }
      if (sub.status === 'generating') {
        const toast = await inspectToastError();
        if (toast.kind) {
          sub.status = 'failed'; sub.errorKind = toast.kind; sub.error = toast.text || '生成失败';
        } else if (sub.mediaIds.length === 0) {
          sub.status = 'failed'; sub.errorKind = 'timeout'; sub.error = '等待生图结果超时（120秒）';
        } else {
          sub.status = 'completed';
        }
      }
      if (sub.status === 'failed') {
        if (sub.errorKind === 'quota_exhausted') { stopReason = 'quota_exhausted'; stopMessage = sub.error; }
        else if (sub.errorKind === 'abnormal') recordAbnormalHit(sub.error);
        settleOnce({
          rowId: row.id, ok: false, savedPaths: [],
          error: sub.error || '生图失败', errorKind: sub.errorKind || 'other',
          notSubmitted: sub.errorKind === 'quota_exhausted' || sub.errorKind === 'abnormal',
        });
        return;
      }

      // 阶段 C：严格按 sub.mediaIds 锁定 DOM 卡片
      const expectedNum = Math.max(1, sub.expectedCount || cfg.count || 1);
      const domDiscovered: CapturedMedia[] = [];
      for (let waitDom = 0; waitDom < 12; waitDom++) {
        const cards: Array<{ mediaId: string; src: string; label: string }> = await bridge.execInTab(
          tabId,
          `(() => {
            const out = [];
            for (const img of Array.from(document.querySelectorAll('img[data-media-id]'))) {
              const mediaId = (img.getAttribute('data-media-id') || '').trim();
              if (!mediaId) continue;
              const card = img.closest('[role="group"], flow-image-tile') || img.parentElement;
              const label = (card?.getAttribute?.('aria-label') || img.getAttribute?.('alt') || card?.innerText || '').replace(/\\s+/g, ' ').trim();
              out.push({ mediaId, src: img.getAttribute('src') || '', label });
            }
            return out;
          })()`,
          5_000,
        ).catch(() => []);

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

      const mergedMap = new Map<string, CapturedMedia>();
      for (const m of domDiscovered) mergedMap.set(m.mediaId.toLowerCase(), m);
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
        settleOnce({ rowId: row.id, ok: false, savedPaths: [], error: '生成完成但未在页面解析到新生成图片', errorKind: 'other' });
        return;
      }

      // 阶段 D：下载落盘（跨容器加 bridge.withDownloadLock 串行化 2K/4K 落盘捕获，防多容器文件错位）
      const allowFallback1k = Boolean(cfg.fallback1k ?? false);
      const wantHighRes = cfg.downloadRes === '2K' || cfg.downloadRes === '4K';
      const maxHighResRetries = allowFallback1k ? 2 : 3;
      const existingBefore = item.keepOld ? findGeneratedImagePaths(item.outputDir, row.groupName) : [];
      const baseIndexOffset = item.keepOld ? existingBefore.length : 0;
      const totalOutCount = baseIndexOffset + expectedNum;
      const savedPaths: string[] = [];
      let lastDlErr = '';
      let resLockedSwitch = false;

      const moveCapturedToDest = (srcFile: string, idx1: number): string => {
        const ext = extname(srcFile) || '.jpg';
        const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, ext);
        mkdirSync(dirname(dest), { recursive: true });
        if (!item.keepOld) {
          for (const oldExt of ['.jpg', '.jpeg', '.png', '.webp']) {
            const oldPath = dest.replace(/\.(jpe?g|png|webp|gif)$/i, oldExt);
            try { if (existsSync(oldPath)) unlinkSync(oldPath); } catch {}
          }
        } else {
          try { if (existsSync(dest)) unlinkSync(dest); } catch {}
        }
        try {
          renameSync(srcFile, dest);
        } catch {
          writeFileSync(dest, readFileSync(srcFile));
          try { unlinkSync(srcFile); } catch {}
        }
        return dest;
      };

      cb.onRowProgress(row.id, `⬇️ [火狐] 正在下载 ${medias.length} 张 ${cfg.downloadRes} 图片（${cb.accountEmail}）…`);
      for (let i = 0; i < medias.length; i++) {
        if (i > 0) await sleep(800);
        const m = medias[i];
        const idx1 = baseIndexOffset + i + 1;
        let savedPath: string | null = null;

        if (!wantHighRes || (highResLockedForAccount && allowFallback1k)) {
          if (m.url1k) {
            const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, '.jpg');
            savedPath = await download1kDirectFirefox(bridge, cookieStoreId, m.url1k, dest, tabId);
          }
          if (!savedPath) {
            const ui1k = await bridge.withDownloadLock(() =>
              withUiLock(() =>
                triggerAndCaptureHighResDownloadFirefox(
                  bridge, tabId, cookieStoreId, m, '1K', cb.projectUrl, cb.slotDownloadDir, seenDlFiles,
                  (stMsg) => cb.onRowProgress(row.id, `${stMsg}（${cb.accountEmail}）`),
                ),
              ),
            );
            if (ui1k.file && existsSync(ui1k.file)) savedPath = moveCapturedToDest(ui1k.file, idx1);
            else lastDlErr = `1K:${ui1k.reason}`;
          }
        } else if (highResLockedForAccount && !allowFallback1k) {
          resLockedSwitch = true;
          lastDlErr = `账号不支持 ${cfg.downloadRes}（未开启 1K 兜底）`;
          break;
        } else {
          let dlRes: HighResDownloadResult = { file: null, reason: 'timeout' };
          for (let tryIdx = 1; tryIdx <= maxHighResRetries; tryIdx++) {
            if (tryIdx > 1) {
              cb.onRowProgress(row.id, `🔁 [火狐] ${cfg.downloadRes} 重新下载（第 ${tryIdx}/${maxHighResRetries} 次 · ${cb.accountEmail}）…`);
              cb.onLog(`🔁 ${row.groupName} 第 ${i + 1} 张 ${cfg.downloadRes} 原地重新下载第 ${tryIdx}/${maxHighResRetries} 次…`, 'warn');
              await sleep(2500);
            }
            dlRes = await bridge.withDownloadLock(() =>
              withUiLock(async () => {
                await sleep(tryIdx === 1 ? 700 : 400);
                activeUpsampleUrl1k = m.url1k;
                try {
                  return await triggerAndCaptureHighResDownloadFirefox(
                    bridge, tabId, cookieStoreId, m, cfg.downloadRes, cb.projectUrl, cb.slotDownloadDir, seenDlFiles,
                    (stMsg) => cb.onRowProgress(row.id, `${stMsg}（${cb.accountEmail}）`),
                    subscribeSPrCad,
                  );
                } finally {
                  activeUpsampleUrl1k = undefined;
                }
              }),
            );
            if (dlRes.file && existsSync(dlRes.file)) {
              savedPath = moveCapturedToDest(dlRes.file, idx1);
              break;
            }
            if (dlRes.reason === 'res_locked_for_tier' || dlRes.reason === 'uploaded_ref') break;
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
                lastDlErr = stopMessage || `不支持 ${cfg.downloadRes}`;
                break;
              }
            }
            if (!resLockedSwitch && dlRes.reason !== 'uploaded_ref') {
              if (allowFallback1k) {
                if (m.url1k) {
                  const dest = imageOutputPathFor(item.outputDir, row.groupName, idx1, totalOutCount, '.jpg');
                  savedPath = await download1kDirectFirefox(bridge, cookieStoreId, m.url1k, dest, tabId);
                }
                if (!savedPath) {
                  const ui1k = await bridge.withDownloadLock(() =>
                    withUiLock(() =>
                      triggerAndCaptureHighResDownloadFirefox(bridge, tabId, cookieStoreId, m, '1K', cb.projectUrl, cb.slotDownloadDir, seenDlFiles),
                    ),
                  );
                  if (ui1k.file && existsSync(ui1k.file)) savedPath = moveCapturedToDest(ui1k.file, idx1);
                  else lastDlErr = `${cfg.downloadRes}:${dlRes.reason}, 1K:${ui1k.reason}`;
                }
                if (savedPath) {
                  cb.onLog(`⚠️ ${row.groupName} 第 ${i + 1} 张 ${cfg.downloadRes} 失败（${dlRes.reason}），已按选项降级保存 1K 原图`, 'warn');
                }
              } else {
                lastDlErr = `${cfg.downloadRes} 原地重试 ${maxHighResRetries} 次均失败（${dlRes.reason}，未开 1K 兜底）`;
                cb.onLog(`⚠️ ${row.groupName} 第 ${i + 1} 张：${lastDlErr}`, 'warn');
              }
            }
          }
        }
        if (savedPath) savedPaths.push(savedPath);
      }

      settleOnce(
        savedPaths.length === expectedNum
          ? { rowId: row.id, ok: true, savedPaths }
          : resLockedSwitch && savedPaths.length === 0
            ? { rowId: row.id, ok: false, savedPaths: [], notSubmitted: true, error: lastDlErr || `账号不支持 ${cfg.downloadRes}，自动换号重试`, errorKind: 'other' }
            : { rowId: row.id, ok: false, savedPaths, error: `应保存 ${expectedNum} 张，实际保存 ${savedPaths.length} 张${lastDlErr ? `（${lastDlErr}）` : ''}`, errorKind: 'other' },
      );
    };

    // 泵送并发队列
    while (queue.length > 0 && !stopReason && !cb.isAborted() && bridge.isConnected()) {
      while (inFlight.size < maxInFlight && queue.length > 0 && !stopReason && !cb.isAborted() && bridge.isConnected()) {
        const nextItem = queue.shift()!;
        const p = runOneItem(nextItem).finally(() => inFlight.delete(p));
        inFlight.add(p);
        await sleep(150);
      }
      if (inFlight.size > 0) await Promise.race([...inFlight]);
    }
    if (inFlight.size > 0) await Promise.allSettled([...inFlight]);

    for (const leftover of queue) {
      settleOnce({ rowId: leftover.row.id, ok: false, savedPaths: [], notSubmitted: true, error: stopMessage || '本号已停止，退回队列换号继续' });
    }
    if (cb.isAborted() && !stopReason) stopReason = 'aborted';
    if (!bridge.isConnected() && !stopReason) stopReason = 'cdp_lost';
    return { results, stopReason, stopMessage };
  } catch (e: any) {
    const errMsg = e?.message || String(e);
    for (const it of items) {
      settleOnce({ rowId: it.row.id, ok: false, savedPaths: [], notSubmitted: true, error: stopMessage || errMsg || '火狐生图中断，已退回队列重试' });
    }
    return { results, stopReason: stopReason || 'cdp_lost', stopMessage: stopMessage || errMsg };
  } finally {
    offRpc();
    await bridge.execInTab(tabId, `(() => { try { window.__flowFfKeepAwake?.stop?.(); } catch {} })()`, 2_000).catch(() => {});
  }
}
