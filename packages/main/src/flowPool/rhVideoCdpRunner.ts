import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { outputPathFor } from './assets';
import { completeGoogleOauthOnPort } from './cdpGoogleOauth';
import { validateMp4Buffer } from './dolaVideoCdpRunner';
import { CdpSession } from './imageCdpRunner';
import type { FlowRow, RhVideoAspectRatio, RhVideoModule } from './types';

/**
 * Chrome CDP 原生 RunningHub (https://www.runninghub.ai) 生视频执行器
 * 对标火狐多账户管理 v1.6.9.2 (`src/rh-web.js` + `src/rh-tasks.js` + `src/platforms/runninghub/create.js`)：
 * - 纯网页登录态（Rh-Accesstoken + 自动 /uc/token/refresh 续期），免 API Key
 * - 提交前自动读取 /uc/getUserInfo + /uc/point/summary（同时领取每日登录赠送积分）
 * - 支持三大工作流并自带 /api/webapp/detail 动态节点自适应：
 *   - multi：H3 多参考（App 2121527037570850817，1~9 张参考图 + 提示词 + 时长 + 分辨率 + 比例）
 *   - mv：H3 数字人（App 2121528882910674946，音频 + 1~6 张参考图 + 起点/时长 + 提示词 + 分辨率 + 比例）
 *   - inf：Inf 数字人（App 2121529985767948290，1 张人物图 + 音频 + 选填提示词，固定 9:16）
 * - 防重复扣费铁律：已持久化 rhRemoteTaskId 的任务绝不自动重放 /task/webapp/create，重试仅查询与补下载！
 */

export const RH_START_URL = 'https://www.runninghub.ai/zh-cn/invite';

export const RH_APPS: Record<RhVideoModule, string> = {
  multi: '2121527037570850817',
  mv: '2121528882910674946',
  inf: '2121529985767948290',
};

const RH_IMAGE_NODES = ['150', '164', '241', '242', '243', '244', '253', '254', '255'];
const RH_MV_IMAGE_NODES = ['36', '91', '92', '93', '94', '95'];

const RH_ASPECT_LABEL: Record<string, string> = {
  '1:1': '1:1 (Square)',
  '2:3': '2:3 (Portrait Photo)',
  '3:2': '3:2 (Photo)',
  '3:4': '3:4 (Portrait Standard)',
  '4:3': '4:3 (Standard)',
  '9:16': '9:16 (Portrait Widescreen)',
  '16:9': '16:9 (Widescreen)',
  '21:9': '21:9 (Ultrawide)',
};

export interface RhVideoTaskItem {
  row: FlowRow;
  refPaths: string[];
  audioPath?: string;
  outputDir: string;
  keepOld: boolean;
}

export interface RhVideoConfig {
  module: RhVideoModule;
  durationSec: number;
  resolutionMp: number;
  aspectRatio: RhVideoAspectRatio;
  plus: boolean;
}

export interface RhVideoRowResult {
  rowId: string;
  ok: boolean;
  savedPath?: string;
  error?: string;
  errorKind?: 'quota' | 'login_expired' | 'remote_busy' | 'policy' | 'plus_required' | 'upstream_failed' | 'download' | 'other';
  notSubmitted?: boolean;
  points?: number | null;
}

export interface RhVideoBatchResult {
  stopReason: 'completed' | 'quota_exhausted' | 'login_expired' | 'remote_busy' | 'plus_required' | 'cdp_lost' | 'aborted';
  stopMessage?: string;
  points?: number | null;
  results: RhVideoRowResult[];
}

export interface RhVideoRunnerCallbacks {
  accountEmail: string;
  accountId: number;
  debugPort?: number;
  isAborted: () => boolean;
  onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  onProgress: (msg: string) => void;
  onPointsUpdated?: (points: number | null) => void;
  onRemoteTaskCreated?: (rowId: string, taskId: string, webappId: string) => void;
  onRowStarted: (rowId: string, msg: string) => void;
  onRowProgress: (rowId: string, msg: string) => void;
  onRowSettled: (res: RhVideoRowResult) => void;
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function mimeForPath(fp: string): string {
  const e = extname(fp).toLowerCase();
  if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
  if (e === '.webp') return 'image/webp';
  if (e === '.png') return 'image/png';
  if (e === '.mp3') return 'audio/mpeg';
  if (e === '.wav') return 'audio/wav';
  if (e === '.m4a') return 'audio/mp4';
  if (e === '.aac') return 'audio/aac';
  if (e === '.ogg') return 'audio/ogg';
  if (e === '.flac') return 'audio/flac';
  return 'application/octet-stream';
}

function normalizeRemoteId(v: any): string {
  if (typeof v === 'string' && /^\d+$/.test(v)) return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  return '';
}

function buildStaticInputs(
  module: RhVideoModule,
  vals: { uploaded: string[]; audio: string; prompt: string; start: number; duration: number; res: number; aspect: string },
) {
  const field = (nodeId: string, nodeName: string, fieldName: string, fieldValue: any, description: string) => ({
    nodeId, nodeName, fieldName, fieldValue, description,
  });
  const aspectStr = RH_ASPECT_LABEL[vals.aspect] || RH_ASPECT_LABEL['9:16'];
  if (module === 'inf') {
    return [
      field('180', 'LoadImage', 'image', vals.uploaded[0] || '', '图片'),
      field('6', 'LoadAudio', 'audio', vals.audio || '', '音频'),
      field('114', 'WanVideoTextEncode', 'positive_prompt', vals.prompt || '', '生成词'),
    ];
  }
  if (module === 'mv') {
    return [
      ...RH_MV_IMAGE_NODES.map((id, i) => field(id, 'LoadImage', 'image', vals.uploaded[i] || '', `图片${i + 1}`)),
      field('34', 'LoadAudio', 'audio', vals.audio || '', '音频'),
      field('87', 'PrimitiveStringMultiline', 'value', vals.prompt || '', '生成词'),
      field('97', 'PrimitiveFloat', 'value', Number(vals.start) || 0, '音频起点'),
      field('96', 'PrimitiveFloat', 'value', Number(vals.duration), '音频时长'),
      field('61', 'ResolutionSelector', 'aspect_ratio', aspectStr, '比例'),
      field('61', 'ResolutionSelector', 'megapixels', Number(vals.res), '分辨率'),
    ];
  }
  return [
    field('247', 'JjkText', 'text', vals.prompt, '生成词'),
    ...RH_IMAGE_NODES.map((id, i) => field(id, 'LoadImage', 'image', vals.uploaded[i] || '', `图片${i + 1}`)),
    field('115', 'ResolutionSelector', 'megapixels', Number(vals.res), '分辨率'),
    field('132', 'PrimitiveFloat', 'value', Number(vals.duration), '时长'),
    field('115', 'ResolutionSelector', 'aspect_ratio', aspectStr, '比例'),
  ];
}

function adaptInputsToLiveNodes(
  staticInputs: any[],
  liveNodes: any[],
  vals: { uploaded: string[]; audio: string; prompt: string; start: number; duration: number; res: number; aspect: string },
) {
  if (!Array.isArray(liveNodes) || !liveNodes.length) return staticInputs;
  const aspectStr = RH_ASPECT_LABEL[vals.aspect] || RH_ASPECT_LABEL['9:16'];
  const imgNodes = liveNodes.filter((n) => n && (n.fieldType === 'IMAGE' || n.nodeName === 'LoadImage' || n.fieldName === 'image'));
  let imgCursor = 0;
  const mapped: any[] = [];
  for (const n of liveNodes) {
    if (!n || !n.nodeId || !n.fieldName) continue;
    const desc = String(n.description || n.descriptionCn || '').trim();
    let val: any = undefined;
    if (n.fieldType === 'IMAGE' || n.nodeName === 'LoadImage' || n.fieldName === 'image') {
      const mSlot = desc.match(/(?:图片|图|image|pic|slot|ref)[_\s#-]*(\d+)|^(\d+)$/i);
      const slot = mSlot ? Math.max(0, Number(mSlot[1] || mSlot[2]) - 1) : imgCursor;
      imgCursor++;
      val = vals.uploaded[slot] || '';
    } else if (n.fieldType === 'AUDIO' || n.nodeName === 'LoadAudio' || n.fieldName === 'audio') {
      val = vals.audio || '';
    } else if (n.fieldName === 'aspect_ratio' || /比例|aspect/i.test(desc)) {
      val = aspectStr;
    } else if (n.fieldName === 'megapixels' || /分辨率|megapixel/i.test(desc)) {
      val = Number(vals.res);
    } else if (n.fieldName === 'start_index' || /起点|起始|start/i.test(desc)) {
      val = Number(vals.start) || 0;
    } else if (n.fieldName === 'duration' || /时长|长度|duration/i.test(desc)) {
      val = Number(vals.duration);
    } else if (
      n.fieldType === 'STRING' ||
      n.fieldName === 'positive_prompt' ||
      n.nodeName === 'JjkText' ||
      n.nodeName === 'PrimitiveStringMultiline' ||
      /生成词|提示词|prompt/i.test(desc)
    ) {
      val = vals.prompt ?? '';
    }
    if (val === undefined) {
      const fb = staticInputs.find((s) => String(s.nodeId) === String(n.nodeId) && s.fieldName === n.fieldName);
      val = fb ? fb.fieldValue : n.fieldValue;
    }
    mapped.push({
      nodeId: String(n.nodeId),
      nodeName: n.nodeName || '',
      fieldName: n.fieldName,
      fieldValue: val,
      description: desc || n.fieldName,
    });
  }
  return mapped.length && (!vals.uploaded.some(Boolean) || imgNodes.length > 0) ? mapped : staticInputs;
}

async function rhPageCall(
  cdp: CdpSession,
  action: 'balance' | 'detail' | 'upload' | 'create' | 'list' | 'history' | 'cancel' | 'failedReason',
  body?: any,
  file?: { name: string; type: string; data: string },
  timeoutMs = 90_000,
): Promise<any> {
  const expr = `(async (arg) => {
    const CODE_MSG = {
      301: '工作流参数或节点已变更（PARAMS_INVALID）',
      307: '生成词包含敏感词，被平台拦截',
      308: '图片或生成词未通过平台内容审核',
      403: 'RunningHub 鉴权被拒或登录失效，请重新登录',
      412: 'RunningHub 登录已过期，请重新登录',
      423: '该账号无权使用 Plus 高显存算力模式',
      424: '该账号远端并发任务已达上限',
      433: '该账号积分或钱包余额不足',
      460: '工作流模型需要激活，请先在网页端运行一次激活',
      461: '工作流模型需要激活，请先在网页端运行一次激活',
      4430: '提交过于频繁，触发平台限流',
      4436: '缺少必填工作流参数',
      4437: '计费校验未通过',
      4438: '该账号积分或钱包余额不足'
    };
    if (location.origin !== 'https://www.runninghub.ai' && location.origin !== 'https://runninghub.ai') {
      return { error: '请先打开 RunningHub 网页', rejected: true };
    }
    const routes = {
      balance: '/uc/getUserInfo',
      detail: '/api/webapp/detail',
      upload: '/upload/image',
      create: '/task/webapp/create',
      list: '/task/list',
      history: '/api/output/v2/history',
      cancel: '/task/cancel',
      failedReason: '/task/failedReason'
    };
    const ck = (k) => { const m = (document.cookie || '').match(new RegExp('(?:^|;\\\\s*)' + k + '=([^;]+)')); return m ? decodeURIComponent(m[1]) : ''; };
    const readAuthKey = (k) => localStorage.getItem(k) || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(k) : '') || ck(k);
    let tok = ck('Rh-Accesstoken') || localStorage.getItem('Rh-Accesstoken') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('Rh-Accesstoken') : '') || '';
    if (tok && localStorage.getItem('Rh-Accesstoken') !== tok) { try { localStorage.setItem('Rh-Accesstoken', tok); } catch {} }
    for (const k of ['Rh-Comfy-Auth', 'Rh-Identify']) {
      const cv = ck(k) || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(k) : '');
      if (!localStorage.getItem(k) && cv) { try { localStorage.setItem(k, cv); } catch {} }
    }
    const teamId = localStorage.getItem('currentTeamId');
    const teamHdr = (teamId && teamId !== '0' && teamId !== 'null') ? { 'X-Team-Id': teamId } : {};
    if (!tok && arg.action !== 'detail') {
      return { error: 'RunningHub 未登录，请先在该账号浏览器里登录 RunningHub', code: 412, rejected: true };
    }
    const tryRefresh = async () => {
      const ref = ck('Rh-Refreshtoken') || localStorage.getItem('Rh-Refreshtoken');
      if (!ref) return '';
      try {
        const r = await fetch('/uc/token/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ref, client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' },
          body: '{}',
          credentials: 'include'
        });
        const j = await r.json().catch(() => null);
        const nt = j && Number(j.code) === 0 && (j.data?.access_token || j.data?.accessToken || (typeof j.data === 'string' ? j.data : ''));
        if (nt) { try { localStorage.setItem('Rh-Accesstoken', nt); } catch {} return nt; }
      } catch {}
      return '';
    };

    if (arg.action === 'balance') {
      try {
        let uid = '';
        try { const b64 = tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); uid = String(JSON.parse(atob(b64 + '='.repeat((4 - b64.length % 4) % 4))).sub || ''); } catch {}
        const post = async (p, b, curTok) => {
          const r = await fetch(p, {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + curTok, client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' }, teamHdr),
            body: JSON.stringify(b || {}),
            credentials: 'include'
          });
          return r.json();
        };
        const toNum = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
        let points = null, wallet = null, billing = '';
        for (let tries = 0; tries < 3; tries++) {
          if (tries) await new Promise(r => setTimeout(r, 1800));
          let [u, s] = await Promise.all([post('/uc/getUserInfo', uid ? { userId: uid } : {}, tok), post('/uc/point/summary', {}, tok)]);
          if ((Number(u?.code) === 412 || Number(s?.code) === 412) && tries === 0) {
            const nt = await tryRefresh();
            if (nt) { tok = nt; [u, s] = await Promise.all([post('/uc/getUserInfo', uid ? { userId: uid } : {}, tok), post('/uc/point/summary', {}, tok)]); }
          }
          if (Number(u?.code) === 412 || Number(s?.code) === 412) {
            return { error: 'RunningHub 登录已过期，请重新登录', code: 412, rejected: true };
          }
          billing = String(s?.data?.billingVersion || '');
          const coin = toNum(u?.data?.totalCoin), pts = toNum(s?.data?.balancePoint);
          points = billing === 'NEW' ? (pts ?? coin) : (coin ?? pts);
          wallet = toNum(u?.data?.walletInfo?.balance);
          const justGifted = Boolean(u?.data?.loginCoinTriggered);
          if (!((points != null && points <= 0 && !(wallet > 0)) || (justGifted && tries === 0))) break;
        }
        return { data: { points, wallet, billing } };
      } catch (e) {
        return { error: '读取积分失败：' + String(e && e.message || e).slice(0, 120), rejected: true };
      }
    }

    let fetchSent = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const headers = Object.assign({ client: 'WEB', 'X-RH-Lang': 'zh-CN', 'User-Language': 'zh_CN' }, teamHdr);
        if (tok) headers.Authorization = 'Bearer ' + tok;
        let path = routes[arg.action];
        let reqBody;
        if (arg.action === 'upload') {
          const bin = atob(arg.file.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const fd = new FormData();
          fd.append('image', new Blob([bytes], { type: arg.file.type || 'application/octet-stream' }), arg.file.name);
          reqBody = fd;
          const q = new URLSearchParams();
          for (const key of ['Rh-Comfy-Auth', 'Rh-Identify']) {
            const val = readAuthKey(key);
            if (val) { q.set(key, val); headers[key] = val; }
          }
          if (q.size) path += '?' + q.toString();
        } else {
          headers['Content-Type'] = 'application/json';
          const payload = Object.assign({}, arg.body || {});
          if (arg.action === 'create') {
            let clientId = sessionStorage.getItem('clientIdGlobal');
            if (!clientId) { clientId = crypto.randomUUID(); sessionStorage.setItem('clientIdGlobal', clientId); }
            payload.clientId = clientId;
            if (payload.usePersonalQueue === undefined) payload.usePersonalQueue = false;
          }
          reqBody = JSON.stringify(payload);
        }
        fetchSent = true;
        const res = await fetch(path, { method: 'POST', headers, body: reqBody, credentials: 'include', redirect: 'error' });
        const text = await res.text();
        let j;
        try {
          j = JSON.parse(text.replace(/("(?:taskId|id|fromId|prompt_id)"\\s*:\\s*)(\\d{16,})(?=\\s*[,}])/g, '$1"$2"'));
        } catch {
          return { error: 'RunningHub 返回非 JSON（HTTP ' + res.status + '）', rejected: res.status >= 400 && res.status < 500 };
        }
        if ((Number(j?.code) === 412 || res.status === 401) && attempt === 0) {
          const nt = await tryRefresh();
          if (nt) { tok = nt; fetchSent = false; continue; }
        }
        if (arg.action === 'upload' && res.ok) {
          const d = j && j.data && typeof j.data === 'object' ? j.data : j;
          if (d && (d.name || d.extracted_folder) && (j.code == null || Number(j.code) === 0 || Number(j.code) === 200)) {
            return { data: d };
          }
        }
        if (!res.ok || Number(j.code) !== 0) {
          const codeNum = j?.code != null ? Number(j.code) : undefined;
          const friendly = codeNum != null && CODE_MSG[codeNum] ? CODE_MSG[codeNum] : '';
          const rawMsg = String((j && (j.msg || j.message || j.error)) || '').slice(0, 120);
          const detail = [friendly, rawMsg && rawMsg !== friendly ? rawMsg : ''].filter(Boolean).join('：');
          return { error: 'RunningHub 拒绝（' + arg.action + '，code ' + (j.code ?? '未知') + (detail ? '，' + detail : '') + '）', code: codeNum, rejected: true };
        }
        return { data: j.data };
      }
      return { error: 'RunningHub 登录已过期（412）', code: 412, rejected: true };
    } catch (e) {
      return { error: 'RunningHub 请求异常：' + String(e && e.message || e).slice(0, 140), rejected: !fetchSent };
    }
  })(${JSON.stringify({ action, body, file })})`;

  const res = await cdp.evaluate(expr, timeoutMs);
  if (!res || res.error) {
    throw Object.assign(new Error(res?.error || 'RunningHub 页面无响应'), {
      code: res?.code,
      rejected: Boolean(res?.rejected),
    });
  }
  return res.data;
}

const webappDetailCache = new Map<string, { at: number; nodes: any[] }>();

async function downloadRhVideo(url: string, outPath: string, keepOld: boolean): Promise<string> {
  mkdirSync(dirname(outPath), { recursive: true });
  let targetPath = outPath;
  if (keepOld && existsSync(targetPath)) {
    const stem = targetPath.replace(/\.mp4$/i, '');
    let n = 1;
    while (existsSync(`${stem} (${n}).mp4`)) n++;
    targetPath = `${stem} (${n}).mp4`;
  }
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 4096) throw new Error(`视频文件过小（${buf.length}B）`);
      // 若为 MP4 执行 Box 校验
      if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
        const chk = validateMp4Buffer(buf);
        if (!chk.valid) throw new Error(chk.reason);
      }
      writeFileSync(targetPath, buf);
      return targetPath;
    } catch (e: any) {
      lastErr = e?.message || '下载失败';
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  throw new Error(`RunningHub 视频下载失败：${lastErr}`);
}

export async function runRhVideoBatchOnSlot(
  pageWsUrl: string,
  tasks: RhVideoTaskItem[],
  cfg: RhVideoConfig,
  cbs: RhVideoRunnerCallbacks,
): Promise<RhVideoBatchResult> {
  const results: RhVideoRowResult[] = [];
  const cdp = new CdpSession(pageWsUrl);
  try {
    await cdp.connect(12_000);
  } catch (e: any) {
    return { stopReason: 'cdp_lost', stopMessage: e?.message || 'RunningHub 页面 CDP 连接失败', results };
  }

  let currentPoints: number | null = null;
  const refreshBalance = async (): Promise<{ points: number | null; wallet: number | null }> => {
    const b = await rhPageCall(cdp, 'balance', {}, undefined, 25_000);
    const pts = typeof b?.points === 'number' ? b.points : null;
    const wallet = typeof b?.wallet === 'number' ? b.wallet : null;
    if (pts !== null) {
      currentPoints = pts;
      cbs.onPointsUpdated?.(pts);
    }
    return { points: pts, wallet };
  };

  try {
    // 1) 等待 RunningHub 页面就绪并查余额（未登录且有 Google 会话时自动一键 Google 登录，并顺带领取当日登录赠送积分）
    const tryRhAutoGoogleLogin = async (): Promise<boolean> => {
      if (!cbs.debugPort) return false;
      cbs.onProgress(`🔐 尝试通过 Chrome 已登录的 Google 账号一键登录 RunningHub…`);
      cbs.onLog(`🔐 ${cbs.accountEmail} RunningHub 未登录/令牌过期，尝试自动点击「Google 登录」…`, 'info');
      // 清除过期的 localStorage token 并刷新 invite 页让登录框自动弹出
      await cdp.evaluate(`(() => { try { localStorage.removeItem('Rh-Accesstoken'); } catch {} })()`, 3000).catch(() => {});
      await cdp.send('Page.navigate', { url: RH_START_URL }, 12_000).catch(() => {});
      await sleep(2200);
      for (let step = 0; step < 8; step++) {
        if (cbs.isAborted()) return false;
        const clickRes: any = await cdp.evaluate(
          `(() => {
            const vis = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return r.width > 10 && r.height > 10 && s.visibility !== 'hidden' && s.display !== 'none';
            };
            const byText = (re, sel = 'button, a, [role="button"]') =>
              [...document.querySelectorAll(sel)].filter(e => {
                if (!vis(e)) return false;
                const t = (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
                return t.length > 0 && t.length < 36 && re.test(t);
              });
            const gBtn =
              document.querySelector('button.ai-google') ||
              byText(/(?:使用|通过|用|Continue\\s+with|Sign\\s+in\\s+with)?\\s*G?\\s*Google\\s*(?:登录|登入|login|sign\\s*in)?/i).find(e => /google/i.test(e.innerText || e.textContent || ''));
            if (gBtn && vis(gBtn)) {
              const agree = [...document.querySelectorAll('input[type=checkbox], [role=checkbox], .ant-checkbox')]
                .find(e => vis(e) && /同意|agree/i.test((e.closest('label, div, p') || e).parentElement?.textContent || ''));
              if (agree) {
                const checked = agree.checked || agree.getAttribute('aria-checked') === 'true' || /checked/.test(agree.className || '');
                if (!checked) agree.click();
              }
              const r = gBtn.getBoundingClientRect();
              return { action: 'google', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            }
            const openBtn = byText(/^(登录领积分|登录\\/注册|登录|登入|Log\\s*in|Sign\\s*in)$/i).pop();
            if (openBtn) {
              const r = openBtn.getBoundingClientRect();
              return { action: 'open', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            }
            return { action: 'waiting' };
          })()`,
          5000,
        ).catch(() => ({ action: 'waiting' }));
        if (clickRes?.action === 'open' && clickRes.x > 0) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickRes.x, y: clickRes.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickRes.x, y: clickRes.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
          await sleep(1500);
          continue;
        }
        if (clickRes?.action === 'google' && clickRes.x > 0) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickRes.x, y: clickRes.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickRes.x, y: clickRes.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
          const authRes = await completeGoogleOauthOnPort(cbs.debugPort, cbs.accountEmail, {
            timeoutMs: 30_000,
            isAborted: cbs.isAborted,
            isDone: async () => {
              const b = await refreshBalance().catch(() => null);
              return Boolean(b);
            },
            onLog: (m) => cbs.onLog(`${cbs.accountEmail} ${m}`, 'info'),
          });
          if (authRes !== 'need_manual') {
            for (let w = 0; w < 14; w++) {
              await sleep(1500);
              try {
                const b2 = await refreshBalance();
                if (b2) {
                  cbs.onLog(`✅ ${cbs.accountEmail} RunningHub 自动 Google 登录成功（积分：${b2.points ?? '未知'}）！`, 'success');
                  return true;
                }
              } catch {}
            }
          }
          return false;
        }
        await sleep(1200);
      }
      return false;
    };

    cbs.onProgress(`🔍 读取 RunningHub 积分与签到（${cbs.accountEmail}）…`);
    let bal: { points: number | null; wallet: number | null } | null = null;
    let triedAutoLogin = false;
    const readyDeadline = Date.now() + 25_000;
    while (Date.now() < readyDeadline) {
      if (cbs.isAborted()) return { stopReason: 'aborted', results };
      try {
        bal = await refreshBalance();
        break;
      } catch (e: any) {
        if (Number(e?.code) === 412 || Number(e?.code) === 403) {
          if (!triedAutoLogin) {
            triedAutoLogin = true;
            const ok = await tryRhAutoGoogleLogin();
            if (ok) {
              bal = await refreshBalance().catch(() => ({ points: currentPoints, wallet: null }));
              break;
            }
          }
          return { stopReason: 'login_expired', stopMessage: e.message, results };
        }
        await sleep(1000);
      }
    }
    if (!bal) {
      return { stopReason: 'cdp_lost', stopMessage: '等待 RunningHub 网页就绪超时', results };
    }
    cbs.onLog(`⚡ ${cbs.accountEmail} RunningHub 当前积分：${bal.points ?? '未知'}${bal.wallet ? `（钱包 ${bal.wallet}）` : ''}`, 'info');
    if (bal.points !== null && bal.points <= 0 && !(bal.wallet && bal.wallet > 0)) {
      return {
        stopReason: 'quota_exhausted',
        stopMessage: 'RunningHub 账号积分与钱包余额为 0，自动换号',
        points: 0,
        results,
      };
    }

    const webappId = RH_APPS[cfg.module] || RH_APPS.multi;

    // 2) 逐条执行任务（严格遵循：有 rhRemoteTaskId 时绝不重放 create！）
    for (let ti = 0; ti < tasks.length; ti++) {
      if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
      const item = tasks[ti];
      const { row } = item;

      cbs.onRowStarted(row.id, `⚡ RunningHub (${cfg.module === 'mv' ? 'H3数字人' : cfg.module === 'inf' ? 'Inf数字人' : 'H3多参考'}) 准备执行…`);
      cbs.onProgress(`⚡ RunningHub 生成 ${ti + 1}/${tasks.length}：${row.groupName}`);

      let remoteTaskId = row.rhRemoteAccountId === cbs.accountId && row.rhRemoteTaskId ? row.rhRemoteTaskId : '';
      let activeAppId = row.rhRemoteAppId || webappId;

      if (!remoteTaskId) {
        // 校验必要输入
        const maxImgs = cfg.module === 'inf' ? 1 : cfg.module === 'mv' ? 6 : 9;
        const validRefs = item.refPaths.filter((p) => p && existsSync(p)).slice(0, maxImgs);
        if (!validRefs.length) {
          const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: 'RunningHub 至少需要 1 张参考图', errorKind: 'other', notSubmitted: true };
          results.push(rr);
          cbs.onRowSettled(rr);
          continue;
        }
        if ((cfg.module === 'mv' || cfg.module === 'inf') && (!item.audioPath || !existsSync(item.audioPath))) {
          const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: '数字人模式缺少音频文件，请先为任务选择音频', errorKind: 'other', notSubmitted: true };
          results.push(rr);
          cbs.onRowSettled(rr);
          continue;
        }

        // 上传图片
        const uploadedImgs: string[] = [];
        let uploadFailed = false;
        for (let i = 0; i < validRefs.length; i++) {
          if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
          cbs.onRowProgress(row.id, `📤 上传参考图 ${i + 1}/${validRefs.length}…`);
          try {
            const buf = readFileSync(validRefs[i]);
            const up = await rhPageCall(cdp, 'upload', undefined, {
              name: basename(validRefs[i]),
              type: mimeForPath(validRefs[i]),
              data: buf.toString('base64'),
            }, 120_000);
            if (!up?.name) throw new Error('图片上传未返回文件名');
            uploadedImgs.push(up.subfolder ? `${up.subfolder}/${up.name}` : up.name);
          } catch (e: any) {
            if (Number(e?.code) === 412 || Number(e?.code) === 403) {
              return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
            }
            const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: e?.message || '参考图上传失败', errorKind: 'other', notSubmitted: true };
            results.push(rr);
            cbs.onRowSettled(rr);
            uploadFailed = true;
            break;
          }
        }
        if (uploadFailed) continue;

        // 上传音频（mv / inf）
        let uploadedAudio = '';
        if ((cfg.module === 'mv' || cfg.module === 'inf') && item.audioPath) {
          cbs.onRowProgress(row.id, `📤 上传音频 ${basename(item.audioPath)}…`);
          try {
            const buf = readFileSync(item.audioPath);
            const up = await rhPageCall(cdp, 'upload', undefined, {
              name: basename(item.audioPath),
              type: mimeForPath(item.audioPath),
              data: buf.toString('base64'),
            }, 180_000);
            if (!up?.name) throw new Error('音频上传未返回文件名');
            uploadedAudio = up.subfolder ? `${up.subfolder}/${up.name}` : up.name;
          } catch (e: any) {
            const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: e?.message || '音频上传失败', errorKind: 'other', notSubmitted: true };
            results.push(rr);
            cbs.onRowSettled(rr);
            continue;
          }
        }

        // 构造输入并做动态节点自适应
        const startSec = Number(row.audioStartSec || 0);
        const durSec =
          cfg.module === 'mv' && row.audioEndSec && row.audioEndSec > startSec
            ? Math.max(1, Math.round(row.audioEndSec - startSec))
            : Math.max(1, Math.min(30, Math.round(cfg.durationSec || 10)));
        const rawVals = {
          uploaded: uploadedImgs,
          audio: uploadedAudio,
          prompt: row.prompt || '',
          start: startSec,
          duration: durSec,
          res: cfg.resolutionMp || 1.5,
          aspect: cfg.aspectRatio || '9:16',
        };
        const staticInputs = buildStaticInputs(cfg.module, rawVals);
        let finalInputs = staticInputs;
        const cached = webappDetailCache.get(activeAppId);
        if (cached && Date.now() - cached.at < 15 * 60_000) {
          finalInputs = adaptInputsToLiveNodes(staticInputs, cached.nodes, rawVals);
        }

        const buildPayload = (inputs: any[]) => ({
          webappId: activeAppId,
          inputs,
          ...(cfg.plus ? { instanceType: 'plus' } : {}),
        });

        cbs.onRowProgress(row.id, '🚀 提交 RunningHub 云端任务…');
        let createData: any = null;
        try {
          createData = await rhPageCall(cdp, 'create', buildPayload(finalInputs), undefined, 95_000);
        } catch (e: any) {
          const code = Number(e?.code);
          // 节点变更时自动拉取 /api/webapp/detail 对齐并重试一次
          if (e?.rejected && (code === 301 || code === 4436)) {
            const det = await rhPageCall(cdp, 'detail', { webappId: activeAppId }, undefined, 20_000).catch(() => null);
            if (Array.isArray(det?.inputNodes) && det.inputNodes.length) {
              webappDetailCache.set(activeAppId, { at: Date.now(), nodes: det.inputNodes });
              const adapted = adaptInputsToLiveNodes(staticInputs, det.inputNodes, rawVals);
              try {
                createData = await rhPageCall(cdp, 'create', buildPayload(adapted), undefined, 95_000);
              } catch (e2: any) {
                e = e2;
              }
            }
          }
          if (!createData) {
            const errCode = Number(e?.code);
            if (errCode === 412 || errCode === 403) {
              return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
            }
            if (errCode === 433 || errCode === 4438) {
              currentPoints = 0;
              cbs.onPointsUpdated?.(0);
              const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: e.message, errorKind: 'quota', notSubmitted: true };
              results.push(rr);
              cbs.onRowSettled(rr);
              return { stopReason: 'quota_exhausted', stopMessage: e.message, points: 0, results };
            }
            if (errCode === 424) {
              const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: e.message, errorKind: 'remote_busy', notSubmitted: true };
              results.push(rr);
              cbs.onRowSettled(rr);
              return { stopReason: 'remote_busy', stopMessage: e.message, points: currentPoints, results };
            }
            if (errCode === 423) {
              const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: e.message, errorKind: 'plus_required', notSubmitted: true };
              results.push(rr);
              cbs.onRowSettled(rr);
              return { stopReason: 'plus_required', stopMessage: e.message, points: currentPoints, results };
            }
            const rr: RhVideoRowResult = {
              rowId: row.id,
              ok: false,
              error: e?.message || 'RunningHub 提交失败',
              errorKind: errCode === 307 || errCode === 308 ? 'policy' : 'upstream_failed',
              notSubmitted: Boolean(e?.rejected) && errCode !== 307 && errCode !== 308,
            };
            results.push(rr);
            cbs.onRowSettled(rr);
            continue;
          }
        }

        remoteTaskId = normalizeRemoteId(createData?.taskId);
        if (!remoteTaskId) {
          const rr: RhVideoRowResult = {
            rowId: row.id,
            ok: false,
            error: 'RunningHub 提交已返回但缺少 taskId，为防重复扣积分已停止自动重提',
            errorKind: 'upstream_failed',
          };
          results.push(rr);
          cbs.onRowSettled(rr);
          continue;
        }
        cbs.onRemoteTaskCreated?.(row.id, remoteTaskId, activeAppId);
        cbs.onLog(`⚡ ${cbs.accountEmail}「${row.groupName}」已提交 RunningHub，远端 taskId=${remoteTaskId}`, 'info');
      } else {
        cbs.onLog(`🔄 ${cbs.accountEmail}「${row.groupName}」复用已有远端 taskId=${remoteTaskId} 继续查询，严防重复扣分`, 'info');
      }

      // 3) 轮询远端任务状态（/task/list → /api/output/v2/history）
      const pollStart = Date.now();
      const maxRunMs = 15 * 60_000;
      let missingPolls = 0;
      let settled = false;

      while (Date.now() - pollStart < maxRunMs) {
        if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
        await sleep(10_000);
        const sec = Math.floor((Date.now() - pollStart) / 1000);
        const toRows = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.records) ? d.records : []);
        const common = { webappId: activeAppId, size: 50, current: 1, taskType: ['WORKFLOW', 'WEBAPP'] };
        let hit: any = null;
        try {
          const runningList = toRows(await rhPageCall(cdp, 'list', { ...common, taskStatus: ['RUNNING', 'QUEUED'] }, undefined, 25_000));
          hit = runningList.find((x) => normalizeRemoteId(x?.taskId) === remoteTaskId);
          if (!hit) {
            const histList = toRows(await rhPageCall(cdp, 'history', { ...common, fromId: '' }, undefined, 25_000));
            hit = histList.find((x) => normalizeRemoteId(x?.taskId) === remoteTaskId);
            if (!hit) {
              const fbList = toRows(await rhPageCall(cdp, 'history', { size: 50, current: 1, taskType: ['WORKFLOW', 'WEBAPP'] }, undefined, 25_000));
              hit = fbList.find((x) => normalizeRemoteId(x?.taskId) === remoteTaskId);
            }
          }
        } catch (e: any) {
          if (Number(e?.code) === 412 || Number(e?.code) === 403) {
            return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
          }
          continue;
        }

        if (!hit) {
          missingPolls++;
          if (missingPolls >= 8 && sec >= 120) {
            const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: `RunningHub 远端未查到任务 ${remoteTaskId}`, errorKind: 'upstream_failed' };
            results.push(rr);
            cbs.onRowSettled(rr);
            settled = true;
            break;
          }
          cbs.onRowProgress(row.id, `⚡ RunningHub 等待远端同步（${sec}s）…`);
          continue;
        }
        missingPolls = 0;

        const status = String(hit.taskStatus || hit.status || '').toUpperCase();
        if (['FAILED', 'ERROR', 'CANCELLED', 'CANCELED'].includes(status)) {
          let reason = hit.errorMsg || hit.failedReason?.exception_message || hit.taskResultDesc || hit.errorMessage || '';
          if (!reason) {
            try {
              const fr = await rhPageCall(cdp, 'failedReason', { taskId: remoteTaskId }, undefined, 15_000);
              reason = fr?.exception_message || fr?.failedReason || fr?.msg || (typeof fr === 'string' ? fr : '');
            } catch {}
          }
          const rr: RhVideoRowResult = {
            rowId: row.id,
            ok: false,
            error: `RunningHub 任务 ${status}${reason ? `：${String(reason).slice(0, 140)}` : ''}`,
            errorKind: 'upstream_failed',
          };
          results.push(rr);
          cbs.onRowSettled(rr);
          settled = true;
          break;
        }

        if (status !== 'SUCCESS') {
          cbs.onRowProgress(row.id, `⚡ RunningHub 远端${status === 'RUNNING' ? '生成中' : status === 'QUEUED' ? '排队中' : status}（${sec}s）…`);
          continue;
        }

        const fileUrl = String(hit.fileUrl || hit.file_url || (Array.isArray(hit.fileList) && hit.fileList[0]?.fileUrl) || '');
        if (!/^https?:\/\//i.test(fileUrl)) {
          cbs.onRowProgress(row.id, `⚡ RunningHub 生成完成，等待下载地址（${sec}s）…`);
          continue;
        }

        cbs.onRowProgress(row.id, `⬇️ 下载 RunningHub 成片（${sec}s）…`);
        try {
          const outPath = outputPathFor(item.outputDir, row.groupName);
          const savedPath = await downloadRhVideo(fileUrl, outPath, item.keepOld);
          await refreshBalance().catch(() => {});
          const rr: RhVideoRowResult = { rowId: row.id, ok: true, savedPath, points: currentPoints };
          results.push(rr);
          cbs.onRowSettled(rr);
          settled = true;
        } catch (dlErr: any) {
          const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: dlErr?.message || '成片下载失败', errorKind: 'download' };
          results.push(rr);
          cbs.onRowSettled(rr);
          settled = true;
        }
        break;
      }

      if (!settled) {
        const rr: RhVideoRowResult = { rowId: row.id, ok: false, error: 'RunningHub 生成超时（15 分钟）', errorKind: 'upstream_failed' };
        results.push(rr);
        cbs.onRowSettled(rr);
      }
    }

    return { stopReason: 'completed', points: currentPoints, results };
  } finally {
    cdp.close();
  }
}
