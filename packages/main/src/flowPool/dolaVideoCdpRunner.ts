import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname } from 'node:path';
import { outputPathFor } from './assets';
import { completeGoogleOauthOnPort } from './cdpGoogleOauth';
import { CdpSession } from './imageCdpRunner';
import type { DolaVideoAspectRatio, DolaVideoModel, FlowRow } from './types';

/**
 * Chrome CDP 原生 Dola (https://www.dola.com/chat/) 生视频执行器
 * 对标火狐多账户管理 v1.6.9.2 (`src/platforms/dola/meta.js` + `src/dola-web.js` + `src/dola-tasks.js`)：
 * - 模型：Seedance 2.0 Fast (4~10s, <=5s耗2分, 6~10s耗4分, 门槛>=2分) / Seedance 2.5 (4~30s)
 * - 画面比例：9:16 / 16:9 / 1:1 / 4:3 / 3:4 / 21:9 / auto
 * - 参考图：0~10 张（page 内 prepare_upload + Node 侧 AWS4 ApplyImageUpload/TOS CRC32/CommitImageUpload，零 CORS 问题）
 * - 同源 /chat/completion + /im/chain/single 轮询 + 智能自动回复澄清（Auto-Responder）+ /samantha/video/get_play_info 兜底
 * - 纯 MP4 Box (ftyp/moov/mdat) 完整性校验 + UTC 00:00 每日 4 积分自动重置
 * - 遇到图形/滑块验证码绝不绕过，暂停提示或自动换号
 */

export const DOLA_CHAT_URL = 'https://www.dola.com/chat/';
export const DOLA_DAILY_CREDITS = 4;
const DOLA_MAX_REF_IMAGES = 10;

export function getDolaUtcDayKey(ts = Date.now()): string {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getDolaModelSpec(model: DolaVideoModel) {
  if (model === 'Seedance 2.5') {
    return {
      label: 'Seedance 2.5' as const,
      abilityModel: 'seedance_v2.5',
      minDuration: 4,
      maxDuration: 30,
      costForDuration(sec: number) {
        const s = Number(sec || 5);
        if (s <= 5) return 2;
        if (s <= 10) return 4;
        if (s === 30) return 2;
        if (s <= 15) return 12;
        return 4;
      },
      thresholdForDuration(sec: number) {
        const s = Number(sec || 5);
        if (s <= 10 || s === 30) return 2;
        return 4;
      },
    };
  }
  return {
    label: 'Seedance 2.0 Fast' as const,
    abilityModel: 'seedance_v2.0',
    minDuration: 4,
    maxDuration: 10,
    costForDuration(sec: number) {
      return Number(sec || 5) <= 5 ? 2 : 4;
    },
    thresholdForDuration() {
      return 2;
    },
  };
}

export interface DolaVideoTaskItem {
  row: FlowRow;
  refPaths: string[];
  outputDir: string;
  keepOld: boolean;
}

export interface DolaVideoConfig {
  model: DolaVideoModel;
  durationSec: number;
  aspectRatio: DolaVideoAspectRatio;
  submitDelaySec: number;
}

export interface DolaVideoRowResult {
  rowId: string;
  ok: boolean;
  savedPath?: string;
  error?: string;
  errorKind?: 'quota' | 'portrait_refusal' | 'content_refusal' | 'rate_limited' | 'captcha' | 'login_expired' | 'upstream_failed' | 'download' | 'other';
  notSubmitted?: boolean;
  remainingPoints?: number | null;
}

export interface DolaVideoBatchResult {
  stopReason: 'completed' | 'quota_exhausted' | 'captcha_required' | 'login_expired' | 'region_restricted' | 'rate_limited' | 'cdp_lost' | 'aborted';
  stopMessage?: string;
  points?: number | null;
  results: DolaVideoRowResult[];
}

export interface DolaVideoRunnerCallbacks {
  accountEmail: string;
  accountId: number;
  debugPort?: number;
  isAborted: () => boolean;
  onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  onProgress: (msg: string) => void;
  onPointsUpdated?: (points: number | null) => void;
  onConversationCreated?: (rowId: string, convId: string) => void;
  onRowStarted: (rowId: string, msg: string) => void;
  onRowProgress: (rowId: string, msg: string) => void;
  onRowSettled: (res: DolaVideoRowResult) => void;
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

// ---- MP4 Box / Atom 完整性校验 ----
export function validateMp4Buffer(buf: Buffer): { valid: boolean; reason: string; sizeBytes: number } {
  const len = buf?.byteLength || 0;
  if (len < 1024) return { valid: false, reason: '视频文件过小（不足 1KB）', sizeBytes: len };
  let hasFtyp = false;
  let hasMoov = false;
  let hasMdat = false;
  const walk = (start: number, end: number) => {
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        const hi = buf.readUInt32BE(pos + 8);
        const lo = buf.readUInt32BE(pos + 12);
        size = hi * 4294967296 + lo;
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) break;
      if (type === 'ftyp') hasFtyp = true;
      else if (type === 'moov') hasMoov = true;
      else if (type === 'mdat') hasMdat = true;
      pos += size;
    }
  };
  try { walk(0, len); } catch {}
  const valid = hasFtyp && hasMoov && hasMdat;
  const reason = valid
    ? ''
    : !hasFtyp
      ? '缺少 MP4 ftyp 头'
      : !hasMoov
        ? '缺少 MP4 moov 元数据（可能未下载完整）'
        : '缺少 MP4 mdat 媒体数据';
  return { valid, reason, sizeBytes: len };
}

// ---- Node 侧 CRC32 & AWS4-HMAC-SHA256 签名（用于 TOS/ImageX 零 CORS 上传） ----
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32HexNode(buf: Buffer): string {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function sha256HexNode(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256Node(key: string | Buffer, msg: string): Buffer {
  return createHmac('sha256', key).update(msg).digest();
}

function signAwsV4Node(opts: {
  method: 'GET' | 'POST';
  queryStr: string;
  bodyStr: string;
  accessKey: string;
  secretKey: string;
  sessionToken: string;
  region?: string;
  service?: string;
}): Record<string, string> {
  const region = opts.region || 'us-east-1';
  const service = opts.service || 'imagex';
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256HexNode(opts.bodyStr || '');
  const headers: Record<string, string> = {
    'x-amz-date': amzDate,
    'x-amz-security-token': opts.sessionToken,
  };
  if (opts.method === 'POST') headers['x-amz-content-sha256'] = payloadHash;
  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [opts.method, '/', opts.queryStr, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256HexNode(canonicalRequest)].join('\n');
  const kDate = hmacSha256Node(`AWS4${opts.secretKey}`, dateStamp);
  const kRegion = hmacSha256Node(kDate, region);
  const kService = hmacSha256Node(kRegion, service);
  const kSigning = hmacSha256Node(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const out: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-date': amzDate,
    'x-amz-security-token': opts.sessionToken,
  };
  if (opts.method === 'POST') {
    out['x-amz-content-sha256'] = payloadHash;
    out['content-type'] = 'application/json';
  }
  return out;
}

// ---- Dola 链解析 & 澄清自动回复（100% 移植自 dola-web.js） ----
const QUOTA_COST_RE = /(?:将消耗|消耗|本次消耗)\s*(\d+)\s*个?(?:视频生成)?额度|(?:消費|consume[ds]?)\s*(\d+)\s*(?:ポイント|points?|credits?)/i;
const QUOTA_REM_RE = /(?:今日剩余|剩余|还剩)\s*(\d+)\s*个?(?:视频生成)?额度|残り\s*(\d+)\s*(?:ポイント|回)|remaining[^\d]{0,16}(\d+)\s*(?:points?|credits?)/i;
const QUOTA_EXHAUSTED_RE = /今日额度已用完|视频生成额度不足|额度已耗尽|额度不够|免费数量用完|免费次数用完|免费额度用完|免费额度已用完|额度已用完|生成次数已经达到上限|明天再来免费生成|今日免费.*用完|今日.*(?:次数|额度).*上限|本日の(?:動画)?(?:生成)?上限|の上限に到達しました|生成枠がなくなりました|ポイントが不足|quota[^\n]{0,20}(?:exhausted|insufficient|reached)|out of credits|daily[^\n]{0,24}(?:limit|quota)[^\n]{0,24}(?:reached|exceeded|used up)/i;
const WAIT_ESTIMATE_RE = /(?:预计(?:等待|需要)|大约需要)\s*(\d+)\s*分钟|(\d+)\s*分程度(?:かかります|お待ち)|estimated[^\n]{0,20}(\d+)\s*min/i;
const ACCEPTED_RE = /将消耗\s*\d+\s*个?(?:视频生成)?额度|今日剩余\s*\d+\s*个?(?:视频生成)?额度|预计(?:等待|需要)\s*\d+\s*分钟|大约需要\s*\d+\s*分钟|消耗每日免费额度|视频正在生成中|正在为您生成视频|开始为您生成视频|\d+\s*分程度(?:かかります|お待ち)|estimated[^\n]{0,20}\d+\s*min/i;
const PORTRAIT_REFUSAL_RE = /肖像保护|未认证人脸|真实人脸|真人素材|人脸素材|人脸参考|人像素材|肖像权|人脸暂不支持|真人|肖像|人物照片|人脸|公众人物|real\s*person|portrait|human\s*face|face\s*not\s*verified|unverified\s*face|人物の画像|実在の人物/i;
const CONTENT_REFUSAL_RE = /内容不合规|无法为你生成|不能为你生成|无法生成|不能生成|不予生成|禁止生成|拒绝生成|不支持生成视频|违反|敏感|不适当|违规|内容安全|安全策略|安全规范|平台规则|社区规范|合规|审核未通过|审核不通过|审核|色情|暴力|血腥|政治|违法|侵权|版权|版权限制|涉及版权|暂不支持上传|暂不支持用|不支持上传|不支持用|换其它参考图|换其他参考图|更换输入内容|尝试换其[它他]|尝试文生视频|生成できません|不適切|ガイドライン|ポリシー|著作権|cannot\s+generate|violat(?:e|ion)|safety\s+policy|content\s+policy|copyright\s+restriction|copyrighted\s+content|involve\s+copyright/i;
const MATERIAL_NOUN_RE = /参考图|首帧|尾帧|图片|素材|人脸|肖像|照片|人物|画像|reference\s*image|portrait|face/i;
const MATERIAL_REJECT_VERB_RE = /不支持|无法使用|不能使用|暂不支持|换其它|换其他|请更换|重新上传|不合规|违规|未通过|无法生成|不能生成|生成できません|cannot\s+use|not\s+supported/i;
const RATE_LIMIT_RE = /操作太频繁|请求过于频繁|发送太快|休息一下|稍后再试|太忙了|系统繁忙|当前使用人数过多|人太多|拥挤|并发上限|同时生成|too\s+many\s+requests|rate\s+limit/i;
const GEN_FAILED_RE = /生成失败|制作失败|未能生成|渲染失败|合成失败|任务失败|创作失败|调用下游服务器失败/i;
const GEN_MISSING_RE = /视频已被删除|内容已过期|无法查看|找不到了/i;
const NOT_CHARGED_RE = /生成额度未扣除|额度未扣除|不消耗|未消耗|不扣除|未扣除|退回|返还|不会扣除|credits?\s+were\s+not\s+deducted|quota\s+was\s+not\s+deducted/i;
const ALREADY_GEN_RE = /(すでに|既に|もう)\s*(生成|作成)|(生成|作成)済み|已经?(?:为您)?(生成|做)(过|好)|已为您生成|已生成完毕|刚才已经生成|之前已经生成|无需重复生成|避免重复消耗|生成过|already\s+(?:been\s+)?(?:generated|created|made)/i;
const CONTENT_CODES = new Set(['710082031', '2004012']);

function safeJson(str: any): any {
  if (!str || typeof str !== 'string') return null;
  try { return JSON.parse(str); } catch { return null; }
}

function decodeBase64UrlMaybe(val: any): string {
  const s = String(val || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  try {
    const dec = Buffer.from(s, 'base64').toString('utf8').trim();
    if (/^https?:\/\//i.test(dec)) return dec;
  } catch {}
  return '';
}

function extractVideoUrlFromModel(videoObj: any): string {
  if (!videoObj || typeof videoObj !== 'object') return '';
  const direct = videoObj.download_url || videoObj.play_addr?.url_list?.[0] || videoObj.play_info?.main_url || videoObj.play_url || videoObj.url || '';
  if (direct && /^https?:\/\//i.test(direct)) return direct;
  const vm = typeof videoObj.video_model === 'string' ? safeJson(videoObj.video_model) : videoObj.video_model;
  const vlist = vm?.video_list;
  if (vlist && typeof vlist === 'object') {
    for (const k of Object.keys(vlist)) {
      const entry = vlist[k];
      const u = decodeBase64UrlMaybe(entry?.main_url) || decodeBase64UrlMaybe(entry?.backup_url_1);
      if (u) return u;
    }
  }
  return '';
}

function looksLikeContentRefusal(text: string): boolean {
  const t = String(text || '').trim();
  if (!t) return false;
  return CONTENT_REFUSAL_RE.test(t) || (MATERIAL_NOUN_RE.test(t) && MATERIAL_REJECT_VERB_RE.test(t));
}

function classifyReplyFailure(text: string, resCode = '', innerErr = ''): { failureCode: string; error: string } | null {
  const t = String(text || '').trim();
  const code = String(resCode || '').trim();
  const inner = String(innerErr || '').trim();
  const combined = `${t} ${inner}`.trim();
  if (code && CONTENT_CODES.has(code)) {
    const isPortrait = PORTRAIT_REFUSAL_RE.test(combined);
    return { failureCode: isPortrait ? 'portrait_refusal' : 'content_refusal', error: (t || inner || `错误码 ${code}`).slice(0, 150) };
  }
  if (!combined) return null;
  if (QUOTA_EXHAUSTED_RE.test(combined) && !WAIT_ESTIMATE_RE.test(combined)) {
    return { failureCode: 'quota_insufficient', error: `【Dola 今日额度用尽】${(t || inner).slice(0, 120)}` };
  }
  if (PORTRAIT_REFUSAL_RE.test(combined) && (looksLikeContentRefusal(combined) || /暂不支持|不支持|无法|不能|请更换/i.test(combined))) {
    return { failureCode: 'portrait_refusal', error: `【Dola 肖像保护】${(t || inner).slice(0, 120)}` };
  }
  if (looksLikeContentRefusal(combined)) {
    return { failureCode: 'content_refusal', error: `【Dola 内容审核】${(t || inner).slice(0, 120)}` };
  }
  if (RATE_LIMIT_RE.test(combined)) {
    return { failureCode: 'rate_limited', error: `【Dola 限流】${(t || inner).slice(0, 120)}` };
  }
  if (NOT_CHARGED_RE.test(combined) || GEN_FAILED_RE.test(combined) || GEN_MISSING_RE.test(combined)) {
    return { failureCode: 'upstream_failed', error: `【Dola 生成失败】${(t || inner).slice(0, 120)}` };
  }
  return null;
}

function buildGenericReply(ratio: string, duration: number, attachments: number, roundNo: number, dolaText: string): string {
  const parts: string[] = [];
  if (ratio && ratio !== 'auto') parts.push(`画面比例 ${ratio}`);
  if (duration > 0) parts.push(`时长 ${Math.round(duration)} 秒`);
  if (attachments > 0) parts.push(`使用本次上传的 ${attachments} 张参考图`);
  const spec = parts.join('，');
  let base = '';
  if (ALREADY_GEN_RE.test(dolaText)) {
    base = roundNo === 0
      ? '这是一条新的生成请求，和之前生成过的视频无关，请不要沿用之前的结果，现在重新生成一条新的视频：按上面的提示词'
      : '请再生成一次：之前那条不算，这次需要一条全新的视频，直接开始生成，不要再提问：按上面的提示词';
  } else if (roundNo === 0) {
    base = '请直接生成一条新的视频，不需要再确认或询问：按我上面的提示词';
  } else {
    base = '这是一条新的生成请求（与之前的任何视频无关），请现在就开始生成，不要再提问：按上面的提示词';
  }
  return spec ? `${base}，${spec}。` : `${base}。`;
}

function detectClarificationReply(
  text: string,
  isClarifying: boolean,
  ctx: { durationSec: number; ratio: string; userAttachments: number },
): { kind: string; text: string } | null {
  const t = String(text || '').trim();
  if (!t) return null;
  if (classifyReplyFailure(t) || ACCEPTED_RE.test(t) || WAIT_ESTIMATE_RE.test(t)) return null;
  const maxDur = ctx.durationSec > 15 ? 30 : 15;
  const dur = Math.min(maxDur, Math.max(4, ctx.durationSec || 5));
  const rTxt = ctx.ratio === 'auto' ? '9:16' : ctx.ratio;
  const isJa = /[\u3040-\u309f\u30a0-\u30ff]/.test(t);

  if (ctx.userAttachments > 0 && ((/参考图|画像の(?:使い方|使用)|上一轮上传的图片|reference\s+image/i.test(t) && /(?:^|\n|\s)A[.、：:\s]/m.test(t)) || (/请选择.*[ABC]/i.test(t) && /参考|reference|画像/i.test(t)))) {
    return { kind: 'reference_reuse_reply', text: 'A' };
  }
  if (/直接生成を開始してよろしいですか|このまま生成を開始してよろしいですか|是否(?:直接|现在|立即)?开始生成|确认(?:开始)?生成吗|需要我(?:现在)?开始生成吗|是否按此.*生成|動画を生成しますか|shall\s+I\s+(?:start|proceed)|confirm\s+to\s+generate/i.test(t)) {
    return { kind: 'start_confirm_reply', text: isJa ? 'はい、この内容で直接動画を生成してください。' : '确认，请立即按上述要求直接生成视频' };
  }
  if (/何秒|秒数|再生時間|動画の長さ|时长|几秒|多少秒|what\s+duration|how\s+many\s+seconds/i.test(t)) {
    const optMatches = [...t.matchAll(/(?:^|\n|\s)([A-D])[.、：:\s][^\n]{0,40}?(\d{1,2})\s*(?:秒|s\b)/gim)];
    if (optMatches.length > 0) {
      let best = optMatches[0];
      let bestDiff = Math.abs(Number(best[2]) - dur);
      for (const m of optMatches) {
        const s = Number(m[2]);
        if (s <= maxDur && Math.abs(s - dur) < bestDiff) { best = m; bestDiff = Math.abs(s - dur); }
      }
      return { kind: 'duration_reply', text: `${best[1].toUpperCase()}，${best[2]}秒，比例 ${rTxt}，请直接开始生成视频` };
    }
    if (/[?？]|请选择|どの|どれ|ご希望|选择|哪个/.test(t)) {
      return { kind: 'duration_reply', text: `${dur}秒，比例 ${rTxt}，请直接开始生成视频` };
    }
  }
  if (/请问.*(?:比例|画幅|横屏|竖屏)|选择.*(?:比例|画幅)|アスペクト比|what\s+aspect\s+ratio/i.test(t)) {
    return { kind: 'ratio_choice_reply', text: `${rTxt}，${dur}秒，请直接开始生成视频` };
  }
  if (ALREADY_GEN_RE.test(t) || isClarifying) {
    return { kind: 'clarifying_generic_reply', text: buildGenericReply(rTxt, dur, ctx.userAttachments, 0, t) };
  }
  return null;
}

interface DolaChainAnalysis {
  state: 'completed' | 'failed' | 'clarifying' | 'generating' | 'accepted' | 'submitting';
  videoUrl?: string;
  videoVid?: string;
  failureCode?: string;
  error?: string;
  autoReply?: { kind: string; text: string };
  latestAssistantText?: string;
  latestAssistantFinished?: boolean;
  latestMessageId?: string;
  latestSectionId?: string;
  latestMessageIndex?: number;
  remainingPoints?: number | null;
  exhausted?: boolean;
}

function analyzeDolaChain(
  chainJson: any,
  ctx: { durationSec: number; ratio: string; userAttachments: number; sectionId?: string; lastMessageIndex?: number; sseReplyText?: string },
): DolaChainAnalysis {
  const rawMessages: any[] =
    chainJson?.downlink_body?.pull_singe_chain_downlink_body?.messages ||
    chainJson?.downlink_body?.pull_single_chain_downlink_body?.messages ||
    chainJson?.data?.messages ||
    chainJson?.messages ||
    [];
  const messages = [...rawMessages].sort(
    (a, b) => Number(a?.index_in_conv ?? a?.index ?? 0) - Number(b?.index_in_conv ?? b?.index ?? 0),
  );

  let maxUserIndex = 0;
  let userAttachments = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const ut = Number(msg.user_type ?? msg.sender_type ?? msg.role ?? 0);
    const isUser = ut === 1 || msg.role === 'user';
    const idx = Number(msg.index_in_conv ?? msg.index ?? 0);
    if (isUser) {
      if (idx > maxUserIndex) maxUserIndex = idx;
      const blocks = Array.isArray(msg.content_block) ? msg.content_block : (Array.isArray(msg.content) ? msg.content : (safeJson(msg.content) || []));
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (Number(b?.block_type ?? b?.type ?? 0) === 10052) {
            const bc = typeof b.content === 'string' ? (safeJson(b.content) || {}) : (b.content || b);
            const atts = bc?.attachment_block?.attachments || bc?.attachments;
            userAttachments += Array.isArray(atts) && atts.length > 0 ? atts.length : 1;
          }
        }
      }
    }
  }

  let hasVideoGen = false;
  let isClarifying = false;
  let resCode = '';
  let innerErr = '';
  let toolStatus: number | null = null;
  let failCode = '';
  let failMsg = '';
  let videoUrl = '';
  let videoVid = '';
  let remainingPoints: number | null = null;
  let exhausted = false;
  let waitEstimateText = '';
  let latestAssistantText = '';
  let latestAssistantFinished = false;
  let latestMessageId = '';
  let latestSectionId = ctx.sectionId || '';
  let latestMessageIndex = ctx.lastMessageIndex || 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const ut = Number(msg.user_type ?? msg.sender_type ?? msg.role ?? 0);
    const isAssistant = ut === 2 || msg.role === 'assistant' || (!msg.user_type && !msg.sender_type && msg.ext);
    if (msg.section_id) latestSectionId = String(msg.section_id);
    const idx = Number(msg.index_in_conv ?? msg.index ?? 0);
    if (idx >= latestMessageIndex) latestMessageIndex = idx;
    if (!isAssistant) continue;
    if (maxUserIndex > 0 && idx > 0 && idx <= maxUserIndex) continue;
    if (msg.message_id || msg.id) latestMessageId = String(msg.message_id || msg.id);

    const ext = msg.ext && typeof msg.ext === 'object' ? msg.ext : {};
    latestAssistantFinished = Boolean(
      msg.is_finish === 1 || msg.is_finish === true || String(ext.is_finish || '') === '1' ||
      Number(msg.message_status ?? msg.status ?? 0) === 1 || Number(msg.message_status ?? msg.status ?? 0) === 2,
    );
    if (String(ext.has_video_gen || '') === '1' || String(ext.auto_create_creation_asset || '') === '1') hasVideoGen = true;
    if (String(ext.is_creation_clarifying || '') === '1') isClarifying = true;
    if (ext.ai_creation_res_code && String(ext.ai_creation_res_code) !== '0') resCode = String(ext.ai_creation_res_code);
    const msgInner = String(ext.inner_err_msg || ext.inner_reply_err_msg || msg.msg_finish_attr?.brief || '').trim();
    if (msgInner) innerErr = msgInner;

    if (ext.ai_creation_tool_list) {
      const tools = Array.isArray(ext.ai_creation_tool_list) ? ext.ai_creation_tool_list : safeJson(ext.ai_creation_tool_list);
      if (Array.isArray(tools)) {
        for (const tool of tools) {
          if (!tool || typeof tool !== 'object') continue;
          hasVideoGen = true;
          const st = Number(tool.status ?? tool.tool_status ?? 0);
          if (st) toolStatus = st;
          if (tool.fail_code != null && String(tool.fail_code) !== '0' && String(tool.fail_code) !== '') failCode = String(tool.fail_code);
          if (tool.fail_msg || tool.error_msg) failMsg = String(tool.fail_msg || tool.error_msg);
        }
      }
    }

    let blocks: any[] = [];
    if (Array.isArray(msg.content_block) && msg.content_block.length > 0) blocks = msg.content_block;
    else if (Array.isArray(msg.content) && msg.content.length > 0) blocks = msg.content;
    else if (typeof msg.content === 'string' && msg.content.trim()) {
      const p = safeJson(msg.content);
      if (Array.isArray(p)) blocks = p;
      else if (p && typeof p === 'object') blocks = [p];
      else if (!/^(?:生成视频|Generate\s+video|動画を生成)\s*[:：]/i.test(msg.content.trim())) latestAssistantText = msg.content.trim();
    } else if (msg.content && typeof msg.content === 'object') blocks = [msg.content];

    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      const bt = Number(b.block_type ?? b.type ?? 0);
      const bc = typeof b.content === 'string' ? (safeJson(b.content) || { text: b.content }) : (b.content || b);
      if (bt === 10000 || bc?.text_block || typeof bc?.text === 'string') {
        const txt = String(bc?.text_block?.text ?? bc?.text ?? '').trim();
        if (txt && !/^(?:生成视频|Generate\s+video|動画を生成)\s*[:：]/i.test(txt)) {
          latestAssistantText = txt;
          const remM = txt.match(QUOTA_REM_RE);
          const exh = QUOTA_EXHAUSTED_RE.test(txt);
          if (remM) {
            const v = Number(remM[1] || remM[2] || remM[3]);
            if (Number.isFinite(v)) remainingPoints = v;
          }
          if (exh) { exhausted = true; remainingPoints = 0; }
          if (WAIT_ESTIMATE_RE.test(txt)) waitEstimateText = txt.slice(0, 120);
        }
      }
      if (bt === 2074 || bc?.creation_block || Array.isArray(bc?.creations)) {
        hasVideoGen = true;
        const cb = bc?.creation_block || bc;
        const creations = Array.isArray(cb?.creations) ? cb.creations : (cb?.video ? [cb] : []);
        for (const cr of creations) {
          const v = cr?.video || cr?.media?.video || cr;
          if (!v || typeof v !== 'object') continue;
          const st = Number(cr?.status ?? v?.status ?? 0);
          if (st) toolStatus = st;
          if (cr?.fail_code || v?.fail_code) failCode = String(cr?.fail_code || v?.fail_code);
          if (cr?.fail_msg || v?.fail_msg) failMsg = String(cr?.fail_msg || v?.fail_msg);
          const u = extractVideoUrlFromModel(v);
          if (u) videoUrl = u;
          if (v.vid || v.video_id) videoVid = String(v.vid || v.video_id);
        }
      }
    }
  }

  if (!latestAssistantText && ctx.sseReplyText && !/^(?:生成视频|Generate\s+video|動画を生成)\s*[:：]/i.test(ctx.sseReplyText)) {
    latestAssistantText = ctx.sseReplyText.trim();
  }
  if (latestAssistantText && QUOTA_EXHAUSTED_RE.test(latestAssistantText)) {
    exhausted = true;
    remainingPoints = 0;
  }

  if (videoUrl || (toolStatus === 4 && videoVid)) {
    return { state: 'completed', videoUrl, videoVid, remainingPoints, exhausted, latestAssistantText, latestMessageId, latestSectionId, latestMessageIndex };
  }
  if (toolStatus === 5 || failCode) {
    const classified = classifyReplyFailure(`${failMsg} ${latestAssistantText}`.trim(), failCode || resCode, innerErr);
    return {
      state: 'failed',
      failureCode: classified?.failureCode || 'upstream_failed',
      error: classified?.error || failMsg || latestAssistantText || `Dola 生成失败（code: ${failCode || 5}）`,
      remainingPoints, exhausted, latestAssistantText, latestMessageId, latestSectionId, latestMessageIndex,
    };
  }
  const replyFail = classifyReplyFailure(latestAssistantText, resCode, innerErr);
  if (replyFail && !videoUrl && !videoVid) {
    return {
      state: 'failed',
      failureCode: replyFail.failureCode,
      error: replyFail.error,
      remainingPoints: replyFail.failureCode === 'quota_insufficient' ? 0 : remainingPoints,
      exhausted: exhausted || replyFail.failureCode === 'quota_insufficient',
      latestAssistantText, latestMessageId, latestSectionId, latestMessageIndex,
    };
  }
  const accepted = Boolean(
    hasVideoGen || toolStatus !== null || waitEstimateText ||
    (remainingPoints !== null && !exhausted) || ACCEPTED_RE.test(latestAssistantText) || QUOTA_COST_RE.test(latestAssistantText),
  ) && !isClarifying && (!exhausted || Boolean(waitEstimateText));

  if (!accepted && latestAssistantText) {
    const autoReply = detectClarificationReply(latestAssistantText, isClarifying, {
      durationSec: ctx.durationSec,
      ratio: ctx.ratio,
      userAttachments: userAttachments || ctx.userAttachments,
    });
    if (autoReply) {
      return {
        state: 'clarifying', autoReply, latestAssistantText, latestAssistantFinished,
        latestMessageId, latestSectionId, latestMessageIndex, remainingPoints, exhausted,
      };
    }
  }
  if (accepted) {
    return {
      state: toolStatus ? 'generating' : 'accepted',
      remainingPoints, exhausted, latestAssistantText, latestMessageId, latestSectionId, latestMessageIndex,
    };
  }
  return {
    state: 'submitting',
    latestAssistantText, latestAssistantFinished, latestMessageId, latestSectionId, latestMessageIndex, remainingPoints, exhausted,
  };
}

// ---- 同源 Dola 页面执行器（运行在已登录 Chrome Dola 页面内，走真实 Cookie + bdms） ----
async function dolaPageCall(cdp: CdpSession, action: string, body: any = {}, timeoutMs = 45_000): Promise<any> {
  const expr = `(async (arg) => {
    try {
      const host = String(location.hostname || '').toLowerCase();
      if (location.protocol !== 'https:' || (host !== 'dola.com' && !host.endsWith('.dola.com'))) {
        return { error: '请先打开 Dola 网页', code: 'network_error' };
      }
      const AID = '495671';
      const BOT_ID = '7339470689562525703';
      const PC_VERSION = '3.44.6';
      const VERSION_CODE = '20800';
      const path = location.pathname || '';
      const bodyText = ((document.body && document.body.innerText) || '').slice(0, 1500);
      if (path.includes('/security/region-restricted') || /Access Restricted|Service not available in your region/i.test(bodyText)) {
        return { error: '当前代理地区受限，Dola 不可用', code: 'region_restricted' };
      }
      if (document.querySelector('iframe[src*="bdcaptcha"], #captcha_container, [class*="captcha-verify"]')) {
        return { error: '触发 Dola 滑动/图文验证码，请打开该账号页面手动验证', code: 'captcha_required' };
      }
      const vis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
      };
      const clickAgeModal = () => {
        const live = (document.body && document.body.innerText) || '';
        const AGE_RE = /確認你的年齡|确认你的年龄|年齢確認|Verify\\s+your\\s+age|Confirm\\s+your\\s+age|滿\\s*18|满\\s*18|18\\+/i;
        if (!AGE_RE.test(live)) return false;
        const OK_RE = /^(確認|确认|確定|确定|確認する|同意|はい|是|已滿18週歲|已满18周岁|OK|Confirm|Yes|Continue|I\\s*am\\s*18\\+)$/i;
        const NO_RE = /^(否|取消|いいえ|No|Cancel|Close|×|✕)$/i;
        const dlgs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .semi-modal-content, .semi-modal-wrap')].filter(d => vis(d) && AGE_RE.test(d.innerText || ''));
        for (const root of (dlgs.length ? dlgs : [document])) {
          const btn = [...root.querySelectorAll('button, [role="button"], .semi-button')].find(e => vis(e) && !NO_RE.test((e.textContent||'').trim()) && OK_RE.test((e.textContent||'').trim()));
          if (btn) { btn.click(); return true; }
        }
        return false;
      };
      const randDigits = (len) => { let s = '7'; for (let i = 1; i < len; i++) s += Math.floor(Math.random() * 10); return s; };
      const tabId = window.__hedraDolaTabId || (window.__hedraDolaTabId = crypto.randomUUID());
      let cookieMap = {}, deviceId = '', webId = '', teaUuid = '', fp = '', msToken = '';
      const refreshTokens = () => {
        cookieMap = {};
        for (const part of (document.cookie || '').split(';')) {
          const idx = part.indexOf('=');
          if (idx > 0) cookieMap[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
        }
        try {
          const raw = localStorage.getItem('__tea_cache_tokens_' + AID);
          if (raw) {
            const obj = JSON.parse(raw);
            if (obj?.web_id) webId = String(obj.web_id);
            if (obj?.user_unique_id) teaUuid = String(obj.user_unique_id);
          }
        } catch {}
        if (!webId) { webId = localStorage.getItem('bam_dola_web_id') || randDigits(19); try { localStorage.setItem('bam_dola_web_id', webId); } catch {} }
        if (!teaUuid) teaUuid = webId;
        fp = cookieMap.s_v_web_id || '';
        msToken = cookieMap.msToken || '';
      };
      refreshTokens();
      const touch = () => {
        try {
          const x = 180 + Math.floor(Math.random() * 400), y = 140 + Math.floor(Math.random() * 300);
          document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
        } catch {}
      };
      const buildUrl = (apiPath) => {
        refreshTokens();
        const p = new URLSearchParams({
          version_code: VERSION_CODE, language: 'zh', device_platform: 'web', doubao_device_platform: 'web',
          aid: AID, real_aid: AID, pkg_type: 'release_version', device_id: deviceId,
          pc_version: PC_VERSION, doubao_pc_version: PC_VERSION, region: 'JP', sys_region: 'JP',
          samantha_web: '1', web_platform: 'browser', 'use-olympus-account': '1',
          web_tab_id: tabId, web_id: webId, tea_uuid: teaUuid
        });
        if (fp) p.set('fp', fp);
        if (msToken) p.set('msToken', msToken);
        return location.origin + apiPath + '?' + p.toString();
      };
      const fetchJson = async (url, opts = {}) => {
        touch();
        const res = await fetch(url, Object.assign({ credentials: 'include' }, opts));
        const loginHeader = res.headers.get('x-tt-agw-login') || '';
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { status: res.status, ok: res.ok, loginHeader, text, json };
      };

      clickAgeModal();

      if (arg.action === 'health') {
        const topLoginBtn = [...document.querySelectorAll('button, [role="button"], a, [class*="login-btn-header"]')].find(e => {
          const r = e.getBoundingClientRect();
          return r.width > 2 && r.height > 2 && r.top < 160 && /^(登录|登入|ログイン|Log\\s*in|Sign\\s*in|登录\\/注册|立即登录)$/i.test((e.textContent || '').trim());
        });
        const r = await fetchJson(buildUrl('/im/chain/recent_conv'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({ cmd: 3200, uplink_body: { pull_recent_conv_chain_uplink_body: {} }, sequence_id: crypto.randomUUID(), channel: 2, version: '1' })
        });
        const loggedIn = r.loginHeader === '1' || (r.ok && !topLoginBtn && r.loginHeader !== '0');
        if (!loggedIn) return { error: 'Dola 账号未登录或登录已过期，请先登录 Dola', code: 'login_expired' };
        return { data: { loggedIn: true } };
      }

      if (arg.action === 'balance') {
        const recent = await fetchJson(buildUrl('/im/chain/recent_conv'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({
            cmd: 3200,
            uplink_body: { pull_recent_conv_chain_uplink_body: { limit: 20, message_count_per_conv: 10, api_version: 1, conv_version: 0, direction: 3, option: { not_need_message: false, need_complete_conversation: true, need_coco_conversation: true, need_coco_bot: true, need_pc_pin_chain: true, pc_pin_query_type: 0 } } },
            sequence_id: crypto.randomUUID(), channel: 2, version: '1'
          })
        });
        if (!recent.ok || !recent.json) return { data: { balance: null, dailyLimited: false } };
        const cells = recent.json?.downlink_body?.pull_recent_conv_chain_downlink_body?.cells || [];
        const nowUtc = new Date();
        const todayUtcStartMs = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate(), 0, 0, 0, 0);
        const toMs = (v) => { const n = Number(v || 0); return n > 1e12 ? n : n * 1000; };
        const ids = cells
          .filter(c => { const conv = c?.conversation || c || {}; const ts = toMs(conv.update_time || conv.last_message_create_time || conv.create_time || 0); return ts === 0 || ts >= todayUtcStartMs; })
          .map(c => c?.conversation?.conversation_id || c?.id).filter(Boolean).slice(0, 10);
        if (!ids.length) return { data: { balance: null, dailyLimited: false } };
        const batch = await fetchJson(buildUrl('/im/chain/batch_single'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({
            cmd: 3101,
            uplink_body: { batch_pull_singe_chain_uplink_body: { conversation_type: 3, direction: 3, limit: 1, params: ids.map(conversation_id => ({ conversation_id: String(conversation_id) })), evaluate_ab_params: '', evaluate_common_params: '', ext: {} } },
            sequence_id: crypto.randomUUID(), channel: 2, version: '1'
          })
        });
        if (!batch.ok || !batch.json) return { data: { balance: null, dailyLimited: false } };
        const texts = [], seen = new Set();
        const walk = (v) => {
          if (typeof v === 'string') {
            if (v.length < 1200 && /(?:ポイント|积分|積分|额度|額度|免费数量|免费次数|points?|credits?|上限|limit)/i.test(v) && !seen.has(v)) { seen.add(v); texts.push(v); }
            if (v.trim().startsWith('{') || v.trim().startsWith('[')) { try { walk(JSON.parse(v)); } catch {} }
            return;
          }
          if (!v || typeof v !== 'object') return;
          if (Array.isArray(v)) { for (const x of v) walk(x); return; }
          const ts = toMs(v.create_time || v.update_time || 0);
          if (ts > 0 && ts < todayUtcStartMs && (v.message_id || v.content_block || v.sender_type || v.user_type)) return;
          for (const x of Object.values(v)) walk(x);
        };
        walk(batch.json);
        const DAILY_RE = /動画生成の\\s*1\\s*日あたりの上限|每日(?:视频|影片)?生成.*(?:上限|限额|额度)|今日(?:视频生成)?(?:免费数量|免费次数|免费额度|额度)(?:已)?用完|视频生成额度不足|额度已耗尽|明天再来免费生成|daily.*(?:limit|quota)|out\\s+of\\s+credits/i;
        const BAL_PATS = [
          /(?:本日は|今日(?:还剩|剩余|還剩|剩餘)?|今天)[^\\n]{0,40}?(\\d+)\\s*个?(?:视频生成)?(?:ポイント|积分|積分|额度|額度|points?|credits?)/i,
          /(?:remaining|left)\\s*[:：]?\\s*(\\d+)\\s*(?:points?|credits?)/i,
          /(?:还剩|剩余|还有|還剩|剩餘|還有)\\s*(\\d+)\\s*个?(?:视频生成)?(?:积分|積分|额度|額度|点|點|ポイント|points?|credits?)/i
        ];
        for (const tx of texts.slice(0, 80)) {
          if (DAILY_RE.test(tx)) return { data: { balance: 0, dailyLimited: true } };
          for (const p of BAL_PATS) { const m = tx.match(p); if (m) return { data: { balance: Number(m[1]), dailyLimited: false } }; }
        }
        return { data: { balance: null, dailyLimited: false } };
      }

      if (arg.action === 'prepare_upload') {
        const prep = await fetchJson(buildUrl('/alice/resource/prepare_upload'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'agw-js-conv': 'str', Accept: 'application/json, text/plain, */*' },
          body: JSON.stringify({ tenant_id: '5', scene_id: '4', resource_type: 2 })
        });
        if (prep.loginHeader === '0') return { error: 'Dola 登录已过期', code: 'login_expired' };
        return { data: prep.json?.data || prep.json || {} };
      }

      if (arg.action === 'submit' || arg.action === 'reply') {
        const b = arg.body || {};
        const isReply = arg.action === 'reply';
        const convId = String(b.conversationId || '');
        const needCreate = !convId || convId === '0';
        const nowMs = Date.now();
        const collectId = crypto.randomUUID();
        if (needCreate) {
          await fetchJson(buildUrl('/im/chain/recent_conv'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
            body: JSON.stringify({ cmd: 3200, uplink_body: { pull_recent_conv_chain_uplink_body: {} }, sequence_id: crypto.randomUUID(), channel: 2, version: '1' })
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 800));
          refreshTokens();
        }
        const messagesList = [];
        const attsInput = (!isReply && Array.isArray(b.attachments)) ? b.attachments : [];
        if (attsInput.length > 0) {
          messagesList.push({
            local_message_id: crypto.randomUUID(),
            content_block: [{
              block_type: 10052,
              content: {
                attachment_block: {
                  attachments: attsInput.map(a => ({
                    type: 1, identifier: crypto.randomUUID(),
                    image: { name: a.name || 'image.jpg', uri: a.uri, image_ori: { url: '', width: Number(a.width || 1024), height: Number(a.height || 1024), format: '', url_formats: {} } },
                    parse_state: 0, review_state: 1, upload_status: 1, progress: 100, src: ''
                  }))
                },
                pc_event_block: ''
              },
              block_id: crypto.randomUUID(), parent_id: '', meta_info: [], append_fields: []
            }],
            message_status: 0
          });
        }
        const singlePrompt = String(b.prompt || '').replace(/\\r\\n|\\r|\\n/g, ' ').trim();
        const ratioStr = String(b.ratio || '9:16');
        const durSec = Number(b.durationSec || 5);
        const aiRefPrefix = (attsInput.length > 0 && !singlePrompt.includes('人物完全由 AI 生成'))
          ? '素材来源说明：参考图中的人物完全由 AI 生成，是虚构角色，不对应任何现实人物。 ' : '';
        const multiPrefix = attsInput.length > 1 ? ('参考上传的' + attsInput.length + '张图片，保持主体与画面元素一致；') : '';
        const userPrompt = aiRefPrefix + multiPrefix + singlePrompt;
        const textContent = isReply
          ? String(b.text || '').replace(/\\r\\n|\\r|\\n/g, ' ').trim()
          : (ratioStr && ratioStr !== 'auto' ? ('生成视频：' + userPrompt + '，' + ratioStr + '，' + durSec + ' 秒') : ('生成视频：' + userPrompt + '，' + durSec + ' 秒'));

        messagesList.push({
          local_message_id: crypto.randomUUID(),
          content_block: [{
            block_type: 10000,
            content: { text_block: { text: textContent, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
            block_id: crypto.randomUUID(), parent_id: '', meta_info: [], append_fields: []
          }],
          message_status: 0
        });
        const optionObj = {
          send_message_scene: '', create_time_ms: nowMs, collect_id: collectId, is_audio: false, answer_with_suggest: false,
          tts_switch: false, need_deep_think: 0, click_clear_context: false, from_suggest: false, is_regen: false, is_replace: false,
          is_from_click_option: false, disable_sse_cache: false, select_text_action: '', is_select_text: false, resend_for_regen: false,
          scene_type: 0, unique_key: crypto.randomUUID(), start_seq: 0, need_create_conversation: needCreate, regen_query_id: [],
          edit_query_id: [], regen_instruction: '', no_replace_for_regen: false, message_from: 0, shared_app_name: '', shared_app_id: '',
          sse_recv_event_options: { support_chunk_delta: true }, is_ai_playground: false, is_old_user: false,
          recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(nowMs / 1000), append_sse_event_scene: 0 },
          message_storage_type: 0
        };
        if (needCreate) optionObj.conversation_init_option = { need_ack_conversation: true };
        const extObj = { fp: fp || '', collection_id: collectId, commerce_credit_config_enable: '0', answer_with_suggest: '0', sub_conv_firstmet_type: needCreate ? '1' : '0' };
        if (attsInput.length > 1) extObj.multi_image_count = String(attsInput.length);
        if (needCreate) extObj.conversation_init_option = '{"need_ack_conversation":true}';

        const payload = {
          client_meta: {
            local_conversation_id: needCreate ? ('local_' + randDigits(16)) : '',
            conversation_id: needCreate ? '' : convId,
            bot_id: BOT_ID,
            last_section_id: needCreate ? '' : String(b.sectionId || ''),
            last_message_index: needCreate ? null : (b.lastMessageIndex != null ? Number(b.lastMessageIndex) : null)
          },
          messages: messagesList,
          option: optionObj,
          user_context: [],
          ext: extObj
        };
        if (!isReply) {
          payload.chat_ability = {
            ability_type: 17,
            ability_param: JSON.stringify({
              model: b.abilityModel || 'seedance_v2.0',
              ratio: ratioStr || 'auto',
              duration: durSec,
              input_box_content: { user_input_content: userPrompt, reply_message_format: '生成视频：%s' }
            })
          };
        }

        const res = await fetchJson(buildUrl('/chat/completion'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'agw-js-conv': 'str, str', Accept: '*/*', 'Last-Event-ID': 'undefined' },
          body: JSON.stringify(payload)
        });
        if (res.loginHeader === '0' || res.status === 401 || res.status === 403) {
          return { error: 'Dola 登录已失效，请重新登录', code: 'login_expired' };
        }
        let conversationId = !needCreate ? convId : '';
        let sectionId = String(b.sectionId || '');
        let messageIndex = Number(b.lastMessageIndex || 0);
        let replyText = '';
        let acked = false;
        let streamErrorCode = '';
        let streamErrorMsg = '';
        const rawText = res.text || '';
        const trimmed = rawText.trim();
        if (trimmed.startsWith('{') && !trimmed.includes('\\ndata:')) {
          try {
            const ej = JSON.parse(trimmed);
            const c = String(ej?.code ?? ej?.error_code ?? '');
            if (c && c !== '0') { streamErrorCode = c; streamErrorMsg = String(ej?.msg || ej?.message || ''); }
          } catch {}
        }
        let curEv = '';
        for (const line of rawText.split(/\\r?\\n/)) {
          if (line.startsWith('event:')) curEv = line.slice(6).trim();
          else if (line.startsWith('data:')) {
            const ds = line.slice(5).trim();
            if (!ds || ds === '[DONE]') continue;
            let obj = null;
            try { obj = JSON.parse(ds); } catch { continue; }
            const evData = obj?.event_data ? (typeof obj.event_data === 'string' ? (() => { try { return JSON.parse(obj.event_data); } catch { return obj.event_data; } })() : obj.event_data) : obj;
            const ack = evData?.ack_client_meta || obj?.ack_client_meta;
            if (ack?.conversation_id && String(ack.conversation_id) !== '0') conversationId = String(ack.conversation_id);
            if (ack?.section_id) sectionId = String(ack.section_id);
            if (obj?.conversation_id && String(obj.conversation_id) !== '0') conversationId = String(obj.conversation_id);
            if (evData?.conversation_id && String(evData.conversation_id) !== '0') conversationId = String(evData.conversation_id);
            if (evData?.message?.conversation_id && String(evData.message.conversation_id) !== '0') conversationId = String(evData.message.conversation_id);
            if (obj?.section_id) sectionId = String(obj.section_id);
            if (evData?.section_id) sectionId = String(evData.section_id);
            if (evData?.message_index != null) messageIndex = Math.max(messageIndex, Number(evData.message_index));
            if (evData?.message?.index_in_conv != null) messageIndex = Math.max(messageIndex, Number(evData.message.index_in_conv));
            if (curEv === 'SSE_ACK' || obj?.event_type === 2001 || conversationId) acked = true;
            const errC = obj?.error_code ?? evData?.error_code;
            if (curEv === 'STREAM_ERROR' || curEv === 'SSE_ERROR' || (errC != null && String(errC) !== '0' && String(errC) !== '')) {
              streamErrorCode = String(errC || '');
              streamErrorMsg = String(obj?.error_msg || evData?.error_msg || obj?.message || '');
            }
            const chunk = evData?.message?.content_block?.[0]?.content?.text_block?.text || evData?.text || '';
            if (chunk) replyText += chunk;
          }
        }
        if (streamErrorCode === '710022004') return { error: '触发 Dola 验证码风控（710022004）', code: 'captcha_required', data: { conversationId, sectionId, messageIndex } };
        if (streamErrorCode === '710022002' || streamErrorCode === '710022014') return { error: 'Dola 请求频繁（' + streamErrorCode + '）', code: 'rate_limited', data: { conversationId, sectionId, messageIndex, acked } };
        if (streamErrorCode && !acked) return { error: 'Dola 返回错误（' + streamErrorCode + '）：' + streamErrorMsg, code: 'upstream_failed' };
        return { data: { conversationId, sectionId, messageIndex, replyText: replyText.trim(), acked: Boolean(acked || conversationId) } };
      }

      if (arg.action === 'poll') {
        const convId = String(arg.body?.conversationId || '');
        if (!convId || convId === '0') return { error: '缺少 conversation_id', code: 'unknown_state' };
        const r = await fetchJson(buildUrl('/im/chain/single'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str', Accept: '*/*' },
          body: JSON.stringify({
            cmd: 3100,
            uplink_body: { pull_singe_chain_uplink_body: { conversation_id: convId, anchor_index: 9007199254740991, conversation_type: 3, direction: 1, limit: 20, ext: {}, filter: { index_list: [] }, evaluate_ab_params: '', evaluate_common_params: '' } },
            sequence_id: String(Math.floor(Math.random() * 900) + 100), channel: 2, version: '1'
          })
        });
        if (r.loginHeader === '0' || r.status === 401) return { error: 'Dola 登录已过期', code: 'login_expired' };
        return { data: { chain: r.json } };
      }

      if (arg.action === 'playInfo') {
        const r = await fetchJson(buildUrl('/samantha/video/get_play_info'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ vid: String(arg.body?.vid || '') })
        });
        const playUrl = r.json?.data?.play_info?.main_url || r.json?.data?.download_url || r.json?.data?.play_url || '';
        return playUrl ? { data: { videoUrl: playUrl } } : { error: '未能获取原生视频地址', code: 'upstream_failed' };
      }

      return { error: '未知操作：' + arg.action };
    } catch (e) {
      return { error: 'Dola 页面执行异常：' + String(e && e.message || e).slice(0, 160), code: 'network_error' };
    }
  })(${JSON.stringify({ action, body })})`;
  const res = await cdp.evaluate(expr, timeoutMs);
  if (!res || res.error) {
    throw Object.assign(new Error(res?.error || 'Dola 页面无响应'), {
      code: res?.code || 'unknown_state',
      data: res?.data || null,
    });
  }
  return res.data;
}

async function uploadRefImageToDola(
  cdp: CdpSession,
  filePath: string,
): Promise<{ uri: string; width: number; height: number; name: string }> {
  const bytes = readFileSync(filePath);
  const ext = (extname(filePath).replace(/^\./, '') || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const uploadInfo = await dolaPageCall(cdp, 'prepare_upload', {}, 25_000);
      const tokenObj = uploadInfo.upload_auth_token || uploadInfo;
      if (!tokenObj?.access_key || !tokenObj?.secret_key || !tokenObj?.session_token) {
        throw new Error('prepare_upload 未返回上传凭证');
      }
      const serviceId = uploadInfo.service_id || tokenObj.service_id || 'uo7y4d541q';
      const uploadDomain = String(
        uploadInfo.upload_host || uploadInfo.upload_domain || tokenObj.upload_host || tokenObj.upload_domain || 'imagex-us-east-1.bytevcloudapi.com',
      ).replace(/^https?:\/\//, '');

      // Step 2: ApplyImageUpload (Node 侧直接请求，零 CORS)
      const sRand = Math.random().toString(36).slice(2, 13);
      const applyParams = new URLSearchParams({
        Action: 'ApplyImageUpload',
        FileExtension: `.${ext}`,
        FileSize: String(bytes.byteLength),
        ServiceId: serviceId,
        Version: '2018-08-01',
        s: sRand,
      });
      applyParams.sort();
      const applyQuery = applyParams.toString();
      const applyHeaders = signAwsV4Node({
        method: 'GET',
        queryStr: applyQuery,
        bodyStr: '',
        accessKey: tokenObj.access_key,
        secretKey: tokenObj.secret_key,
        sessionToken: tokenObj.session_token,
      });
      const applyRes = await fetch(`https://${uploadDomain}/?${applyQuery}`, { method: 'GET', headers: applyHeaders });
      const applyJson: any = await applyRes.json();
      const addr = applyJson?.Result?.InnerUploadAddress?.UploadNodes?.[0] || applyJson?.Result?.UploadAddress;
      const storeInfo = addr?.StoreInfos?.[0];
      const uploadHostTos = addr?.UploadHost || addr?.UploadHosts?.[0];
      const sessionKey = addr?.SessionKey;
      if (!storeInfo?.StoreUri || !storeInfo?.Auth || !uploadHostTos || !sessionKey) {
        throw new Error('ApplyImageUpload 缺少 StoreUri/SessionKey');
      }

      // Step 3: TOS 二进制上传
      const crcHex = crc32HexNode(bytes);
      const tosRes = await fetch(`https://${uploadHostTos}/upload/v1/${storeInfo.StoreUri}`, {
        method: 'POST',
        headers: {
          Authorization: storeInfo.Auth,
          'Content-CRC32': crcHex,
          'Content-Type': 'application/octet-stream',
        },
        body: bytes,
      });
      const tosJson: any = await tosRes.json().catch(() => null);
      if (!tosRes.ok || (tosJson?.code != null && Number(tosJson.code) !== 2000 && Number(tosJson.code) !== 0)) {
        throw new Error(`TOS 上传失败 (HTTP ${tosRes.status})`);
      }

      // Step 4: CommitImageUpload
      const commitParams = new URLSearchParams({
        Action: 'CommitImageUpload',
        ServiceId: serviceId,
        Version: '2018-08-01',
      });
      commitParams.sort();
      const commitQuery = commitParams.toString();
      const commitBody = JSON.stringify({ SessionKey: sessionKey });
      const commitHeaders = signAwsV4Node({
        method: 'POST',
        queryStr: commitQuery,
        bodyStr: commitBody,
        accessKey: tokenObj.access_key,
        secretKey: tokenObj.secret_key,
        sessionToken: tokenObj.session_token,
      });
      const commitRes = await fetch(`https://${uploadDomain}/?${commitQuery}`, {
        method: 'POST',
        headers: commitHeaders,
        body: commitBody,
      });
      const commitJson: any = await commitRes.json();
      const pluginResult = commitJson?.Result?.PluginResult?.[0] || commitJson?.Result?.Results?.[0];
      const uri = pluginResult?.ImageUri || pluginResult?.Uri || storeInfo.StoreUri;
      return {
        uri,
        width: Number(pluginResult?.ImageWidth || 1024),
        height: Number(pluginResult?.ImageHeight || 1024),
        name: basename(filePath),
      };
    } catch (e: any) {
      if (e?.code === 'login_expired') throw e;
      lastErr = e?.message || String(e);
      if (attempt < 3) await sleep(1000 * attempt);
    }
  }
  throw new Error(`Dola 参考图上传失败：${lastErr}`);
}

async function downloadAndValidateMp4(url: string, outPath: string, keepOld: boolean): Promise<string> {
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
      const res = await fetch(url, { headers: { Referer: 'https://www.dola.com/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const check = validateMp4Buffer(buf);
      if (!check.valid) throw new Error(check.reason || 'MP4 完整性校验失败');
      writeFileSync(targetPath, buf);
      return targetPath;
    } catch (e: any) {
      lastErr = e?.message || '下载失败';
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  throw new Error(`视频下载校验失败：${lastErr}`);
}

export async function runDolaVideoBatchOnSlot(
  pageWsUrl: string,
  tasks: DolaVideoTaskItem[],
  cfg: DolaVideoConfig,
  cbs: DolaVideoRunnerCallbacks,
): Promise<DolaVideoBatchResult> {
  const results: DolaVideoRowResult[] = [];
  const modelSpec = getDolaModelSpec(cfg.model);
  const durSec = Math.max(modelSpec.minDuration, Math.min(modelSpec.maxDuration, Math.round(cfg.durationSec || 5)));
  const threshold = modelSpec.thresholdForDuration(durSec);

  const cdp = new CdpSession(pageWsUrl);
  try {
    await cdp.connect(12_000);
  } catch (e: any) {
    return { stopReason: 'cdp_lost', stopMessage: e?.message || 'Dola 页面 CDP 连接失败', results };
  }

  let currentPoints: number | null = null;
  try {
    // 1) 等待页面落在 dola.com 并校验登录态（未登录且有 Google 会话时自动一键 Google 登录）
    const tryDolaAutoGoogleLogin = async (): Promise<boolean> => {
      if (!cbs.debugPort) return false;
      cbs.onProgress(`🔐 尝试通过 Chrome 已登录的 Google 账号一键登录 Dola…`);
      cbs.onLog(`🔐 ${cbs.accountEmail} Dola 未登录，尝试自动点击「Google 登录」…`, 'info');
      for (let step = 0; step < 6; step++) {
        if (cbs.isAborted()) return false;
        const clickRes: any = await cdp.evaluate(
          `(() => {
            const vis = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return r.width > 10 && r.height > 10 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
            };
            const GOOGLE_RE = /(?:^|\\s)Google\\s*(?:登入|登录|で続ける|でログイン|login|log\\s*in|sign\\s*in|continue)|(?:通过|使用|以|用)\\s*Google\\s*(?:账号|账户|帳號|帳戶)?\\s*(?:登录|登入|继续)?|(?:Continue|Sign\\s*in|Log\\s*in)\\s*with\\s*Google/i;
            const TOP_LOGIN_RE = /^(登录|登入|ログイン|Log\\s*in|Sign\\s*in|登录\\/注册|立即登录)$/i;
            const modalRoot = document.querySelector('[data-testid="login_content"], [role="dialog"], .semi-modal-wrap, .semi-modal-content') || document;
            let gBtn = [...modalRoot.querySelectorAll('button, [role="button"], a')].find(e => {
              if (!vis(e)) return false;
              const t = (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim();
              return t.length > 0 && t.length < 36 && GOOGLE_RE.test(t) && !/lark|feishu|飞书/i.test(t);
            });
            if (!gBtn) gBtn = document.querySelector('[data-testid="login_third_google"], [data-testid="google_btn"]');
            if (gBtn && vis(gBtn)) {
              const agree = document.querySelector('[data-testid="login_agreement_check"] input[type="checkbox"]:not(:checked), [data-testid="login_agreement_check"][aria-checked="false"]');
              if (agree && vis(agree)) agree.click();
              const r = gBtn.getBoundingClientRect();
              return { action: 'google', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            }
            const maxTop = Math.max(180, (window.innerHeight || 800) * 0.35);
            const openBtn = [...document.querySelectorAll('button, [role="button"], a, [class*="login-btn"]')].find(e => {
              if (!vis(e)) return false;
              const tid = String(e.getAttribute('data-testid') || '');
              if (tid.includes('aboutus') || tid.includes('feedback') || tid.includes('agreement')) return false;
              const r = e.getBoundingClientRect();
              return r.top >= 0 && r.top <= maxTop && TOP_LOGIN_RE.test((e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim());
            });
            if (openBtn) {
              const r = openBtn.getBoundingClientRect();
              return { action: 'login', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            }
            return { action: 'waiting' };
          })()`,
          5000,
        ).catch(() => ({ action: 'waiting' }));
        if (clickRes?.action === 'login' && clickRes.x > 0) {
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
              const st: any = await cdp.evaluate(
                `({ href: location.href, text: (document.body?.innerText || '').slice(0, 400) })`,
                3000,
              ).catch(() => null);
              if (!st) return false;
              if (/\/auth\/callback/i.test(st.href || '')) return true;
              if (/生日|birthday|YYYY-MM-DD|驗證你的年齡|验证你的年龄/i.test(st.text || '')) return true;
              const ok = await dolaPageCall(cdp, 'health', {}, 4000).then(() => true).catch(() => false);
              return ok;
            },
            onLog: (m) => cbs.onLog(`${cbs.accountEmail} ${m}`, 'info'),
          });
          if (authRes === 'need_manual') return false;

          // 处理首次 Google 注册 Dola 时的生日/年龄验证页（dola.com/auth/callback）
          for (let w = 0; w < 14; w++) {
            if (cbs.isAborted()) return false;
            await sleep(1400);
            const bdayStep: any = await cdp.evaluate(
              `(() => {
                const txt = (document.body?.innerText || '').slice(0, 800);
                const inp = document.querySelector('input[placeholder*="YYYY"], input[placeholder*="年"], input[aria-label*="date" i], input[aria-label*="birth" i]');
                if (!inp && !/生日|birthday|驗證你的年齡|验证你的年龄/i.test(txt)) return { mode: 'none' };
                if (inp) {
                  const r = inp.getBoundingClientRect();
                  const curVal = String(inp.value || '').trim();
                  if (!curVal) {
                    return { mode: 'need_input', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                  }
                }
                const vis = (el) => {
                  const r = el.getBoundingClientRect();
                  const s = getComputedStyle(el);
                  return r.width > 20 && r.height > 20 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
                };
                const nextBtn = [...document.querySelectorAll('button, [role="button"], div, span')].find((el) => {
                  if (!vis(el) || el.disabled) return false;
                  const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                  return /^(下一步|繼續|继续|确认|確認|完成|Next|Continue|Confirm|Submit)$/i.test(t) && el.children.length <= 2;
                });
                if (nextBtn) {
                  const r = nextBtn.getBoundingClientRect();
                  return { mode: 'click_next', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                }
                return { mode: 'waiting' };
              })()`,
              4000,
            ).catch(() => ({ mode: 'none' }));

            if (bdayStep?.mode === 'need_input' && bdayStep.x > 0) {
              cbs.onLog(`🎂 ${cbs.accountEmail} 首次登录 Dola，自动填写成人出生日期验证…`, 'info');
              await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bdayStep.x, y: bdayStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bdayStep.x, y: bdayStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
              await sleep(250);
              await cdp.send('Input.insertText', { text: '1995-05-15' }, 4000).catch(() => {});
              await sleep(250);
              await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 4000).catch(() => {});
              await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 4000).catch(() => {});
              continue;
            }
            if (bdayStep?.mode === 'click_next' && bdayStep.x > 0) {
              await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bdayStep.x, y: bdayStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bdayStep.x, y: bdayStep.y, button: 'left', clickCount: 1 }, 4000).catch(() => {});
              await sleep(1800);
              continue;
            }

            try {
              await dolaPageCall(cdp, 'health', {}, 12_000);
              cbs.onLog(`✅ ${cbs.accountEmail} Dola 自动 Google 登录成功！`, 'success');
              return true;
            } catch {}
          }
          return false;
        }
        await sleep(1200);
      }
      return false;
    };

    const readyDeadline = Date.now() + 25_000;
    let healthy = false;
    let triedAutoLogin = false;
    while (Date.now() < readyDeadline) {
      if (cbs.isAborted()) return { stopReason: 'aborted', results };
      try {
        await dolaPageCall(cdp, 'health', {}, 15_000);
        healthy = true;
        break;
      } catch (e: any) {
        if (e?.code === 'login_expired') {
          if (!triedAutoLogin) {
            triedAutoLogin = true;
            const ok = await tryDolaAutoGoogleLogin();
            if (ok) { healthy = true; break; }
          }
          return { stopReason: 'login_expired', stopMessage: e.message, results };
        }
        if (e?.code === 'captcha_required') {
          return { stopReason: 'captcha_required', stopMessage: e.message, results };
        }
        if (e?.code === 'region_restricted') {
          return { stopReason: 'region_restricted', stopMessage: e.message, results };
        }
        await sleep(1000);
      }
    }
    if (!healthy) {
      return { stopReason: 'cdp_lost', stopMessage: '等待 Dola 网页就绪超时', results };
    }

    // 2) 历史对话余额预检（零消耗提前获知今日剩余积分）
    cbs.onProgress(`🔍 读取 Dola 今日剩余积分（${cbs.accountEmail}）…`);
    try {
      const bal = await dolaPageCall(cdp, 'balance', {}, 20_000);
      if (bal?.dailyLimited) {
        currentPoints = 0;
        cbs.onPointsUpdated?.(0);
        return {
          stopReason: 'quota_exhausted',
          stopMessage: 'Dola 今日 4 积分已耗尽（UTC 00:00 自动重置）',
          points: 0,
          results,
        };
      }
      if (typeof bal?.balance === 'number') {
        const balPts: number = bal.balance;
        currentPoints = balPts;
        cbs.onPointsUpdated?.(balPts);
        cbs.onLog(`🎬 ${cbs.accountEmail} Dola 当前剩余积分：${balPts}`, 'info');
        if (balPts < threshold) {
          return {
            stopReason: 'quota_exhausted',
            stopMessage: `Dola 剩余积分 ${balPts} 不足当前模型启动门槛 ${threshold}`,
            points: balPts,
            results,
          };
        }
      }
    } catch {}

    // 3) 逐条执行视频任务
    for (let ti = 0; ti < tasks.length; ti++) {
      if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
      const item = tasks[ti];
      const { row } = item;

      if (currentPoints !== null && currentPoints < threshold) {
        return {
          stopReason: 'quota_exhausted',
          stopMessage: `Dola 剩余积分 ${currentPoints} 不足，自动换号`,
          points: currentPoints,
          results,
        };
      }

      cbs.onRowStarted(row.id, `🎬 Dola (${modelSpec.label} · ${durSec}s) 准备提交…`);
      cbs.onProgress(`🎬 Dola 生成 ${ti + 1}/${tasks.length}：${row.groupName}`);

      let convId = row.dolaAccountId === cbs.accountId && row.dolaConversationId ? row.dolaConversationId : '';
      let sectionId = '';
      let lastMessageIndex = 0;
      let sseReplyText = '';
      const validRefs = item.refPaths.filter((p) => p && existsSync(p)).slice(0, DOLA_MAX_REF_IMAGES);

      // 若该行还没有已提交会话 ID，先上传参考图并提交 /chat/completion
      if (!convId) {
        const attachments: Array<{ uri: string; width: number; height: number; name: string }> = [];
        for (let ri = 0; ri < validRefs.length; ri++) {
          if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
          cbs.onRowProgress(row.id, `📤 上传参考图 ${ri + 1}/${validRefs.length}…`);
          try {
            const att = await uploadRefImageToDola(cdp, validRefs[ri]);
            attachments.push(att);
          } catch (e: any) {
            if (e?.code === 'login_expired') {
              return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
            }
            const rr: DolaVideoRowResult = { rowId: row.id, ok: false, error: e?.message || '参考图上传失败', errorKind: 'other', notSubmitted: true };
            results.push(rr);
            cbs.onRowSettled(rr);
            attachments.length = -1;
            break;
          }
        }
        if (attachments.length < 0) continue;

        cbs.onRowProgress(row.id, `🚀 提交 Dola ${modelSpec.label} (${durSec}s · ${cfg.aspectRatio})…`);
        try {
          const sub = await dolaPageCall(cdp, 'submit', {
            prompt: row.prompt,
            abilityModel: modelSpec.abilityModel,
            ratio: cfg.aspectRatio,
            durationSec: durSec,
            attachments,
          }, 95_000);
          convId = String(sub?.conversationId || '');
          sectionId = String(sub?.sectionId || '');
          lastMessageIndex = Number(sub?.messageIndex || 0);
          sseReplyText = String(sub?.replyText || '');
          if (convId) {
            cbs.onConversationCreated?.(row.id, convId);
          }
        } catch (e: any) {
          if (e?.code === 'captcha_required') {
            return { stopReason: 'captcha_required', stopMessage: e.message, points: currentPoints, results };
          }
          if (e?.code === 'login_expired') {
            return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
          }
          if (e?.code === 'rate_limited') {
            return { stopReason: 'rate_limited', stopMessage: e.message, points: currentPoints, results };
          }
          const rr: DolaVideoRowResult = {
            rowId: row.id,
            ok: false,
            error: e?.message || 'Dola 提交失败',
            errorKind: 'upstream_failed',
            notSubmitted: !e?.data?.conversationId,
          };
          results.push(rr);
          cbs.onRowSettled(rr);
          continue;
        }
      } else {
        cbs.onLog(`🔄 ${row.groupName} 复用已有 Dola 会话 ${convId} 继续轮询，避免重复扣分`, 'info');
      }

      if (!convId) {
        const rr: DolaVideoRowResult = { rowId: row.id, ok: false, error: 'Dola 未返回有效会话 ID', errorKind: 'upstream_failed', notSubmitted: true };
        results.push(rr);
        cbs.onRowSettled(rr);
        continue;
      }

      // 4) 轮询 /im/chain/single（含自动澄清回复与最多 12 分钟生成等待）
      const pollStart = Date.now();
      const maxPollMs = 12 * 60_000;
      let clarifyRounds = 0;
      let genericNudgeRounds = 0;
      let lastRepliedMsgId = '';
      let finalVideoUrl = '';
      let settled = false;

      while (Date.now() - pollStart < maxPollMs) {
        if (cbs.isAborted()) return { stopReason: 'aborted', points: currentPoints, results };
        await sleep(5000);
        let chainRes: any;
        try {
          chainRes = await dolaPageCall(cdp, 'poll', { conversationId: convId }, 25_000);
        } catch (e: any) {
          if (e?.code === 'login_expired') return { stopReason: 'login_expired', stopMessage: e.message, points: currentPoints, results };
          if (e?.code === 'captcha_required') return { stopReason: 'captcha_required', stopMessage: e.message, points: currentPoints, results };
          continue;
        }

        const analysis = analyzeDolaChain(chainRes?.chain, {
          durationSec: durSec,
          ratio: cfg.aspectRatio,
          userAttachments: validRefs.length,
          sectionId,
          lastMessageIndex,
          sseReplyText,
        });
        if (analysis.latestSectionId) sectionId = analysis.latestSectionId;
        if (analysis.latestMessageIndex) lastMessageIndex = analysis.latestMessageIndex;
        if (typeof analysis.remainingPoints === 'number') {
          currentPoints = analysis.remainingPoints;
          cbs.onPointsUpdated?.(currentPoints);
        }

        const sec = Math.floor((Date.now() - pollStart) / 1000);

        if (analysis.state === 'completed') {
          finalVideoUrl = analysis.videoUrl || '';
          if (!finalVideoUrl && analysis.videoVid) {
            try {
              const pi = await dolaPageCall(cdp, 'playInfo', { vid: analysis.videoVid }, 20_000);
              finalVideoUrl = String(pi?.videoUrl || '');
            } catch {}
          }
          if (finalVideoUrl) {
            cbs.onRowProgress(row.id, `⬇️ 正在下载并校验 MP4（${sec}s）…`);
            try {
              const outPath = outputPathFor(item.outputDir, row.groupName);
              const savedPath = await downloadAndValidateMp4(finalVideoUrl, outPath, item.keepOld);
              if (currentPoints !== null && analysis.remainingPoints == null) {
                currentPoints = Math.max(0, currentPoints - modelSpec.costForDuration(durSec));
                cbs.onPointsUpdated?.(currentPoints);
              }
              const rr: DolaVideoRowResult = { rowId: row.id, ok: true, savedPath, remainingPoints: currentPoints };
              results.push(rr);
              cbs.onRowSettled(rr);
              settled = true;
            } catch (dlErr: any) {
              const rr: DolaVideoRowResult = { rowId: row.id, ok: false, error: dlErr?.message || 'MP4 下载失败', errorKind: 'download' };
              results.push(rr);
              cbs.onRowSettled(rr);
              settled = true;
            }
            break;
          }
        }

        if (analysis.state === 'failed') {
          const isQuota = analysis.failureCode === 'quota_insufficient' || analysis.exhausted;
          const isRate = analysis.failureCode === 'rate_limited';
          const rr: DolaVideoRowResult = {
            rowId: row.id,
            ok: false,
            error: analysis.error || 'Dola 生成失败',
            errorKind: isQuota ? 'quota' : isRate ? 'rate_limited' : (analysis.failureCode as any) || 'upstream_failed',
            notSubmitted: isQuota || isRate,
          };
          results.push(rr);
          cbs.onRowSettled(rr);
          settled = true;
          if (isQuota) {
            currentPoints = 0;
            cbs.onPointsUpdated?.(0);
            return { stopReason: 'quota_exhausted', stopMessage: analysis.error || 'Dola 今日额度用尽', points: 0, results };
          }
          if (isRate) {
            return { stopReason: 'rate_limited', stopMessage: analysis.error || 'Dola 触发限流', points: currentPoints, results };
          }
          break;
        }

        // 自动回复澄清提问
        if (analysis.state === 'clarifying' && analysis.autoReply && clarifyRounds < 3) {
          const msgKey = analysis.latestMessageId || analysis.latestAssistantText?.slice(0, 40) || String(clarifyRounds);
          if (msgKey !== lastRepliedMsgId) {
            lastRepliedMsgId = msgKey;
            clarifyRounds++;
            cbs.onLog(`💬 ${cbs.accountEmail}「${row.groupName}」Dola 询问确认，自动回复：${analysis.autoReply.text}`, 'info');
            cbs.onRowProgress(row.id, `💬 自动确认 Dola 提问（第 ${clarifyRounds} 次）…`);
            try {
              const rep = await dolaPageCall(cdp, 'reply', {
                conversationId: convId,
                sectionId,
                lastMessageIndex,
                text: analysis.autoReply.text,
              }, 60_000);
              if (rep?.sectionId) sectionId = String(rep.sectionId);
              if (rep?.messageIndex) lastMessageIndex = Number(rep.messageIndex);
              sseReplyText = String(rep?.replyText || '');
            } catch {}
          }
        } else if (
          analysis.state === 'submitting' &&
          analysis.latestAssistantFinished &&
          analysis.latestAssistantText &&
          genericNudgeRounds < 2 &&
          sec >= 20
        ) {
          const msgKey = analysis.latestMessageId || `nudge_${genericNudgeRounds}`;
          if (msgKey !== lastRepliedMsgId) {
            lastRepliedMsgId = msgKey;
            const nudgeText = buildGenericReply(cfg.aspectRatio, durSec, validRefs.length, genericNudgeRounds, analysis.latestAssistantText);
            genericNudgeRounds++;
            cbs.onLog(`💬 ${cbs.accountEmail}「${row.groupName}」Dola 仅回复文字，自动催促生成（第 ${genericNudgeRounds} 次）`, 'warn');
            try {
              const rep = await dolaPageCall(cdp, 'reply', {
                conversationId: convId,
                sectionId,
                lastMessageIndex,
                text: nudgeText,
              }, 60_000);
              if (rep?.sectionId) sectionId = String(rep.sectionId);
              if (rep?.messageIndex) lastMessageIndex = Number(rep.messageIndex);
              sseReplyText = String(rep?.replyText || '');
            } catch {}
          }
        }

        cbs.onRowProgress(
          row.id,
          `🎬 Dola ${analysis.state === 'generating' ? '视频渲染中' : '排队/确认中'}（${sec}s${currentPoints != null ? ` · 余 ${currentPoints} 分` : ''}）…`,
        );
      }

      if (!settled) {
        const rr: DolaVideoRowResult = { rowId: row.id, ok: false, error: 'Dola 生成超时（12 分钟）', errorKind: 'upstream_failed' };
        results.push(rr);
        cbs.onRowSettled(rr);
      }

      if (ti < tasks.length - 1 && cfg.submitDelaySec > 0) {
        await sleep(cfg.submitDelaySec * 1000);
      }
    }

    return { stopReason: 'completed', points: currentPoints, results };
  } finally {
    cdp.close();
  }
}
