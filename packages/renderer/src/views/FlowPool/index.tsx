import React, { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Badge, Button, Card, Checkbox, Col, ConfigProvider, Divider, Empty, Input, InputNumber, Modal, Pagination, Popconfirm, Popover, Row, Segmented,
  Select, Space, Switch, Table, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import { ImageThumb, VideoThumb, mediaUrl } from './VideoPreview';
import { VisualReviewModal } from './VisualReviewModal';
import { PromptVersionBar, getVersionBadgeColor } from './PromptVersionBar';
import { getRowPromptVersions } from '../../../../main/src/flowPool/promptVersions';
import { IPC } from '@renderer/IPC';
import { useMiniSwitcher } from '@renderer/hooks/useMiniSwitcher';
import { stripOrdTags, getOrderFromMeta } from '@renderer/utils/tags';
import type { FlowPoolSettings, FlowPoolState, FlowRow, FlowSlotView, FlowAccountRunState, FlowAccountBatchPreset, FlowAccountRecord, FlowAccountStateInfo, FlowWorkbenchKind } from '@mainTypes';
import {
  SPOKEN_SCRIPT_EVENT,
  clipboardToGrid,
  extractSpokenScriptFromPrompt,
  getExplicitSpokenScript,
  getRowSpokenScriptInfo,
  matchPastedRowToExisting,
  normalizeScriptForCompare,
  parseToolkitGrid,
  savePastedSpokenScripts,
  updateRowSpokenScriptOnEdit,
} from './toolkitParser';

const { Text } = Typography;

const ZH_NUMS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function toChineseBatchName(idx1Based: number): string {
  if (idx1Based <= 10) return `第${ZH_NUMS[idx1Based]}批账号`;
  if (idx1Based < 20) return `第十${ZH_NUMS[idx1Based - 10]}批账号`;
  if (idx1Based % 10 === 0 && idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十批账号`;
  if (idx1Based < 100) return `第${ZH_NUMS[Math.floor(idx1Based / 10)]}十${ZH_NUMS[idx1Based % 10]}批账号`;
  return `第${idx1Based}批账号`;
}

/** 与成片文件夹一致，使用第一个连字符之前的名称作为分组。 */
function getRowGroupKey(r: FlowRow): string {
  const g = String(r.groupName || r.imageName || '').replace(/\.(mp4|png|jpe?g|webp|gif|bmp)$/i, '').trim();
  if (!g) return '未命名组';
  const i = g.indexOf('-');
  return i > 0 ? g.slice(0, i).trim() || g : g;
}

const MODEL_OPTIONS = [
  { value: 'omni_1_2_flash', label: 'Omni 1.2 Flash' },
  { value: 'omni_1_1_flash', label: 'Omni 1.1 Flash（默认）' },
  { value: 'veo_3_1_lite', label: 'Veo 3.1 - Lite' },
  { value: 'veo_3_1_fast', label: 'Veo 3.1 - Fast' },
  { value: 'veo_3_1_quality', label: 'Veo 3.1 - Quality' },
  { value: 'veo_3_1_lite_low_priority', label: 'Veo 3.1 - Lite [Lower Priority]' },
];

const IMAGE_MODEL_OPTIONS = [
  { value: 'nano_banana_2_1', label: '🍌 Nano Banana 2.1（支持思考等级）' },
  { value: 'nano_banana_pro', label: '🍌 Nano Banana Pro' },
  { value: 'nano_banana_2_lite', label: '🍌 Nano Banana 2 Lite' },
];

const IMAGE_THINKING_OPTIONS = [
  { value: 'low', label: '低（快速高效）' },
  { value: 'medium', label: '中（深度适中）' },
  { value: 'high', label: '高（深入透彻）' },
];

const IMAGE_ASPECT_OPTIONS = [
  { value: '9:16', label: '9:16 竖屏（默认）' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '1:1', label: '1:1 方形' },
  { value: '3:4', label: '3:4 竖版' },
  { value: '4:3', label: '4:3 横版' },
];

const IMAGE_RES_OPTIONS = [
  { value: '2K', label: '2K 高清（默认）' },
  { value: '1K', label: '1K 原始尺寸（最快）' },
  { value: '4K', label: '4K 超清重塑' },
];

const IMAGE_UPLOAD_COMPRESS_OPTIONS = [
  { value: 'original', label: '🖼 原图直传（默认）' },
  { value: 'auto_on_slow', label: '⚡ 平时原图 · 慢网自动转 JPG' },
  { value: 'always_jpg', label: '🗜 弱网加速 · 大图转 92% JPG' },
];

const GPT_ASPECT_OPTIONS = [
  { value: 'auto', label: '跟随提示词（默认）' },
  { value: '2:3', label: '2:3 竖图' },
  { value: '1:1', label: '1:1 方形' },
  { value: '3:2', label: '3:2 横图' },
  { value: '9:16', label: '9:16 竖屏' },
  { value: '16:9', label: '16:9 横屏' },
];

const GPT_COLLAGE_OPTIONS = [
  { value: 'smart', label: '智能拼图（≥4张自动合图）' },
  { value: 'on', label: '总是拼图（省上传额度）' },
  { value: 'off', label: '从不拼图（逐张直传）' },
];

const DOLA_MODEL_OPTIONS = [
  { value: 'Seedance 2.0 Fast', label: '🎬 Seedance 2.0 Fast（4~10s · 默认）' },
  { value: 'Seedance 2.5', label: '✨ Seedance 2.5（4~30s）' },
];

const DOLA_ASPECT_OPTIONS = [
  { value: '9:16', label: '9:16 竖屏（默认）' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '1:1', label: '1:1 方形' },
  { value: '3:4', label: '3:4 竖版' },
  { value: '4:3', label: '4:3 横版' },
  { value: '21:9', label: '21:9 电影宽屏' },
  { value: 'auto', label: '自动比例' },
];

const RH_MODULE_OPTIONS = [
  { value: 'multi', label: '⚡ H3 多参考（1~9 图 · 默认）' },
  { value: 'mv', label: '🎤 H3 数字人（音频 + 1~6 图）' },
  { value: 'inf', label: '🧑 Inf 数字人（人物图 + 音频）' },
];

const RH_ASPECT_OPTIONS = [
  { value: '9:16', label: '9:16 竖屏（默认）' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '1:1', label: '1:1 方形' },
  { value: '3:4', label: '3:4 竖版' },
  { value: '4:3', label: '4:3 横版' },
];

function isImageOutputFile(filePath?: string): boolean {
  return Boolean(filePath && /\.(png|jpe?g|webp|bmp|gif)$/i.test(filePath));
}

function isRowMissingAssetsUi(
  r: FlowRow,
  kindOrIsImage: boolean | FlowWorkbenchKind,
  rhModule?: string,
  rhDefaultAudioPath?: string,
): boolean {
  const kind: FlowWorkbenchKind =
    typeof kindOrIsImage === 'boolean' ? (kindOrIsImage ? 'image' : 'video') : (kindOrIsImage || 'video');
  if (kind === 'video') {
    return !r.imagePath || (Boolean(r.endImageName) && !r.endImagePath);
  }
  const hasMain = Boolean(String(r.imageName || '').trim());
  const hasEnd = Boolean(String(r.endImageName || '').trim());
  const extras = Array.isArray(r.extraImageNames) ? r.extraImageNames.filter((n) => String(n || '').trim()) : [];
  if (kind === 'rh_video') {
    const hasAnyImg = Boolean(r.imagePath || r.endImagePath || (Array.isArray(r.extraImagePaths) && r.extraImagePaths.some(Boolean)));
    if (!hasAnyImg) return true;
    if (hasMain && !r.imagePath) return true;
    if (hasEnd && !r.endImagePath) return true;
    if ((rhModule === 'mv' || rhModule === 'inf') && !r.audioPath && !rhDefaultAudioPath) return true;
    return false;
  }
  if (!hasMain && !hasEnd && extras.length === 0) return false;
  if (hasMain && !r.imagePath) return true;
  if (hasEnd && !r.endImagePath) return true;
  if (extras.length > 0) {
    const paths = Array.isArray(r.extraImagePaths) ? r.extraImagePaths : [];
    for (let i = 0; i < extras.length; i++) {
      if (!paths[i]) return true;
    }
  }
  return false;
}

type StatusTone = 'pending' | 'assigned' | 'running' | 'done' | 'regen_done' | 'failed' | 'regen' | 'missing' | 'neutral';

const STATUS_TONE_STYLE: Record<StatusTone, React.CSSProperties> = {
  // 等待的（待生成）：深石板灰白字，与浅绿行底色区分明显
  pending: {
    background: '#64748b',
    color: '#ffffff',
    border: '1px solid #475569',
    boxShadow: '0 1px 2px rgba(71, 85, 105, 0.22)',
  },
  // 进行中（已分配）：亮青蓝渐变白字
  assigned: {
    background: 'linear-gradient(135deg, #0ea5e9 0%, #0284c7 100%)',
    color: '#ffffff',
    border: '1px solid #0369a1',
    boxShadow: '0 2px 5px rgba(2, 132, 199, 0.35)',
  },
  // 进行中（生成中）：亮宝蓝渐变白字
  running: {
    background: 'linear-gradient(135deg, #1677ff 0%, #0958d9 100%)',
    color: '#ffffff',
    border: '1px solid #0958d9',
    boxShadow: '0 2px 6px rgba(22, 119, 255, 0.42)',
  },
  // 完成的（已完成 / 已生成）：翠绿渐变白字
  done: {
    background: 'linear-gradient(135deg, #16a34a 0%, #15803d 100%)',
    color: '#ffffff',
    border: '1px solid #15803d',
    boxShadow: '0 1px 3px rgba(22, 163, 74, 0.28)',
  },
  // 完成的（已重新生成）：青碧色渐变白字
  regen_done: {
    background: 'linear-gradient(135deg, #0d9488 0%, #0f766e 100%)',
    color: '#ffffff',
    border: '1px solid #0f766e',
    boxShadow: '0 1px 3px rgba(13, 148, 136, 0.28)',
  },
  // 出错的（失败）：鲜红渐变白字
  failed: {
    background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
    color: '#ffffff',
    border: '1px solid #b91c1c',
    boxShadow: '0 2px 5px rgba(220, 38, 38, 0.35)',
  },
  // 需要重新生成的（待重新生成）：亮紫渐变白字
  regen: {
    background: 'linear-gradient(135deg, #8b5cf6 0%, #6d28d9 100%)',
    color: '#ffffff',
    border: '1px solid #5b21b6',
    boxShadow: '0 2px 5px rgba(109, 40, 217, 0.35)',
  },
  // 缺素材：琥珀橙渐变白字
  missing: {
    background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
    color: '#ffffff',
    border: '1px solid #b45309',
    boxShadow: '0 1px 3px rgba(217, 119, 6, 0.28)',
  },
  neutral: {
    background: '#f1f5f9',
    color: '#1e293b',
    border: '1px solid #cbd5e1',
  },
};

function StatusPill({
  tone,
  children,
  onClick,
  style,
}: {
  tone: StatusTone;
  children: React.ReactNode;
  onClick?: () => void;
  style?: React.CSSProperties;
}) {
  return (
    <span
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        padding: '2px 9px',
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: onClick ? 'pointer' : 'default',
        ...STATUS_TONE_STYLE[tone],
        ...style,
      }}
    >
      {children}
    </span>
  );
}

const ROW_STATUS: Record<FlowRow['status'], { tone: StatusTone; text: string }> = {
  pending: { tone: 'pending', text: '⏳ 待生成' },
  assigned: { tone: 'assigned', text: '⚡ 已分配' },
  running: { tone: 'running', text: '🔄 生成中' },
  done: { tone: 'done', text: '✅ 已完成' },
  generated: { tone: 'done', text: '✅ 已生成' },
  failed: { tone: 'failed', text: '❌ 失败' },
};

const PHASE_TEXT: Record<FlowSlotView['phase'], string> = {
  launching: '启动中',
  waiting_plugin: '⏳ 等待插件连接',
  need_project: '⚠️ 等待进入项目',
  probing: '读取积分',
  uploading: '上传图片',
  running: '生成中',
  idle: '空闲',
  closing: '关闭中',
};

const ACCOUNT_STATE: Record<FlowAccountRunState, { color: string; text: string }> = {
  queued: { color: 'default', text: '排队中' },
  active: { color: 'processing', text: '运行中' },
  finished: { color: 'success', text: '已完成' },
  exhausted: { color: 'warning', text: '积分用完' },
  error: { color: 'error', text: '出错' },
  skipped: { color: 'default', text: '已跳过' },
  cooldown: { color: 'purple', text: '冷却中' },
};

type AccountItem = { id: number; email: string; tags: string[]; order?: number; lastOpenedAt?: number; note?: string };
const UNTAGGED_KEY = '__UNTAGGED__';
const NO_SUBTAG_KEY = '__NO_SUBTAG__';

const EMPTY_STR_ARRAY: string[] = [];
const EMPTY_NUM_ARRAY: number[] = [];
const EMPTY_ROW_ARRAY: FlowRow[] = [];
const EMPTY_SLOT_ARRAY: FlowSlotView[] = [];
const EMPTY_ACCOUNT_RECORDS: Record<number, FlowAccountRecord> = {};
const EMPTY_ACCOUNT_STATES: Record<number, FlowAccountStateInfo> = {};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 高性能时间格式化（避免在百/千行表格渲染中反复创建 Intl / toLocaleString 实例导致主线程阻塞） */
function formatDateTimeFast(ts?: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatTimeFast(ts?: number | null): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;
let cachedFontFamily = '';
const textWidthCache = new Map<string, number>();

function measureGroupTextWidth(text: string, fontSpec: string): number {
  const cacheKey = `${fontSpec}\u0000${text}`;
  const hit = textWidthCache.get(cacheKey);
  if (hit !== undefined) return hit;
  if (cachedMeasureCtx === undefined) {
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      cachedMeasureCtx = canvas.getContext('2d');
      cachedFontFamily =
        (typeof window !== 'undefined' && document.body
          ? window.getComputedStyle(document.body).fontFamily
          : '') || '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    } else {
      cachedMeasureCtx = null;
    }
  }
  let width: number;
  if (cachedMeasureCtx) {
    cachedMeasureCtx.font = `${fontSpec} ${cachedFontFamily}`;
    let emojiCount = 0;
    for (const ch of text) {
      if ((ch.codePointAt(0) || 0) > 0xffff) emojiCount++;
    }
    width = cachedMeasureCtx.measureText(text).width + emojiCount * 4;
  } else {
    width = Array.from(text).reduce((sum, ch) => sum + ((ch.codePointAt(0) || 0) > 0xff ? 13 : 7.5), 0);
  }
  if (textWidthCache.size > 4000) textWidthCache.clear();
  textWidthCache.set(cacheKey, width);
  return width;
}

function isSamePromptVersions(a?: FlowRow['promptVersions'], b?: FlowRow['promptVersions']): boolean {
  if (a === b) return true;
  const aLen = a?.length || 0;
  const bLen = b?.length || 0;
  if (aLen !== bLen) return false;
  if (aLen === 0) return true;
  for (let i = 0; i < aLen; i++) {
    const x = a![i];
    const y = b![i];
    if (x.version !== y.version || x.prompt !== y.prompt || x.createdAt !== y.createdAt || x.note !== y.note) {
      return false;
    }
  }
  return true;
}

function isSameVideoPromptVersions(a?: FlowRow['videoPromptVersions'], b?: FlowRow['videoPromptVersions']): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : EMPTY_STR_ARRAY;
  const bKeys = b ? Object.keys(b) : EMPTY_STR_ARRAY;
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    const x = a![k];
    const y = b![k];
    if (!y || x.version !== y.version || x.prompt !== y.prompt || x.createdAt !== y.createdAt) {
      return false;
    }
  }
  return true;
}

function isSameTaskTabs(a?: FlowPoolState['taskTabs'], b?: FlowPoolState['taskTabs']): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.materialDir !== y.materialDir ||
      x.currentBatchSubdir !== y.currentBatchSubdir ||
      x.running !== y.running ||
      x.paused !== y.paused ||
      x.total !== y.total ||
      x.pending !== y.pending ||
      x.runningCount !== y.runningCount ||
      x.done !== y.done ||
      x.failed !== y.failed ||
      x.forceRegen !== y.forceRegen ||
      x.missing !== y.missing ||
      x.vkReturnPending !== y.vkReturnPending ||
      x.vkReturnRunning !== y.vkReturnRunning ||
      x.targetRounds !== y.targetRounds ||
      x.currentRound !== y.currentRound ||
      x.multiRoundMode !== y.multiRoundMode
    ) {
      return false;
    }
  }
  return true;
}

function isSameFlowRow(a: FlowRow, b: FlowRow): boolean {
  if (a === b) return true;
  const aOutLen = a.outputPaths?.length || 0;
  const bOutLen = b.outputPaths?.length || 0;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.message === b.message &&
    a.outputPath === b.outputPath &&
    aOutLen === bOutLen &&
    (aOutLen === 0 || a.outputPaths![aOutLen - 1] === b.outputPaths![bOutLen - 1]) &&
    a.updatedAt === b.updatedAt &&
    a.roundDone === b.roundDone &&
    a.roundTarget === b.roundTarget &&
    a.attempts === b.attempts &&
    a.uploadAttempts === b.uploadAttempts &&
    (a.uploadFailedAccountIds?.length || 0) === (b.uploadFailedAccountIds?.length || 0) &&
    a.accountId === b.accountId &&
    a.accountEmail === b.accountEmail &&
    a.reviewStatus === b.reviewStatus &&
    a.rejectedOutputPath === b.rejectedOutputPath &&
    a.vkDeliveredAt === b.vkDeliveredAt &&
    a.vkReturnState === b.vkReturnState &&
    a.vkUpdatedPrompt === b.vkUpdatedPrompt &&
    a.vkUpdatedImage === b.vkUpdatedImage &&
    a.imagePath === b.imagePath &&
    a.flippedPath === b.flippedPath &&
    a.uploadName === b.uploadName &&
    a.imageName === b.imageName &&
    a.endImageName === b.endImageName &&
    a.endImagePath === b.endImagePath &&
    a.endFlippedPath === b.endFlippedPath &&
    a.endUploadName === b.endUploadName &&
    a.mode === b.mode &&
    a.groupName === b.groupName &&
    a.prompt === b.prompt &&
    a.spokenScript === b.spokenScript &&
    a.forceRegenerate === b.forceRegenerate &&
    a.pendingRegenAfterRun === b.pendingRegenAfterRun &&
    a.replaceOld === b.replaceOld &&
    a.regenCount === b.regenCount &&
    a.activePromptVersion === b.activePromptVersion &&
    isSamePromptVersions(a.promptVersions, b.promptVersions) &&
    isSameVideoPromptVersions(a.videoPromptVersions, b.videoPromptVersions)
  );
}

/** 复用未发生实质变化的子结构引用，避免状态广播导致全量 useMemo 与表格单元重算；并原生支持主进程增量 delta 广播 */
function mergeFlowStatePreservingRefs(prev: FlowPoolState | null, next: FlowPoolState): FlowPoolState {
  if (!prev) return next;
  let rows = next.rows;
  if (next.rowsIsDelta) {
    if (
      prev.activeTaskTabId === next.activeTaskTabId &&
      Array.isArray(prev.rows) &&
      (next.rowsTotalCount == null || prev.rows.length === next.rowsTotalCount)
    ) {
      const patches = Array.isArray(next.rows) ? next.rows : [];
      if (patches.length === 0) {
        rows = prev.rows;
      } else {
        const patchById = new Map<string, FlowRow>();
        for (const p of patches) {
          if (p && p.id) patchById.set(p.id, p);
        }
        let anyChanged = false;
        const mergedRows = new Array<FlowRow>(prev.rows.length);
        for (let i = 0; i < prev.rows.length; i++) {
          const oldRow = prev.rows[i];
          const patch = patchById.get(oldRow.id);
          if (!patch) {
            mergedRows[i] = oldRow;
            continue;
          }
          const merged: FlowRow = (patch as any)._promptOmitted
            ? {
                ...patch,
                prompt: oldRow.prompt,
                spokenScript: oldRow.spokenScript,
                promptVersions: oldRow.promptVersions,
                videoPromptVersions: oldRow.videoPromptVersions,
              }
            : patch;
          delete (merged as any)._promptOmitted;
          if (isSameFlowRow(oldRow, merged)) {
            mergedRows[i] = oldRow;
          } else {
            mergedRows[i] = merged;
            anyChanged = true;
          }
        }
        rows = anyChanged ? mergedRows : prev.rows;
      }
    } else {
      // Tab 或行数尚未对齐时暂保留 prev.rows，由外层监听自动拉一次全量对齐
      rows = prev.rows;
    }
  } else if (prev.activeTaskTabId === next.activeTaskTabId && Array.isArray(prev.rows) && Array.isArray(next.rows)) {
    if (prev.rows.length === next.rows.length) {
      let anyChanged = false;
      const mergedRows = new Array<FlowRow>(next.rows.length);
      for (let i = 0; i < next.rows.length; i++) {
        if (isSameFlowRow(prev.rows[i], next.rows[i])) {
          mergedRows[i] = prev.rows[i];
        } else {
          mergedRows[i] = next.rows[i];
          anyChanged = true;
        }
      }
      rows = anyChanged ? mergedRows : prev.rows;
    }
  }

  let slots = next.slots;
  if (Array.isArray(prev.slots) && Array.isArray(next.slots) && prev.slots.length === next.slots.length) {
    let sameSlots = true;
    for (let i = 0; i < next.slots.length; i++) {
      const a = prev.slots[i];
      const b = next.slots[i];
      if (
        a.accountId !== b.accountId ||
        a.phase !== b.phase ||
        a.pluginConnected !== b.pluginConnected ||
        a.points !== b.points ||
        a.assignedTotal !== b.assignedTotal ||
        a.doneCount !== b.doneCount ||
        a.failCount !== b.failCount ||
        a.returnedCount !== b.returnedCount ||
        a.message !== b.message ||
        a.rowIds.length !== b.rowIds.length ||
        a.failReasons.length !== b.failReasons.length
      ) {
        sameSlots = false;
        break;
      }
    }
    if (sameSlots) slots = prev.slots;
  }

  let accountRecords = next.accountRecords;
  if (next.accountRecordsOmitted && prev.accountRecords) {
    accountRecords = prev.accountRecords;
  } else if (prev.accountRecords && next.accountRecords) {
    const prevKeys = Object.keys(prev.accountRecords);
    const nextKeys = Object.keys(next.accountRecords);
    if (prevKeys.length === nextKeys.length) {
      let sameRecs = true;
      for (let i = 0; i < nextKeys.length; i++) {
        const k = Number(nextKeys[i]);
        const a = prev.accountRecords[k];
        const b = next.accountRecords[k];
        if (
          !a ||
          a.lastPoints !== b.lastPoints ||
          a.pointsResetTime !== b.pointsResetTime ||
          a.lastUsedAt !== b.lastUsedAt ||
          a.lastRunAt !== b.lastRunAt ||
          a.exhaustedAt !== b.exhaustedAt ||
          a.totalGenerated !== b.totalGenerated ||
          a.dayKey !== b.dayKey ||
          a.dayGenerated !== b.dayGenerated ||
          a.abnormalCount !== b.abnormalCount ||
          a.lastAbnormalAt !== b.lastAbnormalAt ||
          a.lastAbnormalDay !== b.lastAbnormalDay ||
          a.abnormalRelieved !== b.abnormalRelieved ||
          a.abnormalRelievedAt !== b.abnormalRelievedAt ||
          a.lastProjectUrl !== b.lastProjectUrl ||
          a.imageDayKey !== b.imageDayKey ||
          a.imageDayGenerated !== b.imageDayGenerated ||
          a.imageTotalGenerated !== b.imageTotalGenerated ||
          a.imageExhaustedAt !== b.imageExhaustedAt ||
          a.lastImageProjectUrl !== b.lastImageProjectUrl
        ) {
          sameRecs = false;
          break;
        }
      }
      if (sameRecs) accountRecords = prev.accountRecords;
    }
  }

  let accountStates = next.accountStates;
  if (prev.accountStates && next.accountStates) {
    const prevKeys = Object.keys(prev.accountStates);
    const nextKeys = Object.keys(next.accountStates);
    if (prevKeys.length === nextKeys.length) {
      let sameStates = true;
      for (let i = 0; i < nextKeys.length; i++) {
        const k = Number(nextKeys[i]);
        const a = prev.accountStates[k];
        const b = next.accountStates[k];
        if (
          !a ||
          a.state !== b.state ||
          a.message !== b.message ||
          a.points !== b.points ||
          a.assignedCount !== b.assignedCount ||
          a.doneCount !== b.doneCount ||
          a.failCount !== b.failCount ||
          a.returnedCount !== b.returnedCount ||
          (a.failReasons?.length || 0) !== (b.failReasons?.length || 0)
        ) {
          sameStates = false;
          break;
        }
      }
      if (sameStates) accountStates = prev.accountStates;
    }
  }

  let logs = next.logs;
  if (
    Array.isArray(prev.logs) &&
    Array.isArray(next.logs) &&
    prev.logs.length === next.logs.length &&
    (prev.logs.length === 0 ||
      (prev.logs[prev.logs.length - 1]?.ts === next.logs[next.logs.length - 1]?.ts &&
        prev.logs[prev.logs.length - 1]?.text === next.logs[next.logs.length - 1]?.text))
  ) {
    logs = prev.logs;
  }

  const taskTabsSame = isSameTaskTabs(prev.taskTabs, next.taskTabs);
  const taskTabs = taskTabsSame ? prev.taskTabs : next.taskTabs;

  if (
    rows === prev.rows &&
    slots === prev.slots &&
    accountRecords === prev.accountRecords &&
    accountStates === prev.accountStates &&
    logs === prev.logs &&
    taskTabsSame &&
    prev.running === next.running &&
    prev.paused === next.paused &&
    prev.anyTabRunning === next.anyTabRunning &&
    prev.activeTaskTabId === next.activeTaskTabId &&
    prev.currentTaskOutputDir === next.currentTaskOutputDir &&
    prev.serverError === next.serverError &&
    prev.consecutiveFailures === next.consecutiveFailures &&
    prev.strayClients === next.strayClients &&
    prev.alert?.ts === next.alert?.ts &&
    prev.lastVkReturnReceipt?.ts === next.lastVkReturnReceipt?.ts &&
    prev.settings?.generateRounds === next.settings?.generateRounds &&
    prev.settings?.multiRoundMode === next.settings?.multiRoundMode
  ) {
    return prev;
  }

  return {
    ...next,
    rows,
    slots,
    accountRecords,
    accountStates,
    logs,
    taskTabs,
  };
}

/** 报警声：触发时只响三声，不再循环一直响 */
function useAlarmSound(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let ctx: AudioContext | null = null;
    try { ctx = new AudioContext(); } catch { return; }
    [0, 0.3, 0.6].forEach((t) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(ctx!.destination);
      osc.start(ctx!.currentTime + t);
      osc.stop(ctx!.currentTime + t + 0.18);
    });
    const timer = setTimeout(() => {
      try { ctx?.close(); } catch { }
    }, 1500);
    return () => {
      clearTimeout(timer);
      try { ctx?.close(); } catch { }
    };
  }, [active]);
}

/** 提示音（纯音调，不是语音）：kind=done 全部完成 / partial 账号用完还有剩余 / fail 全部失败 */
function playChime(kind: 'done' | 'partial' | 'fail') {
  let ctx: AudioContext | null = null;
  try { ctx = new AudioContext(); } catch { return; }
  const seq: Array<[number, number, OscillatorType]> =
    kind === 'done' ? [[523, 0, 'sine'], [659, 0.18, 'sine'], [784, 0.36, 'sine'], [1047, 0.54, 'sine']]
      : kind === 'partial' ? [[784, 0, 'triangle'], [523, 0.3, 'triangle'], [784, 0.9, 'triangle'], [523, 1.2, 'triangle']]
        : [[440, 0, 'square'], [330, 0.3, 'square'], [440, 0.8, 'square'], [330, 1.1, 'square'], [440, 1.6, 'square'], [330, 1.9, 'square']];
  for (const [freq, at, type] of seq) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    const t = ctx.currentTime + at;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(type === 'square' ? 0.12 : 0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.3);
  }
  setTimeout(() => { try { ctx?.close(); } catch { } }, 3000);
}

export default function FlowPool() {
  const miniSwitcher = useMiniSwitcher();
  const [state, setState] = useState<FlowPoolState | null>(null);
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [accountView, setAccountView] = useState<string>('all');
  const [pinActive, setPinActive] = useState<boolean>(false);
  const [search, setSearch] = useState('');
  const [subTagsInclude, setSubTagsInclude] = useState<string[]>([]);
  const [subTagsExclude, setSubTagsExclude] = useState<string[]>([]);
  const [timeFilter, setTimeFilter] = useState<string>('all');
  const [timeBasis, setTimeBasis] = useState<'pool' | 'any'>(() => (localStorage.getItem('flowPool_timeBasis') === 'any' ? 'any' : 'pool'));
  const [pointsFilter, setPointsFilter] = useState<string>('all');
  const [outputFilter, setOutputFilter] = useState<string>('all');
  const [abnormalFilter, setAbnormalFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<string>('default');
  const [rowFilter, setRowFilter] = useState<string>('all');
  const [rowGroupMode, setRowGroupMode] = useState<'group' | 'flat'>(() => (localStorage.getItem('flowPool_rowGroupMode') === 'flat' ? 'flat' : 'group'));
  const [activeRowGroup, setActiveRowGroup] = useState<string>('');
  const [rowGroupSearch, setRowGroupSearch] = useState('');
  const [vkBatches, setVkBatches] = useState<Array<{ path: string; name: string; groups: string[] }>>([]);
  const [showAllHistoricalVkBatches, setShowAllHistoricalVkBatches] = useState<boolean>(false);
  const [expandedVkBatchPaths, setExpandedVkBatchPaths] = useState<Record<string, boolean>>({});
  const [vkBatchKeyword, setVkBatchKeyword] = useState<string>('');
  const refreshVkBatches = useCallback(() => {
    IPC.send('flowPoolGetVkBatches').then((batches) => {
      setVkBatches(batches);
    }).catch(() => {});
  }, []);
  const [rowGroupStatus, setRowGroupStatus] = useState<
    | 'all'
    | 'vk_returned'
    | 'has_rejected_video'
    | 'incomplete'
    | 'review_pending'
    | 'approved'
    | 'vk'
    | 'reviewed'
    | 'reviewing'
    | 'generated'
    | 'running'
  >('all');
  const [settingsDrawerOpen, setSettingsDrawerOpen] = useState<boolean>(false);
  const [startFromBeginning, setStartFromBeginning] = useState<boolean>(false);
  const [selectedRowKeys, setSelectedRowKeys] = useState<React.Key[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [mainTabKey, setMainTabKey] = useState<string>('rows');
  const [rowPage, setRowPage] = useState<number>(1);
  const [rowPageSize, setRowPageSize] = useState<number>(() => Number(localStorage.getItem('flowPool_rowPageSize_v2')) || 20);
  const [accountPage, setAccountPage] = useState<number>(1);
  const [accountPageSize, setAccountPageSize] = useState<number>(() => Math.min(100, Number(localStorage.getItem('flowPool_accountPageSize')) || 50));
  const [busy, setBusy] = useState(false);
  const [pastePreview, setPastePreview] = useState<{ rows: ReturnType<typeof parseToolkitGrid>['rows']; format: string } | null>(null);
  const [appendUnmatchedOnProblem, setAppendUnmatchedOnProblem] = useState<boolean>(false);
  const [pasteScriptFilter, setPasteScriptFilter] = useState<'all' | 'script_changed' | 'script_same' | 'unmatched'>('all');
  const [pasteSuiteFilter, setPasteSuiteFilter] = useState<string>('');
  const [onlyMarkScriptChanged, setOnlyMarkScriptChanged] = useState<boolean>(false);
  const [keepOldOnPaste, setKeepOldOnPaste] = useState<boolean>(true);
  const [visualReviewOpen, setVisualReviewOpen] = useState<boolean>(false);
  const [detectedReviewDir, setDetectedReviewDir] = useState('');
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renamingTabName, setRenamingTabName] = useState<string>('');
  const settingsTimer = useRef<any>(null);
  const pendingPatch = useRef<Partial<FlowPoolSettings>>({});
  const [localSettings, setLocalSettings] = useState<FlowPoolSettings | null>(null);

  const syncServerSettingsFields = useCallback((prev: FlowPoolSettings | null, nextSettings?: FlowPoolSettings): FlowPoolSettings | null => {
    if (!nextSettings) return prev;
    if (!prev) return nextSettings;
    const nextMat = nextSettings.materialDir ?? '';
    const nextSub = nextSettings.currentBatchSubdir ?? '';
    const nextRounds = nextSettings.generateRounds ?? 1;
    const nextRoundMode = nextSettings.multiRoundMode ?? 'by_round';
    const nextKind = nextSettings.workbenchKind ?? 'video';
    const kindChanged = (prev.workbenchKind ?? 'video') !== nextKind;
    if (
      !kindChanged &&
      prev.materialDir === nextMat &&
      prev.currentBatchSubdir === nextSub &&
      (prev.generateRounds ?? 1) === nextRounds &&
      (prev.multiRoundMode ?? 'by_round') === nextRoundMode &&
      prev.accountPoolsByKind === nextSettings.accountPoolsByKind
    ) {
      return prev;
    }
    return {
      ...prev,
      materialDir: nextMat,
      currentBatchSubdir: nextSub,
      generateRounds: nextRounds,
      multiRoundMode: nextRoundMode,
      workbenchKind: nextKind,
      accountPoolsByKind: nextSettings.accountPoolsByKind ?? prev.accountPoolsByKind,
      ...(kindChanged
        ? {
            enabledGroups: nextSettings.enabledGroups,
            excludedGroups: nextSettings.excludedGroups,
            accountBatches: nextSettings.accountBatches,
            activeBatchId: nextSettings.activeBatchId,
            accountIds: nextSettings.accountIds,
            lastLaunchedAccountId: nextSettings.lastLaunchedAccountId,
          }
        : {}),
    };
  }, []);

  const refresh = useCallback(async () => {
    const s = await IPC.send('flowPoolGetState');
    setState((prev) => mergeFlowStatePreservingRefs(prev, s));
    setLocalSettings((prev) => syncServerSettingsFields(prev, s?.settings));
    refreshVkBatches();
  }, [refreshVkBatches, syncServerSettingsFields]);

  const handleChangeGenerateRounds = useCallback((v: number) => {
    const nextRounds = Math.max(1, Number(v) || 1);
    setLocalSettings((prev) => (prev ? { ...prev, generateRounds: nextRounds } : prev));
    IPC.send('flowPoolUpdateSettings', { generateRounds: nextRounds }).then(refresh);
  }, [refresh]);

  const handleChangeMultiRoundMode = useCallback((v: string) => {
    const nextMode: 'by_round' | 'by_clip' = v === 'by_clip' ? 'by_clip' : 'by_round';
    setLocalSettings((prev) => (prev ? { ...prev, multiRoundMode: nextMode } : prev));
    IPC.send('flowPoolUpdateSettings', { multiRoundMode: nextMode }).then(refresh);
  }, [refresh]);

  const loadAccounts = useCallback(async () => {
    try {
      const list: any[] = await (window as any).db.Account.getAllAccounts();
      const ids = list.map((a) => a.id);
      const meta = ids.length ? await IPC.send('getAccountMeta', ids) : {};
      const items: AccountItem[] = list.map((a) => {
        const m = meta?.[a.id];
        const groupOpenTimes = m?.lastOpenTimeByGroup ? Object.values(m.lastOpenTimeByGroup as Record<string, number>) : [];
        const lastOpenedAt = Math.max(Number(a.lastOpenedTimestamp) || 0, ...groupOpenTimes.map((v) => Number(v) || 0));
        const rawTags = [...stripOrdTags(m?.tags || []), ...((m?.badges || []).filter(Boolean))];
        return {
          id: a.id,
          email: a.email,
          tags: Array.from(new Set(rawTags)),
          order: getOrderFromMeta(m),
          lastOpenedAt: lastOpenedAt > 0 ? lastOpenedAt : undefined,
          note: m?.note ? String(m.note).replace(/<[^>]*>/g, '').trim() : undefined,
        };
      });
      items.sort((a, b) => {
        const oa = a.order ?? Number.MAX_SAFE_INTEGER;
        const ob = b.order ?? Number.MAX_SAFE_INTEGER;
        return oa !== ob ? oa - ob : a.id - b.id;
      });
      setAccounts(items);
    } catch (e) {
      console.error(e);
    }
  }, []);

  useEffect(() => {
    refresh();
    loadAccounts();
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleLoadAccounts = () => {
      if (reloadTimer) return;
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        void loadAccounts();
      }, 250);
    };
    let resyncTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleFullResync = () => {
      if (resyncTimer) return;
      resyncTimer = setTimeout(() => {
        resyncTimer = null;
        void refresh();
      }, 300);
    };
    const off1 = IPC.on('flowPoolStateChange', (s) => {
      setState((prev) => {
        if (
          s?.rowsIsDelta &&
          (!prev ||
            prev.activeTaskTabId !== s.activeTaskTabId ||
            (s.rowsTotalCount != null && (prev.rows?.length || 0) !== s.rowsTotalCount))
        ) {
          scheduleFullResync();
          return prev;
        }
        return mergeFlowStatePreservingRefs(prev, s);
      });
      if (s?.settings) {
        setLocalSettings((prev) => syncServerSettingsFields(prev, s.settings));
      }
    });
    const off2 = IPC.on('accountDataChange', scheduleLoadAccounts);
    const off3 = IPC.on('accountMetaChange', scheduleLoadAccounts);
    let lastFocusRefreshAt = 0;
    const onWinFocus = () => {
      const nowMs = Date.now();
      if (nowMs - lastFocusRefreshAt < 15_000) return;
      lastFocusRefreshAt = nowMs;
      IPC.send('flowPoolRefreshImages').catch(() => { });
    };
    window.addEventListener('focus', onWinFocus);
    return () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      if (resyncTimer) clearTimeout(resyncTimer);
      off1();
      off2();
      off3();
      window.removeEventListener('focus', onWinFocus);
    };
  }, [refresh, loadAccounts]);

  useAlarmSound(!!state?.alert);
  // 一轮运行结束（全部完成 / 账号用完 / 全部失败）时播放提示音
  const prevRunningRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!state) return;
    const was = prevRunningRef.current;
    prevRunningRef.current = state.running;
    if (was && !state.running) {
      const rows = state.rows || [];
      const done = rows.filter((r) => r.status === 'done').length;
      const failed = rows.filter((r) => r.status === 'failed').length;
      const left = rows.filter((r) => r.status === 'pending' && !isRowMissingAssetsUi(r, (state.settings?.workbenchKind || 'video') as FlowWorkbenchKind, state.settings?.rhModule, state.settings?.rhDefaultAudioPath)).length;
      if (!done && failed) playChime('fail');
      else if (left) playChime('partial');
      else playChime('done');
    }
  }, [state?.running]);

  const settings = localSettings || state?.settings;
  const workbenchKind: FlowWorkbenchKind = (settings?.workbenchKind || 'video') as FlowWorkbenchKind;
  const isFlowVideoMode = workbenchKind === 'video';
  const isFlowImageMode = workbenchKind === 'image';
  const isGptImageMode = workbenchKind === 'gpt_image';
  const isDolaVideoMode = workbenchKind === 'dola_video';
  const isRhVideoMode = workbenchKind === 'rh_video';
  const isImageMode = isFlowImageMode || isGptImageMode;
  const allowZeroRefMode = isImageMode || isDolaVideoMode;
  const isFirefoxImageEngine = isFlowImageMode && (settings?.imageBrowserEngine || 'chrome') === 'firefox';
  const imageConcCap = isFirefoxImageEngine ? 20 : 10;
  const activeMaxConcurrent = isFlowImageMode
    ? Math.min(imageConcCap, Math.max(1, Number(settings?.imageMaxConcurrent ?? settings?.maxConcurrent ?? 4) || 4))
    : Math.min(10, Math.max(1, Number(settings?.maxConcurrent ?? 4) || 4));
  const activeBatchSize = isFlowImageMode
    ? Math.min(imageConcCap, Math.max(1, Number(settings?.imageBatchSize ?? settings?.imageMaxConcurrent ?? settings?.batchSize ?? 4) || 4))
    : Math.min(10, Math.max(1, Number(settings?.batchSize ?? 4) || 4));
  const activeLaneSlots = (state?.slots || []).filter((sl) => (sl.kind || 'video') === workbenchKind);

  const patchSettings = (patch: Partial<FlowPoolSettings>) => {
    setLocalSettings((prev) => {
      const base = prev || state!.settings;
      const next: FlowPoolSettings = { ...base, ...patch };
      const curKind: FlowWorkbenchKind = (next.workbenchKind || 'video') as FlowWorkbenchKind;
      if (
        patch.accountIds !== undefined ||
        patch.enabledGroups !== undefined ||
        patch.excludedGroups !== undefined ||
        patch.accountBatches !== undefined ||
        patch.activeBatchId !== undefined
      ) {
        next.accountPoolsByKind = {
          ...(base.accountPoolsByKind || {}),
          [curKind]: {
            enabledGroups: next.enabledGroups || [],
            excludedGroups: next.excludedGroups || [],
            accountBatches: next.accountBatches || [],
            activeBatchId: next.activeBatchId || 'batch_1',
            accountIds: next.accountIds || [],
            lastLaunchedAccountId: next.lastLaunchedAccountId || 0,
          },
        };
      }
      return next;
    });
    if (settingsTimer.current) clearTimeout(settingsTimer.current);
    pendingPatch.current = { ...pendingPatch.current, ...patch };
    settingsTimer.current = setTimeout(() => {
      const merged = pendingPatch.current;
      pendingPatch.current = {};
      settingsTimer.current = null;
      IPC.send('flowPoolUpdateSettings', merged).catch(() => { });
    }, 400);
  };

  const flushSettings = useCallback(async () => {
    if (settingsTimer.current) {
      clearTimeout(settingsTimer.current);
      settingsTimer.current = null;
      const merged = pendingPatch.current;
      pendingPatch.current = {};
      await IPC.send('flowPoolUpdateSettings', merged);
    }
  }, []);

  const run = useCallback(async (fn: () => Promise<any>, okMsg?: string | ((r: any) => string)) => {
    setBusy(true);
    try {
      await flushSettings();
      const r = await fn();
      const msg = typeof okMsg === 'function' ? okMsg(r) : okMsg;
      if (msg) message.success(msg);
      return r;
    } catch {
      return null;
    } finally {
      setBusy(false);
      refresh();
    }
  }, [flushSettings, refresh]);

  // ───────── 粘贴
  const handleClipboard = async (html: string, text: string) => {
    const grid = clipboardToGrid(html, text);
    const parsed = parseToolkitGrid(grid);
    if (!parsed.rows.length) {
      message.warning('剪贴板里没有识别到表格数据，请在 AI 创作工具包的「图＋词交付表格」里复制后再粘贴');
      return;
    }
    // 若仅复制了单列描述词且行数与当前任务表完全一致，按行序自动绑定图片名与片段名以便直接版本对比
    const isSinglePromptColumn =
      parsed.rows.every((r) => !r.imageName && !r.groupName && Boolean(r.prompt)) &&
      rows.length > 0 &&
      parsed.rows.length === rows.length;
    const normalizedParsed = isSinglePromptColumn
      ? {
          format: `${parsed.format}（已按行序自动对应当前 ${rows.length} 条任务）`,
          rows: parsed.rows.map((r, idx) => ({
            ...r,
            imageName: rows[idx].imageName,
            groupName: rows[idx].groupName,
          })),
        }
      : parsed;
    setPasteScriptFilter('all');
    setPasteSuiteFilter('');
    setOnlyMarkScriptChanged(false);
    setKeepOldOnPaste(true);
    setPastePreview(normalizedParsed);
  };

  const pasteFromClipboard = async () => {
    const { html, text } = await IPC.send('flowPoolReadClipboard');
    handleClipboard(html, text);
  };

  const [scriptStoreVer, setScriptStoreVer] = useState(0);
  useEffect(() => {
    const onScriptStoreChange = () => setScriptStoreVer((v) => v + 1);
    window.addEventListener(SPOKEN_SCRIPT_EVENT, onScriptStoreChange);
    return () => window.removeEventListener(SPOKEN_SCRIPT_EVENT, onScriptStoreChange);
  }, []);

  const confirmPaste = async (mode: 'replace' | 'append') => {
    if (!pastePreview) return;
    const pRows = pastePreview.rows;
    const curTabId = state?.activeTaskTabId;
    savePastedSpokenScripts(state?.rows || [], pRows, curTabId, mode);
    setPastePreview(null);
    const ipcRows = pRows.map((r) => ({
      imageName: r.imageName,
      ...(r.endImageName ? { endImageName: r.endImageName } : {}),
      ...(r.extraImageNames?.length ? { extraImageNames: r.extraImageNames } : {}),
      groupName: r.groupName,
      prompt: r.prompt,
      ...(r.spokenScript ? { spokenScript: r.spokenScript } : {}),
    }));
    const replaceOpts =
      mode === 'replace' && rows.length > 0
        ? {
            keepOldVideo: keepOldOnPaste,
            preserveSpokenScript: keepOldOnPaste,
            promptNote: '整批替换新版',
          }
        : undefined;
    await run(
      () => IPC.send('flowPoolSetRows', ipcRows, mode, replaceOpts),
      (r) =>
        replaceOpts && pasteMatchAnalysis.promptChangedCount > 0
          ? `🧬 已导入新版描述词（共 ${r.total} 行 · ${keepOldOnPaste ? '已保留历史版本与旧片对比' : '将覆盖旧视频'}）`
          : `已导入 ${r.added} 行（共 ${r.total} 行）`,
    );
  };

  const confirmBatchReplacePromptVersion = async (autoStart: boolean) => {
    if (!pastePreview) return;
    const pRows = pastePreview.rows;
    savePastedSpokenScripts(state?.rows || [], pRows, state?.activeTaskTabId, 'problem');
    setPastePreview(null);
    await run(
      async () => {
        const res = await IPC.send('flowPoolMarkProblemRows', pRows, {
          appendUnmatched: false,
          autoStart,
          keepOldVideo: keepOldOnPaste,
          onlyChangedPrompts: true,
          preserveSpokenScript: true,
          promptNote: '整批换词版本',
        });
        const targetIds = [...(res?.matchedIds || []), ...(res?.addedIds || [])];
        if (targetIds.length > 0) {
          setSelectedRowKeys(targetIds);
        }
        return res;
      },
      (r) =>
        autoStart
          ? `🚀 已将 ${r.matchedCount} 条更新为新版描述词（保留历史版本${keepOldOnPaste ? '与旧版视频对比' : ''}）并开始重新生成`
          : `🧬 已将 ${r.matchedCount} 条更新为新版描述词并标为「待重新生成」（保留历史版本${keepOldOnPaste ? '与旧版视频对比' : ''}）`,
    );
  };

  const confirmUpdateVersionOnly = async () => {
    if (!pastePreview) return;
    const pRows = pastePreview.rows;
    savePastedSpokenScripts(state?.rows || [], pRows, state?.activeTaskTabId, 'problem');
    setPastePreview(null);
    await run(
      () => IPC.send('flowPoolMarkProblemRows', pRows, {
        updateOnly: true,
        preserveSpokenScript: true,
        promptNote: '整批替换新版',
      }),
      (r) => `🧬 已更新 ${r.matchedCount} 条匹配任务的新版内容（${r.updatedPromptCount} 条描述词、${r.updatedImageCount} 条图片）；任务状态和重跑标记保持不变`,
    );
  };

  const confirmMarkProblemRows = async (
    autoStart: boolean,
    overrideRows?: ReturnType<typeof parseToolkitGrid>['rows'],
  ) => {
    if (!pastePreview) return;
    const pRows = overrideRows ?? pastePreview.rows;
    const appendUnmatched = appendUnmatchedOnProblem;
    savePastedSpokenScripts(state?.rows || [], pRows, state?.activeTaskTabId, 'problem');
    setPastePreview(null);
    await run(
      async () => {
        const res = await IPC.send('flowPoolMarkProblemRows', pRows, {
          appendUnmatched,
          autoStart,
          keepOldVideo: keepOldOnPaste,
          preserveSpokenScript: keepOldOnPaste,
        });
        const targetIds = [...(res?.matchedIds || []), ...(res?.addedIds || [])];
        if (targetIds.length > 0) {
          setSelectedRowKeys(targetIds);
        }
        return res;
      },
      (r) =>
        autoStart
          ? `🚀 已匹配并开始重新生成 ${r.matchedCount + r.addedCount} 个问题片段（未勾选任务不生成）`
          : `⚠️ 已匹配标记 ${r.matchedCount} 个任务为「片段有问题 · 待重新生成」${r.addedCount ? `（另新增 ${r.addedCount} 条）` : ''}${r.updatedPromptCount ? `，同步更新描述词 ${r.updatedPromptCount} 条` : ''}，并已自动仅勾选这些任务`,
    );
  };

  const confirmSyncSpokenScriptsOnly = () => {
    if (!pastePreview) return;
    const pRows = pastePreview.rows;
    const res = savePastedSpokenScripts(state?.rows || [], pRows, state?.activeTaskTabId, 'sync_only');
    setPastePreview(null);
    message.success(
      `📋 已为 ${res.updatedCount} 条任务补充/更新独立文案列（共匹配 ${res.matchedCount} 条 · 未改动任何成片与生成状态）`,
    );
  };

  const [vkStatus, setVkStatus] = useState<{
    connected: boolean;
    mode?: 'dev' | 'packaged';
    port?: number;
    taskCount?: number;
    hedraPort?: number;
    instances?: Array<{
      instanceId: string;
      mode: 'dev' | 'packaged';
      port?: number;
      taskCount?: number;
      taskNames?: string[];
      label: string;
    }>;
  }>({ connected: false });

  const [vkTarget, setVkTarget] = useState<string>(
    () => localStorage.getItem('flowPool_vkTarget') || 'ask',
  );
  const [vkTargetPickerModal, setVkTargetPickerModal] = useState<{
    opts?: {
      scope?: 'all' | 'suite' | 'selected' | 'approved';
      suiteName?: string;
      rowIds?: string[];
      folderMode?: 'suite' | 'selected_assets';
      vkBatchPath?: string;
      autoAnalyze?: boolean;
    };
  } | null>(null);

  const handleChangeVkTarget = useCallback((val: string) => {
    setVkTarget(val);
    localStorage.setItem('flowPool_vkTarget', val);
  }, []);

  const formatVkStatusLabel = useCallback((st: typeof vkStatus) => {
    if (!st.connected) return '⚪ VK 未启动（点推送自动唤醒）';
    const inst =
      Array.isArray(st.instances) && st.instances.length > 0
        ? st.instances
        : [
            {
              instanceId: st.mode || 'dev',
              mode: st.mode || 'dev',
              taskCount: st.taskCount,
              label: st.mode === 'dev' ? '开发版' : '打包版',
            },
          ];
    if (inst.length > 1) {
      const desc = inst
        .map(
          (i) =>
            `${i.mode === 'dev' ? '开发版' : '打包版'}${typeof i.taskCount === 'number' ? `(${i.taskCount}套)` : ''}`,
        )
        .join(' + ');
      return `🟢 VK 已连线 ${inst.length} 个窗口（${desc}）`;
    }
    const one = inst[0];
    return `🟢 VK 已连线（${one.mode === 'dev' ? '开发版' : '打包版'}${typeof one.taskCount === 'number' ? ` · ${one.taskCount} 套` : ''}）`;
  }, []);

  const refreshVkStatus = useCallback(
    (showToast = false) => {
      IPC.send('flowPoolGetVkBridgeStatus')
        .then((res) => {
          if (res) {
            setVkStatus((prev) => (JSON.stringify(prev) === JSON.stringify(res) ? prev : res));
            if (showToast) {
              if (res.connected) {
                message.success(formatVkStatusLabel(res));
              } else {
                message.info('⚪ 当前未检测到运行中的 VideoKit，点击推送按钮将自动唤醒并载入');
              }
            }
          }
        })
        .catch(() => {});
    },
    [formatVkStatusLabel],
  );

  useEffect(() => {
    refreshVkStatus(false);
    const t = setInterval(() => refreshVkStatus(false), 3500);
    return () => clearInterval(t);
  }, [refreshVkStatus]);

  const vkPushRequestRef = useRef(false);
  const vkPushStatusRef = useRef(false);

  const executePushToVk = async (
    opts?: {
      scope?: 'all' | 'suite' | 'selected' | 'approved';
      suiteName?: string;
      rowIds?: string[];
      folderMode?: 'suite' | 'selected_assets';
      vkBatchPath?: string;
      autoAnalyze?: boolean;
    },
    chosenTarget = vkTarget,
    statusSnapshot = vkStatus,
  ) => {
    if (vkPushRequestRef.current) return;
    vkPushRequestRef.current = true;
    try {
    const instList = statusSnapshot.instances || [];
    let targetInstanceId: string | undefined;
    let targetMode: 'dev' | 'packaged' | 'all' | undefined;
    let targetPort: number | undefined;
    let targetDesc = '';

    if (chosenTarget === 'all') {
      targetInstanceId = 'all';
      targetMode = 'all';
      targetDesc = '全部已开 VK 窗口';
    } else if (chosenTarget === 'mode:dev') {
      targetMode = 'dev';
      const found = instList.find((i) => i.mode === 'dev');
      targetInstanceId = found?.instanceId || 'dev';
      targetPort = found?.port;
      targetDesc = 'VK 开发版';
    } else if (chosenTarget === 'mode:packaged') {
      targetMode = 'packaged';
      const found = instList.find((i) => i.mode === 'packaged');
      targetInstanceId = found?.instanceId || 'packaged';
      targetPort = found?.port;
      targetDesc = 'VK 打包版';
    } else if (chosenTarget.startsWith('inst:')) {
      const rawId = chosenTarget.slice(5);
      const found = instList.find((i) => i.instanceId === rawId);
      if (found) {
        targetInstanceId = found.instanceId;
        targetMode = found.mode;
        targetPort = found.port;
        targetDesc = found.label;
      } else if (rawId.includes('dev')) {
        targetMode = 'dev';
        targetDesc = 'VK 开发版';
      } else if (rawId.includes('packaged')) {
        targetMode = 'packaged';
        targetDesc = 'VK 打包版';
      }
    } else if (instList.length === 1) {
      targetInstanceId = instList[0].instanceId;
      targetMode = instList[0].mode;
      targetPort = instList[0].port;
      targetDesc = instList[0].label;
    }

    const scriptOverrides: Record<string, string> = {};
    const curTabId = state?.activeTaskTabId;
    for (const r of state?.rows || []) {
      const exp = getExplicitSpokenScript(r, curTabId);
      if (exp) scriptOverrides[r.id] = exp;
    }

    return await run(
      async () => {
        const res = await IPC.send('flowPoolPushToVideoKit', {
          ...opts,
          targetInstanceId,
          targetMode,
          targetPort,
          ...(Object.keys(scriptOverrides).length > 0 ? { scriptOverrides } : {}),
        });
        setTimeout(() => refreshVkStatus(false), 600);
        return res;
      },
      (res) =>
        `✂️ VideoKit 已确认载入 ${res.suiteCount} 套文件夹、${res.rowCount} 条生成资料到 ${targetDesc || 'VideoKit 文案自动剪辑'}${res.receiptMessage ? `（${res.receiptMessage}）` : ''}`,
    );
    } finally { vkPushRequestRef.current = false; }
  };

  const pushToVk = async (opts?: {
    scope?: 'all' | 'suite' | 'selected' | 'approved';
    suiteName?: string;
    rowIds?: string[];
    folderMode?: 'suite' | 'selected_assets';
    vkBatchPath?: string;
    autoAnalyze?: boolean;
  }) => {
    if (vkPushStatusRef.current || vkPushRequestRef.current) return;
    vkPushStatusRef.current = true;
    try {
    let latest = vkStatus;
    try {
      const fetched = await IPC.send('flowPoolGetVkBridgeStatus');
      if (fetched) {
        latest = fetched;
        setVkStatus(fetched);
      }
    } catch { }
    const instCount = latest?.instances?.length || 0;
    // 如果用户选的是「多开时弹窗手动选」（默认），且当前检测到多于 1 个 VK 窗口，则弹出选择窗口让用户手动点选
    if (vkTarget === 'ask' && instCount > 1) {
      setVkTargetPickerModal({ opts });
      return;
    }
    return await executePushToVk(opts, vkTarget, latest);
    } finally { vkPushStatusRef.current = false; }
  };

  // ───────── 统计与图片组分标签页
  const rows = state?.rows || EMPTY_ROW_ARRAY;

  const pasteMatchAnalysis = useMemo(() => {
    const pRows = pastePreview?.rows || [];
    const normScript = normalizeScriptForCompare;
    const explicitScriptCount = pRows.filter((r) => Boolean(String(r.spokenScript || '').trim())).length;
    const getSuiteOfPasted = (groupName: string, imageName: string) => {
      const g = String(groupName || imageName || '').replace(/\.(mp4|png|jpe?g|webp|gif|bmp)$/i, '').trim();
      if (!g) return '未命名套';
      const idx = g.indexOf('-');
      return idx > 0 ? g.slice(0, idx).trim() || g : g;
    };

    if (!pRows.length || !rows.length) {
      return {
        items: pRows.map((p, rowIdx) => {
          const explicitNewScript = String(p.spokenScript || '').trim();
          const newScript = explicitNewScript || extractSpokenScriptFromPrompt(p.prompt || '');
          const newScriptSource: 'column' | 'extracted' | 'none' = explicitNewScript
            ? 'column'
            : newScript
              ? 'extracted'
              : 'none';
          return {
            rowIdx,
            p,
            suiteName: getSuiteOfPasted(p.groupName, p.imageName),
            matched: null as FlowRow | null,
            promptChanged: false,
            imageChanged: false,
            oldScript: '',
            oldScriptSource: 'none' as 'column' | 'extracted' | 'none',
            newScript,
            newScriptSource,
            scriptChanged: false,
            scriptSame: false,
            onlyPresetChanged: false,
          };
        }),
        explicitScriptCount,
        matchedExplicitScriptCount: 0,
        matchedCount: 0,
        unmatchedCount: pRows.length,
        promptChangedCount: 0,
        imageChangedCount: 0,
        scriptChangedCount: 0,
        scriptSameCount: 0,
        onlyPresetChangedCount: 0,
        suites: [] as Array<{
          suiteName: string;
          total: number;
          matched: number;
          scriptChanged: number;
          scriptSame: number;
          unmatched: number;
        }>,
      };
    }
    const usedIds = new Set<string>();
    let matchedCount = 0;
    let unmatchedCount = 0;
    let matchedExplicitScriptCount = 0;
    let promptChangedCount = 0;
    let imageChangedCount = 0;
    let scriptChangedCount = 0;
    let scriptSameCount = 0;
    let onlyPresetChangedCount = 0;
    const suiteStatMap = new Map<
      string,
      {
        suiteName: string;
        total: number;
        matched: number;
        scriptChanged: number;
        scriptSame: number;
        unmatched: number;
      }
    >();

    const items = pRows.map((p, rowIdx) => {
      const suiteName = getSuiteOfPasted(p.groupName, p.imageName);
      let sStat = suiteStatMap.get(suiteName);
      if (!sStat) {
        sStat = { suiteName, total: 0, matched: 0, scriptChanged: 0, scriptSame: 0, unmatched: 0 };
        suiteStatMap.set(suiteName, sStat);
      }
      sStat.total++;

      const explicitNewScript = String(p.spokenScript || '').trim();
      const newScript = explicitNewScript || extractSpokenScriptFromPrompt(p.prompt || '');
      const newScriptSource: 'column' | 'extracted' | 'none' = explicitNewScript
        ? 'column'
        : newScript
          ? 'extracted'
          : 'none';
      const matched = matchPastedRowToExisting(p, rows, usedIds);
      if (matched) {
        usedIds.add(matched.id);
        matchedCount++;
        sStat.matched++;
        if (explicitNewScript) matchedExplicitScriptCount++;
        const nextPrompt = String(p.prompt || '').trim();
        const promptChanged = Boolean(nextPrompt && nextPrompt !== String(matched.prompt || '').trim());
        const nextImg = String(p.imageName || '').trim();
        const imageChanged = Boolean(
          nextImg &&
            /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(nextImg) &&
            nextImg.toLowerCase() !== String(matched.imageName || '').trim().toLowerCase(),
        );
        const oldInfo = getRowSpokenScriptInfo(matched, state?.activeTaskTabId);
        const oldScript = oldInfo.script;
        const oldScriptSource = oldInfo.source;
        const hasPastedContent = Boolean(nextPrompt || explicitNewScript);
        const hasAnyScript = Boolean(oldScript || newScript);
        const scriptChanged = Boolean(
          hasPastedContent && hasAnyScript && normScript(oldScript) !== normScript(newScript),
        );
        const scriptSame = Boolean(hasPastedContent && hasAnyScript && !scriptChanged);
        const onlyPresetChanged = Boolean(promptChanged && !scriptChanged && hasAnyScript);

        if (promptChanged) promptChangedCount++;
        if (imageChanged) imageChangedCount++;
        if (scriptChanged) {
          scriptChangedCount++;
          sStat.scriptChanged++;
        }
        if (scriptSame) {
          scriptSameCount++;
          sStat.scriptSame++;
        }
        if (onlyPresetChanged) onlyPresetChangedCount++;

        return {
          rowIdx,
          p,
          suiteName,
          matched,
          promptChanged,
          imageChanged,
          oldScript,
          oldScriptSource,
          newScript,
          newScriptSource,
          scriptChanged,
          scriptSame,
          onlyPresetChanged,
        };
      }
      unmatchedCount++;
      sStat.unmatched++;
      return {
        rowIdx,
        p,
        suiteName,
        matched: null,
        promptChanged: false,
        imageChanged: false,
        oldScript: '',
        oldScriptSource: 'none' as 'column' | 'extracted' | 'none',
        newScript,
        newScriptSource,
        scriptChanged: false,
        scriptSame: false,
        onlyPresetChanged: false,
      };
    });
    return {
      items,
      explicitScriptCount,
      matchedExplicitScriptCount,
      matchedCount,
      unmatchedCount,
      promptChangedCount,
      imageChangedCount,
      scriptChangedCount,
      scriptSameCount,
      onlyPresetChangedCount,
      suites: [...suiteStatMap.values()],
    };
  }, [pastePreview, rows, state?.activeTaskTabId, scriptStoreVer]);

  const filteredPasteItems = useMemo(() => {
    return pasteMatchAnalysis.items.filter((item) => {
      if (pasteSuiteFilter && item.suiteName !== pasteSuiteFilter) return false;
      if (pasteScriptFilter === 'script_changed') return item.scriptChanged;
      if (pasteScriptFilter === 'script_same') return item.scriptSame;
      if (pasteScriptFilter === 'unmatched') return !item.matched;
      return true;
    });
  }, [pasteMatchAnalysis.items, pasteScriptFilter, pasteSuiteFilter]);

  const effectiveProblemTargetRows = useMemo(() => {
    if (
      onlyMarkScriptChanged &&
      pasteMatchAnalysis.scriptChangedCount > 0 &&
      pasteMatchAnalysis.scriptChangedCount < pasteMatchAnalysis.matchedCount
    ) {
      return pasteMatchAnalysis.items
        .filter((it) => it.scriptChanged || !it.matched)
        .map((it) => it.p);
    }
    return pastePreview?.rows || [];
  }, [
    onlyMarkScriptChanged,
    pasteMatchAnalysis.items,
    pasteMatchAnalysis.scriptChangedCount,
    pasteMatchAnalysis.matchedCount,
    pastePreview,
  ]);

  const effectiveProblemMatchedCount =
    onlyMarkScriptChanged &&
    pasteMatchAnalysis.scriptChangedCount > 0 &&
    pasteMatchAnalysis.scriptChangedCount < pasteMatchAnalysis.matchedCount
      ? pasteMatchAnalysis.scriptChangedCount
      : pasteMatchAnalysis.matchedCount;
  const knownRowIdsRef = useRef<Set<string>>(new Set());
  const lastVkReceiptTsRef = useRef<number>(0);

  useEffect(() => {
    if (!state) return;
    const allIds = rows.map((r) => r.id);
    if (!allIds.length) {
      knownRowIdsRef.current.clear();
      setSelectedRowKeys([]);
      return;
    }
    const validSet = new Set(allIds);
    knownRowIdsRef.current = validSet;
    setSelectedRowKeys((prev) => {
      const kept = prev.map(String).filter((id) => validSet.has(id));
      return kept.length === prev.length ? prev : kept;
    });
  }, [rows, !!state]);

  useEffect(() => {
    const receipt = state?.lastVkReturnReceipt;
    if (!receipt || !receipt.ts) return;
    if (lastVkReceiptTsRef.current === 0) {
      // 首次挂载如果距离打回在 60 秒内，也自动勾选提醒
      if (Date.now() - receipt.ts > 60000) {
        lastVkReceiptTsRef.current = receipt.ts;
        return;
      }
    }
    if (receipt.ts <= lastVkReceiptTsRef.current) return;
    lastVkReceiptTsRef.current = receipt.ts;
    const currentIdSet = new Set(rows.map((r) => r.id));
    const matchedInCurrentTab = (receipt.matchedIds || []).filter((id) => currentIdSet.has(id));
    if (matchedInCurrentTab.length > 0) {
      setSelectedRowKeys(matchedInCurrentTab);
    }
    message.info(
      receipt.autoStart
        ? `⚡ 收到 VideoKit 打回 ${receipt.matchedIds.length} 条问题片段，已直接开始重新生成！`
        : `🔗 收到 VideoKit 打回 ${receipt.matchedIds.length} 条问题片段，已标记为「🔁 待重新生成」并自动勾选！`,
      5,
    );
  }, [state?.lastVkReturnReceipt?.ts, rows]);

  const targetRoundsSetting = Math.max(1, Number(settings?.generateRounds) || 1);

  const countValidRowVersions = (r: FlowRow) => {
    const isExcluded = (p: string) => {
      const norm = p.replace(/\\/g, '/');
      return norm.includes('/不合格/') || norm.includes('/不合格淘汰/') || norm.includes('/_旧视频回收站/');
    };
    if (Array.isArray(r.outputPaths) && r.outputPaths.length > 0) {
      return r.outputPaths.filter((p) => p && !isExcluded(p)).length;
    }
    if (r.outputPath && !isExcluded(r.outputPath)) return 1;
    return 0;
  };

  const selectedStats = useMemo(() => {
    const selSet = new Set(selectedRowKeys.map(String));
    let total = 0, pending = 0, ready = 0, multiRoundReady = 0, failed = 0, done = 0, running = 0, forceRegen = 0;
    for (const r of rows) {
      if (!selSet.has(r.id)) continue;
      total++;
      const hasInputs = Boolean(!isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && (r.prompt || (isRhVideoMode && settings?.rhModule === 'inf')) && r.groupName);
      if (r.status === 'pending' && hasInputs) {
        ready++;
        multiRoundReady++;
      } else if (
        targetRoundsSetting > 1 &&
        hasInputs &&
        (r.status === 'done' || r.status === 'generated') &&
        countValidRowVersions(r) < targetRoundsSetting
      ) {
        multiRoundReady++;
      }
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) forceRegen++;
      if (r.status === 'done' || r.status === 'generated') done++;
      else if (r.status === 'failed') failed++;
      else if (r.status === 'running' || r.status === 'assigned') running++;
      else if (!isMarkedRegen) pending++;
    }
    return { total, pending, ready, multiRoundReady, failed, done, running, forceRegen, needSupplement: pending + forceRegen + failed };
  }, [rows, selectedRowKeys, targetRoundsSetting, isImageMode]);

  const stats = useMemo(() => {
    const c = {
      total: rows.length,
      pending: 0,
      multiRoundReady: 0,
      purePending: 0,
      running: 0,
      assigned: 0,
      done: 0,
      failed: 0,
      missing: 0,
      forceRegen: 0,
      hasClipCount: 0,
      noClipCount: 0,
      reviewPass: 0,
      reviewUsable: 0,
      reviewReject: 0,
      reviewReviewed: 0,
      reviewPending: 0,
      reviewTotal: 0,
      unqualifiedWithClipCount: 0,
      qualifiedNotMovedCount: 0,
      movedToRejectedCount: 0,
      movedToSelectedCount: 0,
      vkReturnPending: 0,
      vkReturnRunning: 0,
      vkReturnSynced: 0,
    };
    for (const r of rows) {
      const hasInputs = Boolean(!isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && (r.prompt || (isRhVideoMode && settings?.rhModule === 'inf')) && r.groupName);
      if (r.status === 'pending' && hasInputs) {
        c.multiRoundReady++;
      } else if (
        targetRoundsSetting > 1 &&
        hasInputs &&
        (r.status === 'done' || r.status === 'generated') &&
        countValidRowVersions(r) < targetRoundsSetting
      ) {
        c.multiRoundReady++;
      }
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) c.forceRegen++;
      if (r.status === 'done' || r.status === 'generated') c.done++;
      else if (r.status === 'failed') c.failed++;
      else if (r.status === 'running') c.running++;
      else if (r.status === 'assigned') c.assigned++;
      else {
        c.pending++;
        if (!isMarkedRegen) c.purePending++;
      }
      if (isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && r.status === 'pending') c.missing++;

      if (r.vkReturnState === 'pending_regen') c.vkReturnPending++;
      else if (r.vkReturnState === 'running_regen') c.vkReturnRunning++;
      else if (r.vkReturnState === 'synced_back') c.vkReturnSynced++;

      const clipPath = r.outputPath || r.rejectedOutputPath || '';
      const hasVideo = Boolean(clipPath && (r.status === 'done' || r.status === 'generated' || (!r.forceRegenerate && (r.roundDone || 0) > 0)));
      const normPath = clipPath.replace(/\\/g, '/');
      const inRejectedDir = Boolean(r.rejectedOutputPath || normPath.includes('/不合格/') || normPath.includes('/不合格淘汰/'));
      const inSelectedDir = Boolean(r.outputPath && normPath.includes('/已选素材/'));

      if (hasVideo) {
        c.hasClipCount++;
        if (inRejectedDir) c.movedToRejectedCount++;
        if (inSelectedDir) c.movedToSelectedCount++;
      } else {
        c.noClipCount++;
      }

      if (r.reviewStatus === 'pass') {
        c.reviewPass++;
        c.reviewReviewed++;
        if (hasVideo && !inSelectedDir) c.qualifiedNotMovedCount++;
      } else if (r.reviewStatus === 'usable') {
        c.reviewUsable++;
        c.reviewReviewed++;
        if (hasVideo && !inSelectedDir) c.qualifiedNotMovedCount++;
      } else if (r.reviewStatus === 'reject') {
        c.reviewReject++;
        c.reviewReviewed++;
        if (hasVideo && !inRejectedDir) c.unqualifiedWithClipCount++;
      } else if (hasVideo) {
        c.reviewPending++;
        c.unqualifiedWithClipCount++;
      }
    }
    c.reviewTotal = c.reviewReviewed + c.reviewPending;
    return c;
  }, [rows, targetRoundsSetting, isImageMode]);

  const rowGroupBuckets = useMemo(() => {
    const map = new Map<string, {
      key: string;
      rows: FlowRow[];
      total: number;
      pending: number;
      purePending: number;
      running: number;
      done: number;
      failed: number;
      missing: number;
      forceRegen: number;
      hasClipCount: number;
      noClipCount: number;
      reviewPass: number;
      reviewUsable: number;
      reviewReject: number;
      reviewReviewed: number;
      reviewPending: number;
      reviewTotal: number;
      unqualifiedWithClipCount: number;
      qualifiedNotMovedCount: number;
      movedToRejectedCount: number;
      movedToSelectedCount: number;
      vkReturnPending: number;
      vkReturnRunning: number;
      vkReturnSynced: number;
    }>();
    for (const r of rows) {
      const k = getRowGroupKey(r);
      let b = map.get(k);
      if (!b) {
        b = {
          key: k,
          rows: [],
          total: 0,
          pending: 0,
          purePending: 0,
          running: 0,
          done: 0,
          failed: 0,
          missing: 0,
          forceRegen: 0,
          hasClipCount: 0,
          noClipCount: 0,
          reviewPass: 0,
          reviewUsable: 0,
          reviewReject: 0,
          reviewReviewed: 0,
          reviewPending: 0,
          reviewTotal: 0,
          unqualifiedWithClipCount: 0,
          qualifiedNotMovedCount: 0,
          movedToRejectedCount: 0,
          movedToSelectedCount: 0,
          vkReturnPending: 0,
          vkReturnRunning: 0,
          vkReturnSynced: 0,
        };
        map.set(k, b);
      }
      b.rows.push(r);
      b.total++;
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) b.forceRegen++;
      if (r.status === 'done' || r.status === 'generated') b.done++;
      else if (r.status === 'failed') b.failed++;
      else if (r.status === 'running' || r.status === 'assigned') b.running++;
      else {
        b.pending++;
        if (!isMarkedRegen) b.purePending++;
      }
      if (isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && r.status === 'pending') b.missing++;

      if (r.vkReturnState === 'pending_regen') b.vkReturnPending++;
      else if (r.vkReturnState === 'running_regen') b.vkReturnRunning++;
      else if (r.vkReturnState === 'synced_back') b.vkReturnSynced++;

      const clipPath = r.outputPath || r.rejectedOutputPath || '';
      const hasVideo = Boolean(clipPath && (r.status === 'done' || r.status === 'generated' || (!r.forceRegenerate && (r.roundDone || 0) > 0)));
      const normPath = clipPath.replace(/\\/g, '/');
      const inRejectedDir = Boolean(r.rejectedOutputPath || normPath.includes('/不合格/') || normPath.includes('/不合格淘汰/'));
      const inSelectedDir = Boolean(r.outputPath && normPath.includes('/已选素材/'));

      if (hasVideo) {
        b.hasClipCount++;
        if (inRejectedDir) b.movedToRejectedCount++;
        if (inSelectedDir) b.movedToSelectedCount++;
      } else {
        b.noClipCount++;
      }

      if (r.reviewStatus === 'pass') {
        b.reviewPass++;
        b.reviewReviewed++;
        if (hasVideo && !inSelectedDir) b.qualifiedNotMovedCount++;
      } else if (r.reviewStatus === 'usable') {
        b.reviewUsable++;
        b.reviewReviewed++;
        if (hasVideo && !inSelectedDir) b.qualifiedNotMovedCount++;
      } else if (r.reviewStatus === 'reject') {
        b.reviewReject++;
        b.reviewReviewed++;
        if (hasVideo && !inRejectedDir) b.unqualifiedWithClipCount++;
      } else if (hasVideo) {
        b.reviewPending++;
        b.unqualifiedWithClipCount++;
      }
      b.reviewTotal = b.reviewReviewed + b.reviewPending;
    }
    return Array.from(map.values());
  }, [rows, isImageMode]);

  const rowVkBatchPaths = useMemo(() => {
    const set = new Set<string>();
    const marker = '/VK推送批次/';
    for (const row of rows) {
      for (const raw of [row.outputPath, ...(row.outputPaths || [])]) {
        const norm = String(raw || '').replace(/\\/g, '/');
        const idx = norm.lastIndexOf(marker);
        if (idx < 0) continue;
        const rest = norm.slice(idx + marker.length);
        const batchSeg = rest.split('/')[0];
        if (batchSeg) set.add(`${norm.slice(0, idx)}${marker}${batchSeg}`);
      }
    }
    return set;
  }, [rows]);

  const enrichedVkBatches = useMemo(() => {
    const normTaskDir = String(state?.currentTaskOutputDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const normBaseDir = String(settings?.outputDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const currentGroupKeySet = new Set(rowGroupBuckets.map((g) => g.key));
    const hasDedicatedTaskDir = Boolean(normTaskDir && normTaskDir !== normBaseDir);

    const parsed = vkBatches.map((batch) => {
      const normPath = String(batch.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
      const marker = '/VK推送批次/';
      const markerIdx = normPath.lastIndexOf(marker);
      const parentDirFull = markerIdx >= 0 ? normPath.slice(0, markerIdx) : '';
      const parentFolder = parentDirFull
        ? parentDirFull.split('/').pop() || ''
        : String(batch.name.split('/')[0] || '').trim();
      const pushDirName =
        markerIdx >= 0
          ? normPath.slice(markerIdx + marker.length)
          : String(batch.name.split('/')[1] || batch.name || '').trim();

      let readableTime = pushDirName;
      let sortKey = '';
      let timeInferred = false;

      const fullMatch = pushDirName.match(/^(\d{4}-\d{2}-\d{2})[_T\s](\d{2})-(\d{2})(?:-(\d{2}))?$/);
      const bareMatch = !fullMatch ? pushDirName.match(/^(\d{2})-(\d{2})(?:-(\d{2}))?$/) : null;
      const parentDateMatch = parentFolder.match(/(\d{4}-\d{2}-\d{2})/);

      if (fullMatch) {
        const pushDate = fullMatch[1];
        const pushClock = `${fullMatch[2]}:${fullMatch[3]}${fullMatch[4] ? `:${fullMatch[4]}` : ''}`;
        readableTime = `${pushDate} ${pushClock}`;
        sortKey = `${pushDate} ${fullMatch[2]}:${fullMatch[3]}:${fullMatch[4] || '00'}`;
      } else if (bareMatch) {
        const inferredDate = parentDateMatch ? parentDateMatch[1] : '';
        const pushClock = `${bareMatch[1]}:${bareMatch[2]}${bareMatch[3] ? `:${bareMatch[3]}` : ''}`;
        readableTime = inferredDate ? `${inferredDate} ${pushClock}` : pushClock;
        sortKey = `${inferredDate || '1970-01-01'} ${bareMatch[1]}:${bareMatch[2]}:${bareMatch[3] || '00'}`;
        timeInferred = Boolean(inferredDate);
      } else {
        sortKey = `${parentDateMatch ? parentDateMatch[1] : '1970-01-01'} ${pushDirName}`;
      }

      const dirMatched = Boolean((hasDedicatedTaskDir && parentDirFull === normTaskDir) || rowVkBatchPaths.has(normPath));
      const matchedCurrentGroups = batch.groups.filter((g) => currentGroupKeySet.has(g));
      const isCurrentTab = dirMatched;
      const signature = `${pushDirName}||${[...batch.groups].sort().join('\n')}`;
      const displayLabel = `${readableTime} 推送（目录：${parentFolder}）`;

      return {
        ...batch,
        parentDirFull,
        parentFolder,
        pushDirName,
        readableTime,
        sortKey,
        timeInferred,
        dirMatched,
        matchedCurrentGroups,
        isCurrentTab,
        signature,
        displayLabel,
        duplicateOf: '' as string,
      };
    });

    // 按实际推送时间从新到旧排序；同时间戳时优先展示目录名更完整的一条（例如 2026-11-09-第一批 优先于 2026-11-09）
    parsed.sort((a, b) => {
      if (a.sortKey !== b.sortKey) return b.sortKey.localeCompare(a.sortKey);
      if (a.dirMatched !== b.dirMatched) return a.dirMatched ? -1 : 1;
      return b.parentFolder.length - a.parentFolder.length;
    });

    const seenSig = new Map<string, string>();
    for (const item of parsed) {
      if (item.groups.length > 0) {
        const firstParent = seenSig.get(item.signature);
        if (firstParent && firstParent !== item.parentFolder) {
          item.duplicateOf = firstParent;
        } else if (!firstParent) {
          seenSig.set(item.signature, item.parentFolder);
        }
      }
    }

    return parsed;
  }, [vkBatches, state?.currentTaskOutputDir, settings?.outputDir, rowGroupBuckets, rowVkBatchPaths]);

  const currentTabVkBatches = useMemo(
    () =>
      enrichedVkBatches
        .filter((b) => b.isCurrentTab)
        .sort((a, b) => {
          if (a.dirMatched !== b.dirMatched) return a.dirMatched ? -1 : 1;
          return b.sortKey.localeCompare(a.sortKey);
        }),
    [enrichedVkBatches],
  );

  const otherVkBatches = useMemo(
    () => enrichedVkBatches.filter((b) => !b.isCurrentTab),
    [enrichedVkBatches],
  );

  const vkBatchGroups = useMemo(
    () => [...new Set(currentTabVkBatches.flatMap((batch) => batch.groups))],
    [currentTabVkBatches],
  );
  const vkBatchGroupSet = useMemo(() => new Set(vkBatchGroups), [vkBatchGroups]);
  const deferredRowGroupSearch = useDeferredValue(rowGroupSearch);

  const groupStatusMatches = useCallback((g: (typeof rowGroupBuckets)[number], status: typeof rowGroupStatus) => {
    const inVk = vkBatchGroupSet.has(g.key) || g.rows.some((row) => Boolean(row.vkDeliveredAt));
    if (status === 'vk') return inVk;
    if (status === 'vk_returned') return g.vkReturnPending > 0 || g.vkReturnRunning > 0;
    if (status === 'has_rejected_video') return g.reviewReject > 0 || g.forceRegen > 0;
    if (status === 'review_pending') return g.reviewPending > 0;
    // 推送是分组的附加状态，不能让已推送组从“全部”和真实生成/审核状态中消失。
    if (status === 'approved') return g.total > 0 && g.rows.every((row) => Boolean(row.outputPath) && (row.status === 'done' || row.status === 'generated') && (row.reviewStatus === 'pass' || row.reviewStatus === 'usable'));
    if (status === 'reviewed') return g.total > 0 && g.done === g.total && g.reviewReviewed === g.total;
    if (status === 'reviewing') return g.reviewReviewed > 0 && (g.reviewReviewed < g.total || g.done < g.total);
    if (status === 'generated') return g.total > 0 && g.done === g.total;
    if (status === 'incomplete') return g.done < g.total || g.failed > 0 || g.running > 0;
    if (status === 'running') return g.running > 0;
    return true;
  }, [vkBatchGroupSet]);
  const rowSpokenScriptMap = useMemo(() => {
    const m = new Map<string, { script: string; normScript: string; source: 'column' | 'extracted' | 'none' }>();
    const curTabId = state?.activeTaskTabId;
    for (const r of rows) {
      const info = getRowSpokenScriptInfo(r, curTabId);
      m.set(r.id, { script: info.script, normScript: normalizeScriptForCompare(info.script), source: info.source });
    }
    return m;
  }, [rows, state?.activeTaskTabId, scriptStoreVer]);

  const rowMatchesKeyword = useCallback(
    (r: FlowRow, rawQuery: string): boolean => {
      const kw = rawQuery.trim().toLowerCase();
      if (!kw) return true;
      if (getRowGroupKey(r).toLowerCase().includes(kw)) return true;
      if (String(r.groupName || '').toLowerCase().includes(kw)) return true;
      if (String(r.imageName || '').toLowerCase().includes(kw)) return true;
      const scriptInfo = rowSpokenScriptMap.get(r.id);
      if (scriptInfo?.script && scriptInfo.script.toLowerCase().includes(kw)) return true;
      const normKw = normalizeScriptForCompare(rawQuery);
      if (normKw.length >= 2 && scriptInfo?.normScript && scriptInfo.normScript.includes(normKw)) return true;
      if (String(r.prompt || '').toLowerCase().includes(kw)) return true;
      return false;
    },
    [rowSpokenScriptMap],
  );

  const groupSearchHitMap = useMemo(() => {
    const m = new Map<string, { groupNameMatched: boolean; matchedRowIds: string[] }>();
    const kw = deferredRowGroupSearch.trim().toLowerCase();
    for (const g of rowGroupBuckets) {
      if (!kw) {
        m.set(g.key, { groupNameMatched: true, matchedRowIds: g.rows.map((r) => r.id) });
      } else {
        const groupNameMatched = g.key.toLowerCase().includes(kw);
        const matchedRowIds = g.rows.filter((r) => rowMatchesKeyword(r, deferredRowGroupSearch)).map((r) => r.id);
        m.set(g.key, { groupNameMatched, matchedRowIds });
      }
    }
    return m;
  }, [rowGroupBuckets, deferredRowGroupSearch, rowMatchesKeyword]);

  const searchedGroupBuckets = useMemo(
    () =>
      rowGroupBuckets.filter((g) => {
        if (!deferredRowGroupSearch.trim()) return true;
        const hit = groupSearchHitMap.get(g.key);
        return Boolean(hit && (hit.groupNameMatched || hit.matchedRowIds.length > 0));
      }),
    [rowGroupBuckets, deferredRowGroupSearch, groupSearchHitMap],
  );
  const filteredGroupBuckets = useMemo(() => searchedGroupBuckets.filter((g) => groupStatusMatches(g, rowGroupStatus)), [searchedGroupBuckets, rowGroupStatus, groupStatusMatches]);
  const filteredGroupSet = useMemo(() => new Set(filteredGroupBuckets), [filteredGroupBuckets]);
  const searchMatchedRowIdsInFilteredGroups = useMemo(() => {
    if (!deferredRowGroupSearch.trim()) return [] as string[];
    return filteredGroupBuckets.flatMap((g) => groupSearchHitMap.get(g.key)?.matchedRowIds || []);
  }, [deferredRowGroupSearch, filteredGroupBuckets, groupSearchHitMap]);

  const vkGroupSections = useMemo(() => {
    const sections = currentTabVkBatches
      .map((batch) => ({
        key: batch.path,
        label: batch.displayLabel,
        groups: filteredGroupBuckets.filter((g) => batch.groups.includes(g.key)),
      }))
      .filter((section) => section.groups.length > 0);
    const listed = new Set(sections.flatMap((section) => section.groups.map((g) => g.key)));
    const unassigned = filteredGroupBuckets.filter((g) => !listed.has(g.key));
    if (unassigned.length) sections.push({ key: 'unassigned', label: '已送入 VK · 未关联批次文件夹', groups: unassigned });
    return sections;
  }, [currentTabVkBatches, filteredGroupBuckets]);

  const groupCellLayout = useMemo(() => {
    const measure = measureGroupTextWidth;

    const maxIdxStr = `${Math.max(rowGroupBuckets.length, 1)}.`;
    const indexColWidth = Math.max(20, Math.ceil(measure(maxIdxStr, '500 12px')) + 2);

    let maxNamePx = 120;
    let maxRowBodyPx = 220;
    const metaByKey = new Map<
      string,
      {
        detailItems: Array<{ text: string; tone?: 'muted' | 'success' | 'danger' }>;
        tooltipParts: string[];
      }
    >();

    for (const g of rowGroupBuckets) {
      const passedCount = g.reviewPass + g.reviewUsable;
      const allClipReady = g.noClipCount === 0 && g.vkReturnPending === 0 && g.vkReturnRunning === 0;
      const allApproved = g.total > 0 && allClipReady && passedCount === g.total;
      const inVk = vkBatchGroupSet.has(g.key) || g.rows.some((row) => Boolean(row.vkDeliveredAt));

      const detailItems: Array<{ text: string; tone?: 'muted' | 'success' | 'danger' }> = [];
      if (g.vkReturnRunning > 0) {
        detailItems.push({ text: `VK重跑中 ${g.vkReturnRunning}`, tone: 'danger' });
      }
      if (g.vkReturnPending > 0) {
        detailItems.push({ text: `VK打回待重跑 ${g.vkReturnPending}`, tone: 'danger' });
      }
      if (g.vkReturnSynced > 0 && g.vkReturnPending === 0 && g.vkReturnRunning === 0) {
        detailItems.push({ text: `VK重跑已回传 ${g.vkReturnSynced}` });
      }
      if (allApproved) {
        detailItems.push({ text: `全部合格 (${g.total}/${g.total})`, tone: 'success' });
      } else {
        if (passedCount > 0) {
          detailItems.push({ text: `合格 ${passedCount}` });
        }
        if (g.reviewReject > 0) {
          detailItems.push({ text: `不合格 ${g.reviewReject}`, tone: 'danger' });
        }
        if (g.reviewPending > 0) {
          detailItems.push({ text: `有片待审 ${g.reviewPending}` });
        }
        if (g.noClipCount > 0) {
          detailItems.push({ text: `未出片 ${g.noClipCount}` });
        }
        if (g.failed > 0) {
          detailItems.push({ text: `失败 ${g.failed}`, tone: 'danger' });
        }
      }
      if (inVk) {
        detailItems.push({ text: '已推VK' });
      }
      if (!detailItems.length) {
        detailItems.push({ text: `共 ${g.total}` });
      }

      const tooltipParts = [`共 ${g.total} 条`, ...detailItems.map((d) => d.text)];
      metaByKey.set(g.key, { detailItems, tooltipParts });

      const namePx = measure(g.key, '600 12.5px');
      if (namePx > maxNamePx) maxNamePx = namePx;

      const joinedDetails = detailItems.map((d) => d.text).join(' · ');
      const detailsPx = measure(joinedDetails, '400 11.5px');
      const rowBodyPx = namePx + 16 + detailsPx;
      if (rowBodyPx > maxRowBodyPx) maxRowBodyPx = rowBodyPx;
    }

    // Cell width anchored to the longest full group name + plain-text detail list so cells align cleanly
    const cellMinWidth = Math.ceil(26 + 16 + indexColWidth + 16 + Math.max(maxNamePx + 140, maxRowBodyPx) + 20);
    return { cellMinWidth, indexColWidth, metaByKey };
  }, [rowGroupBuckets, vkBatchGroupSet]);

  const currentGroupBucket = useMemo(() => {
    if (!rowGroupBuckets.length) return null;
    if (deferredRowGroupSearch.trim() && filteredGroupBuckets.length > 0) {
      return filteredGroupBuckets.find((b) => b.key === activeRowGroup) || filteredGroupBuckets[0];
    }
    return rowGroupBuckets.find((b) => b.key === activeRowGroup) || rowGroupBuckets[0];
  }, [rowGroupBuckets, filteredGroupBuckets, activeRowGroup, deferredRowGroupSearch]);

  const scopedRows = useMemo(() => {
    const base = rowGroupMode === 'group' && currentGroupBucket ? currentGroupBucket.rows : rows;
    if (!deferredRowGroupSearch.trim()) return base;
    return base.filter((r) => rowMatchesKeyword(r, deferredRowGroupSearch));
  }, [rowGroupMode, currentGroupBucket, rows, deferredRowGroupSearch, rowMatchesKeyword]);

  const scopedStats = useMemo(() => {
    if (rowGroupMode === 'group' && currentGroupBucket) {
      return currentGroupBucket;
    }
    return stats;
  }, [rowGroupMode, currentGroupBucket, stats]);

  const matchRowFilter = useCallback((r: FlowRow, filter: string): boolean => {
    const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
    const hasClip = Boolean((r.outputPath || r.rejectedOutputPath) && (r.status === 'done' || r.status === 'generated'));
    switch (filter) {
      case 'vk_return_all':
        return r.vkReturnState === 'pending_regen' || r.vkReturnState === 'running_regen' || r.vkReturnState === 'synced_back';
      case 'pending':
        return r.status === 'pending' && !isMarkedRegen;
      case 'regen':
        return isMarkedRegen;
      case 'running':
        return r.status === 'running' || r.status === 'assigned';
      case 'done':
        return hasClip;
      case 'failed':
        return r.status === 'failed';
      case 'missing':
        return isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && r.status === 'pending';
      case 'review_pending':
        return hasClip && !r.reviewStatus;
      case 'review_pass':
        return r.reviewStatus === 'pass' || r.reviewStatus === 'usable';
      case 'review_reject':
        return r.reviewStatus === 'reject';
      default:
        return true;
    }
  }, [isImageMode]);

  const selectedRowKeySet = useMemo(() => new Set(selectedRowKeys.map(String)), [selectedRowKeys]);

  const selectedCountByGroup = useMemo(() => {
    const m = new Map<string, number>();
    if (!selectedRowKeySet.size) return m;
    for (const g of rowGroupBuckets) {
      let cnt = 0;
      for (let i = 0; i < g.rows.length; i++) {
        if (selectedRowKeySet.has(String(g.rows[i].id))) cnt++;
      }
      if (cnt > 0) m.set(g.key, cnt);
    }
    return m;
  }, [rowGroupBuckets, selectedRowKeySet]);

  const filteredRows = useMemo(() => {
    const visibleRows = showSelectedOnly ? scopedRows.filter((r) => selectedRowKeySet.has(String(r.id))) : scopedRows;
    if (rowFilter === 'all') return visibleRows;
    return visibleRows.filter((r) => matchRowFilter(r, rowFilter));
  }, [scopedRows, rowFilter, selectedRowKeySet, showSelectedOnly, matchRowFilter]);

  const effectiveRowPage = Math.min(rowPage, Math.max(1, Math.ceil(filteredRows.length / rowPageSize)));
  const pagedFilteredRows = useMemo(() => {
    const start = (effectiveRowPage - 1) * rowPageSize;
    return filteredRows.slice(start, start + rowPageSize);
  }, [filteredRows, effectiveRowPage, rowPageSize]);

  const pagedSelectedRowKeys = useMemo(
    () => pagedFilteredRows.filter((r) => selectedRowKeySet.has(String(r.id))).map((r) => r.id),
    [pagedFilteredRows, selectedRowKeySet],
  );

  const taskTableRowSelection = useMemo(
    () => ({
      selectedRowKeys: pagedSelectedRowKeys,
      onChange: (pageNextKeys: React.Key[]) => {
        const pageIdSet = new Set(pagedFilteredRows.map((r) => String(r.id)));
        const nextSet = new Set(pageNextKeys.map(String));
        setSelectedRowKeys((prev) => {
          const kept = prev.filter((k) => !pageIdSet.has(String(k)));
          for (const k of nextSet) kept.push(k);
          return kept;
        });
      },
    }),
    [pagedSelectedRowKeys, pagedFilteredRows],
  );

  /** 计算已勾选但不在当前可见列表中的任务分布，供一键跳转定位 */
  const selectionVisibilityInfo = useMemo(() => {
    const selSet = new Set(selectedRowKeys.map(String));
    if (!selSet.size) {
      return { visibleCount: 0, hiddenCount: 0, hiddenBuckets: [] as Array<{ key: string; groupKey: string; filterKey: string; filterLabel: string; count: number }> };
    }
    const visibleSet = new Set(filteredRows.map((r) => String(r.id)));
    let visibleCount = 0;
    const bucketMap = new Map<string, { key: string; groupKey: string; filterKey: string; filterLabel: string; count: number }>();

    const describeRowFilter = (r: FlowRow): { filterKey: string; filterLabel: string } => {
      if (r.vkReturnState === 'pending_regen' || r.vkReturnState === 'running_regen') {
        return { filterKey: 'vk_return_all', filterLabel: '🔗 VK打回待重跑/重跑中' };
      }
      const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
      if (isMarkedRegen) return { filterKey: 'regen', filterLabel: '🔁 待重新生成' };
      if (r.status === 'running' || r.status === 'assigned') return { filterKey: 'running', filterLabel: '🔄 生成进行中' };
      if (r.status === 'failed') return { filterKey: 'failed', filterLabel: '❌ 生成失败' };
      if (isRowMissingAssetsUi(r, workbenchKind, settings?.rhModule, settings?.rhDefaultAudioPath) && r.status === 'pending') return { filterKey: 'missing', filterLabel: '🖼️ 缺原图素材' };
      if (r.status === 'pending') return { filterKey: 'pending', filterLabel: '⏳ 未出片·待生成' };
      if (r.reviewStatus === 'reject') return { filterKey: 'review_reject', filterLabel: '🗑️ 有片段·但不合格' };
      if (r.reviewStatus === 'pass' || r.reviewStatus === 'usable') return { filterKey: 'review_pass', filterLabel: '✓ 有片段·审核合格' };
      return { filterKey: 'review_pending', filterLabel: '⏳ 有片段·待审核' };
    };

    for (const r of rows) {
      if (!selSet.has(String(r.id))) continue;
      if (visibleSet.has(String(r.id))) {
        visibleCount++;
      } else {
        const gKey = getRowGroupKey(r);
        const { filterKey, filterLabel } = describeRowFilter(r);
        const bKey = `${gKey}__${filterKey}`;
        let b = bucketMap.get(bKey);
        if (!b) {
          b = { key: bKey, groupKey: gKey, filterKey, filterLabel, count: 0 };
          bucketMap.set(bKey, b);
        }
        b.count++;
      }
    }
    const hiddenBuckets = Array.from(bucketMap.values());
    const hiddenCount = Math.max(0, selSet.size - visibleCount);
    return { visibleCount, hiddenCount, hiddenBuckets };
  }, [rows, selectedRowKeys, filteredRows, isImageMode]);

  useEffect(() => {
    setRowPage((page) => Math.min(page, Math.max(1, Math.ceil(filteredRows.length / rowPageSize))));
  }, [filteredRows.length, rowPageSize]);

  // ───────── 账号
  const accountLookupMaps = useMemo(() => {
    const byId = new Map<number, AccountItem>();
    const byEmail = new Map<string, AccountItem>();
    for (const a of accounts) {
      byId.set(a.id, a);
      if (a.email) byEmail.set(a.email.trim().toLowerCase(), a);
    }
    return { byId, byEmail };
  }, [accounts]);

  const tagCounts = useMemo(() => {
    const map = new Map<string, number>();
    let untagged = 0;
    for (const a of accounts) {
      if (!a.tags.length) untagged++;
      for (const t of a.tags) map.set(t, (map.get(t) || 0) + 1);
    }
    return { map, untagged };
  }, [accounts]);

  const allTags = useMemo(() => Array.from(tagCounts.map.keys()).sort(), [tagCounts]);
  const excludedGroups = settings?.excludedGroups || EMPTY_STR_ARRAY;
  const selectedIds = settings?.accountIds || EMPTY_NUM_ARRAY;
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const slotByAccountId = useMemo(() => {
    const m = new Map<number, FlowSlotView>();
    for (const s of state?.slots || EMPTY_SLOT_ARRAY) {
      m.set(s.accountId, s);
    }
    return m;
  }, [state?.slots]);
  const slotOf = useCallback((id: number) => slotByAccountId.get(id), [slotByAccountId]);

  const accountBatches: FlowAccountBatchPreset[] = useMemo(() => {
    if (Array.isArray(settings?.accountBatches) && settings!.accountBatches.length > 0) {
      return settings!.accountBatches;
    }
    return [
      { id: 'batch_1', name: '第一批账号', groups: settings?.enabledGroups || EMPTY_STR_ARRAY, accountIds: selectedIds },
      { id: 'batch_2', name: '第二批账号', groups: EMPTY_STR_ARRAY, accountIds: EMPTY_NUM_ARRAY },
    ];
  }, [settings?.accountBatches, settings?.enabledGroups, selectedIds]);

  const activeBatchId = useMemo(() => {
    if (settings?.activeBatchId && accountBatches.some((b) => b.id === settings.activeBatchId)) {
      return settings.activeBatchId;
    }
    return accountBatches[0]?.id || 'batch_1';
  }, [settings?.activeBatchId, accountBatches]);

  const activeBatchIndex = useMemo(
    () => Math.max(0, accountBatches.findIndex((b) => b.id === activeBatchId)),
    [accountBatches, activeBatchId],
  );
  const activeBatch = accountBatches[activeBatchIndex] || accountBatches[0];
  const enabledGroups = activeBatch?.groups || settings?.enabledGroups || EMPTY_STR_ARRAY;
  const dedupeAccountBatches = Boolean(settings?.dedupeAccountBatches);

  // 自然日边界（仅随自然日变化更新，避免每次 state 推送重新分配 Date）
  const nowMinuteKey = Math.floor(Date.now() / 60000);
  const dayBounds = useMemo(() => {
    const d = new Date();
    const year = d.getFullYear();
    const month = d.getMonth();
    const date = d.getDate();
    const todayStrVal = `${year}-${pad2(month + 1)}-${pad2(date)}`;
    const todayStartTs = new Date(year, month, date, 0, 0, 0, 0).getTime();
    const tomorrowStartTs = new Date(year, month, date + 1, 0, 0, 0, 0).getTime();
    return { year, month, date, todayStr: todayStrVal, todayStartTs, tomorrowStartTs };
  }, [nowMinuteKey]);
  const todayStr = dayBounds.todayStr;

  const isUsedToday = useCallback((id: number) => {
    const rec = state?.accountRecords?.[id];
    if (isImageMode) {
      return rec?.imageDayKey === dayBounds.todayStr && (rec?.imageDayGenerated || 0) > 0;
    }
    if (rec?.dayKey === dayBounds.todayStr) return true;
    const ts = rec?.lastUsedAt || rec?.lastRunAt;
    if (!ts) return false;
    return ts >= dayBounds.todayStartTs && ts < dayBounds.tomorrowStartTs;
  }, [state?.accountRecords, dayBounds, isImageMode]);

  // 1) 按「账号批次预设」和「排除分组」计算每个批次的账号池（仅在开启「批次间自动去重」时才按前序批次剔除重叠账号）
  const batchBuckets = useMemo(() => {
    const excludedSet = excludedGroups.length ? new Set(excludedGroups) : null;
    const excludeUntagged = excludedSet ? excludedSet.has(UNTAGGED_KEY) : false;
    const baseAccounts = excludedSet
      ? accounts.filter((a) => {
          if (excludeUntagged && a.tags.length === 0) return false;
          for (let i = 0; i < a.tags.length; i++) {
            if (excludedSet.has(a.tags[i])) return false;
          }
          return true;
        })
      : accounts;

    const claimedByEarlier = new Set<number>();
    const claimedByBatchName = new Map<number, string>();
    const anyBatchHasGroups = accountBatches.some((x) => Array.isArray(x.groups) && x.groups.length > 0);

    const buckets = accountBatches.map((b, idx) => {
      const gList = Array.isArray(b.groups) ? b.groups : EMPTY_STR_ARRAY;
      let raw: AccountItem[];
      if (gList.length === 0) {
        raw = idx === 0 && !anyBatchHasGroups ? baseAccounts : [];
      } else {
        const gSet = new Set(gList);
        const matchUntaggedFlag = gSet.has(UNTAGGED_KEY);
        raw = baseAccounts.filter((a) => {
          if (matchUntaggedFlag && a.tags.length === 0) return true;
          for (let i = 0; i < a.tags.length; i++) {
            if (gSet.has(a.tags[i])) return true;
          }
          return false;
        });
      }
      const earlierClaimedIds = dedupeAccountBatches ? new Set(claimedByEarlier) : new Set<number>();
      const deduped = dedupeAccountBatches ? raw.filter((a) => !earlierClaimedIds.has(a.id)) : raw;
      const duplicateCount = raw.length - deduped.length;
      if (dedupeAccountBatches) {
        for (const a of deduped) {
          claimedByEarlier.add(a.id);
          if (!claimedByBatchName.has(a.id)) claimedByBatchName.set(a.id, b.name);
        }
      }
      return {
        batch: b,
        idx,
        rawAccounts: raw,
        dedupedAccounts: deduped,
        duplicateCount,
        earlierClaimedIds,
      };
    });

    return { baseAccounts, buckets, claimedByBatchName };
  }, [accounts, excludedGroups, accountBatches, dedupeAccountBatches]);

  const activeBucket = batchBuckets.buckets[activeBatchIndex] || batchBuckets.buckets[0];
  const groupFilteredAccounts = useMemo(() => activeBucket?.dedupedAccounts || ([] as AccountItem[]), [activeBucket]);

  // 为当前批次的「参与分组」下拉框单遍统计每个分组的总数（仅开启批次间去重时附带去重后可用数）
  const groupSelectOptions = useMemo(() => {
    if (mainTabKey !== 'accounts') return [];
    const earlierIds = dedupeAccountBatches ? (activeBucket?.earlierClaimedIds || new Set<number>()) : new Set<number>();
    const earlierBatches = dedupeAccountBatches ? accountBatches.slice(0, activeBatchIndex) : [];
    const totalByTag = new Map<string, number>();
    const availByTag = new Map<string, number>();
    let totalUntagged = 0;
    let availUntagged = 0;

    for (const a of batchBuckets.baseAccounts) {
      const isAvail = !dedupeAccountBatches || activeBatchIndex === 0 || !earlierIds.has(a.id);
      if (a.tags.length === 0) {
        totalUntagged++;
        if (isAvail) availUntagged++;
      } else {
        for (let i = 0; i < a.tags.length; i++) {
          const t = a.tags[i];
          totalByTag.set(t, (totalByTag.get(t) || 0) + 1);
          if (isAvail) availByTag.set(t, (availByTag.get(t) || 0) + 1);
        }
      }
    }

    const opts = allTags.map((t) => {
      const totalCnt = totalByTag.get(t) || 0;
      if (!dedupeAccountBatches || activeBatchIndex === 0) {
        return { value: t, label: `${t} (${totalCnt})` };
      }
      const availCnt = availByTag.get(t) || 0;
      const usedIn = earlierBatches.filter((eb) => (eb.groups || []).includes(t)).map((eb) => eb.name.replace(/账号$/, ''));
      if (usedIn.length > 0) {
        return { value: t, label: `${t} (可用${availCnt}/${totalCnt} · 已在${usedIn.join('/')})` };
      }
      if (availCnt < totalCnt) {
        return { value: t, label: `${t} (去重后${availCnt} / 共${totalCnt})` };
      }
      return { value: t, label: `${t} (${totalCnt})` };
    });
    if (tagCounts.untagged > 0) {
      opts.push({
        value: UNTAGGED_KEY,
        label: dedupeAccountBatches && activeBatchIndex > 0 && availUntagged < totalUntagged
          ? `无分组标签 (去重后${availUntagged}/共${totalUntagged})`
          : `无分组标签 (${totalUntagged})`,
      });
    }
    return opts;
  }, [mainTabKey, allTags, tagCounts.untagged, batchBuckets.baseAccounts, activeBucket, accountBatches, activeBatchIndex, dedupeAccountBatches]);

  const excludedGroupSelectOptions = useMemo(() => {
    if (mainTabKey !== 'accounts') return [];
    return [
      ...allTags.map((t) => ({ value: t, label: `${t} (${tagCounts.map.get(t) || 0})` })),
      ...(tagCounts.untagged > 0 ? [{ value: UNTAGGED_KEY, label: `无分组标签 (${tagCounts.untagged})` }] : []),
    ];
  }, [mainTabKey, allTags, tagCounts]);

  // 统计当前参与账号池（groupFilteredAccounts）内部的「子标签」分布
  const poolSubTags = useMemo(() => {
    const hideSet = enabledGroups.length === 1 ? new Set(enabledGroups) : new Set<string>();
    if (mainTabKey !== 'accounts') {
      return { entries: [] as Array<[string, number]>, noSubTag: 0, hideSet };
    }
    const map = new Map<string, number>();
    let noSubTag = 0;
    for (const a of groupFilteredAccounts) {
      let hasSub = false;
      for (let i = 0; i < a.tags.length; i++) {
        const t = a.tags[i];
        if (!hideSet.has(t)) {
          hasSub = true;
          map.set(t, (map.get(t) || 0) + 1);
        }
      }
      if (!hasSub) noSubTag++;
    }
    const entries = Array.from(map.entries()).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0], 'zh'));
    return { entries, noSubTag, hideSet };
  }, [mainTabKey, groupFilteredAccounts, enabledGroups]);

  // 单遍预计算账号池全部派生状态、筛选项计数与快捷状态统计（仅在查看「账号池」标签时激活计算）
  const accountComputedBundle = useMemo(() => {
    type ResetStatusInfo = {
      resetTime: string;
      refreshedSinceUse: boolean;
      latestResetTs: number;
      inCooldown: boolean;
      cooldownMessage: string;
    };
    type AccountComputedMeta = {
      poolTs: number;
      lastTime: number;
      pts: number | null | undefined;
      todayCount: number;
      totalCount: number;
      abn: number;
      relieved: boolean;
      isAbnToday: boolean;
      resetStatus: ResetStatusInfo;
      isExh: boolean;
      canUseNow: boolean;
      vf: {
        isSelected: boolean;
        isRunningNow: boolean;
        isWaitingNow: boolean;
        isExhaustedNow: boolean;
        isProblemNow: boolean;
      };
    };

    const emptyCounts = {
      out_6h: 0, out_12h: 0, out_24h: 0, out_48h: 0, never: 0,
      in_6h: 0, in_12h: 0, in_24h: 0,
      gt_50: 0, ge_50: 0, ge_20: 0, gt_0: 0, reset_ready: 0, unknown: 0, exhausted: 0,
      usable_now: 0, today_0: 0, today_partial: 0, today_full: 0, total_0: 0, total_gt_0: 0,
      today_image_used_accounts: 0, today_image_total_tasks: 0,
      abn_0: 0, abn_today: 0, abn_relieved: 0, abn_1: 0, abn_2: 0, abn_3: 0,
    };
    const metaMap = new Map<number, AccountComputedMeta>();
    if (mainTabKey !== 'accounts') {
      return {
        metaMap,
        filterCounts: emptyCounts,
        accountStats: { total: groupFilteredAccounts.length, selected: selectedIds.length, waiting: 0, active: 0, exhausted: 0, problem: 0 },
      };
    }

    const nowTs = Date.now();
    const H = 3600 * 1000;
    const maxV = settings?.maxPerAccount || 4;
    const cost = Math.max(10, settings?.costPerTask || 12);
    const cooldownMs = Math.max(0, settings?.exhaustedCooldownHours ?? 24) * 3600 * 1000;
    const recordsObj = state?.accountRecords || EMPTY_ACCOUNT_RECORDS;
    const statesObj = state?.accountStates || EMPTY_ACCOUNT_STATES;
    const resetTsCache = new Map<string, number | null>();

    const getTodayResetTs = (rt: string): number | null => {
      if (!rt) return null;
      const cached = resetTsCache.get(rt);
      if (cached !== undefined) return cached;
      const m = rt.match(/^(\d{2}):(\d{2})$/);
      if (!m) {
        resetTsCache.set(rt, null);
        return null;
      }
      const ts = new Date(dayBounds.year, dayBounds.month, dayBounds.date, parseInt(m[1], 10), parseInt(m[2], 10), 0, 0).getTime();
      resetTsCache.set(rt, ts);
      return ts;
    };

    const computeResetStatus = (rec: FlowAccountRecord | undefined, pts: number | null | undefined, isAbnToday: boolean): ResetStatusInfo => {
      const rt = rec?.pointsResetTime || '';
      if (isAbnToday) {
        return {
          resetTime: rt,
          refreshedSinceUse: false,
          latestResetTs: 0,
          inCooldown: true,
          cooldownMessage: '🚨 今日触发异常限制，当天暂停使用（次日自动复测）',
        };
      }
      const baseExhaustTs = rec?.exhaustedAt || 0;
      const poolTs = Math.max(baseExhaustTs, rec?.lastUsedAt || 0) || rec?.lastRunAt || 0;
      const todayReset = getTodayResetTs(rt);

      if (todayReset !== null) {
        const latestResetTs = nowTs >= todayReset ? todayReset : todayReset - 24 * H;
        const nextResetTs = nowTs >= todayReset ? todayReset + 24 * H : todayReset;
        const refreshedSinceUse = poolTs > 0 && poolTs < latestResetTs;
        if (refreshedSinceUse) {
          return { resetTime: rt, refreshedSinceUse: true, latestResetTs, inCooldown: false, cooldownMessage: `已于 ${rt} 刷新积分` };
        }
        const isKnownExhausted = baseExhaustTs > 0 || (pts != null && pts < cost);
        if (isKnownExhausted && nextResetTs > nowTs) {
          const leftMs = nextResetTs - nowTs;
          const leftH = Math.floor(leftMs / H);
          const leftM = Math.max(1, Math.ceil((leftMs % H) / 60000));
          const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后` : `约 ${leftM} 分钟后`;
          return {
            resetTime: rt,
            refreshedSinceUse: false,
            latestResetTs,
            inCooldown: true,
            cooldownMessage: `积分已用完，${rt} 刷新（${timeDesc}）`,
          };
        }
        return { resetTime: rt, refreshedSinceUse: false, latestResetTs, inCooldown: false, cooldownMessage: '' };
      }

      const isKnownExhausted = baseExhaustTs > 0 || (pts != null && pts < cost);
      if (isKnownExhausted && cooldownMs > 0) {
        const startTs = (rec?.lastUsedAt && (!baseExhaustTs || rec.lastUsedAt <= baseExhaustTs))
          ? rec.lastUsedAt
          : (baseExhaustTs || poolTs);
        if (startTs > 0 && nowTs - startTs < cooldownMs) {
          const leftMs = cooldownMs - (nowTs - startTs);
          const leftH = Math.floor(leftMs / H);
          const leftM = Math.max(1, Math.ceil((leftMs % H) / 60000));
          const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后再用` : `约 ${leftM} 分钟后再用`;
          return {
            resetTime: '',
            refreshedSinceUse: false,
            latestResetTs: 0,
            inCooldown: true,
            cooldownMessage: `积分已用完，${timeDesc}`,
          };
        }
      }
      return { resetTime: '', refreshedSinceUse: false, latestResetTs: 0, inCooldown: false, cooldownMessage: '' };
    };

    const c = { ...emptyCounts };
    let selected = 0, waiting = 0, active = 0, exhausted = 0, problem = 0;

    for (let i = 0; i < groupFilteredAccounts.length; i++) {
      const a = groupFilteredAccounts[i];
      const slot = slotByAccountId.get(a.id);
      const st = statesObj[a.id];
      const rec = recordsObj[a.id];
      const poolTs = rec?.lastUsedAt || rec?.lastRunAt || 0;
      const lastTime = timeBasis === 'any' ? Math.max(poolTs, a.lastOpenedAt || 0) : poolTs;
      const pts =
        isDolaVideoMode
          ? (slot ? slot.points : (rec?.dolaPoints ?? null))
          : isRhVideoMode
            ? (slot ? slot.points : (rec?.rhPoints ?? null))
            : (slot ? slot.points : (st?.points ?? rec?.lastPoints));
      const videoTodayCount = rec?.dayKey === dayBounds.todayStr ? (rec?.dayGenerated || 0) : 0;
      const videoTotalCount = rec?.totalGenerated ?? 0;
      const imgTodayCount = rec?.imageDayKey === dayBounds.todayStr ? (rec?.imageDayGenerated || 0) : 0;
      const imgTotalCount = rec?.imageTotalGenerated ?? 0;
      const gptTodayCount = rec?.gptDayKey === dayBounds.todayStr ? (rec?.gptDayGenerated || 0) : 0;
      const gptTotalCount = rec?.gptTotalGenerated ?? 0;
      const dolaTodayCount = rec?.dolaDayKey === dayBounds.todayStr ? (rec?.dolaDayGenerated || 0) : 0;
      const dolaTotalCount = rec?.dolaTotalGenerated ?? 0;
      const rhTodayCount = rec?.rhDayKey === dayBounds.todayStr ? (rec?.rhDayGenerated || 0) : 0;
      const rhTotalCount = rec?.rhTotalGenerated ?? 0;
      const todayCount =
        isFlowImageMode ? imgTodayCount
          : isGptImageMode ? gptTodayCount
            : isDolaVideoMode ? dolaTodayCount
              : isRhVideoMode ? rhTodayCount
                : videoTodayCount;
      const totalCount =
        isFlowImageMode ? imgTotalCount
          : isGptImageMode ? gptTotalCount
            : isDolaVideoMode ? dolaTotalCount
              : isRhVideoMode ? rhTotalCount
                : videoTotalCount;
      const abn = rec?.abnormalCount || 0;
      const relieved = !!rec?.abnormalRelieved;
      const isAbnToday =
        (workbenchKind === 'video' || workbenchKind === 'image') &&
        abn > 0 &&
        !relieved &&
        (rec?.lastAbnormalDay === dayBounds.todayStr ||
          (rec?.lastAbnormalAt != null && rec.lastAbnormalAt >= dayBounds.todayStartTs && rec.lastAbnormalAt < dayBounds.tomorrowStartTs));

      let resetStatus: ResetStatusInfo;
      if (isGptImageMode) {
        const resetAt = rec?.gptQuotaResetAt || 0;
        if (resetAt > nowTs) {
          resetStatus = {
            resetTime: rec?.gptQuotaResetHint || '',
            refreshedSinceUse: false,
            latestResetTs: 0,
            inCooldown: true,
            cooldownMessage: `GPT 额度用完（${rec?.gptQuotaResetHint || '冷却中'}）`,
          };
        } else {
          resetStatus = { resetTime: '', refreshedSinceUse: resetAt > 0, latestResetTs: 0, inCooldown: false, cooldownMessage: '' };
        }
      } else if (isDolaVideoMode) {
        const dUtc = new Date(nowTs);
        const utcKey = `${dUtc.getUTCFullYear()}-${String(dUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(dUtc.getUTCDate()).padStart(2, '0')}`;
        const exhaustedToday = Boolean(rec?.dolaExhaustedUtcDay && rec.dolaExhaustedUtcDay === utcKey);
        resetStatus = {
          resetTime: '08:00',
          refreshedSinceUse: Boolean(rec?.dolaExhaustedUtcDay && rec.dolaExhaustedUtcDay !== utcKey),
          latestResetTs: 0,
          inCooldown: exhaustedToday,
          cooldownMessage: exhaustedToday ? 'Dola 今日 4 积分已用完（北京 08:00 重置）' : '',
        };
      } else if (isRhVideoMode) {
        const rhExh = rec?.rhExhaustedAt || 0;
        const inCd = rhExh > 0 && cooldownMs > 0 && nowTs - rhExh < cooldownMs;
        resetStatus = {
          resetTime: '',
          refreshedSinceUse: rhExh > 0 && cooldownMs > 0 && nowTs - rhExh >= cooldownMs,
          latestResetTs: 0,
          inCooldown: inCd,
          cooldownMessage: inCd ? 'RunningHub 积分不足，冷却中' : '',
        };
      } else if (isFlowImageMode) {
        if (isAbnToday) {
          resetStatus = {
            resetTime: '',
            refreshedSinceUse: false,
            latestResetTs: 0,
            inCooldown: true,
            cooldownMessage: '🚨 今日触发异常限制，当天暂停使用（次日自动复测）',
          };
        } else {
          const imgExhaustTs = rec?.imageExhaustedAt || 0;
          if (imgExhaustTs > 0 && cooldownMs > 0 && nowTs - imgExhaustTs < cooldownMs) {
            const leftMs = cooldownMs - (nowTs - imgExhaustTs);
            const leftH = Math.floor(leftMs / H);
            const leftM = Math.max(1, Math.ceil((leftMs % H) / 60000));
            const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后再用` : `约 ${leftM} 分钟后再用`;
            resetStatus = {
              resetTime: '',
              refreshedSinceUse: false,
              latestResetTs: 0,
              inCooldown: true,
              cooldownMessage: `生图额度已满，${timeDesc}`,
            };
          } else {
            resetStatus = {
              resetTime: '',
              refreshedSinceUse: imgExhaustTs > 0 && cooldownMs > 0 && nowTs - imgExhaustTs >= cooldownMs,
              latestResetTs: 0,
              inCooldown: false,
              cooldownMessage: '',
            };
          }
        }
      } else {
        resetStatus = computeResetStatus(rec, pts, isAbnToday);
      }
      const { refreshedSinceUse, inCooldown } = resetStatus;
      const isNonFlowVideo = workbenchKind !== 'video';
      const isExh = isNonFlowVideo
        ? (!isAbnToday && inCooldown)
        : (!refreshedSinceUse && (inCooldown || st?.state === 'exhausted' || (pts != null && pts < 10)));
      const canUseNow = isNonFlowVideo
        ? (!isAbnToday && !inCooldown)
        : (refreshedSinceUse || (!inCooldown && (pts != null ? pts >= cost : (!isExh && todayCount < maxV))));

      const age = lastTime > 0 ? nowTs - lastTime : Infinity;
      if (!lastTime) c.never++;
      if (age >= 6 * H) c.out_6h++;
      if (age >= 12 * H) c.out_12h++;
      if (age >= 24 * H) c.out_24h++;
      if (age >= 48 * H) c.out_48h++;
      if (lastTime > 0 && age < 6 * H) c.in_6h++;
      if (lastTime > 0 && age < 12 * H) c.in_12h++;
      if (lastTime > 0 && age < 24 * H) c.in_24h++;

      if (refreshedSinceUse) c.reset_ready++;
      if (pts == null && !isExh) c.unknown++;
      if (pts != null && pts > 50) c.gt_50++;
      if (pts != null && pts >= 50) c.ge_50++;
      if (pts != null && pts >= 20) c.ge_20++;
      if (pts != null && pts > 0) c.gt_0++;
      if (isExh || (!isImageMode && !refreshedSinceUse && pts != null && pts <= 0)) c.exhausted++;

      if (canUseNow) c.usable_now++;
      if (imgTodayCount > 0) {
        c.today_image_used_accounts++;
        c.today_image_total_tasks += imgTodayCount;
      }
      if (isImageMode) {
        if (todayCount === 0) c.today_0++;
        if (todayCount > 0 && canUseNow) c.today_partial++;
        if (isExh) c.today_full++;
      } else {
        if (todayCount === 0) c.today_0++;
        else if (todayCount < maxV) c.today_partial++;
        if (todayCount >= maxV) c.today_full++;
      }
      if (totalCount === 0) c.total_0++;
      else c.total_gt_0++;

      if (abn === 0 || relieved) c.abn_0++;
      if (abn > 0 && relieved) c.abn_relieved++;
      if (isAbnToday) c.abn_today++;
      if (abn >= 1 && !relieved) c.abn_1++;
      if (abn >= 2 && !relieved) c.abn_2++;
      if (abn >= 3 && !relieved) c.abn_3++;

      const isSelected = selectedIdSet.has(a.id);
      const abnActive = relieved ? 0 : abn;
      const isRunningNowRaw = !!slot || st?.state === 'active';
      const isExhaustedNowRaw = isImageMode
        ? isExh
        : (!refreshedSinceUse && (
            st?.state === 'exhausted' ||
            (pts != null && pts < cost) ||
            (inCooldown && abnActive === 0)
          ));
      const isProblemNowRaw = abnActive > 0 || st?.state === 'error' || (slot?.failCount || 0) > 0 || (st?.failCount || 0) > 0;
      const isWaitingNowRaw = !isRunningNowRaw && !isExhaustedNowRaw && !isProblemNowRaw && (!st || st.state === 'queued');
      const vf = {
        isSelected,
        isRunningNow: (isSelected || !!slot) && isRunningNowRaw,
        isWaitingNow: isSelected && isWaitingNowRaw,
        isExhaustedNow: isSelected && isExhaustedNowRaw,
        isProblemNow: isSelected && isProblemNowRaw,
      };
      if (vf.isSelected) selected++;
      if (vf.isWaitingNow) waiting++;
      if (vf.isRunningNow) active++;
      if (vf.isExhaustedNow) exhausted++;
      if (vf.isProblemNow) problem++;

      metaMap.set(a.id, {
        poolTs,
        lastTime,
        pts,
        todayCount,
        totalCount,
        abn,
        relieved,
        isAbnToday,
        resetStatus,
        isExh,
        canUseNow,
        vf,
      });
    }

    return {
      metaMap,
      filterCounts: c,
      accountStats: { total: groupFilteredAccounts.length, selected, waiting, active, exhausted, problem },
    };
  }, [
    mainTabKey,
    groupFilteredAccounts,
    selectedIdSet,
    selectedIds.length,
    slotByAccountId,
    state?.accountRecords,
    state?.accountStates,
    timeBasis,
    settings?.maxPerAccount,
    settings?.costPerTask,
    settings?.exhaustedCooldownHours,
    dayBounds,
    isImageMode,
  ]);

  const filterCounts = accountComputedBundle.filterCounts;
  const accountStats = accountComputedBundle.accountStats;

  // 2) 再按子标签、时间、积分、产出、异常次数、顶部快捷视图 + 搜索词过滤，并支持快捷排序 & 运行中账号置顶
  const shownAccounts = useMemo(() => {
    if (mainTabKey !== 'accounts') return EMPTY_ROW_ARRAY as unknown as AccountItem[];
    const q = search.trim().toLowerCase();
    const now = Date.now();
    const H = 3600 * 1000;
    const maxV = settings?.maxPerAccount || 4;
    const metaMap = accountComputedBundle.metaMap;
    const hideSet = poolSubTags.hideSet;
    const hasInclude = subTagsInclude.length > 0;
    const hasExclude = subTagsExclude.length > 0;
    const includeSet = hasInclude ? new Set(subTagsInclude) : null;
    const excludeSet = hasExclude ? new Set(subTagsExclude) : null;
    const includeNoSub = includeSet ? includeSet.has(NO_SUBTAG_KEY) : false;
    const excludeNoSub = excludeSet ? excludeSet.has(NO_SUBTAG_KEY) : false;

    const list = groupFilteredAccounts.filter((a) => {
      if (q && !a.email.toLowerCase().includes(q) && !a.tags.some((t) => t.toLowerCase().includes(q)) && !(a.note && a.note.toLowerCase().includes(q))) return false;

      if (hasExclude || hasInclude) {
        let subCount = 0;
        let hitEx = false;
        let hitIn = false;
        for (let i = 0; i < a.tags.length; i++) {
          const t = a.tags[i];
          if (!hideSet.has(t)) subCount++;
          if (excludeSet && excludeSet.has(t)) {
            hitEx = true;
            break;
          }
          if (includeSet && includeSet.has(t)) hitIn = true;
        }
        if (hitEx) return false;
        if (excludeNoSub && subCount === 0) return false;
        if (hasInclude && !hitIn && !(includeNoSub && subCount === 0)) return false;
      }

      const m = metaMap.get(a.id);
      if (!m) return false;

      if (timeFilter !== 'all') {
        const ts = m.lastTime;
        const age = ts > 0 ? now - ts : Infinity;
        switch (timeFilter) {
          case 'never': if (ts > 0) return false; break;
          case 'out_6h': if (age < 6 * H) return false; break;
          case 'out_12h': if (age < 12 * H) return false; break;
          case 'out_24h': if (age < 24 * H) return false; break;
          case 'out_48h': if (age < 48 * H) return false; break;
          case 'in_6h': if (!ts || age >= 6 * H) return false; break;
          case 'in_12h': if (!ts || age >= 12 * H) return false; break;
          case 'in_24h': if (!ts || age >= 24 * H) return false; break;
        }
      }

      if (pointsFilter !== 'all') {
        const pts = m.pts;
        switch (pointsFilter) {
          case 'reset_ready': if (!m.resetStatus.refreshedSinceUse) return false; break;
          case 'gt_50': if (pts == null || pts <= 50) return false; break;
          case 'ge_50': if (pts == null || pts < 50) return false; break;
          case 'ge_20': if (pts == null || pts < 20) return false; break;
          case 'gt_0': if (pts == null || pts <= 0) return false; break;
          case 'unknown': if (pts != null || m.isExh) return false; break;
          case 'exhausted': if (!m.isExh && (pts == null || pts > 0)) return false; break;
        }
      }

      if (outputFilter !== 'all') {
        const td = m.todayCount;
        const tot = m.totalCount;
        switch (outputFilter) {
          case 'usable_now': if (!m.canUseNow) return false; break;
          case 'today_0': if (td !== 0) return false; break;
          case 'today_partial':
            if (isImageMode ? !(td > 0 && m.canUseNow) : (td <= 0 || td >= maxV)) return false;
            break;
          case 'today_full':
            if (isImageMode ? !m.isExh : td < maxV) return false;
            break;
          case 'total_0': if (tot !== 0) return false; break;
          case 'total_gt_0': if (tot <= 0) return false; break;
        }
      }

      if (abnormalFilter !== 'all') {
        switch (abnormalFilter) {
          case 'abn_0': if (m.abn > 0 && !m.relieved) return false; break;
          case 'abn_today': if (!m.isAbnToday) return false; break;
          case 'abn_relieved': if (!(m.abn > 0 && m.relieved)) return false; break;
          case 'abn_1': if (m.abn < 1 || m.relieved) return false; break;
          case 'abn_2': if (m.abn < 2 || m.relieved) return false; break;
          case 'abn_3': if (m.abn < 3 || m.relieved) return false; break;
        }
      }

      const vf = m.vf;
      switch (accountView) {
        case 'selected': return vf.isSelected;
        case 'waiting': return vf.isWaitingNow;
        case 'active': return vf.isRunningNow;
        case 'exhausted': return vf.isExhaustedNow;
        case 'problem': return vf.isProblemNow;
        default: return true;
      }
    });

    if (sortBy !== 'default' || (pinActive && slotByAccountId.size > 0)) {
      return [...list].sort((a, b) => {
        if (pinActive && slotByAccountId.size > 0) {
          const pa = slotByAccountId.has(a.id) ? 1 : 0;
          const pb = slotByAccountId.has(b.id) ? 1 : 0;
          if (pa !== pb) return pb - pa;
        }
        const ma = metaMap.get(a.id);
        const mb = metaMap.get(b.id);
        switch (sortBy) {
          case 'oldest_used': return (ma?.lastTime || 0) - (mb?.lastTime || 0);
          case 'newest_used': return (mb?.lastTime || 0) - (ma?.lastTime || 0);
          case 'points_desc': return (mb?.pts ?? -1) - (ma?.pts ?? -1);
          case 'points_asc': return (ma?.pts ?? 999999) - (mb?.pts ?? 999999);
          case 'today_asc': return (ma?.todayCount || 0) - (mb?.todayCount || 0) || (ma?.lastTime || 0) - (mb?.lastTime || 0);
          case 'total_desc': return (mb?.totalCount || 0) - (ma?.totalCount || 0);
          case 'abnormal_desc': return (mb?.abn || 0) - (ma?.abn || 0);
          case 'reset_time_asc': {
            const ra = ma?.resetStatus.resetTime || '99:99';
            const rb = mb?.resetStatus.resetTime || '99:99';
            return ra.localeCompare(rb);
          }
          default: return 0;
        }
      });
    }
    return list;
  }, [
    mainTabKey,
    groupFilteredAccounts,
    search,
    poolSubTags.hideSet,
    subTagsInclude,
    subTagsExclude,
    timeFilter,
    pointsFilter,
    outputFilter,
    abnormalFilter,
    accountView,
    settings?.maxPerAccount,
    pinActive,
    sortBy,
    slotByAccountId,
    accountComputedBundle.metaMap,
    isImageMode,
  ]);

  const effectiveAccountPage = Math.min(accountPage, Math.max(1, Math.ceil(shownAccounts.length / accountPageSize)));
  const pagedAccounts = useMemo(
    () => shownAccounts.slice((effectiveAccountPage - 1) * accountPageSize, effectiveAccountPage * accountPageSize),
    [shownAccounts, effectiveAccountPage, accountPageSize],
  );
  const pagedSelectedIds = useMemo(
    () => pagedAccounts.filter((a) => selectedIdSet.has(a.id)).map((a) => a.id),
    [pagedAccounts, selectedIdSet],
  );

  const hasExtraFilter = subTagsInclude.length > 0 || subTagsExclude.length > 0 || timeFilter !== 'all' || pointsFilter !== 'all' || outputFilter !== 'all' || abnormalFilter !== 'all' || sortBy !== 'default' || accountView !== 'all' || !!search.trim();
  const resetExtraFilters = () => {
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    setTimeFilter('all');
    setPointsFilter('all');
    setOutputFilter('all');
    setAbnormalFilter('all');
    setSortBy('default');
    setAccountView('all');
    setSearch('');
    setAccountPage(1);
  };
  const toggleSubTagInclude = useCallback((tag: string) => {
    setAccountPage(1);
    setSubTagsInclude((prev) => (prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag]));
  }, []);

  const setAccountSelection = (ids: number[]) => {
    // 保持账号管理里的顺序，并自动剔除已被「排除分组」排除的账号，同时记住在当前批次中
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    const excludedAccountIds = new Set(
      accounts
        .filter((a) => excludedGroups.length && ((excludedGroups.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => excludedGroups.includes(t))))
        .map((a) => a.id),
    );
    const activeSlotIds = new Set(
      (state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId),
    );
    const cleaned = Array.from(new Set([...ids, ...activeSlotIds]))
      .filter((id) => !excludedAccountIds.has(id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nextBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: cleaned } : b));
    patchSettings({ accountIds: cleaned, accountBatches: nextBatches, activeBatchId });
  };

  // 计算某个批次列表下的各批次可用账号集合（按 dedupe 决定是否跨批次去重）
  const computeBatchesDeduped = (
    batches: FlowAccountBatchPreset[],
    nextExcluded: string[],
    dedupe: boolean = dedupeAccountBatches,
  ) => {
    const base = accounts.filter((a) => {
      if (nextExcluded.length) {
        if (nextExcluded.includes(UNTAGGED_KEY) && a.tags.length === 0) return false;
        if (a.tags.some((t) => nextExcluded.includes(t))) return false;
      }
      return true;
    });
    const anyHasGroups = batches.some((x) => Array.isArray(x.groups) && x.groups.length > 0);
    const seen = new Set<number>();
    return batches.map((b, idx) => {
      const gList = Array.isArray(b.groups) ? b.groups : [];
      const raw = gList.length === 0
        ? (idx === 0 && !anyHasGroups ? base : [])
        : base.filter((a) => (gList.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => gList.includes(t)));
      const deduped = dedupe ? raw.filter((a) => !seen.has(a.id)) : raw;
      if (dedupe) {
        for (const a of deduped) seen.add(a.id);
      }
      return { batch: b, deduped };
    });
  };

  const toggleDedupeAccountBatches = (nextDedupe: boolean) => {
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    const prevComputed = computeBatchesDeduped(accountBatches, excludedGroups, dedupeAccountBatches);
    const nextComputed = computeBatchesDeduped(accountBatches, excludedGroups, nextDedupe);
    const prevCur = prevComputed.find((x) => x.batch.id === activeBatchId) || prevComputed[0];
    const nextCur = nextComputed.find((x) => x.batch.id === activeBatchId) || nextComputed[0];
    const prevAllowedSet = new Set((prevCur?.deduped || []).map((a) => a.id));
    const nextAllowedList = nextCur?.deduped || [];
    const nextAllowedSet = new Set(nextAllowedList.map((a) => a.id));
    const activeSlotIds = new Set(
      (state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId),
    );
    let mergedSelected: number[];
    if (nextDedupe) {
      mergedSelected = selectedIds.filter((id) => nextAllowedSet.has(id) || activeSlotIds.has(id));
    } else {
      // 关闭去重时，把原本被前序批次去重掉的账号自动恢复到勾选里
      const newlyRestored = nextAllowedList.filter((a) => !prevAllowedSet.has(a.id)).map((a) => a.id);
      const baseSel = selectedIds.filter((id) => nextAllowedSet.has(id) || activeSlotIds.has(id));
      mergedSelected = baseSel.length === 0 && newlyRestored.length === 0
        ? nextAllowedList.map((a) => a.id)
        : Array.from(new Set([...baseSel, ...newlyRestored, ...activeSlotIds]));
    }
    const nextAccountIds = Array.from(new Set(mergedSelected)).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const nextBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: nextAccountIds } : b));
    setAccountPage(1);
    patchSettings({
      dedupeAccountBatches: nextDedupe,
      accountIds: nextAccountIds,
      accountBatches: nextBatches,
      activeBatchId,
    });
  };

  const updateGroupFilter = (nextEnabled: string[], nextExcluded: string[]) => {
    // 更改当前批次的分组时自动记住，并把以前批次已占用的重复账号自动剔除（以第一批为准）
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    const prevGroups = new Set(enabledGroups);
    const addedGroups = nextEnabled.filter((g) => !prevGroups.has(g));
    const nextBatchesRaw = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, groups: nextEnabled } : b));
    const computed = computeBatchesDeduped(nextBatchesRaw, nextExcluded);
    const curComputed = computed.find((x) => x.batch.id === activeBatchId) || computed[0];
    const allowedSet = new Set((curComputed?.deduped || []).map((a) => a.id));
    const activeSlotIds = new Set(
      (state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId),
    );

    // 如果刚往当前批次新加了分组，自动把新加分组里（去重后）的账号也勾上，省去再手动点全选
    const newlyAddedAccountIds = addedGroups.length
      ? (curComputed?.deduped || [])
          .filter((a) => (addedGroups.includes(UNTAGGED_KEY) && a.tags.length === 0) || a.tags.some((t) => addedGroups.includes(t)))
          .map((a) => a.id)
      : [];
    const mergedSelected = Array.from(new Set([...selectedIds, ...newlyAddedAccountIds]));
    const nextAccountIds = mergedSelected
      .filter((id) => allowedSet.has(id) || activeSlotIds.has(id))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

    const nextBatches = nextBatchesRaw.map((b) => (b.id === activeBatchId ? { ...b, accountIds: nextAccountIds } : b));
    setAccountPage(1);
    patchSettings({
      enabledGroups: nextEnabled,
      excludedGroups: nextExcluded,
      accountIds: nextAccountIds,
      accountBatches: nextBatches,
      activeBatchId,
    });
  };

  const switchAccountBatch = (targetBatchId: string) => {
    if (targetBatchId === activeBatchId) return;
    const order = new Map(accounts.map((a, i) => [a.id, i]));
    // 先把当前批次的勾选保存好
    const savedBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: selectedIds } : b));
    const computed = computeBatchesDeduped(savedBatches, excludedGroups);
    const targetEntry = computed.find((x) => x.batch.id === targetBatchId);
    if (!targetEntry) return;
    const allowedSet = new Set(targetEntry.deduped.map((a) => a.id));
    const activeSlotIds = new Set(
      (state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId),
    );
    const savedTargetIds = (targetEntry.batch.accountIds || []).filter((id) => allowedSet.has(id));
    // 如果目标批次已经有保存过的勾选，恢复它的勾选；如果还没有勾选过但已选了分组，默认全选该批次去重后的账号
    const restoredIds = savedTargetIds.length > 0
      ? savedTargetIds
      : targetEntry.deduped.map((a) => a.id);
    const nextAccountIds = Array.from(new Set([...restoredIds, ...activeSlotIds]))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    const finalBatches = savedBatches.map((b) => (b.id === targetBatchId ? { ...b, accountIds: nextAccountIds } : b));
    setAccountPage(1);
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    patchSettings({
      activeBatchId: targetBatchId,
      enabledGroups: targetEntry.batch.groups || [],
      accountIds: nextAccountIds,
      accountBatches: finalBatches,
    });
  };

  const addAccountBatch = () => {
    const nextIdx = accountBatches.length + 1;
    const newBatch: FlowAccountBatchPreset = {
      id: `batch_${Date.now()}`,
      name: toChineseBatchName(nextIdx),
      groups: [],
      accountIds: [],
    };
    const savedBatches = accountBatches.map((b) => (b.id === activeBatchId ? { ...b, accountIds: selectedIds } : b));
    const nextBatches = [...savedBatches, newBatch];
    const activeSlotIds = Array.from(
      new Set((state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId)),
    );
    setAccountPage(1);
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    patchSettings({
      accountBatches: nextBatches,
      activeBatchId: newBatch.id,
      enabledGroups: [],
      accountIds: activeSlotIds,
    });
    message.success(`已新增「${newBatch.name}」，请在下方选择该批次要包含的分组`);
  };

  const removeAccountBatch = (batchId: string) => {
    if (accountBatches.length <= 1) {
      message.warning('至少保留一个账号批次');
      return;
    }
    const remaining = accountBatches
      .filter((b) => b.id !== batchId)
      .map((b, idx) => ({
        ...b,
        name: /^第.+批账号$/.test(b.name) ? toChineseBatchName(idx + 1) : b.name,
      }));
    const nextActiveId = batchId === activeBatchId ? remaining[0].id : activeBatchId;
    const computed = computeBatchesDeduped(remaining, excludedGroups);
    const targetEntry = computed.find((x) => x.batch.id === nextActiveId) || computed[0];
    const allowedSet = new Set(targetEntry.deduped.map((a) => a.id));
    const activeSlotIds = new Set(
      (state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId),
    );
    const restoredIds = (targetEntry.batch.accountIds || []).filter((id) => allowedSet.has(id));
    const nextAccountIds = Array.from(new Set([
      ...(restoredIds.length ? restoredIds : targetEntry.deduped.map((a) => a.id)),
      ...activeSlotIds,
    ]));
    setAccountPage(1);
    patchSettings({
      accountBatches: remaining,
      activeBatchId: nextActiveId,
      enabledGroups: targetEntry.batch.groups || [],
      accountIds: nextAccountIds,
    });
  };

  const TOOL_POOL_SPECS: Array<{ kind: FlowWorkbenchKind; label: string; icon: string }> = [
    { kind: 'video', label: 'Flow 生视频', icon: '🎬' },
    { kind: 'image', label: 'Flow 生图', icon: '🖼' },
    { kind: 'gpt_image', label: 'GPT 生图', icon: '🎨' },
    { kind: 'dola_video', label: 'Dola 生视频', icon: '🎞' },
    { kind: 'rh_video', label: 'RH 生视频', icon: '⚡' },
  ];
  const curToolPoolSpec = TOOL_POOL_SPECS.find((t) => t.kind === workbenchKind) || TOOL_POOL_SPECS[0];

  const copyAccountPoolFromKind = (sourceKind: FlowWorkbenchKind) => {
    if (sourceKind === workbenchKind) return;
    const srcPool = settings?.accountPoolsByKind?.[sourceKind];
    if (!srcPool) {
      message.warning('源工具暂无已保存的账号组配置');
      return;
    }
    const activeSlotIds = Array.from(
      new Set((state?.slots || []).filter((s) => (s.kind || 'video') === workbenchKind).map((s) => s.accountId)),
    );
    const clonedBatches = (srcPool.accountBatches || []).map((b) => ({
      ...b,
      groups: [...(b.groups || [])],
      accountIds: [...(b.accountIds || [])],
    }));
    const nextIds = Array.from(new Set([...(srcPool.accountIds || []), ...activeSlotIds]));
    setAccountPage(1);
    setSubTagsInclude([]);
    setSubTagsExclude([]);
    patchSettings({
      enabledGroups: [...(srcPool.enabledGroups || [])],
      excludedGroups: [...(srcPool.excludedGroups || [])],
      accountBatches: clonedBatches,
      activeBatchId: srcPool.activeBatchId || clonedBatches[0]?.id || 'batch_1',
      accountIds: nextIds,
    });
    const srcLabel = TOOL_POOL_SPECS.find((t) => t.kind === sourceKind)?.label || sourceKind;
    message.success(`已将「${srcLabel}」的账号组配置复制到「${curToolPoolSpec.label}」（后续各自独立保存）`);
  };

  const [promptEdit, setPromptEdit] = useState<{
    rowId: string;
    imageName: string;
    imagePath?: string;
    endImageName?: string;
    endImagePath?: string;
    mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES';
    groupName: string;
    prompt: string;
    spokenScript?: string;
    isSplitNew?: boolean;
    sourceRowId?: string;
    sourceGroupName?: string;
    sourcePrompt?: string;
    editSourcePrompt?: boolean;
    keepOldVideo?: boolean;
    targetVersion?: number;
  } | null>(null);
  const [siblingImages, setSiblingImages] = useState<Array<{ path: string; name: string }>>([]);
  const [siblingPickTarget, setSiblingPickTarget] = useState<'primary' | 'end'>('primary');
  const [quickEndNameDraft, setQuickEndNameDraft] = useState<Record<string, string>>({});

  const loadSiblingImagesFor = useCallback(async (imagePath?: string, groupName?: string) => {
    try {
      const list = await IPC.send('flowPoolListSiblingImages', { imagePath, groupName });
      setSiblingImages(Array.isArray(list) ? list : []);
    } catch {
      setSiblingImages([]);
    }
  }, []);

  const openRowEditModal = useCallback(
    (r: FlowRow) => {
      const hasExisting = Boolean(
        r.outputPath || (r.outputPaths && r.outputPaths.length > 0) || r.rejectedOutputPath || r.replaceOld === false,
      );
      const { activeVersion } = getRowPromptVersions(r);
      setSiblingPickTarget('primary');
      setPromptEdit({
        rowId: r.id,
        imageName: r.imageName || '',
        imagePath: r.imagePath,
        endImageName: r.endImageName || '',
        endImagePath: r.endImagePath,
        mode: r.mode,
        groupName: r.groupName || '',
        prompt: r.prompt || '',
        keepOldVideo: hasExisting,
        targetVersion: activeVersion,
      });
      loadSiblingImagesFor(r.imagePath || r.endImagePath, r.groupName);
    },
    [loadSiblingImagesFor],
  );

  const handleSplitRow = useCallback(
    (r: FlowRow) => {
      run(
        async () => {
          const res = await IPC.send('flowPoolSplitRow', { sourceRowId: r.id });
          const nr: FlowRow = res.newRow;
          setSelectedRowKeys((prev) => Array.from(new Set([...prev, nr.id])));
          setSiblingPickTarget('primary');
          setPromptEdit({
            rowId: nr.id,
            imageName: nr.imageName || '',
            imagePath: nr.imagePath,
            endImageName: nr.endImageName || '',
            endImagePath: nr.endImagePath,
            mode: nr.mode,
            groupName: nr.groupName || '',
            prompt: nr.prompt || '',
            isSplitNew: true,
            sourceRowId: r.id,
            sourceGroupName: r.groupName,
            sourcePrompt: r.prompt || '',
            editSourcePrompt: false,
          });
          loadSiblingImagesFor(nr.imagePath || r.imagePath, nr.groupName);
          return res;
        },
        (res) => `✂️ 已拆分创建新任务「${res.newRow?.groupName}」，可更换图片与修改描述词`,
      );
    },
    [loadSiblingImagesFor],
  );

  const handlePickImageForRow = useCallback((r: FlowRow, slot: 'primary' | 'end' = 'primary') => {
    run(
      async () => {
        const res = await IPC.send('flowPoolPickRowImage', {
          rowId: r.id,
          currentImagePath: slot === 'end' ? r.endImagePath || r.imagePath : r.imagePath,
          slot,
        });
        return res;
      },
      (res) =>
        res?.canceled
          ? ''
          : slot === 'end'
            ? `🖼 已设置第 2 张图为：${res?.imageName}`
            : `🖼 已更换图片并同步更新图片名字为：${res?.imageName}`,
    );
  }, []);

  const handleSetEndImageByName = useCallback((r: FlowRow, rawName: string) => {
    const clean = String(rawName || '').trim();
    if (!clean) {
      message.warning('请输入第 2 张图片的名字');
      return;
    }
    run(
      async () => {
        const res = await IPC.send('flowPoolSetRowEndImageByName', r.id, clean);
        setQuickEndNameDraft((prev) => {
          const next = { ...prev };
          delete next[r.id];
          return next;
        });
        return res;
      },
      (res) =>
        res?.matched
          ? `🖼 已添加第 2 张图并自动匹配素材：${res.endImageName}`
          : `📝 已写入第 2 张图名「${res?.endImageName || clean}」（未在素材目录自动找到，可点「查找素材」或手动选图）`,
    );
  }, []);

  const handleClearEndImage = useCallback((r: FlowRow) => {
    run(
      () => IPC.send('flowPoolClearRowEndImage', r.id),
      () => `已移除「${r.groupName}」的第 2 张图`,
    );
  }, []);

  const handleSwapRowImages = useCallback((r: FlowRow) => {
    run(
      () => IPC.send('flowPoolSwapRowImages', r.id),
      () => `⇄ 已互换「${r.groupName}」的两张图片顺序`,
    );
  }, []);

  const handleSetRowsMode = useCallback((ids: string[], mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES' | null) => {
    if (!ids.length) return;
    run(
      () => IPC.send('flowPoolSetRowsMode', ids, mode || null),
      (res) => {
        const label = mode === 'VIDEO_FRAMES' ? '帧模式（首尾帧）' : mode === 'VIDEO_REFERENCES' ? '素材模式（参考图）' : '跟随全局设置';
        return `已将 ${res?.count ?? ids.length} 条任务设为「${label}」`;
      },
    );
  }, []);

  /** 按粘贴时的固定交付 4 列表格格式（图片名字 | 空白/尾帧列 | 图片组名字 | 最终描述词）一键复制任务数据 */
  const copyRowsAsDeliveryTable = useCallback(async (targetRows: FlowRow[], scopeLabel = '当前表格') => {
    if (!targetRows.length) {
      message.warning(`没有可复制的${scopeLabel}任务数据`);
      return;
    }
    const escapeTsvCell = (val: string) => {
      const s = String(val ?? '');
      if (/[\r\n\t"]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const escapeHtml = (val: string) =>
      String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\r?\n/g, '<br>');

    const curTabId = state?.activeTaskTabId;
    const hasExplicitScript = targetRows.some((r) => Boolean(getExplicitSpokenScript(r, curTabId)));
    const tsv = targetRows
      .map((r) =>
        (hasExplicitScript
          ? [r.imageName || '', r.endImageName || '', r.groupName || '', r.prompt || '', getExplicitSpokenScript(r, curTabId)]
          : [r.imageName || '', r.endImageName || '', r.groupName || '', r.prompt || '']
        )
          .map(escapeTsvCell)
          .join('\t'),
      )
      .join('\n');

    const html = `<table><tbody>${targetRows
      .map((r) =>
        hasExplicitScript
          ? `<tr><td>${escapeHtml(r.imageName || '')}</td><td>${escapeHtml(r.endImageName || '')}</td><td>${escapeHtml(
              r.groupName || '',
            )}</td><td>${escapeHtml(r.prompt || '')}</td><td>${escapeHtml(getExplicitSpokenScript(r, curTabId))}</td></tr>`
          : `<tr><td>${escapeHtml(r.imageName || '')}</td><td>${escapeHtml(r.endImageName || '')}</td><td>${escapeHtml(
              r.groupName || '',
            )}</td><td>${escapeHtml(r.prompt || '')}</td></tr>`,
      )
      .join('')}</tbody></table>`;

    try {
      await IPC.send('flowPoolWriteClipboard', { text: tsv, html });
    } catch {
      await navigator.clipboard.writeText(tsv);
    }
    message.success(
      hasExplicitScript
        ? `✓ 已复制 ${targetRows.length} 条${scopeLabel}数据（5 列表格格式：图片名字 | 空白列 | 图片组名字 | 最终描述词 | 独立文案列）`
        : `✓ 已复制 ${targetRows.length} 条${scopeLabel}生成数据（保持 4 列表格格式：图片名字 | 空白列 | 图片组名字 | 最终描述词）`,
    );
  }, [state?.activeTaskTabId]);

  /** 复制单行图片（优先翻转图，否则原图）到系统剪贴板，支持直接在浏览器/网页中 Cmd+V 粘贴图片 */
  const copyRowImage = useCallback(async (r: FlowRow) => {
    const targetPath = r.flippedPath || r.imagePath || '';
    if (!targetPath) {
      message.warning(`「${r.groupName || r.imageName}」尚未匹配到图片文件，请先点击「🖼 查找/刷新素材」`);
      return;
    }
    try {
      const res = await IPC.send('flowPoolCopyImageToClipboard', targetPath);
      message.success(`🖼 已复制图片到剪贴板：${res.name}（可直接 Cmd+V 粘贴图片）`);
    } catch (e: any) {
      message.error(e?.message || String(e));
    }
  }, []);

  /** 单独复制单行的最终描述词文本 */
  const copyRowPrompt = useCallback(async (r: FlowRow) => {
    const text = String(r.prompt || '').trim();
    if (!text) {
      message.warning(`「${r.groupName || r.imageName}」的描述词为空`);
      return;
    }
    try {
      await IPC.send('flowPoolWriteClipboard', { text });
    } catch {
      await navigator.clipboard.writeText(text);
    }
    message.success(`📝 已复制「${r.groupName || r.imageName}」的描述词`);
  }, []);

  const setAccountSelectionRef = useRef(setAccountSelection);
  setAccountSelectionRef.current = setAccountSelection;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const rowColumns = useMemo(() => [
    { title: '#', width: 56, render: (_: any, __: any, i: number) => (effectiveRowPage - 1) * rowPageSize + i + 1 },
    {
      title: <Tooltip title="勾选「删旧」：重新生成成功后，旧视频挪进保存目录里的「_旧视频回收站」文件夹（不会彻底删除）；取消勾选：旧视频保留，新视频命名为「名字 (1).mp4」「(2)」…">操作 ⓘ</Tooltip>,
      width: 410,
      render: (_: any, r: FlowRow) => {
        const busyRow = r.status === 'assigned' || r.status === 'running';
        const isMarkedRegen = r.status === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <Space size={4} wrap={false}>
              <button
                type="button"
                disabled={busyRow}
                title="立即启动浏览器重新生成当前这一条任务（优先唤醒存有同图且有积分的原账号 0 上传秒跑，只生成本条）"
                onClick={() =>
                  run(
                    async () => {
                      setSelectedRowKeys([r.id]);
                      return IPC.send('flowPoolStartSelected', [r.id], 'regenerate');
                    },
                    () => `🚀 已立即开始重新生成「${r.groupName}」`,
                  )
                }
                style={{
                  padding: '0 8px',
                  height: 28,
                  fontSize: 12,
                  fontWeight: 600,
                  borderRadius: 6,
                  border: '1px solid #ea580c',
                  background: busyRow ? '#fdba74' : '#ea580c',
                  color: '#ffffff',
                  cursor: busyRow ? 'not-allowed' : 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                🚀 立即重跑
              </button>
            {isMarkedRegen ? (
              <Button size="small" type="primary" ghost disabled={busyRow}
                title="取消「待重新生成」标记，恢复为「已完成」状态（保留已有成片）"
                onClick={() => run(() => IPC.send('flowPoolCancelRegenerate', [r.id]), () => '已取消重跑，恢复为已完成')}>↩ 取消重跑</Button>
            ) : (
              <Button size="small" disabled={busyRow}
                title="将本条标记为「🔁 待重新生成」（不会立即启动，可攒多条后一起生成）"
                onClick={() => run(() => IPC.send('flowPoolResetRows', [r.id], false), () => '已标记重新生成')}>🔁 标重跑</Button>
            )}
            <Button
              size="small"
              title="将当前任务拆分为两个片段：紧挨在下方复制生成一条「原图片组名字(2)」的新任务，支持直接更换图片（图片名字自动根据新图同步）和修改描述词"
              style={{ borderColor: '#7c3aed', color: '#6d28d9', background: '#f5f3ff', fontWeight: 600 }}
              onClick={() => handleSplitRow(r)}
            >
              ➕ 拆分
            </Button>
            <Button size="small" disabled={busyRow || !r.imagePath} type={r.flippedPath ? 'default' : (r.status === 'failed' ? 'primary' : 'default')} ghost={r.status === 'failed' && !r.flippedPath}
              title={r.flippedPath ? '当前已水平翻转，点击恢复原图（失败行会同时重新排队）' : '手动将此图水平翻转（上传被拒时可点此翻转重跑）'}
              onClick={() => run(() => IPC.send('flowPoolFlipRows', [r.id], !r.flippedPath, r.status === 'failed'), () => r.flippedPath ? '已恢复原图' : (r.status === 'failed' ? '已水平翻转并加入待生成' : '已水平翻转图片'))}>
              {r.flippedPath ? '恢复原图' : (r.status === 'failed' ? '↔ 翻转重跑' : '↔ 翻转')}
            </Button>
            <span title={r.replaceOld !== false ? '重新生成后，旧视频挪进「_旧视频回收站」' : '重新生成后保留旧视频，新视频加 (1)(2)… 编号'}>
              <Checkbox checked={r.replaceOld !== false}
                onChange={(e) => IPC.send('flowPoolSetReplaceOld', [r.id], e.target.checked)}>删旧</Checkbox>
            </span>
          </Space>
          <Space size={4} wrap>
            <Button
              size="small"
              disabled={!r.imagePath && !r.flippedPath}
              title="复制本行图片到系统剪贴板（若已翻转则复制翻转图），可在浏览器/网页中直接 Cmd+V 粘贴图片"
              onClick={() => void copyRowImage(r)}
              style={{
                padding: '0 7px',
                height: 22,
                fontSize: 11.5,
                borderRadius: 5,
                borderColor: '#38bdf8',
                color: '#0369a1',
                background: '#f0f9ff',
                fontWeight: 600,
              }}
            >
              🖼 复制图
            </Button>
            <Button
              size="small"
              title="复制本行的 4 列生成资料（图片名字 | 空白列 | 图片组名字 | 最终描述词），可直接粘贴到表格或工具包"
              onClick={() => void copyRowsAsDeliveryTable([r], `「${r.groupName || r.imageName}」`)}
              style={{
                padding: '0 7px',
                height: 22,
                fontSize: 11.5,
                borderRadius: 5,
                borderColor: '#a5b4fc',
                color: '#3730a3',
                background: '#eef2ff',
                fontWeight: 600,
              }}
            >
              📄 复制生成资料列
            </Button>
            <Button
              size="small"
              disabled={!r.prompt}
              title="单独复制本行的最终描述词文本"
              onClick={() => void copyRowPrompt(r)}
              style={{
                padding: '0 7px',
                height: 22,
                fontSize: 11.5,
                borderRadius: 5,
                borderColor: '#6ee7b7',
                color: '#065f46',
                background: '#ecfdf5',
                fontWeight: 600,
              }}
            >
              📝 复制描述词
            </Button>
          </Space>
          </div>
        );
      },
    },
    {
      title: '状态', dataIndex: 'status', width: 165,
      render: (s: FlowRow['status'], r: FlowRow) => {
        const isMarkedRegen = s === 'pending' && !!(r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || ''));
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
            {isMarkedRegen ? (
              <Tooltip title="点击直接取消「待重新生成」，恢复原状态（保留已有成片或不合格片段）">
                <span>
                  <StatusPill
                    tone="regen"
                    onClick={() =>
                      run(
                        () => IPC.send('flowPoolCancelRegenerate', [r.id]),
                        () => (r.rejectedOutputPath ? '已取消重跑，恢复为「🗑️ 有片段·但不合格」' : '已取消重跑，恢复为已完成'),
                      )
                    }
                  >
                    {r.vkReturnState === 'pending_regen' ? '🔗 VK打回·待重跑 ✕' : '🔁 待重新生成 ✕'}
                  </StatusPill>
                </span>
              </Tooltip>
            ) : s === 'done' && r.regenCount ? (
              <StatusPill tone="regen_done">
                🔁 已重新生成{r.regenCount > 1 ? ` ×${r.regenCount}` : ''}
              </StatusPill>
            ) : (
              <StatusPill tone={ROW_STATUS[s].tone}>{ROW_STATUS[s].text}</StatusPill>
            )}
            {r.vkReturnState === 'running_regen' ? (
              <Tag color="blue" style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', fontWeight: 700 }}>
                ⚡ VK打回·重跑中
              </Tag>
            ) : r.vkReturnState === 'synced_back' ? (
              <Tooltip title="重新生成完成后已自动通过 notifyClipUpdated 同步回传给 VideoKit">
                <Tag color="success" style={{ margin: 0, fontSize: 11, lineHeight: '16px', padding: '0 6px', fontWeight: 700 }}>
                  ✅ 已重跑并回传 VK
                </Tag>
              </Tooltip>
            ) : null}
            {r.vkUpdatedPrompt ? (
              <Tag color="purple" style={{ margin: 0, fontSize: 10.5, lineHeight: '15px', padding: '0 5px' }}>
                ✏️ VK已同步改词
              </Tag>
            ) : null}
            {r.vkUpdatedImage ? (
              <Tag color="cyan" style={{ margin: 0, fontSize: 10.5, lineHeight: '15px', padding: '0 5px' }}>
                🖼 VK已同步换图
              </Tag>
            ) : null}
            {(r.roundTarget || 1) > 1 && (s === 'pending' || s === 'assigned' || s === 'running') && !isMarkedRegen ? (
              <span style={{ fontSize: 11, color: '#0369a1', fontWeight: 600 }}>
                {s === 'pending' && (r.roundDone || 0) > 0
                  ? `已完成 ${r.roundDone}/${r.roundTarget} 遍 · 待第 ${(r.roundDone || 0) + 1} 遍`
                  : `第 ${Math.min((r.roundDone || 0) + 1, r.roundTarget || 1)}/${r.roundTarget} 遍`}
              </span>
            ) : null}
            {(r.outputPaths?.length || 0) > 1 ? (
              <Tooltip title={(r.outputPaths || []).map((p) => p.split(/[/\\]/).pop()).join('\n')}>
                <span style={{ fontSize: 11, color: '#475569', fontWeight: 600, cursor: 'help' }}>
                  已出 {r.outputPaths!.length} 版成片
                </span>
              </Tooltip>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '审核与片段状态',
      width: 185,
      render: (_: any, r: FlowRow) => {
        const clipPath = r.outputPath || r.rejectedOutputPath || '';
        const hasVideo = Boolean(clipPath && (r.status === 'done' || r.status === 'generated' || (!r.forceRegenerate && (r.roundDone || 0) > 0)));
        const normPath = clipPath.replace(/\\/g, '/');
        const inRejectedDir = Boolean(r.rejectedOutputPath || normPath.includes('/不合格/') || normPath.includes('/不合格淘汰/'));
        const inSelectedDir = Boolean(r.outputPath && normPath.includes('/已选素材/'));
        const cur = r.reviewStatus;
        let badgeBg = '#f1f5f9';
        let badgeBorder = '#cbd5e1';
        let badgeColor = '#64748b';
        let badgeText = !r.imagePath && r.status === 'pending' ? '🖼️ 缺原图素材' : '⏳ 未出片·待生成';

        if (cur === 'pass') {
          badgeBg = '#16a34a';
          badgeBorder = '#15803d';
          badgeColor = '#ffffff';
          badgeText = '✓ 有片段·审核合格';
        } else if (cur === 'usable') {
          badgeBg = '#d97706';
          badgeBorder = '#b45309';
          badgeColor = '#ffffff';
          badgeText = '△ 有片段·勉强可用';
        } else if (cur === 'reject') {
          badgeBg = '#dc2626';
          badgeBorder = '#b91c1c';
          badgeColor = '#ffffff';
          badgeText = '🗑️ 有片段·但不合格';
        } else if (hasVideo) {
          badgeBg = '#e0f2fe';
          badgeBorder = '#38bdf8';
          badgeColor = '#0369a1';
          badgeText = '⏳ 有片段·待审核';
        }

        const setReview = (target: 'pass' | 'usable' | 'reject') => {
          const next = cur === target ? null : target;
          IPC.send('flowPoolSetRowReviewStatus', [r.id], next)
            .then(() => {
              message.success(
                next === 'pass'
                  ? inRejectedDir
                    ? '✓ 已从「不合格」目录救回原分组并标记为审核合格！'
                    : '已标记为「✓ 审核合格」'
                  : next === 'usable'
                  ? '已标记为「△ 勉强可用」'
                  : next === 'reject'
                  ? '已标记为「🗑️ 有片段·但不合格」'
                  : '已恢复为「⏳ 待审核」',
              );
              refresh();
            })
            .catch(() => {});
        };

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: 22,
                padding: '0 9px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 700,
                background: badgeBg,
                border: `1.5px solid ${badgeBorder}`,
                color: badgeColor,
                whiteSpace: 'nowrap',
              }}
            >
              {badgeText}
            </span>
            {cur === 'reject' && clipPath ? (
              <Tooltip title={clipPath}>
                <span
                  onClick={() => IPC.send('flowPoolOpenPath', clipPath)}
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    padding: '1px 6px',
                    borderRadius: 4,
                    cursor: 'pointer',
                    background: inRejectedDir ? '#fef2f2' : '#fff7ed',
                    color: inRejectedDir ? '#b91c1c' : '#c2410c',
                    border: `1px solid ${inRejectedDir ? '#fecaca' : '#fed7aa'}`,
                  }}
                >
                  {inRejectedDir ? '📁 已在「不合格」目录' : '📂 仍在原分组目录(未移走)'}
                </span>
              </Tooltip>
            ) : (cur === 'pass' || cur === 'usable') && inSelectedDir ? (
              <Tooltip title={clipPath}>
                <span
                  onClick={() => IPC.send('flowPoolOpenPath', clipPath)}
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    padding: '1px 6px',
                    borderRadius: 4,
                    cursor: 'pointer',
                    background: '#f0fdf4',
                    color: '#15803d',
                    border: '1px solid #bbf7d0',
                  }}
                >
                  📦 已在「已选素材」目录
                </span>
              </Tooltip>
            ) : null}
            {hasVideo || cur ? (
              <div style={{ display: 'inline-flex', gap: 3, flexWrap: 'wrap' }}>
                <Tooltip title={cur === 'pass' ? '再次点击取消标记（恢复待审核）' : inRejectedDir ? '将文件从「不合格」文件夹移回原分组，并标记为审核合格' : '标记为审核合格（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('pass')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'pass' ? 700 : 600,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'pass' ? '#15803d' : '#bbf7d0'}`,
                      background: cur === 'pass' ? '#16a34a' : '#f0fdf4',
                      color: cur === 'pass' ? '#ffffff' : '#15803d',
                    }}
                  >
                    {cur === 'reject' ? '✓ 救回合格' : '合格'}
                  </button>
                </Tooltip>
                <Tooltip title={cur === 'usable' ? '再次点击取消标记（恢复待审核）' : '标记为勉强可用（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('usable')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'usable' ? 700 : 500,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'usable' ? '#b45309' : '#fde68a'}`,
                      background: cur === 'usable' ? '#d97706' : '#fffbeb',
                      color: cur === 'usable' ? '#ffffff' : '#b45309',
                    }}
                  >
                    勉强
                  </button>
                </Tooltip>
                <Tooltip title={cur === 'reject' ? '再次点击取消标记（恢复待审核）' : '标记为审核不合格/淘汰（与快速审核面板实时同步）'}>
                  <button
                    type="button"
                    onClick={() => setReview('reject')}
                    style={{
                      padding: '1px 6px',
                      fontSize: 11,
                      fontWeight: cur === 'reject' ? 700 : 500,
                      borderRadius: 4,
                      cursor: 'pointer',
                      border: `1px solid ${cur === 'reject' ? '#b91c1c' : '#fecaca'}`,
                      background: cur === 'reject' ? '#dc2626' : '#fef2f2',
                      color: cur === 'reject' ? '#ffffff' : '#b91c1c',
                    }}
                  >
                    不合格
                  </button>
                </Tooltip>
              </div>
            ) : null}
          </div>
        );
      },
    },
    {
      title: isImageMode ? '成图（全部版本）' : '成片', width: isImageMode ? 175 : 72, align: 'center' as const,
      render: (_: any, r: FlowRow) => {
        const clipPath = r.outputPath || r.rejectedOutputPath;
        if (!clipPath || !(r.status === 'done' || r.status === 'generated' || Boolean(r.rejectedOutputPath))) {
          return null;
        }
        if (isImageMode || isImageOutputFile(clipPath)) {
          const allImgs = Array.from(
            new Set(
              [...(Array.isArray(r.outputPaths) ? r.outputPaths : []), clipPath].filter(Boolean),
            ),
          );
          return (
            <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 4, maxWidth: 162 }}>
                {allImgs.map((imgPath, idx) => (
                  <Tooltip key={`${imgPath}|${idx}`} title={`第 ${idx + 1}/${allImgs.length} 张 · ${imgPath.split(/[/\\]/).pop()}（点击打开大图）`}>
                    <div
                      style={{ cursor: 'pointer', position: 'relative' }}
                      onClick={() => IPC.send('flowPoolOpenPath', imgPath)}
                    >
                      <ImageThumb key={`${imgPath}|${r.updatedAt || 0}`} path={imgPath} version={`out_${idx}_${r.updatedAt || 0}`} />
                    </div>
                  </Tooltip>
                ))}
              </div>
              {allImgs.length > 1 ? (
                <Tag color="green" style={{ margin: 0, fontSize: 10, lineHeight: '14px', padding: '0 4px' }}>
                  共 {allImgs.length} 张
                </Tag>
              ) : null}
            </div>
          );
        }
        return (
          <VideoThumb key={`${clipPath}|${r.updatedAt || 0}`} path={clipPath} mtime={r.updatedAt} rate={settings?.previewRate || 3} size={settings?.previewSize || 'large'} sound={settings?.previewSound !== false} />
        );
      },
    },
    {
      title: isImageMode
        ? '参考图（留空=纯文生图 · 支持多图）'
        : isDolaVideoMode
          ? '参考图（0~10 张 · 留空=纯文生视频）'
          : isRhVideoMode
            ? '参考图 / 音频（RH 多参考 / 数字人）'
            : '图片名字（支持双图 / 首尾帧）',
      dataIndex: 'imageName',
      width: 330,
      render: (v: string, r: FlowRow) => {
        const effectiveMode = r.mode || settings?.mode || 'VIDEO_REFERENCES';
        const isFrames = effectiveMode === 'VIDEO_FRAMES';
        const hasEnd = Boolean(r.endImageName || r.endImagePath);
        const extraNames = Array.isArray(r.extraImageNames) ? r.extraImageNames.filter(Boolean) : [];
        const extraPaths = Array.isArray(r.extraImagePaths) ? r.extraImagePaths : [];
        const isZeroRefImage = allowZeroRefMode && !String(v || '').trim() && !hasEnd && extraNames.length === 0;
        const busyRow = r.status === 'assigned' || r.status === 'running';
        const draftVal = quickEndNameDraft[r.id] ?? '';
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {/* 第 1 张图（首帧 / 图1；生图模式留空 = 0 张参考图纯文生图） */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {r.imagePath ? (
                <ImageThumb key={`${r.flippedPath || r.imagePath}|${r.uploadName || ''}|${r.updatedAt || 0}`} path={r.flippedPath || r.imagePath} version={`${r.uploadName || ''}_${r.updatedAt || 0}`} />
              ) : isZeroRefImage ? (
                <div style={{ width: 40, height: 64, borderRadius: 4, background: '#f0fdf4', border: '1px dashed #86efac', flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16 }}>
                  ✨
                </div>
              ) : (
                <div style={{ width: 40, height: 64, borderRadius: 4, background: '#fafafa', border: '1px dashed #ddd', flex: 'none' }} />
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <Space size={4} wrap>
                  {isZeroRefImage ? (
                    <Tag color="green" style={{ margin: 0, fontSize: 11 }}>{isDolaVideoMode ? '✨ 纯文生视频（0 参考图）' : '✨ 纯文生图（0 参考图）'}</Tag>
                  ) : r.imagePath ? (
                    <Tooltip title={r.imagePath}><Badge status="success" /></Tooltip>
                  ) : (
                    <Tooltip title="未找到素材"><Badge status="error" /></Tooltip>
                  )}
                  {(hasEnd || extraNames.length > 0) && !isZeroRefImage ? (
                    <Tag color={!isImageMode && isFrames ? 'purple' : 'blue'} style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px', fontWeight: 700 }}>
                      {!isImageMode && isFrames ? '首帧' : '图1'}
                    </Tag>
                  ) : null}
                  {!isZeroRefImage ? (
                    <span style={{ whiteSpace: 'normal', wordBreak: 'break-all', fontWeight: 500 }}>{v || <Text type="secondary">（空）</Text>}</span>
                  ) : null}
                  {r.flippedPath ? <Tooltip title="上传被拒后已自动水平翻转"><Tag color="orange" style={{ margin: 0 }}>翻转</Tag></Tooltip> : null}
                </Space>
                {extraNames.length > 0 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                    {extraNames.map((en, idx) => (
                      <Tooltip key={`${en}_${idx}`} title={extraPaths[idx] || '未找到该参考图素材'}>
                        <Tag color={extraPaths[idx] ? 'cyan' : 'error'} style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 5px' }}>
                          图{idx + 3}: {en}
                        </Tag>
                      </Tooltip>
                    ))}
                  </div>
                ) : null}
                {isRhVideoMode && (settings?.rhModule === 'mv' || settings?.rhModule === 'inf') ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                    <Tag color={r.audioPath || settings?.rhDefaultAudioPath ? 'purple' : 'warning'} style={{ margin: 0, fontSize: 10 }}>
                      🎵 {r.audioName || (settings?.rhDefaultAudioPath ? `默认: ${settings.rhDefaultAudioPath.split('/').pop()}` : '未选音频')}
                    </Tag>
                    <Button
                      size="small"
                      type="link"
                      style={{ padding: 0, height: 18, fontSize: 11 }}
                      onClick={() => run(() => IPC.send('flowPoolPickAudio', { rowId: r.id, currentAudioPath: r.audioPath }), (res) => res?.canceled ? '' : `已为本行选择音频：${res.audioName}`)}
                    >
                      选音频
                    </Button>
                  </div>
                ) : null}
                <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                  <Tooltip title="点击切换本行生成模式（默认跟随全局设置，可单行切帧模式/素材模式）">
                    <Popover
                      trigger="click"
                      placement="bottomLeft"
                      content={
                        <Space direction="vertical" size={4} style={{ minWidth: 165 }}>
                          <Button
                            size="small"
                            block
                            type={!r.mode ? 'primary' : 'text'}
                            style={{ textAlign: 'left' }}
                            onClick={() => handleSetRowsMode([r.id], null)}
                          >
                            ↩ 跟随全局（{settings?.mode === 'VIDEO_FRAMES' ? '帧模式' : '素材模式'}）
                          </Button>
                          <Button
                            size="small"
                            block
                            type={r.mode === 'VIDEO_FRAMES' ? 'primary' : 'text'}
                            style={{ textAlign: 'left' }}
                            onClick={() => handleSetRowsMode([r.id], 'VIDEO_FRAMES')}
                          >
                            🎞 帧模式（首尾帧）
                          </Button>
                          <Button
                            size="small"
                            block
                            type={r.mode === 'VIDEO_REFERENCES' ? 'primary' : 'text'}
                            style={{ textAlign: 'left' }}
                            onClick={() => handleSetRowsMode([r.id], 'VIDEO_REFERENCES')}
                          >
                            🧩 素材模式（参考图）
                          </Button>
                        </Space>
                      }
                    >
                      <Tag
                        color={r.mode === 'VIDEO_FRAMES' ? 'purple' : r.mode === 'VIDEO_REFERENCES' ? 'cyan' : 'default'}
                        style={{ margin: 0, cursor: 'pointer', fontSize: 11, lineHeight: '18px', padding: '0 5px' }}
                      >
                        {r.mode ? (r.mode === 'VIDEO_FRAMES' ? '🎞 帧模式' : '🧩 素材模式') : (isFrames ? '帧(全局)' : '素材(全局)')} ▾
                      </Tag>
                    </Popover>
                  </Tooltip>
                  <Tooltip title="复制本行图片到系统剪贴板（可在浏览器/网页中直接 Cmd+V 粘贴图片）">
                    <Button
                      size="small"
                      disabled={!r.imagePath && !r.flippedPath}
                      style={{ padding: '0 5px', height: 20, fontSize: 11, borderColor: '#38bdf8', color: '#0369a1', background: '#f0f9ff' }}
                      onClick={() => void copyRowImage(r)}
                    >
                      🖼 复制
                    </Button>
                  </Tooltip>
                  <Tooltip title="更换当前任务的主图文件（图片名字将自动同步更新）">
                    <Button
                      size="small"
                      style={{ padding: '0 5px', height: 20, fontSize: 11 }}
                      onClick={() => handlePickImageForRow(r, 'primary')}
                    >
                      🖼 换图
                    </Button>
                  </Tooltip>
                  {!hasEnd ? (
                    <Popover
                      trigger="click"
                      placement="bottomLeft"
                      title={isFrames ? '添加尾帧（第 2 张图）' : '添加第 2 张参考图'}
                      content={
                        <div style={{ width: 250, display: 'flex', flexDirection: 'column', gap: 8 }}>
                          <Button
                            size="small"
                            type="primary"
                            block
                            onClick={() => handlePickImageForRow(r, 'end')}
                          >
                            📂 从文件夹直接选图…
                          </Button>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <Input
                              size="small"
                              placeholder="或输入/粘贴图2文件名…"
                              value={draftVal}
                              onChange={(e) => setQuickEndNameDraft((prev) => ({ ...prev, [r.id]: e.target.value }))}
                              onPressEnter={() => handleSetEndImageByName(r, draftVal)}
                            />
                            <Button
                              size="small"
                              onClick={() => handleSetEndImageByName(r, draftVal)}
                            >
                              确定
                            </Button>
                          </div>
                          <Text type="secondary" style={{ fontSize: 11 }}>
                            提示：也可在表格「空白列」填尾帧名，或打开「编辑」从同文件夹缩略图快选。
                          </Text>
                        </div>
                      }
                    >
                      <Button
                        size="small"
                        disabled={busyRow}
                        style={{ padding: '0 6px', height: 20, fontSize: 11, borderColor: '#c4b5fd', color: '#6d28d9', background: '#f5f3ff' }}
                      >
                        {isFrames ? '+ 尾帧' : '+ 图2'}
                      </Button>
                    </Popover>
                  ) : null}
                </div>
                {r.uploadName ? (
                  <div>
                    <Tooltip title="上传到 Flow 时用的短名字（在 Flow 网页里看到的就是这个名字）">
                      <Text type="secondary" copyable={{ text: r.uploadName }} style={{ fontSize: 11 }}>上传名：{r.uploadName}</Text>
                    </Tooltip>
                  </div>
                ) : null}
              </div>
            </div>

            {/* 第 2 张图（尾帧 / 图2，仅在存在时展示） */}
            {hasEnd ? (
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  alignItems: 'center',
                  paddingTop: 6,
                  borderTop: '1px dashed #e2e8f0',
                }}
              >
                {r.endImagePath ? (
                  <ImageThumb
                    key={`${r.endFlippedPath || r.endImagePath}|${r.endUploadName || ''}|${r.updatedAt || 0}`}
                    path={r.endFlippedPath || r.endImagePath}
                    version={`${r.endUploadName || ''}_${r.updatedAt || 0}`}
                    thumbHeight={48}
                  />
                ) : (
                  <div style={{ width: 32, height: 48, borderRadius: 4, background: '#fff7ed', border: '1px dashed #fb923c', flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: '#c2410c' }}>
                    缺图2
                  </div>
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <Space size={4} wrap>
                    {r.endImagePath
                      ? <Tooltip title={r.endImagePath}><Badge status="success" /></Tooltip>
                      : <Tooltip title="未找到第 2 张素材，请点「查找素材」或手动选图"><Badge status="error" /></Tooltip>}
                    <Tag color={isFrames ? 'magenta' : 'geekblue'} style={{ margin: 0, fontSize: 10, lineHeight: '16px', padding: '0 4px', fontWeight: 700 }}>
                      {isFrames ? '尾帧' : '图2'}
                    </Tag>
                    <span style={{ whiteSpace: 'normal', wordBreak: 'break-all', fontSize: 12, fontWeight: 500 }}>
                      {r.endImageName || <Text type="secondary">（空）</Text>}
                    </span>
                    {r.endFlippedPath ? <Tag color="orange" style={{ margin: 0, fontSize: 10 }}>翻转</Tag> : null}
                  </Space>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 3 }}>
                    <Button
                      size="small"
                      disabled={busyRow}
                      style={{ padding: '0 5px', height: 19, fontSize: 11 }}
                      onClick={() => handlePickImageForRow(r, 'end')}
                    >
                      换图2
                    </Button>
                    <Tooltip title={isFrames ? '互换首帧与尾帧' : '互换图1与图2顺序'}>
                      <Button
                        size="small"
                        disabled={busyRow}
                        style={{ padding: '0 5px', height: 19, fontSize: 11 }}
                        onClick={() => handleSwapRowImages(r)}
                      >
                        ⇄ 互换
                      </Button>
                    </Tooltip>
                    {r.endImagePath ? (
                      <Tooltip title={r.endFlippedPath ? '恢复图2原图' : '水平翻转图2'}>
                        <Button
                          size="small"
                          disabled={busyRow}
                          style={{ padding: '0 5px', height: 19, fontSize: 11 }}
                          onClick={() =>
                            run(
                              () => IPC.send('flowPoolFlipRows', [r.id], !r.endFlippedPath, false, 'end'),
                              () => (r.endFlippedPath ? '已恢复图2原图' : '已水平翻转图2'),
                            )
                          }
                        >
                          {r.endFlippedPath ? '还原2' : '翻图2'}
                        </Button>
                      </Tooltip>
                    ) : null}
                    <Tooltip title="移除第 2 张图（退回单图任务）">
                      <Button
                        size="small"
                        danger
                        disabled={busyRow}
                        style={{ padding: '0 5px', height: 19, fontSize: 11 }}
                        onClick={() => handleClearEndImage(r)}
                      >
                        ✕
                      </Button>
                    </Tooltip>
                  </div>
                  {r.endUploadName ? (
                    <div>
                      <Text type="secondary" copyable={{ text: r.endUploadName }} style={{ fontSize: 11 }}>上传名2：{r.endUploadName}</Text>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '图片组名字（导出文件名 · 完整显示）', dataIndex: 'groupName', width: 290,
      render: (v: string, r: FlowRow) => {
        const style: React.CSSProperties = { whiteSpace: 'normal', wordBreak: 'break-all', fontWeight: 600 };
        const isSplitSub = /[(（]\d+[)）]$/.test(String(v || ''));
        const clipPath = r.outputPath || r.rejectedOutputPath;
        return (
          <div>
            {clipPath
              ? <a style={style} onClick={() => IPC.send('flowPoolOpenPath', clipPath)}>{v}{isImageMode ? '.jpg' : '.mp4'}</a>
              : <span style={style}>{v}{isImageMode ? '.jpg' : '.mp4'}</span>}
            {isSplitSub ? (
              <Tag color="purple" style={{ marginLeft: 6, fontSize: 11, lineHeight: '16px', padding: '0 5px' }}>
                ✂️ 拆分片段
              </Tag>
            ) : null}
          </div>
        );
      },
    },
    {
      title: '最终描述词与提取文案（悬浮看完整 · 双击改词）',
      dataIndex: 'prompt',
      width: 395,
      render: (v: string, r: FlowRow) => {
        const scriptEntry = rowSpokenScriptMap.get(r.id);
        const extractedScript = scriptEntry?.script || '';
        const isFromColumn = scriptEntry?.source === 'column';
        const kw = deferredRowGroupSearch.trim().toLowerCase();
        const normKw = kw ? normalizeScriptForCompare(deferredRowGroupSearch) : '';
        const scriptHit = Boolean(
          kw &&
            extractedScript &&
            (extractedScript.toLowerCase().includes(kw) ||
              (normKw.length >= 2 && (scriptEntry?.normScript || '').includes(normKw))),
        );
        return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
          <Tooltip
            placement="topLeft"
            overlayStyle={{ maxWidth: 680 }}
            title={
              <div style={{ maxHeight: 380, overflowY: 'auto', whiteSpace: 'pre-wrap', lineHeight: 1.65, fontSize: 12 }}>
                {extractedScript ? (
                  <div style={{ marginBottom: 8, padding: '6px 8px', borderRadius: 6, background: isFromColumn ? 'rgba(16,185,129,0.22)' : 'rgba(99,102,241,0.22)', border: isFromColumn ? '1px solid rgba(110,231,183,0.5)' : '1px solid rgba(165,180,252,0.45)', color: '#f8fafc' }}>
                    <div style={{ fontWeight: 700, fontSize: 11, color: isFromColumn ? '#6ee7b7' : '#a5b4fc', marginBottom: 2 }}>
                      {isFromColumn ? '📋 独立文案列（仅审核/核对/剪辑用）：' : '🎙️ 自动提取口播台词：'}
                    </div>
                    <div>{extractedScript}</div>
                  </div>
                ) : null}
                <div>{v || '（空）'}</div>
                <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.2)', color: '#93c5fd', fontSize: 11 }}>
                  💡 双击描述词或点右侧「✏️」可直接修改此条指令 / 独立文案 / 更换图片
                </div>
              </div>
            }
          >
            <div
              style={{ flex: 1, minWidth: 0, cursor: 'pointer', userSelect: 'none' }}
              onDoubleClick={() => openRowEditModal(r)}
            >
              {extractedScript ? (
                <div
                  style={{
                    marginBottom: 4,
                    padding: '3px 7px',
                    borderRadius: 5,
                    background: scriptHit ? '#fef3c7' : isFromColumn ? '#ecfdf5' : '#eef2ff',
                    border: scriptHit ? '1.5px solid #f59e0b' : isFromColumn ? '1px solid #a7f3d0' : '1px solid #c7d2fe',
                    color: scriptHit ? '#78350f' : isFromColumn ? '#064e3b' : '#1e1b4b',
                    fontSize: 12,
                    fontWeight: 600,
                    lineHeight: 1.38,
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                    wordBreak: 'break-word',
                  }}
                >
                  {isFromColumn ? '📋 ' : '🎙️ '}{extractedScript}
                </div>
              ) : null}
              <div
                style={{
                  display: '-webkit-box',
                  WebkitLineClamp: extractedScript ? 2 : 3,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                  wordBreak: 'break-word',
                  lineHeight: 1.4,
                  fontSize: 12,
                  color: extractedScript ? '#64748b' : '#1e293b',
                }}
              >
                {v || <Text type="secondary">（点击输入描述词）</Text>}
              </div>
              {(() => {
                const { versions, activeVersion } = getRowPromptVersions(r);
                if (versions.length < 2) return null;
                return (
                  <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    <Tag
                      color={getVersionBadgeColor(activeVersion)}
                      style={{ margin: 0, fontSize: 10, lineHeight: '16px', fontWeight: 700 }}
                    >
                      🧬 当前 V{activeVersion} / 共 {versions.length} 版
                    </Tag>
                  </div>
                );
              })()}
            </div>
          </Tooltip>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 'none' }}>
            <Tooltip title="修改此条描述词 / 更换图片 / 修改导出文件名">
              <Button
                size="small"
                style={{ padding: '0 6px', height: 22, fontSize: 11 }}
                onClick={() => openRowEditModal(r)}
              >
                ✏️ 改词
              </Button>
            </Tooltip>
            <Tooltip title="单独复制此条最终描述词">
              <Button
                size="small"
                disabled={!r.prompt}
                style={{ padding: '0 6px', height: 22, fontSize: 11, borderColor: '#6ee7b7', color: '#065f46', background: '#ecfdf5' }}
                onClick={() => void copyRowPrompt(r)}
              >
                📝 复制词
              </Button>
            </Tooltip>
          </div>
        </div>
        );
      },
    },
    {
      title: '账号（完整显示 · 点按钮仅打开查看）',
      dataIndex: 'accountEmail',
      width: 260,
      render: (v: string, r: FlowRow) => {
        if (!v && r.accountId == null) return <Text type="secondary">-</Text>;
        const matchedAcc =
          r.accountId != null
            ? accountLookupMaps.byId.get(r.accountId)
            : accountLookupMaps.byEmail.get(String(v || '').trim().toLowerCase());
        const displayEmail = v || matchedAcc?.email || `#${r.accountId}`;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span
              style={{
                flex: 1,
                minWidth: 0,
                whiteSpace: 'normal',
                wordBreak: 'break-all',
                fontSize: 12.5,
              }}
            >
              {displayEmail}
            </span>
            <Tooltip title="单纯打开该账号的浏览器（直接进入上次的 Flow 项目页，不执行任何自动操作，绝不会清空或删除项目内的已有视频与素材）">
              <Button
                size="small"
                style={{
                  padding: '0 7px',
                  height: 22,
                  fontSize: 11,
                  flex: 'none',
                  borderColor: '#0284c7',
                  color: '#0369a1',
                  background: '#f0f9ff',
                  fontWeight: 600,
                }}
                onClick={async () => {
                  try {
                    const res = await IPC.send('flowPoolOpenAccountManual', {
                      accountId: r.accountId ?? matchedAcc?.id,
                      email: displayEmail,
                    });
                    if (res?.message) message.success(res.message);
                  } catch (e: any) {
                    message.error(e?.message || String(e));
                  }
                }}
              >
                🌐 打开
              </Button>
            </Tooltip>
          </div>
        );
      },
    },
    {
      title: '尝试', dataIndex: 'attempts', width: 82,
      render: (v: number, r: FlowRow) => {
        const up = r.uploadAttempts || r.uploadFailedAccountIds?.length || 0;
        const gen = v || 0;
        if (!up && !gen) return 0;
        return (
          <div style={{ fontSize: 12, lineHeight: 1.3 }}>
            {gen > 0 ? <div>生成 {gen}</div> : null}
            {up > 0 ? <div style={{ color: '#d46b08' }}>上传 {up}/5</div> : null}
          </div>
        );
      },
    },
    { title: '信息', dataIndex: 'message', width: 220, ellipsis: { showTitle: true }, render: (v: string) => <Text type="secondary" title={v}>{v}</Text> },
  ], [
    effectiveRowPage,
    rowPageSize,
    run,
    handleSplitRow,
    copyRowImage,
    copyRowsAsDeliveryTable,
    copyRowPrompt,
    refresh,
    settings?.previewRate,
    settings?.previewSize,
    settings?.previewSound,
    settings?.mode,
    handlePickImageForRow,
    rowSpokenScriptMap,
    deferredRowGroupSearch,
    openRowEditModal,
    accountLookupMaps,
  ]);

  const accountColumns = useMemo(() => {
    const records = state?.accountRecords || EMPTY_ACCOUNT_RECORDS;
    const accountStates = state?.accountStates || EMPTY_ACCOUNT_STATES;
    const metaMap = accountComputedBundle.metaMap;
    const includeSet = new Set(subTagsInclude);

    return [
      {
        title: '邮箱 / 分组（点标签可筛选）', dataIndex: 'email', width: 310, ellipsis: true,
        render: (v: string, a: AccountItem) => {
          const rec = records[a.id];
          const m = metaMap.get(a.id);
          const abn = m ? m.abn : (rec?.abnormalCount || 0);
          const relieved = m ? m.relieved : !!rec?.abnormalRelieved;
          const isAbnToday = m
            ? m.isAbnToday
            : (abn > 0 && !relieved && (rec?.lastAbnormalDay === dayBounds.todayStr || (rec?.lastAbnormalAt != null && rec.lastAbnormalAt >= dayBounds.todayStartTs && rec.lastAbnormalAt < dayBounds.tomorrowStartTs)));
          const lastAbnStr = rec?.lastAbnormalAt ? formatDateTimeFast(rec.lastAbnormalAt) : '';
          const relievedStr = rec?.abnormalRelievedAt ? formatDateTimeFast(rec.abnormalRelievedAt) : '';
          return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap', overflow: 'hidden' }}>
              <Tooltip title={a.note ? `${v}\n备注：${a.note}` : v}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{v}</span></Tooltip>
              {abn > 0 ? (
                relieved ? (
                  <Tooltip title={`曾触发异常 ${abn} 次，跨日再次运行正常且未再发现异常，已自动标记为「异常暂时缓解」${relievedStr ? `\n缓解时间：${relievedStr}` : ''}\n点击筛选「异常暂时缓解」账号`}>
                    <Tag
                      color="cyan"
                      style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: 600 }}
                      onClick={() => {
                        setAbnormalFilter((prev) => (prev === 'abn_relieved' ? 'all' : 'abn_relieved'));
                        setAccountPage(1);
                      }}
                    >
                      🟢 异常暂时缓解 (曾×{abn})
                    </Tag>
                  </Tooltip>
                ) : (
                  <Tooltip title={`累计触发安全限制（异常活动）${abn} 次（当天只记 1 次，当天暂停再用，次日自动恢复复测）${lastAbnStr ? `\n最近一次：${lastAbnStr}` : ''}\n点击筛选异常账号`}>
                    <Tag
                      color="error"
                      style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: 600 }}
                      onClick={() => {
                        setAbnormalFilter((prev) => (prev === 'abn_1' ? 'all' : 'abn_1'));
                        setAccountPage(1);
                      }}
                    >
                      {isAbnToday ? `🚨 今日异常 ×${abn}` : `🚨 异常 ×${abn}`}
                    </Tag>
                  </Tooltip>
                )
              ) : null}
              {a.tags.filter((t) => !(abn > 0 && (t === '🚨异常账号' || t === '🟢异常暂时缓解'))).map((t) => {
                const active = includeSet.has(t);
                return (
                  <Tooltip key={t} title={active ? `点击取消「${t}」筛选` : `点击只看包含「${t}」的账号`}>
                    <Tag
                      color={active ? 'blue' : (t === '🚨异常账号' ? 'error' : undefined)}
                      style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                      onClick={() => toggleSubTagInclude(t)}
                    >
                      {t}
                    </Tag>
                  </Tooltip>
                );
              })}
            </div>
          );
        },
      },
      {
        title: '轮换状态（单行紧凑 · 悬停看完整）', width: 340, ellipsis: true,
        render: (_: any, a: AccountItem) => {
          const slot = slotByAccountId.get(a.id);
          const st = accountStates[a.id];
          const reasons = slot?.failReasons?.length ? slot.failReasons : (st?.failReasons || EMPTY_STR_ARRAY);
          const reasonShort = reasons.length ? `⚠️ ${reasons.join('；')}` : '';
          if (slot) {
            const total = slot.assignedTotal || slot.rowIds.length;
            const rem = Math.max(0, total - slot.doneCount - slot.failCount - slot.returnedCount);
            const brief = slot.phase === 'running' && total > 0
              ? `${slot.doneCount}/${total} 完成${rem ? ` · 余 ${rem}` : ''}${slot.failCount ? ` · 败 ${slot.failCount}` : ''}`
              : (slot.message || '');
            const fullTip = [PHASE_TEXT[slot.phase], slot.message, reasons.length ? `未完成原因：${reasons.join('；')}` : ''].filter(Boolean).join('\n');
            return (
              <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{fullTip}</div>}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                  <Tag style={{ margin: 0, flex: 'none' }} color={slot.pluginConnected ? 'processing' : 'warning'}>{PHASE_TEXT[slot.phase]}</Tag>
                  {brief ? <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{brief}</Text> : null}
                  {reasonShort ? <Text type="danger" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{reasonShort}</Text> : null}
                </div>
              </Tooltip>
            );
          }
          const rs = metaMap.get(a.id)?.resetStatus;
          const resetTime = rs?.resetTime || records[a.id]?.pointsResetTime || '';
          const refreshedSinceUse = Boolean(rs?.refreshedSinceUse);
          const inCooldown = Boolean(rs?.inCooldown);
          const cooldownMessage = rs?.cooldownMessage || '';
          if (!st) {
            if (refreshedSinceUse) {
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 已刷新</Tag>
                  <Text type="secondary" style={{ fontSize: 12 }}>已过 {resetTime} 更新时间，可继续使用</Text>
                </div>
              );
            }
            if (inCooldown) {
              return (
                <Tooltip title={cooldownMessage}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                    <Tag color="purple" style={{ margin: 0, flex: 'none' }}>冷却中</Tag>
                    <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{cooldownMessage}</Text>
                  </div>
                </Tooltip>
              );
            }
            return selectedIdSet.has(a.id) ? <Tag style={{ margin: 0 }}>待运行</Tag> : <Text type="secondary">-</Text>;
          }
          if ((st.state === 'cooldown' || st.state === 'exhausted') && refreshedSinceUse) {
            return (
              <Tooltip title={`每天 ${resetTime} 更新点数，当前已跨过更新时间，积分已刷新可直接使用`}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                  <Tag color="#722ed1" style={{ margin: 0, flex: 'none', fontWeight: 600 }}>🔄 已刷新</Tag>
                  <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>已过 {resetTime} 更新时间，可继续使用</Text>
                </div>
              </Tooltip>
            );
          }
          if (st.state === 'cooldown' && !inCooldown) {
            return (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Tag style={{ margin: 0 }}>待运行</Tag>
                <Text type="secondary" style={{ fontSize: 12 }}>冷却已满，可继续使用</Text>
              </div>
            );
          }
          const effectiveMsg = (st.state === 'cooldown' || st.state === 'exhausted') && cooldownMessage ? cooldownMessage : st.message;
          const hasCounts = st.state !== 'cooldown' && ((st.assignedCount || 0) > 0 || (st.doneCount || 0) > 0 || (st.failCount || 0) > 0);
          const ptsText = st.points != null ? `剩 ${st.points} 分` : '';
          const countBrief = hasCounts
            ? [
                st.assignedCount ? `${st.doneCount ?? 0}/${st.assignedCount} 完成` : `完成 ${st.doneCount ?? 0}`,
                st.failCount ? `败 ${st.failCount}` : '',
                st.returnedCount ? `退 ${st.returnedCount}` : '',
                ptsText,
              ].filter(Boolean).join(' · ')
            : [effectiveMsg?.replace(/\s*·\s*已关闭浏览器$/, ''), ptsText].filter(Boolean).join(' · ');
          const fullTip = [ACCOUNT_STATE[st.state].text, effectiveMsg, reasons.length ? `未完成原因：${reasons.join('；')}` : ''].filter(Boolean).join('\n');
          return (
            <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{fullTip}</div>}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                <Tag style={{ margin: 0, flex: 'none' }} color={ACCOUNT_STATE[st.state].color}>{ACCOUNT_STATE[st.state].text}</Tag>
                {countBrief ? <Text type="secondary" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{countBrief}</Text> : null}
                {reasonShort ? <Text type={st.state === 'exhausted' ? 'warning' : 'danger'} style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{reasonShort}</Text> : null}
              </div>
            </Tooltip>
          );
        },
      },
      ...(workbenchKind !== 'video'
        ? [
            {
              title:
                isGptImageMode
                  ? '🤖 GPT 今日生图 / 冷却'
                  : isDolaVideoMode
                    ? '🎬 Dola 积分 / 今日生成'
                    : isRhVideoMode
                      ? '⚡ RH 积分 / 今日生成'
                      : '🖼 今日生图 / 可否继续',
              width: 260,
              render: (_: any, a: AccountItem) => {
                const rec = records[a.id];
                const m = metaMap.get(a.id);
                const todayCnt = m?.todayCount ?? 0;
                const totalCnt = m?.totalCount ?? 0;
                const isAbnToday = Boolean(m?.isAbnToday);
                const inCooldown = Boolean(m?.resetStatus.inCooldown);
                const cooldownMsg = m?.resetStatus.cooldownMessage || '';
                const gptUploadLimited = Boolean(isGptImageMode && rec?.gptUploadLimitUntil && rec.gptUploadLimitUntil > Date.now());
                const platPts = isDolaVideoMode ? (m?.pts ?? rec?.dolaPoints) : isRhVideoMode ? (m?.pts ?? rec?.rhPoints) : null;
                return (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {isAbnToday ? (
                      <Tooltip title={cooldownMsg || '今日触发异常限制，当天暂停使用'}>
                        <Tag color="error" style={{ margin: 0, fontWeight: 600 }}>🔴 今日异常·暂停</Tag>
                      </Tooltip>
                    ) : inCooldown ? (
                      <Tooltip title={cooldownMsg || '额度已用完，冷却中（可点右侧「清冷却」手动重试）'}>
                        <Tag color="orange" style={{ margin: 0, fontWeight: 600 }}>
                          {isGptImageMode && rec?.gptQuotaResetHint ? `🪫 ${rec.gptQuotaResetHint}` : '🪫 额度已满·冷却'}
                        </Tag>
                      </Tooltip>
                    ) : todayCnt > 0 ? (
                      <Tag color="green" style={{ margin: 0, fontWeight: 600 }}>🟢 可继续</Tag>
                    ) : (
                      <Tag color="cyan" style={{ margin: 0, fontWeight: 600 }}>🌱 今日未用</Tag>
                    )}
                    {gptUploadLimited ? (
                      <Tooltip title="今日上传次数受限（24h 内仅接 0 参考图纯文生图任务）">
                        <Tag color="gold" style={{ margin: 0, fontSize: 11 }}>仅纯文</Tag>
                      </Tooltip>
                    ) : null}
                    {platPts != null ? (
                      <Tag color={platPts > 0 ? 'blue' : 'default'} style={{ margin: 0, fontWeight: 600 }}>
                        {isDolaVideoMode ? `${platPts}/4分` : `${platPts}分`}
                      </Tag>
                    ) : null}
                    <Text style={{ fontSize: 12, fontWeight: todayCnt > 0 ? 700 : 400, color: todayCnt > 0 ? '#0f172a' : '#94a3b8' }}>
                      今 {todayCnt}
                    </Text>
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      (累 {totalCnt})
                    </Text>
                  </div>
                );
              },
            },
          ]
        : [
            {
              title: '积分', width: 115,
              render: (_: any, a: AccountItem) => {
                const m = metaMap.get(a.id);
                const slot = slotByAccountId.get(a.id);
                const st = accountStates[a.id];
                const v = m ? m.pts : (slot ? slot.points : (st?.points ?? records[a.id]?.lastPoints));
                const resetTime = m?.resetStatus.resetTime || '';
                const refreshedSinceUse = Boolean(m?.resetStatus.refreshedSinceUse);
                if (v == null) return <Text type="secondary">-</Text>;
                if (refreshedSinceUse && v < 50) {
                  return (
                    <Tooltip title={`上次用完剩余 ${v} 分，但已跨过 ${resetTime} 更新时间，积分已重置刷新！`}>
                      <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 已刷新 (原{v})</Tag>
                    </Tooltip>
                  );
                }
                if (v > 50) {
                  return <Tag color="gold" style={{ margin: 0, fontWeight: 700 }}>💎 {v}</Tag>;
                }
                return v;
              },
            },
            {
              title: '每日更新点数时间', width: 155,
              render: (_: any, a: AccountItem) => {
                const m = metaMap.get(a.id);
                const resetTime = m?.resetStatus.resetTime || records[a.id]?.pointsResetTime || '';
                const refreshedSinceUse = Boolean(m?.resetStatus.refreshedSinceUse);
                if (!resetTime) {
                  return (
                    <Tooltip title="下次运行该账号读积分时会自动记录每日重置时间（24h制）">
                      <Text type="secondary">-</Text>
                    </Tooltip>
                  );
                }
                return (
                  <Tooltip title={refreshedSinceUse ? `每天 ${resetTime} 更新点数；自上次使用后已跨过更新时间，点数已刷新！` : `每天 ${resetTime}（24小时制）自动更新点数`}>
                    {refreshedSinceUse
                      ? <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 {resetTime} · 已刷新</Tag>
                      : <Tag style={{ margin: 0 }}>{resetTime}</Tag>}
                  </Tooltip>
                );
              },
            },
          ]),
      {
        title: timeBasis === 'any' ? '最近使用(综合)' : '最近使用(轮换池)', width: 175,
        render: (_: any, a: AccountItem) => {
          const rec = records[a.id];
          const m = metaMap.get(a.id);
          const poolTs = m ? m.poolTs : (rec?.lastUsedAt || rec?.lastRunAt || 0);
          const ts = m ? m.lastTime : (timeBasis === 'any' ? Math.max(poolTs, a.lastOpenedAt || 0) : poolTs);
          if (!ts) return <Text type="secondary">从未用过</Text>;
          const d = new Date(ts);
          const isToday = ts >= dayBounds.todayStartTs && ts < dayBounds.tomorrowStartTs;
          const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          const todayKey = isToday ? dayBounds.todayStr : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
          const n = rec?.dayKey === todayKey ? (rec?.dayGenerated || 0) : 0;
          const hoursAgo = Math.max(0, (Date.now() - ts) / 3600000);
          const rel = hoursAgo < 1 ? `${Math.max(1, Math.round(hoursAgo * 60))}m前` : hoursAgo < 48 ? `${hoursAgo.toFixed(1)}h前` : `${Math.floor(hoursAgo / 24)}天前`;
          const tipLines = [
            poolTs ? `轮换池上次：${formatDateTimeFast(poolTs)}` : '轮换池上次：从未跑过',
            a.lastOpenedAt ? `浏览器打开：${formatDateTimeFast(a.lastOpenedAt)}` : '',
          ].filter(Boolean).join('\n');
          return (
            <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{tipLines}</div>}>
              {isToday
                ? <Tag color="orange" style={{ margin: 0 }}>{rel} · 今天{hm}{n ? ` (${n}条)` : ''}</Tag>
                : <Text type="secondary">{rel} · {d.getMonth() + 1}/{d.getDate()} {hm}</Text>}
            </Tooltip>
          );
        },
      },
      {
        title: isImageMode ? '本次/累计生图' : '本次/累计生成', width: 140,
        render: (_: any, a: AccountItem) => {
          const slot = slotByAccountId.get(a.id);
          const st = accountStates[a.id];
          const doneThis = slot ? slot.doneCount : (st?.doneCount ?? 0);
          const assignedThis = slot ? slot.assignedTotal : (st?.assignedCount ?? 0);
          const total =
            isFlowImageMode ? (records[a.id]?.imageTotalGenerated ?? 0)
              : isGptImageMode ? (records[a.id]?.gptTotalGenerated ?? 0)
                : isDolaVideoMode ? (records[a.id]?.dolaTotalGenerated ?? 0)
                  : isRhVideoMode ? (records[a.id]?.rhTotalGenerated ?? 0)
                    : (records[a.id]?.totalGenerated ?? 0);
          return `本次 ${doneThis}${assignedThis ? `/${assignedThis}` : ''} · 累计 ${total}`;
        },
      },
      {
        title: '上次项目链接（轮换池专用）', width: 240, ellipsis: true,
        render: (_: any, a: AccountItem) => {
          const rec = records[a.id];
          if (!rec?.lastProjectUrl) return <Text type="secondary">首次运行会自动新建</Text>;
          return (
            <Space size={4}>
              <Tooltip title={rec.lastProjectUrl}><Text style={{ maxWidth: 160 }} ellipsis>{rec.lastProjectUrl.replace('https://flow.google.com/project/', '')}</Text></Tooltip>
              <Button size="small" type="link" onClick={() => IPC.send('flowPoolClearAccountProject', a.id)}>清除</Button>
            </Space>
          );
        },
      },
      {
        title: '操作', width: 310,
        render: (_: any, a: AccountItem) => {
          const rec = records[a.id];
          const abn = rec?.abnormalCount || 0;
          const isActiveOrQueued = slotByAccountId.has(a.id) || accountStates[a.id]?.state === 'queued';
          return (
            <Space size={4}>
              <Tooltip title="单纯打开该账号的浏览器（直接进入上次的 Flow 项目页，不执行任何自动操作，绝不会清空或删除项目内的已有视频与素材）">
                <Button
                  size="small"
                  style={{
                    borderColor: '#0284c7',
                    color: '#0369a1',
                    background: '#f0f9ff',
                    fontWeight: 600,
                  }}
                  onClick={async () => {
                    try {
                      const res = await IPC.send('flowPoolOpenAccountManual', {
                        accountId: a.id,
                        email: a.email,
                      });
                      if (res?.message) message.success(res.message);
                    } catch (e: any) {
                      message.error(e?.message || String(e));
                    }
                  }}
                >
                  🌐 仅打开
                </Button>
              </Tooltip>
              {!slotByAccountId.has(a.id) &&
              (state?.accountStates?.[a.id]?.state === 'cooldown' ||
                state?.accountStates?.[a.id]?.state === 'exhausted' ||
                state?.accountStates?.[a.id]?.state === 'skipped' ||
                state?.accountStates?.[a.id]?.state === 'finished' ||
                abn > 0 ||
                Boolean(rec?.exhaustedAt || rec?.imageExhaustedAt)) ? (
                <Tooltip title="强制解除该账号的今日异常与额度冷却（保留历史异常次数），立即入队参与生成">
                  <Button
                    size="small"
                    style={{ borderColor: '#d97706', color: '#b45309', background: '#fffbeb', fontWeight: 600 }}
                    onClick={async () => {
                      await IPC.send('flowPoolForceUseAccounts', a.id);
                      message.success(`⚡ 已强制启用 ${a.email}`);
                    }}
                  >
                    ⚡ 强制使用
                  </Button>
                </Tooltip>
              ) : null}
              {isActiveOrQueued ? (
                <>
                  <Tooltip title="标记为【🚨异常账号】+ 从勾选队列剔除（重跑不再用）+ 关闭它的浏览器并换下一个号">
                    <Button
                      size="small"
                      danger
                      type="primary"
                      onClick={() => IPC.send('flowPoolSkipAndMark', { accountId: a.id }, { markAbnormal: true, uncheckFromPool: true })}
                    >
                      🚫异常跳过
                    </Button>
                  </Tooltip>
                  <Popconfirm title="仅跳过这个账号？（关闭它的浏览器，未完成的任务退回队列，保留勾选）" onConfirm={() => IPC.send('flowPoolSkipAccount', a.id)}>
                    <Button size="small" danger>⏭跳过</Button>
                  </Popconfirm>
                </>
              ) : null}
              <Tooltip title="记一次今日异常（当天无论触发或标记多少次只记 1 次，跨天累计），并同步贴上「🚨异常账号」标签">
                <Button size="small" danger={abn > 0} onClick={() => IPC.send('flowPoolMarkAbnormal', a.id, 'inc')}>+异常</Button>
              </Tooltip>
              {abn > 0 ? (
                <Tooltip title={`清零异常次数 (×${abn} → 0) 并移除「🚨异常账号」标签`}>
                  <Button size="small" onClick={() => IPC.send('flowPoolMarkAbnormal', a.id, 'clear')}>清异常</Button>
                </Tooltip>
              ) : null}
              {(rec?.exhaustedAt || rec?.imageExhaustedAt)
                ? <Tooltip title="清除「积分/生图额度用完」冷却记录，下次可立即使用"><Button size="small" onClick={() => IPC.send('flowPoolClearCooldown', a.id)}>清冷却</Button></Tooltip>
                : null}
            </Space>
          );
        },
      },
    ];
  }, [
    state?.accountRecords,
    state?.accountStates,
    accountComputedBundle.metaMap,
    dayBounds,
    subTagsInclude,
    toggleSubTagInclude,
    slotByAccountId,
    selectedIdSet,
    timeBasis,
    isImageMode,
  ]);

  const runningNowFlag = Boolean(state?.running);
  const accountRowSelection = useMemo(
    () => ({
      selectedRowKeys: pagedSelectedIds,
      getCheckboxProps: (a: AccountItem) => ({ disabled: runningNowFlag && slotByAccountId.has(a.id) }),
      onChange: (keys: React.Key[]) => {
        const pageSet = new Set(pagedAccounts.map((a) => a.id));
        setAccountSelectionRef.current([
          ...selectedIdsRef.current.filter((id) => !pageSet.has(id)),
          ...(keys as number[]),
        ]);
      },
    }),
    [pagedSelectedIds, pagedAccounts, runningNowFlag, slotByAccountId],
  );

  if (!state || !settings) return <Card loading />;

  const running = state.running;
  const allTaskTabs = state.taskTabs || [];
  const taskTabs = allTaskTabs.filter((t) => (t.kind || 'video') === workbenchKind);
  const activeTaskTabId = state.activeTaskTabId || taskTabs[0]?.id || allTaskTabs[0]?.id || '';
  const activeTaskTab = allTaskTabs.find((t) => t.id === activeTaskTabId) || taskTabs[0] || allTaskTabs[0];
  const anyTabRunning = Boolean(state.anyTabRunning || state.running || allTaskTabs.some((t) => t.running));
  const runningTabsCount = allTaskTabs.filter((t) => t.running).length;

  const handleSwitchWorkbenchKind = async (nextKind: FlowWorkbenchKind) => {
    if (workbenchKind === nextKind) return;
    await flushSettings();
    const s = await IPC.send('flowPoolSwitchWorkbenchKind', nextKind);
    startTransition(() => {
      setState(s);
      setLocalSettings(s.settings);
      setSelectedRowKeys([]);
      setActiveRowGroup('');
      setRowPage(1);
      setAccountPage(1);
      setSubTagsInclude([]);
      setSubTagsExclude([]);
    });
  };

  const handleSwitchTaskTab = async (tabId: string) => {
    if (tabId === activeTaskTabId) return;
    await flushSettings();
    const s = await IPC.send('flowPoolSwitchTaskTab', tabId);
    startTransition(() => {
      setState((prev) => mergeFlowStatePreservingRefs(prev, s));
      setLocalSettings(s.settings);
      setSelectedRowKeys([]);
      setActiveRowGroup('');
      setRowPage(1);
    });
  };

  const handleAddTaskTab = async () => {
    await flushSettings();
    const s = await IPC.send('flowPoolAddTaskTab', undefined, workbenchKind);
    setState(s);
    setLocalSettings(s.settings);
    setSelectedRowKeys([]);
    setActiveRowGroup('');
    setRowPage(1);
    const kindNames: Record<FlowWorkbenchKind, string> = {
      video: 'Flow 视频',
      image: 'Flow 生图',
      gpt_image: 'GPT 生图',
      dola_video: 'Dola 生视频',
      rh_video: 'RH 生视频',
    };
    message.success(`🆕 已新建「${kindNames[workbenchKind]}」任务标签（共享下方账号池，支持跨平台多标签并行）`);
  };

  const handleConfirmRenameTab = async (tabId: string) => {
    const clean = renamingTabName.trim();
    setRenamingTabId(null);
    if (!clean) return;
    const s = await IPC.send('flowPoolRenameTaskTab', tabId, clean);
    setState(s);
  };

  const handleMoveTaskTab = async (tabId: string, direction: number) => {
    const s = await IPC.send('flowPoolMoveTaskTab', tabId, direction);
    setState(s);
  };

  const handleDeleteTaskTab = async (tabId: string) => {
    await flushSettings();
    try {
      const s = await IPC.send('flowPoolDeleteTaskTab', tabId);
      setState(s);
      setLocalSettings(s.settings);
      setSelectedRowKeys([]);
      setActiveRowGroup('');
      setRowPage(1);
      message.success('已删除任务标签');
    } catch (e: any) {
      message.error(e?.message || String(e));
    }
  };

  const logColor = { info: undefined, warn: '#d48806', error: '#cf1322', success: '#389e0d' } as const;

  return (
    <ConfigProvider componentSize="small" theme={{ token: { fontSize: 12, controlHeight: 26, controlHeightSM: 24, borderRadius: 5, padding: 10, paddingSM: 8, margin: 10, marginSM: 6 } }}>
    <div className="p-2 flow-pool-root">
      {/* 顶部一行式概览 + 可折叠生成设置抽屉 */}
      <Card size="small" style={{ marginBottom: 8 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Space wrap size={6}>
            <Text strong style={{ fontSize: 15 }}>多平台批量工作台</Text>
            <Segmented
              size="small"
              value={workbenchKind}
              options={[
                { label: 'Flow 视频', value: 'video' },
                { label: 'Flow 生图', value: 'image' },
                { label: 'GPT 生图', value: 'gpt_image' },
                { label: 'Dola 视频', value: 'dola_video' },
                { label: 'RH 视频', value: 'rh_video' },
              ]}
              onChange={(v) => void handleSwitchWorkbenchKind(v as FlowWorkbenchKind)}
              style={{ fontWeight: 600 }}
            />
            {activeTaskTab ? (
              <Tag color={running ? 'processing' : (isImageMode ? 'purple' : isDolaVideoMode ? 'cyan' : isRhVideoMode ? 'gold' : 'blue')} style={{ margin: 0, fontWeight: 700, fontSize: 12 }}>
                🏷️ {activeTaskTab.name}
              </Tag>
            ) : null}
            {isFlowImageMode ? (
              <Tag color={settings.imageBrowserEngine === 'firefox' ? 'orange' : 'geekblue'} style={{ margin: 0 }}>
                {settings.imageBrowserEngine === 'firefox' ? '🦊 火狐多容器' : '🌐 Chrome'} · 📐 {settings.imageAspectRatio || '9:16'} · 🍌 {(IMAGE_MODEL_OPTIONS.find((m) => m.value === (settings.imageModel || 'nano_banana_2_1'))?.label || 'Nano Banana 2.1').replace(/^🍌\s*/, '').replace(/（.*）$/, '')} · ×{settings.imageCount || 1} · 🖼 {settings.imageDownloadRes || '2K'}{settings.imageFallback1k ? '(1K兜底)' : ''}{settings.imageUploadCompressMode === 'always_jpg' ? ' · 🗜 弱网JPG' : settings.imageUploadCompressMode === 'auto_on_slow' ? ' · ⚡ 慢网转JPG' : ''} · 👥 并发 {activeMaxConcurrent} 号 · ⚡ 页内 {settings.imagePerAccountConcurrency || 2} · 📦 每轮 {settings.imageRoundBatchSize ?? 100} 条
              </Tag>
            ) : isGptImageMode ? (
              <Tag color="green" style={{ margin: 0 }}>
                🌐 Chrome CDP · 🤖 ChatGPT · 📐 {settings.gptAspectRatio || 'auto'} · 🧩 {settings.gptCollageMode || 'smart'} · 💬 每聊 {settings.gptPerChat || 15} 条{settings.gptWebSearch ? ' · 🌐 网页搜索' : ''}
              </Tag>
            ) : isDolaVideoMode ? (
              <Tag color="cyan" style={{ margin: 0 }}>
                🌐 Chrome CDP · 🎥 {settings.dolaModel || 'Seedance 2.0 Fast'} · ⏱ {settings.dolaDuration || 5}s · 📐 {settings.dolaAspectRatio || '9:16'} · 每日 4 分（北京 08:00 重置）
              </Tag>
            ) : isRhVideoMode ? (
              <Tag color="gold" style={{ margin: 0 }}>
                🌐 Chrome CDP · ⚡ {settings.rhModule === 'mv' ? 'H3数字人' : settings.rhModule === 'inf' ? 'Inf数字人' : 'H3多参考'} · ⏱ {settings.rhDuration || 10}s · 🎞 {settings.rhResolutionMp || 1.5}MP · 📐 {settings.rhAspectRatio || '9:16'}{settings.rhPlus ? ' · Plus' : ''}
              </Tag>
            ) : (
              <Tag style={{ margin: 0 }}>
                📐 {settings.aspectRatio} · ⏱ {settings.duration}s · 🤖 {MODEL_OPTIONS.find((m) => m.value === settings.model)?.label || settings.model}
              </Tag>
            )}
            <Tooltip title={settings.materialDir || '未设置素材文件夹'}>
              <Button size="small" onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'material'))}>
                🖼 打开素材目录
              </Button>
            </Tooltip>
            <Tooltip title={state.currentTaskOutputDir || settings.outputDir || '未设置保存位置'}>
              <Button size="small" onClick={() => run(() => IPC.send('flowPoolOpenFolder', state.currentTaskOutputDir ? 'output_batch' : 'output'))}>
                {isImageMode ? '📂 打开图片保存目录' : '📂 打开视频保存目录'}
              </Button>
            </Tooltip>
            <Tooltip title={miniSwitcher.open ? 'Mini 浏览器悬浮窗当前已打开，点击手动关闭' : 'Mini 浏览器悬浮窗默认不打开，点击可手动打开'}>
              <Button
                size="small"
                danger={miniSwitcher.open}
                onClick={() => miniSwitcher.toggleMini().catch((e) => message.error(String(e)))}
              >
                {miniSwitcher.open ? '✕ 关闭 Mini 窗' : '🌐 打开 Mini 窗'}
              </Button>
            </Tooltip>
            {runningTabsCount > 1 ? (
              <Tag color="volcano" style={{ margin: 0, fontWeight: 700 }}>
                🔥 {runningTabsCount} 个任务标签并发运行中
              </Tag>
            ) : null}
            {anyTabRunning ? (
              <Tag color="processing" style={{ margin: 0 }}>
                {isFirefoxImageEngine ? '🦊 运行中容器' : '🌐 运行中浏览器'} {activeLaneSlots.length}/{activeMaxConcurrent}
              </Tag>
            ) : null}
            {anyTabRunning && state.consecutiveFailures ? <Tag color="red" style={{ margin: 0 }}>连续失败 {state.consecutiveFailures}/{settings.alertThreshold}</Tag> : null}
          </Space>
          <Button
            size="small"
            type={settingsDrawerOpen ? 'primary' : 'default'}
            ghost={settingsDrawerOpen}
            onClick={() => setSettingsDrawerOpen((prev) => !prev)}
            style={{ fontWeight: 600 }}
          >
            {settingsDrawerOpen ? '▴ 收起生成设置' : '⚙️ 展开生成设置 ▾'}
          </Button>
        </div>
        {state.serverError ? <Alert style={{ marginTop: 8 }} type="error" showIcon message={state.serverError} /> : null}
        {running && state.paused && !state.alert ? <Alert style={{ marginTop: 8 }} type="warning" showIcon message="已暂停：不再启动新浏览器、不再分配新任务，正在生成的会继续完成" /> : null}
        {running && state.strayClients > 0 ? (
          <Alert style={{ marginTop: 8 }} type="info" showIcon
            message={`有 ${state.strayClients} 个插件连接不属于轮换池（例如你手动打开的浏览器），它们不会被分配任务`} />
        ) : null}
        {settingsDrawerOpen ? (
          <div style={{ display: 'grid', gap: 8, marginTop: 10, paddingTop: 10, borderTop: '1px solid #e2e8f0' }}>
            <section className="fp-section-box" style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10, background: '#fafbfc' }}>
              <Text strong>文件位置</Text>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: 8, marginTop: 6 }}>
                <div><Text type="secondary" style={{ display: 'block', marginBottom: 5 }}>素材文件夹</Text><Space.Compact style={{ width: '100%' }}>
                  <Input value={settings.materialDir} allowClear onChange={(e) => patchSettings({ materialDir: e.target.value })} placeholder="选择素材文件夹" />
                  <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'material'); if (p) setLocalSettings((prev) => ({ ...(prev || state!.settings), materialDir: p })); }}>选择</Button>
                  <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'material'))}>打开</Button>
                </Space.Compact></div>
                <div><Text type="secondary" style={{ display: 'block', marginBottom: 5 }}>视频保存位置（总目录）</Text><Space.Compact style={{ width: '100%' }}>
                  <Input value={settings.outputDir} readOnly placeholder="选择视频保存文件夹" />
                  <Button onClick={async () => { const p = await IPC.send('flowPoolPickFolder', 'output'); if (p) patchSettings({ outputDir: p }); }}>选择</Button>
                  <Button onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'output'))}>打开总目录</Button>
                </Space.Compact></div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 10, paddingTop: 8, borderTop: '1px dashed #dce4ee' }}>
                <Text type="secondary">当前任务固定目录</Text>
                <Text copyable style={{ overflowWrap: 'anywhere', flex: 1, minWidth: 160 }}>{state.currentTaskOutputDir || '首次执行时建立“日期-第N批”目录'}</Text>
                <Button disabled={running} onClick={() => run(() => IPC.send('flowPoolBindTaskOutputFolder'), (result) => result.canceled ? '' : `当前任务已固定绑定：${result.folder}`)}>绑定任务目录</Button>
                <Button disabled={!state.currentTaskOutputDir} onClick={() => run(() => IPC.send('flowPoolOpenFolder', 'output_batch'))}>打开任务目录</Button>
                <Tooltip title="同一任务标签的重启、补生成和重新生成均使用这个目录；新批次请新增任务标签。"><Text type="secondary" style={{ cursor: 'help' }}>固定保存 ⓘ</Text></Tooltip>
              </div>
            </section>
            <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Text strong>
                  {isFlowImageMode
                    ? (settings.imageBrowserEngine === 'firefox'
                      ? '🦊 Flow 生图参数（火狐多容器 · 单窗多号隔离并发 · 设置自动保存）'
                      : '🖼 Flow 生图参数（Chrome CDP 原生直控 · 无需 FlowCue · 设置自动保存）')
                    : isGptImageMode
                      ? '🤖 GPT 生图参数（Chrome CDP 直控 · 对标 G生图 v1.1.1 · 设置自动保存）'
                      : isDolaVideoMode
                        ? '🎥 Dola 生视频参数（Chrome CDP 同源协议 · Seedance 2.0/2.5 · 设置自动保存）'
                        : isRhVideoMode
                          ? '⚡ RunningHub 生视频参数（Chrome CDP 纯网页态免 API Key · 防重复扣费 · 设置自动保存）'
                          : '生成参数'}
                </Text>
                {isFlowImageMode ? (
                  <Segmented
                    size="small"
                    disabled={running}
                    value={settings.imageBrowserEngine || 'chrome'}
                    options={[
                      { label: '🌐 Chrome 独立窗口', value: 'chrome' },
                      { label: '🦊 火狐多容器（同窗多号）', value: 'firefox' },
                    ]}
                    onChange={(v) => patchSettings({ imageBrowserEngine: v as 'chrome' | 'firefox' })}
                  />
                ) : null}
              </div>
              {isFlowImageMode && settings.imageBrowserEngine === 'firefox' ? (
                <div
                  style={{
                    marginTop: 8,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: state.firefoxFlowStatus?.executableExists === false ? '#fff7ed' : '#f0f9ff',
                    border: `1px solid ${state.firefoxFlowStatus?.executableExists === false ? '#fdba74' : '#bae6fd'}`,
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12 }}>
                    <Tag color={state.firefoxFlowStatus?.connected ? 'success' : state.firefoxFlowStatus?.executableExists === false ? 'error' : 'default'}>
                      {state.firefoxFlowStatus?.connected
                        ? `🦊 已连接（${state.firefoxFlowStatus.containerCount} 个容器 / ${state.firefoxFlowStatus.tabCount} 个标签）`
                        : state.firefoxFlowStatus?.executableExists === false
                          ? '未检测到火狐开发版'
                          : '火狐多容器未启动（点开始生图自动拉起）'}
                    </Tag>
                    {state.firefoxFlowStatus?.editionWarning ? (
                      <Text type="warning" style={{ fontSize: 12 }}>{state.firefoxFlowStatus.editionWarning}</Text>
                    ) : (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        单火狐窗口内按下方「生图同时运行账号数」（当前 {activeMaxConcurrent} 个）并发开多个独立账号容器标签页；首次使用的账号会自动填邮箱/密码/2FA 登录一次，后续永久免登。
                      </Text>
                    )}
                  </div>
                  <Space size={6}>
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      disabled={state.firefoxFlowStatus?.executableExists === false}
                      onClick={() => run(() => IPC.send('flowPoolFirefoxLaunch', true), () => '🦊 火狐多容器窗口已就绪')}
                    >
                      {state.firefoxFlowStatus?.connected ? '🦊 切到火狐窗口' : '🦊 启动火狐窗口'}
                    </Button>
                    {state.firefoxFlowStatus?.running ? (
                      <Button
                        size="small"
                        danger
                        ghost
                        onClick={() => run(() => IPC.send('flowPoolFirefoxClose'), () => '已关闭火狐多容器窗口')}
                      >
                        关闭火狐
                      </Button>
                    ) : null}
                  </Space>
                </div>
              ) : null}
              {isFlowImageMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))', gap: 8, marginTop: 6 }}>
                  <div>
                    <Text type="secondary">生图模型</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.imageModel || 'nano_banana_2_1'}
                      options={IMAGE_MODEL_OPTIONS}
                      onChange={(v) => patchSettings({ imageModel: v })}
                    />
                  </div>
                  {(settings.imageModel || 'nano_banana_2_1') === 'nano_banana_2_1' ? (
                    <div>
                      <Text type="secondary">思考等级（2.1 付费号生效，免费号自动跳过）</Text>
                      <Select
                        style={{ width: '100%', marginTop: 5 }}
                        value={settings.imageThinkingLevel || 'low'}
                        options={IMAGE_THINKING_OPTIONS}
                        onChange={(v) => patchSettings({ imageThinkingLevel: v })}
                      />
                    </div>
                  ) : null}
                  <div>
                    <Text type="secondary">图片尺寸（默认 9:16）</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.imageAspectRatio || '9:16'}
                      options={IMAGE_ASPECT_OPTIONS}
                      onChange={(v) => patchSettings({ imageAspectRatio: v })}
                    />
                  </div>
                  <div>
                    <Text type="secondary">每次输出张数（默认 x1）</Text>
                    <div style={{ marginTop: 5 }}>
                      <Segmented
                        block
                        value={settings.imageCount || 1}
                        options={[
                          { label: 'x1', value: 1 },
                          { label: 'x2', value: 2 },
                          { label: 'x3', value: 3 },
                          { label: 'x4', value: 4 },
                        ]}
                        onChange={(v) => patchSettings({ imageCount: Number(v) as 1 | 2 | 3 | 4 })}
                      />
                    </div>
                  </div>
                  <div>
                    <Text type="secondary">下载清晰度（默认 2K）</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.imageDownloadRes || '2K'}
                      options={IMAGE_RES_OPTIONS}
                      onChange={(v) => patchSettings({ imageDownloadRes: v })}
                    />
                  </div>
                  <div>
                    <Tooltip title="默认关闭：2K/4K 没下载成功时会在画布上按 mediaId 重新寻卡重下（最多 3 次），绝不降级拿 1K 凑数；免费号锁定 2K 时自动换号重跑。开启后才会在 2K/4K 失败或免费号锁 2K 时降级保底保存 1K 原图。">
                      <Text type="secondary" style={{ cursor: 'help' }}>1K 降级兜底 ⓘ</Text>
                    </Tooltip>
                    <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Switch
                        size="small"
                        checked={Boolean(settings.imageFallback1k)}
                        disabled={(settings.imageDownloadRes || '2K') === '1K'}
                        onChange={(checked) => patchSettings({ imageFallback1k: checked })}
                      />
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {settings.imageFallback1k ? '失败降级存 1K' : '不兜底（原地重下）'}
                      </Text>
                    </div>
                  </div>
                  <div>
                    <Tooltip title="仅作用于临时上传副本，绝不修改本地原图。默认「原图直传」；网络很差上传太慢时可随时切到「弱网加速」（把 >700KB 的 PNG/BMP/WebP 副本转成 92% 质量 JPG，体积缩小 8~10 倍、画质肉眼无损），或选「慢网自动转 JPG」（平时原图，遇到上传超时自动切 JPG 提速 20 分钟后恢复原图）。运行中切换下一批立即生效。">
                      <Text type="secondary" style={{ cursor: 'help' }}>参考图上传格式 ⓘ</Text>
                    </Tooltip>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.imageUploadCompressMode || 'original'}
                      options={IMAGE_UPLOAD_COMPRESS_OPTIONS}
                      onChange={(v) => patchSettings({ imageUploadCompressMode: v })}
                    />
                  </div>
                </div>
              ) : isGptImageMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8, marginTop: 6 }}>
                  <div>
                    <Text type="secondary">默认画幅比例</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.gptAspectRatio || 'auto'}
                      options={GPT_ASPECT_OPTIONS}
                      onChange={(v) => patchSettings({ gptAspectRatio: v })}
                    />
                  </div>
                  <div>
                    <Tooltip title="免费号每日上传次数有限，智能拼图在 ≥4 张参考图时自动拼成带图号标签的合图（不改原图）">
                      <Text type="secondary" style={{ cursor: 'help' }}>多参考图上传策略 ⓘ</Text>
                    </Tooltip>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.gptCollageMode || 'smart'}
                      options={GPT_COLLAGE_OPTIONS}
                      onChange={(v) => patchSettings({ gptCollageMode: v })}
                    />
                  </div>
                  <div>
                    <Text type="secondary">每对话最多条数</Text>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={50}
                      value={settings.gptPerChat ?? 15}
                      onChange={(v) => patchSettings({ gptPerChat: Math.max(1, Math.min(50, Number(v) || 15)) })}
                      addonAfter="条"
                    />
                  </div>
                  <div>
                    <Text type="secondary">发送前缓冲</Text>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={60}
                      value={settings.gptPreSendDelaySec ?? 5}
                      onChange={(v) => patchSettings({ gptPreSendDelaySec: Math.max(0, Math.min(60, Number(v) || 0)) })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Text type="secondary">操作停顿 / 条间间隔</Text>
                    <Space.Compact style={{ width: '100%', marginTop: 5 }}>
                      <InputNumber
                        style={{ width: '50%' }}
                        min={0}
                        max={10}
                        value={settings.gptActionPauseSec ?? 2}
                        onChange={(v) => patchSettings({ gptActionPauseSec: Math.max(0, Math.min(10, Number(v) || 0)) })}
                        addonAfter="步s"
                      />
                      <InputNumber
                        style={{ width: '50%' }}
                        min={0}
                        max={120}
                        value={settings.gptTaskIntervalSec ?? 5}
                        onChange={(v) => patchSettings({ gptTaskIntervalSec: Math.max(0, Math.min(120, Number(v) || 0)) })}
                        addonAfter="条s"
                      />
                    </Space.Compact>
                  </div>
                  <div>
                    <Tooltip title="设为 0 表示不限制，持续生图直到该号触发限额并精准解析恢复时间后自动换号">
                      <Text type="secondary" style={{ cursor: 'help' }}>单号上限(0=用到尽) ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={500}
                      value={settings.gptMaxPerAccount ?? 0}
                      onChange={(v) => patchSettings({ gptMaxPerAccount: Math.max(0, Math.min(500, Number(v) || 0)) })}
                      addonAfter="条"
                    />
                  </div>
                  <div>
                    <Text type="secondary">资料库复用 / 文字补发</Text>
                    <div style={{ marginTop: 7, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <Tooltip title="优先从该账号 ChatGPT 资料库勾选复用已上传过的参考图，节省免费号上传额度">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                          <Switch size="small" checked={settings.gptUseLibraryFirst !== false} onChange={(c) => patchSettings({ gptUseLibraryFirst: c })} />
                          资料库
                        </span>
                      </Tooltip>
                      <Tooltip title="GPT 只回文字未出图时，在原对话自动补发「请直接生成图片」再等一次">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                          <Switch size="small" checked={settings.gptNudgeTextOnly !== false} onChange={(c) => patchSettings({ gptNudgeTextOnly: c })} />
                          文字补发
                        </span>
                      </Tooltip>
                    </div>
                  </div>
                  <div>
                    <Text type="secondary">网页搜索（可选）</Text>
                    <div style={{ marginTop: 5, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Switch size="small" checked={Boolean(settings.gptWebSearch)} onChange={(c) => patchSettings({ gptWebSearch: c })} />
                      <Input
                        size="small"
                        disabled={!settings.gptWebSearch}
                        value={settings.gptSearchHint || ''}
                        onChange={(e) => patchSettings({ gptSearchHint: e.target.value })}
                        placeholder="搜索要求（可选，如参考当地实景）"
                      />
                    </div>
                  </div>
                </div>
              ) : isDolaVideoMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 8, marginTop: 6 }}>
                  <div>
                    <Text type="secondary">Dola 视频模型</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.dolaModel || 'Seedance 2.0 Fast'}
                      options={DOLA_MODEL_OPTIONS}
                      onChange={(v) => {
                        const maxD = v === 'Seedance 2.5' ? 30 : 10;
                        patchSettings({ dolaModel: v, dolaDuration: Math.min(maxD, settings.dolaDuration || 5) });
                      }}
                    />
                  </div>
                  <div>
                    <Tooltip title="Seedance 2.0 Fast 支持 4~10s（≤5s耗2分，6~10s耗4分，剩2分也可跑10s）；Seedance 2.5 支持 4~30s">
                      <Text type="secondary" style={{ cursor: 'help' }}>视频时长（秒） ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={4}
                      max={(settings.dolaModel || 'Seedance 2.0 Fast') === 'Seedance 2.5' ? 30 : 10}
                      value={settings.dolaDuration ?? 5}
                      onChange={(v) => patchSettings({ dolaDuration: Math.max(4, Number(v) || 5) })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Text type="secondary">画面比例</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.dolaAspectRatio || '9:16'}
                      options={DOLA_ASPECT_OPTIONS}
                      onChange={(v) => patchSettings({ dolaAspectRatio: v })}
                    />
                  </div>
                  <div>
                    <Text type="secondary">提交间隔</Text>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={60}
                      value={settings.dolaSubmitDelaySec ?? 3}
                      onChange={(v) => patchSettings({ dolaSubmitDelaySec: Math.max(0, Math.min(60, Number(v) || 0)) })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Tooltip title="设为 0 表示按每日 4 积分自动跑完换号（UTC 00:00 / 北京时间 08:00 自动重置）">
                      <Text type="secondary" style={{ cursor: 'help' }}>单号上限(0=用到尽) ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={200}
                      value={settings.dolaMaxPerAccount ?? 0}
                      onChange={(v) => patchSettings({ dolaMaxPerAccount: Math.max(0, Math.min(200, Number(v) || 0)) })}
                      addonAfter="条"
                    />
                  </div>
                </div>
              ) : isRhVideoMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: 8, marginTop: 6 }}>
                  <div>
                    <Text type="secondary">RunningHub 工作流模块</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.rhModule || 'multi'}
                      options={RH_MODULE_OPTIONS}
                      onChange={(v) => patchSettings({ rhModule: v })}
                    />
                  </div>
                  <div>
                    <Text type="secondary">视频时长（1~30s）</Text>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={30}
                      value={settings.rhDuration ?? 10}
                      onChange={(v) => patchSettings({ rhDuration: Math.max(1, Math.min(30, Number(v) || 10)) })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Tooltip title="0.6~2.0 MP（H3 多参考默认 1.5 MP，H3 数字人推荐 2.0 MP）">
                      <Text type="secondary" style={{ cursor: 'help' }}>分辨率（MP） ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0.6}
                      max={2.0}
                      step={0.1}
                      value={settings.rhResolutionMp ?? 1.5}
                      onChange={(v) => patchSettings({ rhResolutionMp: Math.max(0.6, Math.min(2.0, Number(v) || 1.5)) })}
                      addonAfter="MP"
                    />
                  </div>
                  <div>
                    <Text type="secondary">画面比例</Text>
                    <Select
                      style={{ width: '100%', marginTop: 5 }}
                      value={settings.rhAspectRatio || '9:16'}
                      options={RH_ASPECT_OPTIONS}
                      disabled={(settings.rhModule || 'multi') === 'inf'}
                      onChange={(v) => patchSettings({ rhAspectRatio: v })}
                    />
                  </div>
                  <div>
                    <Tooltip title="仅会员账号支持 Plus 高显存算力模式，普通号保持关闭">
                      <Text type="secondary" style={{ cursor: 'help' }}>Plus 高显存 / 单号上限 ⓘ</Text>
                    </Tooltip>
                    <div style={{ marginTop: 5, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Switch size="small" checked={Boolean(settings.rhPlus)} onChange={(c) => patchSettings({ rhPlus: c })} />
                      <InputNumber
                        style={{ flex: 1 }}
                        min={0}
                        max={200}
                        value={settings.rhMaxPerAccount ?? 0}
                        onChange={(v) => patchSettings({ rhMaxPerAccount: Math.max(0, Math.min(200, Number(v) || 0)) })}
                        addonAfter="条"
                      />
                    </div>
                  </div>
                  {(settings.rhModule === 'mv' || settings.rhModule === 'inf') ? (
                    <div style={{ gridColumn: 'span 2' }}>
                      <Text type="secondary">数字人默认音频（单行未选音频时使用）</Text>
                      <Space.Compact style={{ width: '100%', marginTop: 5 }}>
                        <Input value={settings.rhDefaultAudioPath || ''} readOnly placeholder="选择 mp3 / wav / m4a 音频文件" />
                        <Button onClick={() => run(() => IPC.send('flowPoolPickAudio', { currentAudioPath: settings.rhDefaultAudioPath }), (r) => r?.canceled ? '' : `已设置默认音频：${r.audioName}`)}>选择音频</Button>
                        {settings.rhDefaultAudioPath ? (
                          <Button onClick={() => patchSettings({ rhDefaultAudioPath: '' })}>清除</Button>
                        ) : null}
                      </Space.Compact>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, marginTop: 6 }}>
                  <div><Text type="secondary">模型</Text><Select style={{ width: '100%', marginTop: 5 }} value={settings.model} options={MODEL_OPTIONS} onChange={(v) => patchSettings({ model: v })} /></div>
                  <div><Text type="secondary">画面比例</Text><div style={{ marginTop: 5 }}><Segmented block value={settings.aspectRatio} options={[{ label: '9:16 竖屏', value: '9:16' }, { label: '16:9 横屏', value: '16:9' }]} onChange={(v) => patchSettings({ aspectRatio: v as any })} /></div></div>
                  <div><Text type="secondary">生成模式</Text><Select style={{ width: '100%', marginTop: 5 }} value={settings.mode} onChange={(v) => patchSettings({ mode: v })} options={[{ value: 'VIDEO_REFERENCES', label: '素材模式（默认）' }, { value: 'VIDEO_FRAMES', label: '帧模式（首尾帧）' }]} /></div>
                  <div><Text type="secondary">视频时长（秒）</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={4} max={10} value={settings.duration} onChange={(v) => patchSettings({ duration: Number(v) || 8 })} /></div>
                  <div><Text type="secondary">每条预计积分</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={500} value={settings.costPerTask} onChange={(v) => patchSettings({ costPerTask: Number(v) || 12 })} /></div>
                </div>
              )}
            </section>
            <section style={{ padding: 10, border: `1px solid ${isFlowImageMode ? '#fed7aa' : isFlowVideoMode ? '#bfdbfe' : '#e5eaf1'}`, borderRadius: 10, background: isFlowImageMode ? '#fffaf5' : isFlowVideoMode ? '#f8fbff' : '#fff' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <Text strong>
                  {isFlowImageMode
                    ? (isFirefoxImageEngine ? '🦊 Flow 生图 · 并发与领单' : '🖼 Flow 生图 · 并发与领单')
                    : isFlowVideoMode
                      ? '🎬 Flow 视频 · 并发与任务分配'
                      : '🌐 账号并发与启动节奏'}
                </Text>
                <Tag color={isFlowImageMode ? 'orange' : isFlowVideoMode ? 'blue' : 'default'} style={{ margin: 0, fontSize: 11 }}>
                  {isFlowImageMode
                    ? '仅对 Flow 生图生效（与视频并发独立）'
                    : isFlowVideoMode
                      ? '仅对 Flow 视频生效（与生图并发独立）'
                      : '当前工作台生效'}
                </Tag>
              </div>
              {isFlowImageMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, marginTop: 8 }}>
                  <div>
                    <Tooltip title={`一次最多同时运行几个 Flow 生图账号（与 Flow 视频互不影响；${isFirefoxImageEngine ? '火狐多容器支持 1～20 个标签页' : 'Chrome 窗口支持 1～10 个'}）`}>
                      <Text type="secondary" style={{ cursor: 'help' }}>同时运行账号数 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={imageConcCap}
                      value={activeMaxConcurrent}
                      onChange={(v) => {
                        const nextConc = Math.max(1, Math.min(imageConcCap, Number(v) || 1));
                        patchSettings({ imageMaxConcurrent: nextConc });
                      }}
                      addonAfter="个"
                    />
                  </div>
                  <div>
                    <Tooltip title="每批一次拉起几个生图账号；设为与「同时运行账号数」相同即可一次开满，小于上限则会按「批次间隔」分批拉起">
                      <Text type="secondary" style={{ cursor: 'help' }}>每批启动账号 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={imageConcCap}
                      value={activeBatchSize}
                      onChange={(v) => patchSettings({ imageBatchSize: Math.max(1, Math.min(imageConcCap, Number(v) || 1)) })}
                      addonAfter="个"
                    />
                  </div>
                  <div>
                    <Tooltip title="分批拉起生图账号时，两批之间等待的秒数（若「每批启动账号」≥「同时运行账号数」，启动即一次拉满）">
                      <Text type="secondary" style={{ cursor: 'help' }}>批次启动间隔 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={5}
                      max={600}
                      value={settings.batchIntervalSec}
                      onChange={(v) => patchSettings({ batchIntervalSec: Number(v) || 30 })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Tooltip title="同一个账号标签页内同时排队生成的任务条数（建议 1～2 更稳，提速优先多开并发账号）">
                      <Text type="secondary" style={{ cursor: 'help' }}>单号页内并发 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={6}
                      value={settings.imagePerAccountConcurrency ?? 2}
                      onChange={(v) => patchSettings({ imagePerAccountConcurrency: Math.max(1, Math.min(6, Number(v) || 2)) })}
                      addonAfter="条"
                    />
                  </div>
                  <div>
                    <Tooltip title="同账号连续提交两条生图之间的错峰间隔秒数（实际叠加 0～1.4s 随机抖动防风控）">
                      <Text type="secondary" style={{ cursor: 'help' }}>连发错峰间隔 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={120}
                      value={settings.imageSubmitDelaySec ?? 20}
                      onChange={(v) => patchSettings({ imageSubmitDelaySec: Math.max(0, Math.min(120, Number(v) || 0)) })}
                      addonAfter="秒"
                    />
                  </div>
                  <div>
                    <Tooltip title="每个并发账号每轮默认领取的任务条数（默认 100 条，优先把同一张参考图整组归给同一个号）；做完这轮后若未达单号上限且还有额度，会自动继续再领下一轮直到不能生成才开新号接力">
                      <Text type="secondary" style={{ cursor: 'help' }}>单轮领单数 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={1}
                      max={1000}
                      value={settings.imageRoundBatchSize ?? 100}
                      onChange={(v) => patchSettings({ imageRoundBatchSize: Math.max(1, Math.min(1000, Number(v) || 100)) })}
                      addonAfter="条"
                    />
                  </div>
                  <div>
                    <Tooltip title="设为 0 表示不限制，跑完一轮若还能生成则继续领下一轮，直到该号今日实际额度耗尽后自动换新号">
                      <Text type="secondary" style={{ cursor: 'help' }}>单号上限(0=用到尽) ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={5000}
                      value={settings.imageMaxPerAccount ?? 0}
                      onChange={(v) => patchSettings({ imageMaxPerAccount: Math.max(0, Math.min(5000, Number(v) || 0)) })}
                      addonAfter="条"
                    />
                  </div>
                  <div>
                    <Tooltip title="每个账号的当前生图项目累计生成达到指定条数后自动新建项目；设为 0 则关闭">
                      <Text type="secondary" style={{ cursor: 'help' }}>新建项目间隔 ⓘ</Text>
                    </Tooltip>
                    <InputNumber
                      style={{ width: '100%', marginTop: 5 }}
                      min={0}
                      max={500}
                      value={settings.newProjectEvery ?? 0}
                      onChange={(v) => patchSettings({ newProjectEvery: v == null ? 0 : Math.max(0, Number(v) || 0) })}
                      addonAfter="条"
                    />
                  </div>
                </div>
              ) : isFlowVideoMode ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: 8, marginTop: 8 }}>
                  <div>
                    <Tooltip title="一次最多同时打开几个 Flow 视频浏览器窗口（仅控制视频/其他模式，不影响 Flow 生图）">
                      <Text type="secondary" style={{ cursor: 'help' }}>同时运行窗口 ⓘ</Text>
                    </Tooltip>
                    <InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.maxConcurrent} onChange={(v) => patchSettings({ maxConcurrent: Math.min(10, Number(v) || 1) })} addonAfter="个" />
                  </div>
                  <div>
                    <Tooltip title="每批一次启动几个视频账号窗口；设为与「同时运行窗口」相同即可一次开满">
                      <Text type="secondary" style={{ cursor: 'help' }}>每批启动账号 ⓘ</Text>
                    </Tooltip>
                    <InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.batchSize} onChange={(v) => patchSettings({ batchSize: Number(v) || 1 })} addonAfter="个" />
                  </div>
                  <div><Text type="secondary">批次启动间隔</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={5} max={600} value={settings.batchIntervalSec} onChange={(v) => patchSettings({ batchIntervalSec: Number(v) || 30 })} addonAfter="秒" /></div>
                  <div><Text type="secondary">视频任务间隔</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={300} value={settings.interval} onChange={(v) => patchSettings({ interval: Number(v) || 0 })} addonAfter="秒" /></div>
                  <div><Text type="secondary">每账号最多任务</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.maxPerAccount || 4} onChange={(v) => patchSettings({ maxPerAccount: Number(v) || 4 })} addonAfter="条" /></div>
                  <div><Text type="secondary">每批最多任务</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.maxPerChunk} onChange={(v) => patchSettings({ maxPerChunk: Number(v) || 4 })} addonAfter="条" /></div>
                  <div><Text type="secondary">积分未知时任务数</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={50} value={settings.fallbackChunk} onChange={(v) => patchSettings({ fallbackChunk: Number(v) || 4 })} addonAfter="条" /></div>
                  <div><Tooltip title="每个账号的当前视频项目生成达到指定条数后自动新建项目；设为 0 则关闭"><Text type="secondary" style={{ cursor: 'help' }}>新建项目间隔 ⓘ</Text></Tooltip><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={500} value={settings.newProjectEvery ?? 0} onChange={(v) => patchSettings({ newProjectEvery: v == null ? 0 : Math.max(0, Number(v) || 0) })} addonAfter="条" /></div>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 8, marginTop: 8 }}>
                  <div><Text type="secondary">同时运行窗口</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.maxConcurrent} onChange={(v) => patchSettings({ maxConcurrent: Math.min(10, Number(v) || 1) })} addonAfter="个" /></div>
                  <div><Text type="secondary">每批启动账号</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={10} value={settings.batchSize} onChange={(v) => patchSettings({ batchSize: Number(v) || 1 })} addonAfter="个" /></div>
                  <div><Text type="secondary">批次启动间隔</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={5} max={600} value={settings.batchIntervalSec} onChange={(v) => patchSettings({ batchIntervalSec: Number(v) || 30 })} addonAfter="秒" /></div>
                </div>
              )}
            </section>
            <section style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <Text strong>🛡️ 通用容错与冷却</Text>
                <Text type="secondary" style={{ fontSize: 12 }}>所有模式共用：失败换号重试、超时回收与额度耗尽冷却</Text>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: 8, marginTop: 6 }}>
                <div><Text type="secondary">失败重试</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={3} max={10} value={Math.max(3, settings.maxRetries || 3)} onChange={(v) => patchSettings({ maxRetries: Math.max(3, Number(v) || 3) })} addonAfter="次" /></div>
                <div><Tooltip title="打开浏览器后若因验证账号、未注册、白屏或未进项目页等原因迟迟没进入主界面，超过该秒数自动关闭释放名额（设为 0 则不限时）"><Text type="secondary" style={{ cursor: 'help' }}>进主界面超时 ⓘ</Text></Tooltip><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={600} step={15} value={settings.enterFlowTimeoutSec ?? 90} onChange={(v) => patchSettings({ enterFlowTimeoutSec: v == null ? 90 : Math.max(0, Math.min(600, Math.floor(Number(v) || 0))) })} addonAfter="秒" /></div>
                <div><Text type="secondary">卡住判定</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={3} max={120} value={settings.stuckMinutes} onChange={(v) => patchSettings({ stuckMinutes: Number(v) || 15 })} addonAfter="分钟" /></div>
                <div><Text type="secondary">连续失败报警</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={1} max={20} value={settings.alertThreshold} onChange={(v) => patchSettings({ alertThreshold: Number(v) || 5 })} addonAfter="个账号" /></div>
                <div><Text type="secondary">{isFlowVideoMode ? '积分耗尽冷却' : '额度耗尽冷却'}</Text><InputNumber style={{ width: '100%', marginTop: 5 }} min={0} max={168} value={settings.exhaustedCooldownHours} onChange={(v) => patchSettings({ exhaustedCooldownHours: Number(v) ?? 24 })} addonAfter="小时" /></div>
              </div>
            </section>
            <section className="fp-section-box" style={{ padding: 10, border: '1px solid #e5eaf1', borderRadius: 10, background: '#fafbfc' }}>
              <Text strong>{isImageMode ? '⚙️ 自动化与图片预览' : '⚙️ 自动化与视频预览'}</Text>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: 8 }}>
                {(isFlowVideoMode || isFlowImageMode) ? (
                  <>
                    <Tooltip title="每批前清空 Flow 项目中的旧素材与历史生成物（已保存同参考图项目会自动跳过清空以复用），已下载本地文件不受影响"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>每批前清空 Flow 项目</span><Switch size="small" checked={settings.clearBeforeBatch !== false} onChange={(v) => patchSettings({ clearBeforeBatch: v })} /></div></Tooltip>
                    <Tooltip title="上传被拒时自动水平翻转素材"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>上传被拒时自动翻转</span><Switch size="small" checked={settings.autoFlipOnReject === true} onChange={(v) => patchSettings({ autoFlipOnReject: v })} /></div></Tooltip>
                    <Tooltip title="没有历史项目的账号自动创建项目"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>首次自动创建项目</span><Switch size="small" checked={settings.autoCreateFirstProject === true} onChange={(v) => patchSettings({ autoCreateFirstProject: v })} /></div></Tooltip>
                    <Tooltip title="打开账号后若检测到谷歌身份验证/登录失效/账号停用，或 Flow 未注册引导页/地区无资格，无需等超时直接关闭释放名额换下一个号"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>验证/未注册直接关窗</span><Switch size="small" checked={settings.autoCloseInvalidAccount !== false} onChange={(v) => patchSettings({ autoCloseInvalidAccount: v })} /></div></Tooltip>
                  </>
                ) : null}
                {!isFirefoxImageEngine ? (
                  <>
                    <Tooltip title="自动处理 Chrome 权限和公告弹窗"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>自动处理权限与公告弹窗</span><Switch size="small" checked={settings.autoDismissPopups === true} onChange={(v) => patchSettings({ autoDismissPopups: v })} /></div></Tooltip>
                    <Tooltip title="后台启动 Chrome 浏览器，不置顶抢占焦点"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>浏览器后台启动</span><Switch size="small" checked={settings.backgroundLaunch === true} onChange={(v) => patchSettings({ backgroundLaunch: v })} /></div></Tooltip>
                    <Tooltip title="默认关闭；开启后轮换池启动 Chrome 浏览器时会自动弹出 Mini 悬浮窗"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>运行自动弹出 Mini 窗</span><Switch size="small" checked={settings.showSwitcher === true} onChange={(v) => patchSettings({ showSwitcher: v })} /></div></Tooltip>
                  </>
                ) : null}
                {!isImageMode ? (
                  <Tooltip title="开启预览视频声音"><div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 9px', background: '#fff', border: '1px solid #dce4ee', borderRadius: 6, fontSize: 13 }}><span>播放预览声音</span><Switch size="small" checked={settings.previewSound !== false} onChange={(v) => patchSettings({ previewSound: v })} /></div></Tooltip>
                ) : null}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'center', marginTop: 10, paddingTop: 8, borderTop: '1px solid #e5eaf1' }}>
                {!isImageMode ? (
                  <Space><Text type="secondary">预览倍速</Text><Select style={{ width: 90 }} value={settings.previewRate || 3} onChange={(v) => patchSettings({ previewRate: v })} options={[1, 1.5, 2, 3, 4, 6, 8].map((v) => ({ value: v, label: `${v}×` }))} /></Space>
                ) : null}
                <Space><Text type="secondary">预览尺寸</Text><Segmented value={settings.previewSize || 'large'} onChange={(v) => patchSettings({ previewSize: v as any })} options={[{ label: '大窗口', value: 'large' }, { label: '原始尺寸', value: 'original' }]} /></Space>
              </div>
            </section>
          </div>
        ) : null}
      </Card>

      <Card size="small">
        <Tabs
          activeKey={mainTabKey}
          onChange={setMainTabKey}
          destroyInactiveTabPane
          items={[
            {
              key: 'rows',
              label: `任务表格（${activeTaskTab ? `${activeTaskTab.name} · ` : ''}${selectedRowKeys.length ? `已选 ${selectedRowKeys.length} / ` : ''}共 ${rows.length}）`,
              children: mainTabKey === 'rows' ? (
                <>
                  {/* 第 1 层：多任务标签栏 + VK打回实时提醒横幅 */}
                  <div style={{ display: 'grid', gap: 6, marginBottom: 8 }}>
                    <div
                      className="fp-tab-bar"
                      style={{
                        padding: '8px 10px',
                        border: '1.5px solid #bfdbfe',
                        borderRadius: 8,
                        background: 'linear-gradient(90deg, #eff6ff 0%, #f8fafc 100%)',
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                        <Text strong style={{ color: '#1e3a8a', marginRight: 2 }}>
                          🗂️ 多任务标签：
                        </Text>
                        {taskTabs.map((t, tabIndex) => {
                          const isAct = t.id === activeTaskTabId;
                          const isRenaming = renamingTabId === t.id;
                          const allDone = t.total > 0 && t.done === t.total && !t.running && !t.forceRegen;
                          const statusBadge = t.running
                            ? t.paused
                              ? `⏸ 已暂停 (${t.done}/${t.total})`
                              : `🔄 运行中${t.runningCount ? ` ${t.runningCount}` : ''} (${t.done}/${t.total})`
                            : allDone
                              ? `✅ 完成 (${t.done}/${t.total})`
                              : `(${t.done}/${t.total}${t.failed ? ` · 败${t.failed}` : ''})`;
                          return (
                            <div
                              key={t.id}
                              onClick={() => {
                                if (!isRenaming) void handleSwitchTaskTab(t.id);
                              }}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                padding: '4px 10px',
                                borderRadius: 7,
                                cursor: 'pointer',
                                userSelect: 'none',
                                border: isAct
                                  ? '2px solid #1677ff'
                                  : t.running
                                    ? '1.5px solid #38bdf8'
                                    : '1px solid #cbd5e1',
                                background: isAct ? '#1677ff' : t.running ? '#e0f2fe' : '#ffffff',
                                color: isAct ? '#ffffff' : '#1e293b',
                                fontWeight: isAct ? 700 : 500,
                                boxShadow: isAct ? '0 2px 6px rgba(22, 119, 255, 0.28)' : '0 1px 2px rgba(15, 23, 42, 0.05)',
                                transition: 'all .15s',
                              }}
                            >
                              {isRenaming ? (
                                <Input
                                  size="small"
                                  autoFocus
                                  value={renamingTabName}
                                  onChange={(e) => setRenamingTabName(e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  onPressEnter={() => void handleConfirmRenameTab(t.id)}
                                  onBlur={() => void handleConfirmRenameTab(t.id)}
                                  style={{ width: 110, height: 22, fontSize: 12 }}
                                />
                              ) : (
                                <Tooltip title="点击切换任务标签；双击名称可重命名（每个标签拥有独立表格、素材文件夹与批次目录，共用下方账号池）">
                                  <span
                                    onDoubleClick={(e) => {
                                      e.stopPropagation();
                                      setRenamingTabId(t.id);
                                      setRenamingTabName(t.name);
                                    }}
                                  >
                                    {isAct ? '✓ ' : ''}
                                    {t.name}
                                  </span>
                                </Tooltip>
                              )}
                              {taskTabs.length > 1 && (() => {
                                const moveBtnStyle = (disabled: boolean): React.CSSProperties => ({
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  width: 20,
                                  height: 20,
                                  padding: 0,
                                  borderRadius: 5,
                                  fontSize: 12,
                                  lineHeight: 1,
                                  border: isAct ? '1px solid rgba(255, 255, 255, 0.42)' : '1px solid #cbd5e1',
                                  background: isAct ? 'rgba(255, 255, 255, 0.2)' : '#f8fafc',
                                  color: isAct ? '#ffffff' : '#334155',
                                  opacity: disabled ? 0.35 : 1,
                                  cursor: disabled ? 'not-allowed' : 'pointer',
                                });
                                return (
                                  <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap' }}>
                                    <Tooltip title="提高优先顺序">
                                      <button type="button" disabled={tabIndex === 0} style={moveBtnStyle(tabIndex === 0)} onClick={() => void handleMoveTaskTab(t.id, -1)} aria-label="提高优先顺序">←</button>
                                    </Tooltip>
                                    <Tooltip title="降低优先顺序">
                                      <button type="button" disabled={tabIndex === taskTabs.length - 1} style={moveBtnStyle(tabIndex === taskTabs.length - 1)} onClick={() => void handleMoveTaskTab(t.id, 1)} aria-label="降低优先顺序">→</button>
                                    </Tooltip>
                                  </span>
                                );
                              })()}
                              <span
                                style={{
                                  fontSize: 11.5,
                                  opacity: isAct ? 0.92 : 0.8,
                                  fontWeight: t.running ? 700 : 500,
                                  color: isAct ? '#e0f2fe' : t.running ? '#0284c7' : allDone ? '#15803d' : '#64748b',
                                }}
                              >
                                {statusBadge}
                              </span>
                              {(t.vkReturnRunning || 0) > 0 ? (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    fontWeight: 700,
                                    padding: '1px 6px',
                                    borderRadius: 999,
                                    background: isAct ? '#ffffff' : '#0284c7',
                                    color: isAct ? '#0284c7' : '#ffffff',
                                  }}
                                >
                                  ⚡VK重跑中 {t.vkReturnRunning}
                                </span>
                              ) : (t.vkReturnPending || 0) > 0 ? (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    fontWeight: 700,
                                    padding: '1px 6px',
                                    borderRadius: 999,
                                    background: isAct ? '#ffffff' : '#7c3aed',
                                    color: isAct ? '#6d28d9' : '#ffffff',
                                  }}
                                >
                                  🔗VK打回 {t.vkReturnPending}
                                </span>
                              ) : null}
                              {!isRenaming ? (
                                <Tooltip title="重命名此任务标签">
                                  <span
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setRenamingTabId(t.id);
                                      setRenamingTabName(t.name);
                                    }}
                                    style={{
                                      fontSize: 11,
                                      opacity: isAct ? 0.85 : 0.55,
                                      padding: '0 2px',
                                    }}
                                  >
                                    ✏️
                                  </span>
                                </Tooltip>
                              ) : null}
                              {taskTabs.length > 1 && !t.running ? (
                                <Popconfirm
                                  title={`确定删除任务标签「${t.name}」吗？`}
                                  description="仅移除该标签页内的任务表格记录，已生成的硬盘视频文件不会删除。"
                                  okText="删除标签"
                                  cancelText="取消"
                                  okButtonProps={{ danger: true }}
                                  onConfirm={(e) => {
                                    e?.stopPropagation();
                                    void handleDeleteTaskTab(t.id);
                                  }}
                                >
                                  <span
                                    onClick={(e) => e.stopPropagation()}
                                    title="删除此任务标签"
                                    style={{
                                      fontSize: 12,
                                      lineHeight: 1,
                                      opacity: isAct ? 0.9 : 0.55,
                                      padding: '0 2px',
                                      fontWeight: 700,
                                    }}
                                  >
                                    ✕
                                  </span>
                                </Popconfirm>
                              ) : null}
                            </div>
                          );
                        })}
                        <Tooltip title="新建一个独立的任务标签页：可粘贴另一批任务表格、单独指定素材文件夹，并与当前标签同时共享账号池运行">
                          <Button
                            size="small"
                            type="dashed"
                            style={{ borderColor: '#2563eb', color: '#1d4ed8', fontWeight: 600 }}
                            onClick={handleAddTaskTab}
                          >
                            ➕ 新建任务标签
                          </Button>
                        </Tooltip>
                      </div>
                      <Space size={6} wrap>
                        <Tag color="geekblue" style={{ margin: 0, fontSize: 11.5 }}>
                          ♻️ 同图自动归类分包 · 坏片重跑/同图优先复用有积分原账号（0上传等待）
                        </Tag>
                        <Text type="secondary" style={{ fontSize: 11.5 }}>
                          多标签共享账号池与当前车道并发上限（{activeMaxConcurrent}{isFirefoxImageEngine ? '容器' : '窗口'}），互不抢号
                        </Text>
                      </Space>
                    </div>

                    {/* VK 打回实时联动提醒横幅 */}
                    {stats.vkReturnPending > 0 || stats.vkReturnRunning > 0 || stats.vkReturnSynced > 0 ? (
                      <div
                        style={{
                          padding: '8px 12px',
                          borderRadius: 8,
                          border:
                            stats.vkReturnRunning > 0
                              ? '1.5px solid #38bdf8'
                              : stats.vkReturnPending > 0
                                ? '1.5px solid #a855f7'
                                : '1.5px solid #4ade80',
                          background:
                            stats.vkReturnRunning > 0
                              ? 'linear-gradient(90deg, #e0f2fe 0%, #f0f9ff 100%)'
                              : stats.vkReturnPending > 0
                                ? 'linear-gradient(90deg, #f3e8ff 0%, #faf5ff 100%)'
                                : 'linear-gradient(90deg, #dcfce7 0%, #f0fdf4 100%)',
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <Space wrap size={8}>
                          {stats.vkReturnRunning > 0 ? (
                            <Text strong style={{ color: '#0369a1', fontSize: 12.5 }}>
                              ⚡ VK 打回联动提醒：收到 VideoKit 打回任务，正在直接重新生成中（进行中 <b>{stats.vkReturnRunning}</b> 条
                              {stats.vkReturnPending > 0 ? ` · 排队待重跑 ${stats.vkReturnPending} 条` : ''}
                              {stats.vkReturnSynced > 0 ? ` · 已完成并回传 VK ${stats.vkReturnSynced} 条` : ''}）
                            </Text>
                          ) : stats.vkReturnPending > 0 ? (
                            <Text strong style={{ color: '#6b21a8', fontSize: 12.5 }}>
                              🔗 VK 打回联动提醒：收到 VideoKit 打回 <b>{stats.vkReturnPending}</b> 条需要重新生成的片段（已标为「🔁 待重新生成」并自动同步改词/换图）
                            </Text>
                          ) : (
                            <Text strong style={{ color: '#15803d', fontSize: 12.5 }}>
                              ✅ VK 打回重跑已完成并自动回传 VK：共 <b>{stats.vkReturnSynced}</b> 条片段已重新生成完毕，新视频路径已实时同步回 VideoKit！
                            </Text>
                          )}
                        </Space>
                        <Space wrap size={6}>
                          {stats.vkReturnPending > 0 ? (
                            <Button
                              size="small"
                              type="primary"
                              style={{ background: '#7c3aed', borderColor: '#7c3aed', fontWeight: 700 }}
                              loading={busy}
                              onClick={() => {
                                const vkPendingIds = rows
                                  .filter((r) => r.vkReturnState === 'pending_regen')
                                  .map((r) => r.id);
                                if (vkPendingIds.length) {
                                  run(
                                    () => IPC.send('flowPoolStartSelected', vkPendingIds, 'regenerate'),
                                    (res) => `🚀 已立即开始重跑 VK 打回的 ${res.count} 条任务`,
                                  );
                                }
                              }}
                            >
                              🚀 立即开始重跑这 {stats.vkReturnPending} 条
                            </Button>
                          ) : null}
                          <Button
                            size="small"
                            onClick={() => {
                              setRowGroupMode('flat');
                              setRowFilter(
                                rowFilter === 'vk_return_all' ? 'all' : 'vk_return_all',
                              );
                              setRowPage(1);
                            }}
                            style={{ fontWeight: 600 }}
                          >
                            {rowFilter === 'vk_return_all'
                              ? '↩ 恢复显示全部任务'
                              : `👁 只看 VK 打回任务 (${stats.vkReturnPending + stats.vkReturnRunning + stats.vkReturnSynced})`}
                          </Button>
                        </Space>
                      </div>
                    ) : null}

                    {/* 第 2 层：4 步工作台卡片（① 任务导入与素材 → ② 生成执行 → ③ 成片审核与归档 → ④ VK 双向联动） */}
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(265px, 1fr))',
                        gap: 10,
                      }}
                    >
                      {/* 卡片 ①：任务导入与素材 */}
                      <div
                        className="fp-step-card"
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          border: '1px solid #e2e8f0',
                          background: '#ffffff',
                          boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                          <span style={{ fontSize: 13, fontWeight: 700, color: '#1e293b' }}>① 任务导入与素材</span>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 4,
                              fontSize: 11,
                              fontWeight: 700,
                              background: stats.missing > 0 ? '#fef3c7' : '#ecfdf5',
                              color: stats.missing > 0 ? '#92400e' : '#047857',
                              border: `1px solid ${stats.missing > 0 ? '#fde68a' : '#a7f3d0'}`,
                            }}
                          >
                            {stats.missing > 0
                              ? `🖼️ 缺原图 ${stats.missing}/${stats.total}`
                              : `🖼️ 原图已齐 ${stats.total}/${stats.total}`}
                          </span>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <Button
                            type="primary"
                            onClick={pasteFromClipboard}
                            style={{ background: '#2563eb', borderColor: '#2563eb', fontWeight: 700, borderRadius: 8 }}
                          >
                            📋 粘贴表格
                          </Button>
                          <Button
                            loading={busy}
                            style={{ borderRadius: 8, fontWeight: 600 }}
                            onClick={() =>
                              run(
                                () => IPC.send('flowPoolFindAssets', true),
                                (r) =>
                                  r.canceled
                                    ? ''
                                    : `查找完成（${r.dir || '选定目录'}）：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`,
                              )
                            }
                          >
                            🖼 查找/刷新素材
                          </Button>
                          <Popover
                            trigger="click"
                            placement="bottomLeft"
                            content={
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 230 }}>
                                <Text type="secondary" style={{ fontSize: 11.5 }}>🖼 素材扫描</Text>
                                <Button
                                  size="small"
                                  loading={busy}
                                  onClick={() =>
                                    run(
                                      () => IPC.send('flowPoolFindAssets', false),
                                      (r) =>
                                        r.canceled
                                          ? ''
                                          : `刷新完成：匹配成功 ${r.found} 行${r.missing ? `，未找到 ${r.missing} 行` : ''}`,
                                    )
                                  }
                                  style={{ textAlign: 'left' }}
                                >
                                  🔄 重新扫描当前素材目录
                                </Button>
                                <Divider style={{ margin: '4px 0' }} />
                                <Text type="secondary" style={{ fontSize: 11.5 }}>📄 导出 / 复制 4 列交付表格</Text>
                                <Button
                                  size="small"
                                  disabled={!rows.length}
                                  onClick={() => copyRowsAsDeliveryTable(rows, '全部')}
                                  style={{ textAlign: 'left' }}
                                >
                                  📄 一键复制全部生成数据 ({rows.length})
                                </Button>
                                <Button
                                  size="small"
                                  disabled={!rows.some((r) => r.status !== 'done' && r.status !== 'generated')}
                                  onClick={() =>
                                    copyRowsAsDeliveryTable(
                                      rows.filter((r) => r.status !== 'done' && r.status !== 'generated'),
                                      '未完成',
                                    )
                                  }
                                  style={{ textAlign: 'left' }}
                                >
                                  📄 复制未完成生成资料 ({rows.filter((r) => r.status !== 'done' && r.status !== 'generated').length})
                                </Button>
                                <Divider style={{ margin: '4px 0' }} />
                                <Text type="secondary" style={{ fontSize: 11.5 }}>🔍 成片检测与一键归位</Text>
                                <Button
                                  size="small"
                                  loading={busy}
                                  onClick={() => run(() => IPC.send('flowPoolCheckGenerated'), (r) => `检测完成：已存在 ${r.generated} 个成片`)}
                                  style={{ textAlign: 'left' }}
                                >
                                  🔍 检测已有成片
                                </Button>
                                <Button
                                  size="small"
                                  loading={busy}
                                  onClick={() =>
                                    run(
                                      async () => {
                                        const result = await IPC.send('flowPoolCheckGenerated', true);
                                        if (result.folder) setDetectedReviewDir(result.folder);
                                        return result;
                                      },
                                      (r) =>
                                        r.canceled
                                          ? ''
                                          : `检测完成：匹配 ${r.generated} 条${r.ambiguous ? `，${r.ambiguous} 条存在同名文件，未自动匹配` : ''}`,
                                    )
                                  }
                                  style={{ textAlign: 'left' }}
                                >
                                  📂 选择文件夹检测成片
                                </Button>
                                <Button
                                  size="small"
                                  disabled={running || !rows.length}
                                  loading={busy}
                                  onClick={async () => {
                                    try {
                                      const plan = await IPC.send('flowPoolOrganizeTaskMedia', false);
                                      Modal.confirm({
                                        title: `归位 ${plan.count} 个成片版本？`,
                                        content: `目标：${plan.root}。同名文件自动增加编号，审核记录同步。`,
                                        okText: '确认归位',
                                        cancelText: '取消',
                                        onOk: () => run(() => IPC.send('flowPoolOrganizeTaskMedia', true), (res) => `已归位 ${res.moved} 个成片版本`),
                                      });
                                    } catch (e: any) {
                                      message.error(e.message || String(e));
                                    }
                                  }}
                                  style={{ textAlign: 'left' }}
                                >
                                  📦 成片一键归位
                                </Button>
                                <Button
                                  size="small"
                                  disabled={running || !rows.length}
                                  loading={busy}
                                  onClick={async () => {
                                    try {
                                      const detected = await IPC.send('flowPoolCheckGenerated', true);
                                      if (detected.canceled || !detected.folder) return;
                                      const source = detected.folder;
                                      setDetectedReviewDir(source);
                                      const plan = await IPC.send('flowPoolOrganizeTaskMedia', false, source);
                                      Modal.confirm({
                                        title: `将所选目录的 ${plan.count} 个成片归位？`,
                                        content: `来源：${source}；目标：${plan.root}。仅移动匹配当前任务的文件，同名自动编号。`,
                                        okText: '确认移动归位',
                                        cancelText: '取消',
                                        onOk: () =>
                                          run(
                                            async () => {
                                              const result = await IPC.send('flowPoolOrganizeTaskMedia', true, source);
                                              setDetectedReviewDir('');
                                              return result;
                                            },
                                            (result) => `已移动归位 ${result.moved} 个成片版本`,
                                          ),
                                      });
                                    } catch (e: any) {
                                      message.error(e.message || String(e));
                                    }
                                  }}
                                  style={{ textAlign: 'left' }}
                                >
                                  📂 选择文件夹查找并归位成片
                                </Button>
                                <Button
                                  size="small"
                                  disabled={running}
                                  onClick={() =>
                                    run(
                                      () => IPC.send('flowPoolBindTaskOutputFolder'),
                                      (result) => (result.canceled ? '' : `当前任务已固定绑定：${result.folder}`),
                                    )
                                  }
                                  style={{ textAlign: 'left' }}
                                >
                                  📌 绑定当前任务固定保存目录
                                </Button>
                                <Divider style={{ margin: '4px 0' }} />
                                <Popconfirm
                                  title={`确定清空全部 ${rows.length} 条任务？`}
                                  description="将从任务表格中移除所有任务（硬盘已生成的视频文件不会删除）。"
                                  okText="确认清空"
                                  cancelText="取消"
                                  okButtonProps={{ danger: true }}
                                  disabled={running || !rows.length}
                                  onConfirm={() => run(() => IPC.send('flowPoolSetRows', [], 'replace'))}
                                >
                                  <Button size="small" danger disabled={running || !rows.length} style={{ textAlign: 'left' }}>
                                    🗑️ 清空全部任务 ({rows.length})
                                  </Button>
                                </Popconfirm>
                              </div>
                            }
                          >
                            <Button style={{ borderRadius: 8, background: '#f8fafc', color: '#475569' }}>更多维护 / 归位 ▾</Button>
                          </Popover>
                        </div>
                      </div>

                      {/* 卡片 ②：生成执行 */}
                      <div
                        className={`fp-step-card ${running ? 'fp-step-card--running' : ''}`}
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          border: running ? '2px solid #34d399' : '1px solid #e2e8f0',
                          background: running ? '#ecfdf5' : '#ffffff',
                          boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 700, color: '#1e293b' }}>② 生成执行</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              style={{
                                padding: '2px 6px',
                                borderRadius: 4,
                                fontSize: 11,
                                fontWeight: 700,
                                background: running ? (state.paused ? '#fef3c7' : '#d1fae5') : '#f1f5f9',
                                color: running ? (state.paused ? '#92400e' : '#065f46') : '#475569',
                              }}
                            >
                              {running
                                ? state.paused
                                  ? `⏸ 已暂停 (${activeLaneSlots.length}/${activeMaxConcurrent})`
                                  : `${isFirefoxImageEngine ? '🦊 运行容器' : '🌐 运行窗口'} ${activeLaneSlots.length}/${activeMaxConcurrent}`
                                : `${isFirefoxImageEngine ? '🦊 容器' : '🌐 窗口'} 0/${activeMaxConcurrent}`}
                            </span>
                            {running && (activeTaskTab?.targetRounds || 1) > 1 ? (
                              <span
                                style={{
                                  padding: '2px 6px',
                                  borderRadius: 4,
                                  fontSize: 11,
                                  fontWeight: 700,
                                  background: '#e0f2fe',
                                  color: '#0369a1',
                                }}
                              >
                                {activeTaskTab?.multiRoundMode === 'by_clip'
                                  ? `连跑 ${activeTaskTab.targetRounds} 遍`
                                  : `第 ${activeTaskTab?.currentRound || 1}/${activeTaskTab?.targetRounds} 轮`}
                              </span>
                            ) : null}
                            <Tooltip title="开启后忽略账号的「今日异常限制」与「额度/积分冷却」，强制拉起全部已勾选账号（运行中开启也会立即拉起冷却中的号）">
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  padding: '1px 6px',
                                  borderRadius: 5,
                                  fontSize: 11,
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  background: settings.forceUseAccounts ? '#fef3c7' : '#f8fafc',
                                  border: `1px solid ${settings.forceUseAccounts ? '#f59e0b' : '#cbd5e1'}`,
                                  color: settings.forceUseAccounts ? '#b45309' : '#64748b',
                                }}
                                onClick={() => patchSettings({ forceUseAccounts: !settings.forceUseAccounts })}
                              >
                                <span>⚡ 强制使用</span>
                                <Switch
                                  size="small"
                                  checked={Boolean(settings.forceUseAccounts)}
                                  onClick={(_, ev) => ev.stopPropagation()}
                                  onChange={(checked) => patchSettings({ forceUseAccounts: checked })}
                                />
                              </span>
                            </Tooltip>
                            <span style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>
                              {running
                                ? `🔄 生成中 ${stats.running}${stats.assigned > 0 ? ` · 已分配排队 ${stats.assigned}` : ''} · 待跑 ${stats.pending}`
                                : `待跑 ${stats.multiRoundReady + stats.failed}`}
                            </span>
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          {!running ? (
                            <>
                              <Tooltip
                                title={
                                  selectedRowKeys.length > 0
                                    ? `运行已勾选的 ${selectedRowKeys.length} 条任务（当前设定生成 ${targetRoundsSetting} 遍，共 ${selectedStats.multiRoundReady} 条就绪）`
                                    : `未勾选特定行时，一键运行当前任务表待生成项（当前设定生成 ${targetRoundsSetting} 遍，共 ${stats.multiRoundReady} 条就绪）`
                                }
                              >
                                <Button
                                  type="primary"
                                  loading={busy}
                                  disabled={
                                    !rows.length ||
                                    (selectedRowKeys.length > 0
                                      ? selectedStats.multiRoundReady === 0 && selectedStats.needSupplement === 0
                                      : stats.multiRoundReady === 0 && stats.failed === 0)
                                  }
                                  onClick={() => {
                                    const targetIds = selectedRowKeys.length > 0 ? (selectedRowKeys as string[]) : rows.map((r) => r.id);
                                    run(() => IPC.send('flowPoolStart', startFromBeginning, targetIds));
                                  }}
                                  style={{ fontWeight: 700, background: '#059669', borderColor: '#059669', borderRadius: 8 }}
                                >
                                  ▶ 开始生成 (
                                  {selectedRowKeys.length > 0 ? selectedStats.multiRoundReady : stats.multiRoundReady}
                                  {targetRoundsSetting > 1 ? ` · ${targetRoundsSetting}遍` : ''})
                                </Button>
                              </Tooltip>
                              <Tooltip title="设置每条任务生成几遍：默认 1 遍；设为多遍时文件保存在同一目录，自动以 (1)、(2)… 区分">
                                <Select
                                  size="small"
                                  value={targetRoundsSetting}
                                  onChange={handleChangeGenerateRounds}
                                  style={{ width: 98 }}
                                  options={[
                                    { value: 1, label: '1 遍(默认)' },
                                    { value: 2, label: '生成 2 遍' },
                                    { value: 3, label: '生成 3 遍' },
                                    { value: 4, label: '生成 4 遍' },
                                    { value: 5, label: '生成 5 遍' },
                                  ]}
                                />
                              </Tooltip>
                              {targetRoundsSetting > 1 ? (
                                <Tooltip title="多轮生成执行顺序：默认整批任务全部完成第 1 轮后再进入第 2 轮；也可设为单个片段生成完立即继续下一遍">
                                  <Select
                                    size="small"
                                    value={settings.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round'}
                                    onChange={handleChangeMultiRoundMode}
                                    style={{ width: 146 }}
                                    options={[
                                      { value: 'by_round', label: '全部完成再下一轮' },
                                      { value: 'by_clip', label: '单片完成直接下一遍' },
                                    ]}
                                  />
                                </Tooltip>
                              ) : null}
                              <Select
                                size="small"
                                value={startFromBeginning ? 'from_start' : 'continue'}
                                onChange={(v) => setStartFromBeginning(v === 'from_start')}
                                style={{ width: 108 }}
                                options={[
                                  { value: 'continue', label: '继续上次轮换' },
                                  { value: 'from_start', label: '从头开始轮换' },
                                ]}
                              />
                              {stats.forceRegen > 0 ? (
                                <Tooltip title="把所有标记为「🔁 待重新生成」的任务一键取消重跑，恢复原状态">
                                  <Button
                                    onClick={() =>
                                      run(
                                        () => IPC.send('flowPoolCancelRegenerate', null),
                                        (r) => `已取消 ${r.restored} 条任务的「待重新生成」标记`,
                                      )
                                    }
                                    style={{ borderRadius: 8, borderColor: '#d8b4fe', background: '#faf5ff', color: '#6b21a8', fontWeight: 600 }}
                                  >
                                    ↩ 取消待重跑 ({stats.forceRegen})
                                  </Button>
                                </Tooltip>
                              ) : null}
                              {stats.failed > 0 ? (
                                <Tooltip title="立即重新生成所有失败任务">
                                  <Button
                                    danger
                                    loading={busy}
                                    style={{ borderRadius: 8, fontWeight: 600 }}
                                    onClick={() => {
                                      const failedIds = rows.filter((r) => r.status === 'failed').map((r) => r.id);
                                      if (failedIds.length) {
                                        run(
                                          () => IPC.send('flowPoolStartSelected', failedIds, 'supplement'),
                                          (r) => `已开始重新生成 ${r.count} 条失败任务`,
                                        );
                                      }
                                    }}
                                  >
                                    🔄 重试失败 ({stats.failed})
                                  </Button>
                                </Tooltip>
                              ) : null}
                            </>
                          ) : null}
                          {running && !state.paused ? (
                            <Button
                              onClick={() => run(() => IPC.send('flowPoolPause'))}
                              style={{ borderRadius: 8, background: '#f59e0b', borderColor: '#f59e0b', color: '#fff', fontWeight: 700 }}
                            >
                              ⏸ 暂停分配
                            </Button>
                          ) : null}
                          {running && state.paused ? (
                            <Button
                              type="primary"
                              onClick={() => run(() => IPC.send('flowPoolResume'))}
                              style={{ borderRadius: 8, background: '#059669', borderColor: '#059669', fontWeight: 700 }}
                            >
                              ▶ 继续生成
                            </Button>
                          ) : null}
                          {running ? (
                            <Popconfirm
                              title={
                                runningTabsCount > 1
                                  ? `仅停止当前标签【${activeTaskTab?.name}】？（其他正在运行的标签不会中断）`
                                  : '停止并关闭轮换池打开的所有浏览器？'
                              }
                              onConfirm={() => run(() => IPC.send('flowPoolStop', false))}
                            >
                              <Button danger type="primary" style={{ borderRadius: 8, fontWeight: 700 }}>
                                ⏹ 停止当前
                              </Button>
                            </Popconfirm>
                          ) : null}
                          {running ? (
                            <>
                              <Tooltip title="运行中也可随时调整目标生成遍数">
                                <Select
                                  size="small"
                                  value={targetRoundsSetting}
                                  onChange={handleChangeGenerateRounds}
                                  style={{ width: 98 }}
                                  options={[
                                    { value: 1, label: '1 遍(默认)' },
                                    { value: 2, label: '生成 2 遍' },
                                    { value: 3, label: '生成 3 遍' },
                                    { value: 4, label: '生成 4 遍' },
                                    { value: 5, label: '生成 5 遍' },
                                  ]}
                                />
                              </Tooltip>
                              {targetRoundsSetting > 1 ? (
                                <Tooltip title="运行中也可切换多轮执行顺序">
                                  <Select
                                    size="small"
                                    value={settings.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round'}
                                    onChange={handleChangeMultiRoundMode}
                                    style={{ width: 146 }}
                                    options={[
                                      { value: 'by_round', label: '全部完成再下一轮' },
                                      { value: 'by_clip', label: '单片完成直接下一遍' },
                                    ]}
                                  />
                                </Tooltip>
                              ) : null}
                            </>
                          ) : null}
                          {anyTabRunning && (runningTabsCount > 1 || !running) ? (
                            <Popconfirm
                              title="停止全部正在运行的任务标签，并关闭轮换池打开的所有浏览器？"
                              onConfirm={() => run(() => IPC.send('flowPoolStop', true))}
                            >
                              <Button danger style={{ borderRadius: 8, fontWeight: 700 }}>
                                ⏹ 全部停止 ({runningTabsCount})
                              </Button>
                            </Popconfirm>
                          ) : null}
                        </div>
                      </div>

                      {/* 卡片 ③：成片审核与归档（高频「未标合格移入不合格」+ 清晰区分未出片 vs 有片不合格） */}
                      <div
                        className="fp-step-card fp-step-card--review"
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          border: '2px solid #2dd4bf',
                          background: 'rgba(240, 253, 250, 0.75)',
                          boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 700, color: '#134e4a' }}>③ 成片审核与归档</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
                            <span
                              style={{
                                padding: '2px 8px',
                                borderRadius: 4,
                                background: '#ffffff',
                                border: '1px solid #99f6e4',
                                color: '#134e4a',
                                fontWeight: 600,
                              }}
                            >
                              已出片 <b>{stats.hasClipCount}</b>：
                              <span style={{ color: '#047857', fontWeight: 700 }}>✓合格 {stats.reviewPass + stats.reviewUsable}</span> ·{' '}
                              <span style={{ color: '#0369a1', fontWeight: 700 }}>⏳待审 {stats.reviewPending}</span> ·{' '}
                              <span style={{ color: '#e11d48', fontWeight: 700 }}>🗑️有片不合格 {stats.reviewReject}</span>
                            </span>
                            <span
                              style={{
                                padding: '2px 6px',
                                borderRadius: 4,
                                background: '#fef3c7',
                                color: '#92400e',
                                fontWeight: 700,
                              }}
                            >
                              ⏳ 未出片 {stats.noClipCount}
                            </span>
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <Tooltip title="打开内置「🎬 素材快速审核」面板（多候选对比、悬停倍速预览、合格/勉强/淘汰打标、在线改词）">
                            <Button
                              disabled={!settings.outputDir && !detectedReviewDir}
                              style={{ background: '#0f766e', borderColor: '#0f766e', color: '#fff', fontWeight: 700, borderRadius: 8 }}
                              onClick={() => setVisualReviewOpen(true)}
                            >
                              🎬 打开快速审核面板
                            </Button>
                          </Tooltip>
                          <Popconfirm
                            title={`将${rowGroupMode === 'group' && currentGroupBucket ? `当前分组「${currentGroupBucket.key}」` : '全部'}未标合格的已有片段移入「不合格」目录？`}
                            description="移动后主表会保留「🗑️ 有片段·但不合格（📁 已在「不合格」目录）」状态，不会混入「⏳ 未出片·待生成」，且仍可在主表预览或一键救回。"
                            okText="确认移入不合格"
                            cancelText="取消"
                            okButtonProps={{ danger: true }}
                            disabled={!scopedStats.unqualifiedWithClipCount}
                            onConfirm={() =>
                              run(
                                () =>
                                  IPC.send('flowPoolVisualReviewMove', {
                                    mode: 'reject',
                                    statuses: {},
                                    ...(rowGroupMode === 'group' && currentGroupBucket ? { groupKey: currentGroupBucket.key } : {}),
                                  }),
                                (res) => `🗑️ 已将 ${res.movedCount} 个未标合格的视频片段移入「不合格」文件夹（可在筛选「🗑️ 有片段·但不合格」中查看）`,
                              )
                            }
                          >
                            <Tooltip title="常用高频操作：把已有视频但未标记合格的片段移到「不合格」文件夹，并同步标记为「🗑️ 有片段·但不合格」">
                              <Button
                                loading={busy}
                                disabled={!scopedStats.unqualifiedWithClipCount}
                                style={{
                                  borderRadius: 8,
                                  background: scopedStats.unqualifiedWithClipCount ? '#e11d48' : undefined,
                                  borderColor: scopedStats.unqualifiedWithClipCount ? '#be123c' : undefined,
                                  color: scopedStats.unqualifiedWithClipCount ? '#ffffff' : undefined,
                                  fontWeight: 700,
                                }}
                              >
                                🗑️ 将未标合格移入「不合格」({scopedStats.unqualifiedWithClipCount})
                              </Button>
                            </Tooltip>
                          </Popconfirm>
                          <Popconfirm
                            title={`将${rowGroupMode === 'group' && currentGroupBucket ? `当前分组「${currentGroupBucket.key}」` : '全部'}已标合格/勉强的成片移入「已选素材」目录？`}
                            okText="确认移入已选"
                            cancelText="取消"
                            disabled={!scopedStats.qualifiedNotMovedCount}
                            onConfirm={() =>
                              run(
                                () =>
                                  IPC.send('flowPoolVisualReviewMove', {
                                    mode: 'selected',
                                    statuses: {},
                                    ...(rowGroupMode === 'group' && currentGroupBucket ? { groupKey: currentGroupBucket.key } : {}),
                                  }),
                                (res) => `📦 已将 ${res.movedCount} 个合格视频移入「已选素材」目录`,
                              )
                            }
                          >
                            <Button
                              loading={busy}
                              disabled={!scopedStats.qualifiedNotMovedCount}
                              style={{ borderRadius: 8, borderColor: '#5eead4', background: '#ffffff', color: '#115e59', fontWeight: 600 }}
                            >
                              📦 合格移入已选 ({scopedStats.qualifiedNotMovedCount})
                            </Button>
                          </Popconfirm>
                          {scopedStats.reviewReject > 0 ? (
                            <>
                              <Button
                                onClick={() => {
                                  setRowFilter(rowFilter === 'review_reject' ? 'all' : 'review_reject');
                                  setRowPage(1);
                                }}
                                style={{ borderRadius: 8, borderColor: '#fda4af', background: '#fff1f2', color: '#be123c', fontWeight: 700 }}
                              >
                                👁 看有片但不合格 ({scopedStats.reviewReject})
                              </Button>
                              <Tooltip title="将当前范围所有「🗑️ 有片段·但不合格」任务标记为「🔁 待重新生成」（稍后一起跑）">
                                <Button
                                  onClick={() => {
                                    const rejectIds = scopedRows.filter((r) => r.reviewStatus === 'reject').map((r) => r.id);
                                    if (rejectIds.length) {
                                      run(
                                        () => IPC.send('flowPoolResetRows', rejectIds, false),
                                        (res) => `🔁 已将 ${res.reset} 条不合格任务标记为「待重新生成」`,
                                      );
                                    }
                                  }}
                                  style={{ borderRadius: 8, borderColor: '#d8b4fe', background: '#faf5ff', color: '#6b21a8', fontWeight: 600 }}
                                >
                                  🔁 将不合格标为待重跑
                                </Button>
                              </Tooltip>
                            </>
                          ) : null}
                        </div>
                      </div>

                      {/* 卡片 ④：VK 双向联动（含多实例选择 & VK 重启后重新推送本批） */}
                      <div
                        className="fp-step-card fp-step-card--vk"
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          border: '1px solid #c7d2fe',
                          background: 'rgba(238, 242, 255, 0.65)',
                          boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 700, color: '#312e81' }}>④ VK 双向联动</span>
                          <Space size={4} wrap>
                            <Tooltip title="点击立即刷新与 VideoKit（开发版/打包版）的实时联动连线状态">
                              <span
                                onClick={() => refreshVkStatus(true)}
                                style={{
                                  padding: '2px 7px',
                                  borderRadius: 4,
                                  fontSize: 11,
                                  cursor: 'pointer',
                                  userSelect: 'none',
                                  fontWeight: 700,
                                  background: vkStatus.connected ? '#d1fae5' : '#f1f5f9',
                                  color: vkStatus.connected ? '#065f46' : '#64748b',
                                }}
                              >
                                {formatVkStatusLabel(vkStatus)}
                              </span>
                            </Tooltip>
                            <Select
                              size="small"
                              value={vkTarget}
                              onChange={handleChangeVkTarget}
                              onDropdownVisibleChange={(open) => {
                                if (open) refreshVkStatus(false);
                              }}
                              style={{ width: 155 }}
                              dropdownMatchSelectWidth={false}
                              options={[
                                { value: 'ask', label: '💬 多开VK时弹窗手动选' },
                                ...(vkStatus.instances || []).map((inst) => ({
                                  value: `inst:${inst.instanceId}`,
                                  label: `🎯 在线：${inst.label}`,
                                })),
                                { value: 'mode:dev', label: '🛠️ 固定推：VK 开发版' },
                                { value: 'mode:packaged', label: '📦 固定推：VK 打包版' },
                                { value: 'all', label: '📡 广播给全部已开 VK' },
                              ]}
                            />
                          </Space>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <Tooltip title="仅推送全部片段均合格或勉强可用的任务组；已确认推送或已在 VK 批次目录中的组自动跳过">
                            <Button
                              type="primary"
                              loading={busy}
                              disabled={running || !rows.length}
                              style={{ background: '#4f46e5', borderColor: '#4f46e5', fontWeight: 700, borderRadius: 8 }}
                              onClick={() => pushToVk({ scope: 'approved', autoAnalyze: false })}
                            >
                              ✂️ 推审核通过未推组 ({rowGroupBuckets.filter((g) => groupStatusMatches(g, 'approved') && !groupStatusMatches(g, 'vk')).length})
                            </Button>
                          </Tooltip>
                          {selectedRowKeys.length > 0 ? (
                            <Tooltip title="按已勾选任务所属分组推送整组视频和生成资料到 VK">
                              <Button
                                loading={busy}
                                onClick={() => pushToVk({ scope: 'selected', rowIds: selectedRowKeys.map(String), autoAnalyze: false })}
                                style={{ borderRadius: 8, borderColor: '#4f46e5', color: '#4f46e5', fontWeight: 700 }}
                              >
                                ✂️ 推已选所属组 ({selectedRowKeys.length}条)
                              </Button>
                            </Tooltip>
                          ) : (
                            <Tooltip title="将当前批次各套成片文件夹、生成资料表格、口播文案一键推送到 VideoKit">
                              <Button
                                loading={busy}
                                disabled={!settings.outputDir && !rows.length}
                                style={{ borderRadius: 8, fontWeight: 600 }}
                                onClick={() => pushToVk({ scope: 'all', autoAnalyze: false })}
                              >
                                ✂️ 推全部到 VK
                              </Button>
                            </Tooltip>
                          )}
                          <Tooltip title="一键推送当前批次文件夹＋生成资料＋口播文案到 VideoKit，并自动开始批量分析">
                            <Button
                              loading={busy}
                              disabled={!settings.outputDir && !rows.length}
                              style={{ borderRadius: 8, borderColor: '#a5b4fc', background: '#ffffff', color: '#3730a3', fontWeight: 700 }}
                              onClick={() => pushToVk({ scope: 'all', autoAnalyze: true })}
                            >
                              ⚡ 推并分析
                            </Button>
                          </Tooltip>
                          {enrichedVkBatches.length > 0 ? (
                            <Popover
                              trigger="click"
                              placement="bottomRight"
                              content={(() => {
                                const kw = vkBatchKeyword.trim().toLowerCase();
                                const matchKw = (b: (typeof enrichedVkBatches)[number]) =>
                                  !kw ||
                                  b.parentFolder.toLowerCase().includes(kw) ||
                                  b.readableTime.toLowerCase().includes(kw) ||
                                  b.pushDirName.toLowerCase().includes(kw) ||
                                  b.groups.some((g) => g.toLowerCase().includes(kw));
                                const filteredCurrent = currentTabVkBatches.filter(matchKw);
                                const filteredOther = otherVkBatches.filter(matchKw);
                                const showOtherList =
                                  Boolean(kw) || currentTabVkBatches.length === 0 || showAllHistoricalVkBatches;

                                const renderBatchCard = (
                                  b: (typeof enrichedVkBatches)[number],
                                  highlightCurrent: boolean,
                                ) => {
                                  const isExpanded = Boolean(expandedVkBatchPaths[b.path]);
                                  const previewLimit = 4;
                                  const visibleGroups = isExpanded ? b.groups : b.groups.slice(0, previewLimit);
                                  const hiddenCount = Math.max(0, b.groups.length - visibleGroups.length);

                                  return (
                                    <div
                                      key={b.path}
                                      style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 6,
                                        padding: '8px 10px',
                                        borderRadius: 8,
                                        background: highlightCurrent ? '#eef2ff' : b.duplicateOf ? '#fffbeb' : '#f8fafc',
                                        border: highlightCurrent
                                          ? '1.5px solid #818cf8'
                                          : b.duplicateOf
                                            ? '1px dashed #fcd34d'
                                            : '1px solid #e2e8f0',
                                      }}
                                    >
                                      <div
                                        style={{
                                          display: 'flex',
                                          flexWrap: 'wrap',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 6,
                                        }}
                                      >
                                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                                          <span
                                            style={{
                                              padding: '1px 6px',
                                              borderRadius: 4,
                                              fontSize: 11,
                                              fontWeight: 700,
                                              background: highlightCurrent ? '#4f46e5' : '#e2e8f0',
                                              color: highlightCurrent ? '#ffffff' : '#475569',
                                            }}
                                          >
                                            {highlightCurrent ? (b.dirMatched ? '📌 本表推送' : '📌 含本表套') : '历史批次'}
                                          </span>
                                          <span style={{ fontSize: 12.5, fontWeight: 700, color: '#0f172a' }}>
                                            🕒 {b.readableTime}
                                          </span>
                                          {b.timeInferred ? (
                                            <span style={{ fontSize: 11, color: '#94a3b8' }} title={`原文件夹名为 ${b.pushDirName}，日期取自批次目录`}>
                                              (按批次日期补全)
                                            </span>
                                          ) : null}
                                          <span
                                            style={{
                                              padding: '1px 7px',
                                              borderRadius: 4,
                                              fontSize: 11.5,
                                              fontWeight: 600,
                                              background: '#ffffff',
                                              border: '1px solid #cbd5e1',
                                              color: '#334155',
                                            }}
                                            title={b.path}
                                          >
                                            📁 目录：{b.parentFolder || '根目录'}
                                          </span>
                                          <span
                                            style={{
                                              fontSize: 11.5,
                                              fontWeight: 700,
                                              color: highlightCurrent ? '#3730a3' : '#475569',
                                            }}
                                          >
                                            共 {b.groups.length} 套
                                            {highlightCurrent && !b.dirMatched && b.matchedCurrentGroups.length > 0
                                              ? `（匹配本表 ${b.matchedCurrentGroups.length} 套）`
                                              : ''}
                                          </span>
                                          {b.duplicateOf ? (
                                            <span
                                              style={{
                                                padding: '1px 6px',
                                                borderRadius: 4,
                                                fontSize: 11,
                                                background: '#fef3c7',
                                                color: '#92400e',
                                                border: '1px solid #fde68a',
                                              }}
                                              title="早期整理批次文件夹时留下的相同成片套副本"
                                            >
                                              ⚠️ 与「{b.duplicateOf}」同内容副本
                                            </span>
                                          ) : null}
                                        </div>

                                        <Space size={4} wrap>
                                          <Button
                                            size="small"
                                            title={`在访达中定位该批次文件夹：\n${b.path}`}
                                            onClick={() => IPC.send('flowPoolOpenPath', b.path)}
                                          >
                                            📂 打开目录
                                          </Button>
                                          <Button
                                            size="small"
                                            type="primary"
                                            loading={busy}
                                            disabled={running}
                                            onClick={() => pushToVk({ vkBatchPath: b.path, autoAnalyze: false })}
                                          >
                                            🔄 原路重推
                                          </Button>
                                          <Button
                                            size="small"
                                            loading={busy}
                                            disabled={running}
                                            style={{ borderColor: '#a5b4fc', color: '#3730a3', fontWeight: 600 }}
                                            onClick={() => pushToVk({ vkBatchPath: b.path, autoAnalyze: true })}
                                          >
                                            ⚡ 重推并分析
                                          </Button>
                                        </Space>
                                      </div>

                                      {b.groups.length > 0 ? (
                                        <div
                                          style={{
                                            display: 'flex',
                                            flexWrap: 'wrap',
                                            alignItems: 'center',
                                            gap: 4,
                                            fontSize: 11.5,
                                            color: '#475569',
                                          }}
                                        >
                                          <span style={{ color: '#64748b', fontWeight: 600 }}>包含成片套：</span>
                                          {visibleGroups.map((gName) => (
                                            <span
                                              key={gName}
                                              style={{
                                                padding: '1px 6px',
                                                borderRadius: 4,
                                                background: '#ffffff',
                                                border: '1px solid #e2e8f0',
                                                color: '#1e293b',
                                                fontSize: 11,
                                                maxWidth: 230,
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                              }}
                                              title={gName}
                                            >
                                              {gName}
                                            </span>
                                          ))}
                                          {hiddenCount > 0 ? (
                                            <a
                                              style={{ fontSize: 11, fontWeight: 600, color: '#4f46e5' }}
                                              onClick={() =>
                                                setExpandedVkBatchPaths((prev) => ({ ...prev, [b.path]: true }))
                                              }
                                            >
                                              展开全部 {b.groups.length} 套 (+{hiddenCount}) ▾
                                            </a>
                                          ) : b.groups.length > previewLimit && isExpanded ? (
                                            <a
                                              style={{ fontSize: 11, fontWeight: 600, color: '#64748b' }}
                                              onClick={() =>
                                                setExpandedVkBatchPaths((prev) => ({ ...prev, [b.path]: false }))
                                              }
                                            >
                                              收起 ▴
                                            </a>
                                          ) : null}
                                        </div>
                                      ) : null}
                                    </div>
                                  );
                                };

                                return (
                                  <div
                                    style={{
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: 8,
                                      width: 560,
                                      maxWidth: '88vw',
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                                      <div>
                                        <div style={{ fontSize: 13, fontWeight: 700, color: '#0f172a' }}>
                                          🔄 VK 已推送批次记录（VideoKit 重启后原路恢复专用）
                                        </div>
                                        <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 2 }}>
                                          点「原路重推」直接发送当时已归档的文件夹与口播文案，不新建文件夹、不重复移动视频
                                        </div>
                                      </div>
                                      <Button size="small" onClick={refreshVkBatches}>
                                        刷新记录
                                      </Button>
                                    </div>

                                    {enrichedVkBatches.length > 3 ? (
                                      <Input
                                        size="small"
                                        allowClear
                                        value={vkBatchKeyword}
                                        onChange={(e) => setVkBatchKeyword(e.target.value)}
                                        placeholder="🔍 搜索批次目录（如 第12批）、推送日期时间或套名（如 女牧师、账号3）..."
                                      />
                                    ) : null}

                                    <div
                                      style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 8,
                                        maxHeight: 440,
                                        overflowY: 'auto',
                                        paddingRight: 2,
                                      }}
                                    >
                                      {/* 第一部分：当前任务表的推送记录 */}
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                        <div style={{ fontSize: 12, fontWeight: 700, color: '#312e81' }}>
                                          📌 当前打开任务表的推送记录（{filteredCurrent.length} 批）
                                        </div>
                                        {filteredCurrent.length > 0 ? (
                                          filteredCurrent.map((b) => renderBatchCard(b, true))
                                        ) : (
                                          <div
                                            style={{
                                              padding: '8px 10px',
                                              borderRadius: 8,
                                              background: '#f8fafc',
                                              border: '1px dashed #cbd5e1',
                                              fontSize: 12,
                                              color: '#64748b',
                                            }}
                                          >
                                            {kw
                                              ? '当前任务表没有匹配搜索词的推送记录。'
                                              : '当前打开的任务表尚未推送过 VK（下方为以前其他日期/批次的历史推送记录）。'}
                                          </div>
                                        )}
                                      </div>

                                      {/* 第二部分：其他历史批次的推送记录 */}
                                      {filteredOther.length > 0 ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 2 }}>
                                          <div
                                            style={{
                                              display: 'flex',
                                              alignItems: 'center',
                                              justifyContent: 'space-between',
                                              padding: '5px 8px',
                                              borderRadius: 6,
                                              background: '#f1f5f9',
                                              cursor: currentTabVkBatches.length > 0 && !kw ? 'pointer' : 'default',
                                            }}
                                            onClick={() => {
                                              if (currentTabVkBatches.length > 0 && !kw) {
                                                setShowAllHistoricalVkBatches((prev) => !prev);
                                              }
                                            }}
                                          >
                                            <span style={{ fontSize: 12, fontWeight: 700, color: '#475569' }}>
                                              🗂️ 其他日期/任务表的历史推送记录（共 {filteredOther.length} 批，按推送时间从新到旧）
                                            </span>
                                            {currentTabVkBatches.length > 0 && !kw ? (
                                              <span style={{ fontSize: 11.5, fontWeight: 600, color: '#4f46e5' }}>
                                                {showOtherList ? '收起 ▴' : '点击展开查看 ▾'}
                                              </span>
                                            ) : null}
                                          </div>

                                          {showOtherList
                                            ? filteredOther.map((b) => renderBatchCard(b, false))
                                            : null}
                                        </div>
                                      ) : null}
                                    </div>
                                  </div>
                                );
                              })()}
                            >
                              <Button
                                style={
                                  currentTabVkBatches.length > 0
                                    ? {
                                        borderRadius: 8,
                                        borderColor: '#818cf8',
                                        color: '#312e81',
                                        background: '#e0e7ff',
                                        fontWeight: 700,
                                      }
                                    : {
                                        borderRadius: 8,
                                        borderColor: '#cbd5e1',
                                        color: '#475569',
                                        background: '#f8fafc',
                                        fontWeight: 600,
                                      }
                                }
                              >
                                {currentTabVkBatches.length > 0
                                  ? `🔄 VK重推记录 (本表${currentTabVkBatches.length}批${otherVkBatches.length > 0 ? ` · 历史${otherVkBatches.length}批` : ''}) ▾`
                                  : `🕘 VK历史推送记录 (本表未推 · 历史${otherVkBatches.length}批) ▾`}
                              </Button>
                            </Popover>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                  {/* 第 3 层：分组筛选漏斗 + 完整分组名胶囊 + VK批次重推 + 0结果防丢提示 */}
                  {rowGroupBuckets.length > 0 ? (
                    <div
                      style={{
                        marginBottom: 10,
                        padding: 14,
                        background: '#ffffff',
                        borderRadius: 12,
                        border: '1px solid #e2e8f0',
                        boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 8,
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          marginBottom: 10,
                          paddingBottom: 10,
                          borderBottom: '1px solid #f1f5f9',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontWeight: 700, fontSize: 12, color: '#334155' }}>分组筛选（流水线漏斗）：</span>
                          <div
                            role="group"
                            aria-label="分组状态筛选"
                            style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, padding: 4, borderRadius: 8, background: '#f1f5f9' }}
                          >
                            {([
                              ['all', '📁 全部分组'],
                              ['vk_returned', '🔗 VK打回需重跑'],
                              ['has_rejected_video', '🗑️ 有片但不合格'],
                              ['incomplete', '⏳ 未出片/生成未完'],
                              ['review_pending', '🎬 有片·待审核'],
                              ['approved', '✅ 全部合格·待推VK'],
                              ['vk', '📦 已推送 VK'],
                            ] as const).map(([value, label]) => {
                              const cnt = searchedGroupBuckets.filter((g) => groupStatusMatches(g, value)).length;
                              const isAct = rowGroupStatus === value;
                              const isVkHighlight = value === 'vk_returned' && cnt > 0 && !isAct;
                              const isRejectHighlight = value === 'has_rejected_video' && cnt > 0 && !isAct;
                              return (
                                <button
                                  key={value}
                                  type="button"
                                  aria-pressed={isAct}
                                  onClick={() => {
                                    setRowGroupStatus(value);
                                    if (value === 'vk' || value === 'approved') refreshVkBatches();
                                  }}
                                  style={{
                                    border: isAct
                                      ? '1px solid #93c5fd'
                                      : isVkHighlight
                                        ? '1px solid #a5b4fc'
                                        : isRejectHighlight
                                          ? '1px solid #fecdd3'
                                          : '1px solid transparent',
                                    borderRadius: 6,
                                    padding: '4px 10px',
                                    cursor: 'pointer',
                                    fontSize: 12,
                                    lineHeight: '18px',
                                    background: isAct
                                      ? '#ffffff'
                                      : isVkHighlight
                                        ? '#e0e7ff'
                                        : isRejectHighlight
                                          ? '#fff1f2'
                                          : 'transparent',
                                    color: isAct
                                      ? '#2563eb'
                                      : isVkHighlight
                                        ? '#3730a3'
                                        : isRejectHighlight
                                          ? '#be123c'
                                          : cnt === 0
                                            ? '#94a3b8'
                                            : '#475569',
                                    fontWeight: isAct || isVkHighlight ? 700 : 600,
                                    boxShadow: isAct ? '0 1px 2px rgba(15,23,42,.08)' : 'none',
                                    opacity: cnt === 0 && !isAct ? 0.65 : 1,
                                    transition: 'all 0.15s',
                                  }}
                                >
                                  {label} ({cnt})
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                          <Input
                            allowClear
                            placeholder="🔍 搜组名 / 片段名 / 口播文案 / 描述词..."
                            value={rowGroupSearch}
                            onChange={(e) => {
                              setRowGroupSearch(e.target.value);
                              setRowPage(1);
                            }}
                            style={{ width: 260, borderRadius: 8 }}
                            aria-label="搜索任务分组、片段或口播文案"
                          />
                          {(() => {
                            const allGroupRowIds = filteredGroupBuckets.flatMap((g) => g.rows.map((r) => r.id));
                            const hitIds = searchMatchedRowIdsInFilteredGroups;
                            const isPartialHit =
                              Boolean(rowGroupSearch.trim()) &&
                              hitIds.length > 0 &&
                              hitIds.length < allGroupRowIds.length;
                            if (!isPartialHit) return null;
                            const selSet = new Set(selectedRowKeys.map(String));
                            const allHitsChecked = hitIds.every((id) => selSet.has(String(id)));
                            return (
                              <Button
                                size="small"
                                title="仅勾选或取消勾选搜索词命中的具体片段（不勾选同组其他未命中片段）"
                                style={{
                                  borderRadius: 8,
                                  borderColor: '#a5b4fc',
                                  background: '#eef2ff',
                                  color: '#312e81',
                                  fontWeight: 700,
                                  padding: '0 10px',
                                }}
                                onClick={() => {
                                  if (allHitsChecked) {
                                    const removeSet = new Set(hitIds.map(String));
                                    setSelectedRowKeys((prev) => prev.filter((k) => !removeSet.has(String(k))));
                                  } else {
                                    setSelectedRowKeys((prev) => Array.from(new Set([...prev, ...hitIds])));
                                  }
                                }}
                              >
                                🎯 {allHitsChecked ? '取消勾选命中片段' : '勾选命中片段'} ({hitIds.length}条)
                              </Button>
                            );
                          })()}
                          <Button
                            size="small"
                            disabled={!filteredGroupBuckets.length}
                            title="一键勾选或取消勾选当前漏斗筛出的所有分组内的整组任务"
                            style={{
                              borderRadius: 8,
                              borderColor: '#fdba74',
                              background: '#fff7ed',
                              color: '#9a3412',
                              fontWeight: 700,
                              padding: '0 10px',
                            }}
                            onClick={() => {
                              const allGroupRowIds = filteredGroupBuckets.flatMap((g) => g.rows.map((r) => r.id));
                              if (!allGroupRowIds.length) return;
                              const selSet = new Set(selectedRowKeys.map(String));
                              const allChecked = allGroupRowIds.every((id) => selSet.has(String(id)));
                              if (allChecked) {
                                const removeSet = new Set(allGroupRowIds.map(String));
                                setSelectedRowKeys((prev) => prev.filter((k) => !removeSet.has(String(k))));
                              } else {
                                setSelectedRowKeys((prev) => Array.from(new Set([...prev, ...allGroupRowIds])));
                              }
                            }}
                          >
                            ☑️ 勾选当前筛出组 ({filteredGroupBuckets.length}组)
                          </Button>
                          <Button
                            size="small"
                            disabled={!filteredGroupBuckets.length}
                            title="复制当前分类及搜索条件筛选后的全部任务组名称，每行一个，不受勾选影响"
                            style={{
                              borderRadius: 8,
                              borderColor: '#6ee7b7',
                              background: '#ecfdf5',
                              color: '#065f46',
                              fontWeight: 600,
                              padding: '0 10px',
                            }}
                            onClick={async () => {
                              const names = [...new Set(filteredGroupBuckets.map((group) => group.key))];
                              try {
                                await IPC.send('writeToClipboard', names.join('\n'));
                                message.success(`已复制当前筛选的 ${names.length} 个任务组名称`);
                              } catch {
                                message.error('复制失败，请重试');
                              }
                            }}
                          >
                            📄 复制当前筛选组名 ({filteredGroupBuckets.length})
                          </Button>
                        </div>
                      </div>

                      {/* 任务分组表格区（以最长任务组名为基准等宽对齐单元格 + 极简低噪状态） */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                            <span style={{ fontWeight: 700, fontSize: 12, color: '#475569' }}>任务分组：</span>
                            <button
                              type="button"
                              className="flow-group-tab"
                              aria-pressed={rowGroupMode === 'flat'}
                              style={{
                                padding: '4px 12px',
                                borderRadius: 6,
                                border: rowGroupMode === 'flat' ? '1px solid #2563eb' : '1px solid #cbd5e1',
                                background: rowGroupMode === 'flat' ? '#2563eb' : '#ffffff',
                                color: rowGroupMode === 'flat' ? '#ffffff' : '#334155',
                                fontWeight: 600,
                                fontSize: 12,
                                lineHeight: '18px',
                                cursor: 'pointer',
                                boxShadow: rowGroupMode === 'flat' ? '0 1px 2px rgba(37,99,235,0.2)' : 'none',
                              }}
                              onClick={() => {
                                setRowGroupMode('flat');
                                localStorage.setItem('flowPool_rowGroupMode', 'flat');
                                setRowPage(1);
                              }}
                            >
                              {rowGroupMode === 'flat' ? '✓ ' : ''}全部任务 ({rows.length})
                            </button>
                            <span style={{ fontSize: 12, color: '#64748b' }}>共 {filteredGroupBuckets.length} 组</span>
                          </div>
                        </div>

                        {/* 分组筛选为 0 组时的明确防丢提示横幅 */}
                        {!filteredGroupBuckets.length ? (
                          <div
                            style={{
                              width: '100%',
                              padding: '8px 14px',
                              borderRadius: 8,
                              background: searchedGroupBuckets.length > 0 ? '#fffbeb' : '#f8fafc',
                              border: searchedGroupBuckets.length > 0 ? '1.5px dashed #f59e0b' : '1px dashed #cbd5e1',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            {searchedGroupBuckets.length > 0 ? (
                              <>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', color: '#78350f', fontSize: 12 }}>
                                  <span style={{ padding: '2px 8px', borderRadius: 4, background: '#fef3c7', color: '#92400e', fontWeight: 700 }}>
                                    🔍 已在其他状态中搜到 {searchedGroupBuckets.length} 组
                                  </span>
                                  <span>
                                    已在 <b>{searchedGroupBuckets.slice(0, 2).map((g) => g.key).join('、')}{searchedGroupBuckets.length > 2 ? ' 等' : ''}</b> 中命中该文案/关键词，仅被当前左侧状态筛选隐藏。
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRowGroupStatus('all');
                                    setRowFilter('all');
                                    setRowPage(1);
                                  }}
                                  style={{
                                    padding: '4px 10px',
                                    borderRadius: 6,
                                    border: 'none',
                                    background: '#d97706',
                                    color: '#ffffff',
                                    fontWeight: 700,
                                    fontSize: 12,
                                    cursor: 'pointer',
                                  }}
                                >
                                  🔍 保留搜索词并查看命中结果 ({searchedGroupBuckets.length}组)
                                </button>
                              </>
                            ) : (
                              <>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', color: '#334155', fontSize: 12 }}>
                                  <span style={{ padding: '2px 8px', borderRadius: 4, background: '#e2e8f0', color: '#1e293b', fontWeight: 700 }}>
                                    📭 当前筛选为 0 组
                                  </span>
                                  <span>
                                    {rowGroupSearch.trim()
                                      ? `当前任务表（共 ${rowGroupBuckets.length} 组、${rows.length} 条）未搜到包含「${rowGroupSearch.trim()}」的组名、片段或口播文案。`
                                      : '当前漏斗筛选下暂无满足条件的分组。'}
                                    <span style={{ color: '#1d4ed8', fontWeight: 700 }}>
                                      （全部 {rowGroupBuckets.length} 个分组、共 {rows.length} 条任务均完好保留，未丢失！）
                                    </span>
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRowGroupStatus('all');
                                    setRowGroupSearch('');
                                  }}
                                  style={{
                                    padding: '4px 10px',
                                    borderRadius: 6,
                                    border: 'none',
                                    background: '#2563eb',
                                    color: '#ffffff',
                                    fontWeight: 700,
                                    fontSize: 12,
                                    cursor: 'pointer',
                                  }}
                                >
                                  ↩ 清空筛选显示全部 ({rowGroupBuckets.length})
                                </button>
                              </>
                            )}
                          </div>
                        ) : (
                          (rowGroupStatus === 'vk' ? vkGroupSections : [{ key: 'all', label: '', groups: rowGroupBuckets }]).map((section) => {
                            const visibleEntries = section.groups
                              .map((g, idx) => ({ g, idx }))
                              .filter(({ g }) => filteredGroupSet.has(g));
                            if (!visibleEntries.length && !section.label) return null;
                            return (
                              <React.Fragment key={section.key}>
                                {section.label ? (
                                  <div
                                    style={{
                                      width: '100%',
                                      marginTop: 2,
                                      padding: '8px 12px',
                                      borderRadius: 8,
                                      background: 'rgba(238, 242, 255, 0.9)',
                                      border: '1px solid #a5b4fc',
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      gap: 10,
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                      <span style={{ padding: '2px 8px', borderRadius: 4, background: '#4f46e5', color: '#ffffff', fontWeight: 700, fontSize: 12 }}>
                                        📦 VK 推送批次文件夹
                                      </span>
                                      <strong style={{ fontSize: 12, color: '#1e1b4b', wordBreak: 'break-all' }} title={section.key}>
                                        {section.label}（{section.groups.length} 组）
                                      </strong>
                                      <span style={{ fontSize: 11.5, color: '#4338ca' }}>
                                        （VK 重启后无需重新移动文件，直接点右侧「重新推送本批」即可原位恢复）
                                      </span>
                                    </div>
                                    <Space size={6} wrap>
                                      <Button
                                        size="small"
                                        style={{ borderRadius: 8, borderColor: '#a5b4fc', color: '#312e81', fontWeight: 600 }}
                                        title="复制本批次所有任务组的完整名称，每行一个，不附带序号和状态"
                                        onClick={async () => {
                                          const names = [
                                            ...new Set(
                                              vkBatches.find((batch) => batch.path === section.key)?.groups ||
                                                section.groups.map((group) => group.key),
                                            ),
                                          ];
                                          try {
                                            await IPC.send('writeToClipboard', names.join('\n'));
                                            message.success(`已复制 ${names.length} 个任务组名称`);
                                          } catch {
                                            message.error('复制失败，请重试');
                                          }
                                        }}
                                      >
                                        📄 复制本批组名 ({section.groups.length})
                                      </Button>
                                      {vkBatches.some((batch) => batch.path === section.key) ? (
                                        <>
                                          <Button
                                            size="small"
                                            type="primary"
                                            loading={busy}
                                            disabled={running}
                                            style={{ borderRadius: 8, background: '#4f46e5', borderColor: '#4f46e5', fontWeight: 700 }}
                                            title="重新发送本批原文件夹、生成资料和整组文案；不新建批次，不移动文件，不自动开始分析"
                                            onClick={() => pushToVk({ vkBatchPath: section.key, autoAnalyze: false })}
                                          >
                                            🔄 重新推送本批到 VK（不新建批次）
                                          </Button>
                                          <Button
                                            size="small"
                                            loading={busy}
                                            disabled={running}
                                            style={{ borderRadius: 8, background: '#7c3aed', borderColor: '#7c3aed', color: '#fff', fontWeight: 700 }}
                                            title="重新发送本批原文件夹并让 VideoKit 直接开始分析"
                                            onClick={() => pushToVk({ vkBatchPath: section.key, autoAnalyze: true })}
                                          >
                                            ⚡ 重新推送本批并直接分析
                                          </Button>
                                        </>
                                      ) : null}
                                    </Space>
                                  </div>
                                ) : null}

                                {visibleEntries.length > 0 ? (
                                  <div
                                    className="flow-group-grid"
                                    style={{
                                      gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${groupCellLayout.cellMinWidth}px), 1fr))`,
                                    }}
                                  >
                                    {visibleEntries.map(({ g, idx }) => {
                                      const isAct = rowGroupMode === 'group' && currentGroupBucket?.key === g.key;
                                      const meta = groupCellLayout.metaByKey.get(g.key);
                                      const selectedCount = selectedCountByGroup.get(g.key) || 0;
                                      const isAllChecked = selectedCount === g.total && g.total > 0;
                                      const isPartialChecked = selectedCount > 0 && selectedCount < g.total;
                                      const searchHitCount = (() => {
                                        if (!rowGroupSearch.trim()) return 0;
                                        const hit = groupSearchHitMap.get(g.key);
                                        if (!hit || hit.groupNameMatched) return 0;
                                        return hit.matchedRowIds.length;
                                      })();

                                      const tooltipLines = [
                                        `${idx + 1}. ${g.key}`,
                                        [
                                          ...(meta?.tooltipParts || [`共 ${g.total} 条`]),
                                          selectedCount > 0 ? `已勾选 ${selectedCount}/${g.total}` : '',
                                          searchHitCount > 0 ? `文案/片段命中 ${searchHitCount} 条` : '',
                                        ]
                                          .filter(Boolean)
                                          .join(' · '),
                                      ];

                                      const inlineItems: Array<{ text: string; tone?: 'muted' | 'success' | 'danger' | 'accent' }> = [];
                                      if (searchHitCount > 0) {
                                        inlineItems.push({ text: `命中 ${searchHitCount}`, tone: 'accent' });
                                      }
                                      if (meta?.detailItems?.length) {
                                        inlineItems.push(...meta.detailItems);
                                      } else {
                                        inlineItems.push({ text: `共 ${g.total}` });
                                      }
                                      if (selectedCount > 0) {
                                        inlineItems.push({ text: `已勾 ${selectedCount}/${g.total}`, tone: 'accent' });
                                      }

                                      return (
                                        <div
                                          key={g.key}
                                          className={`flow-group-grid-cell${isAct ? ' is-active' : ''}${isAllChecked ? ' is-checked' : ''}`}
                                          title={tooltipLines.join('\n')}
                                          onClick={() => {
                                            setActiveRowGroup(g.key);
                                            setRowGroupMode('group');
                                            localStorage.setItem('flowPool_rowGroupMode', 'group');
                                            setRowPage(1);
                                          }}
                                        >
                                          <Checkbox
                                            checked={isAllChecked}
                                            indeterminate={isPartialChecked}
                                            aria-label={`勾选任务组 ${g.key} 的全部任务`}
                                            title="勾选/取消勾选本组全部任务（不切换当前查看分组）"
                                            onClick={(e) => e.stopPropagation()}
                                            onChange={(e) => {
                                              const ids = g.rows.map((r) => r.id);
                                              const idSet = new Set(ids);
                                              setSelectedRowKeys((prev) =>
                                                e.target.checked
                                                  ? Array.from(new Set([...prev, ...ids]))
                                                  : prev.filter((key) => !idSet.has(String(key))),
                                              );
                                            }}
                                          />
                                          <span
                                            style={{
                                              flexShrink: 0,
                                              minWidth: groupCellLayout.indexColWidth,
                                              fontSize: 12,
                                              lineHeight: '18px',
                                              color: isAct ? '#2563eb' : '#94a3b8',
                                              fontVariantNumeric: 'tabular-nums',
                                            }}
                                          >
                                            {idx + 1}.
                                          </span>
                                          <span
                                            style={{
                                              fontWeight: isAct ? 600 : 500,
                                              color: isAct ? '#1d4ed8' : '#1e293b',
                                              fontSize: 12.5,
                                              lineHeight: '18px',
                                              wordBreak: 'break-all',
                                            }}
                                          >
                                            {g.key}
                                          </span>
                                          <span
                                            style={{
                                              marginLeft: 'auto',
                                              display: 'inline-flex',
                                              flexWrap: 'wrap',
                                              justifyContent: 'flex-end',
                                              alignItems: 'center',
                                              paddingLeft: 8,
                                              fontSize: 11.5,
                                              lineHeight: '18px',
                                              fontVariantNumeric: 'tabular-nums',
                                              color: '#64748b',
                                            }}
                                          >
                                            {inlineItems.map((item, itemIdx) => {
                                              const itemColor =
                                                item.tone === 'danger'
                                                  ? '#dc2626'
                                                  : item.tone === 'success'
                                                    ? '#15803d'
                                                    : item.tone === 'accent'
                                                      ? '#2563eb'
                                                      : '#64748b';
                                              return (
                                                <React.Fragment key={`${item.text}-${itemIdx}`}>
                                                  {itemIdx > 0 ? (
                                                    <span style={{ color: '#cbd5e1', margin: '0 5px' }}>·</span>
                                                  ) : null}
                                                  <span style={{ color: itemColor, whiteSpace: 'nowrap' }}>{item.text}</span>
                                                </React.Fragment>
                                              );
                                            })}
                                          </span>
                                        </div>
                                      );
                                    })}
                                  </div>
                                ) : null}
                              </React.Fragment>
                            );
                          })
                        )}
                      </div>

                      {/* 选中单个分组时的本组快捷操作条 */}
                      {rowGroupMode === 'group' && currentGroupBucket ? (
                        <div
                          style={{
                            marginTop: 10,
                            padding: '8px 12px',
                            borderRadius: 8,
                            background: 'rgba(239, 246, 255, 0.85)',
                            border: '1px solid #bfdbfe',
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 8,
                            alignItems: 'center',
                            justifyContent: 'space-between',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                            <span style={{ padding: '2px 8px', borderRadius: 4, background: '#2563eb', color: '#ffffff', fontWeight: 700 }}>
                              当前组：{currentGroupBucket.key}
                            </span>
                            <span style={{ color: '#334155' }}>
                              共 <b>{currentGroupBucket.total}</b> 条 ＝ 🎬已有片段 <b>{currentGroupBucket.hasClipCount}</b> 条（
                              <span style={{ color: '#047857', fontWeight: 700 }}>✓合格 {currentGroupBucket.reviewPass + currentGroupBucket.reviewUsable}</span> ·{' '}
                              <span style={{ color: '#e11d48', fontWeight: 700 }}>🗑️有片但不合格 {currentGroupBucket.reviewReject}</span> ·{' '}
                              <span style={{ color: '#0369a1', fontWeight: 700 }}>⏳有片待审 {currentGroupBucket.reviewPending}</span>）＋{' '}
                              <span style={{ color: '#92400e', fontWeight: 700 }}>⏳未出片 {currentGroupBucket.noClipCount}</span> 条
                              {currentGroupBucket.vkReturnPending + currentGroupBucket.vkReturnRunning > 0 ? (
                                <span style={{ color: '#4338ca', fontWeight: 700 }}>
                                  {' '}
                                  ｜ 🔗 VK打回需重跑 {currentGroupBucket.vkReturnPending + currentGroupBucket.vkReturnRunning} 条
                                </span>
                              ) : null}
                            </span>
                          </div>
                          <Space size={6} wrap>
                            <Button
                              size="small"
                              disabled={!currentGroupBucket.hasClipCount}
                              onClick={() => {
                                const clipIds = currentGroupBucket.rows
                                  .filter((r) => Boolean(r.outputPath || r.rejectedOutputPath))
                                  .map((r) => r.id);
                                if (clipIds.length) {
                                  IPC.send('flowPoolSetRowReviewStatus', clipIds, 'pass').then(() => {
                                    message.success(`✓ 已将「${currentGroupBucket.key}」全部 ${clipIds.length} 条成片标为审核合格`);
                                    refresh();
                                  });
                                }
                              }}
                              style={{ borderRadius: 6, borderColor: '#34d399', color: '#065f46', fontWeight: 600 }}
                            >
                              ✓ 本组已有片全部标合格
                            </Button>
                            {currentGroupBucket.unqualifiedWithClipCount > 0 ? (
                              <Popconfirm
                                title={`将本组「${currentGroupBucket.key}」未标合格的 ${currentGroupBucket.unqualifiedWithClipCount} 个视频片段移入「不合格」目录？`}
                                okText="确认移入"
                                cancelText="取消"
                                okButtonProps={{ danger: true }}
                                onConfirm={() =>
                                  run(
                                    () =>
                                      IPC.send('flowPoolVisualReviewMove', {
                                        mode: 'reject',
                                        statuses: {},
                                        groupKey: currentGroupBucket.key,
                                      }),
                                    (res) => `🗑️ 已将本组 ${res.movedCount} 个未标合格片段移入「不合格」目录`,
                                  )
                                }
                              >
                                <Button size="small" style={{ borderRadius: 6, borderColor: '#fda4af', color: '#be123c', fontWeight: 600 }}>
                                  🗑️ 本组未标合格移入「不合格」
                                </Button>
                              </Popconfirm>
                            ) : null}
                            <Tooltip title={`仅推送当前组「${currentGroupBucket.key}」的文件夹、生成资料和提取文案到 VideoKit 文案自动剪辑`}>
                              <Button
                                size="small"
                                loading={busy}
                                style={{ borderRadius: 6, borderColor: '#a5b4fc', color: '#3730a3', fontWeight: 600 }}
                                onClick={() => pushToVk({ scope: 'suite', suiteName: currentGroupBucket.key, autoAnalyze: false })}
                              >
                                ✂️ 推送本组到 VK
                              </Button>
                            </Tooltip>
                            <Button
                              size="small"
                              style={{ borderRadius: 6 }}
                              onClick={() => copyRowsAsDeliveryTable(currentGroupBucket.rows, `分组「${currentGroupBucket.key}」`)}
                            >
                              📄 复制本组 4 列数据
                            </Button>
                            <Popconfirm
                              okText="确认删除"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              title={`确定删除「${currentGroupBucket.key}」整组共 ${currentGroupBucket.total} 条任务？`}
                              onConfirm={() => {
                                const groupIds = currentGroupBucket.rows.map((r) => r.id);
                                run(async () => {
                                  await IPC.send('flowPoolDeleteRows', groupIds);
                                  const removeSet = new Set(groupIds);
                                  setSelectedRowKeys((prev) => prev.filter((k) => !removeSet.has(String(k))));
                                });
                              }}
                            >
                              <Button size="small" danger style={{ borderRadius: 6 }}>
                                🗑️ 删除本组
                              </Button>
                            </Popconfirm>
                          </Space>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* 第 4 层：一条龙单选流水线筛选条 + 橙色悬浮已勾选操作条 & 隐藏勾选位置一键定位 + 完整文件名表格 */}
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 12,
                      background: '#ffffff',
                      border: '1px solid #e2e8f0',
                      boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                      marginBottom: 8,
                    }}
                  >
                    {/* 一条龙流水线筛选栏（单选，彻底杜绝双行条件打架） */}
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 8,
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        <span style={{ fontWeight: 700, fontSize: 12, color: '#334155', marginRight: 2 }}>一条龙流水线筛选（单选）：</span>
                        {(() => {
                          const selectedSet = new Set(selectedRowKeys.map(String));
                          const countSelectedInStage = (val: string) =>
                            selectedSet.size > 0
                              ? scopedRows.filter(
                                  (r) =>
                                    selectedSet.has(String(r.id)) &&
                                    (val === 'all' ? true : matchRowFilter(r, val)),
                                ).length
                              : 0;

                          const allAct = rowFilter === 'all' && !showSelectedOnly;
                          const vkTotalInScope =
                            scopedStats.vkReturnPending + scopedStats.vkReturnRunning + scopedStats.vkReturnSynced;

                          const preVideoItems = [
                            ...(vkTotalInScope > 0
                              ? [
                                  {
                                    key: 'vk_return_all',
                                    label:
                                      scopedStats.vkReturnRunning > 0
                                        ? `⚡ VK打回重跑中 ${scopedStats.vkReturnRunning} (待跑 ${scopedStats.vkReturnPending})`
                                        : scopedStats.vkReturnPending > 0
                                          ? `🔗 VK打回待重跑 ${scopedStats.vkReturnPending}`
                                          : `✅ VK打回已回传 ${scopedStats.vkReturnSynced}`,
                                    activeBg: '#4f46e5',
                                    activeBorder: '#4338ca',
                                    highlightVk: true,
                                  },
                                ]
                              : []),
                            {
                              key: 'pending',
                              label: `⏳ 未出片·待生成 ${scopedStats.purePending}`,
                              activeBg: '#d97706',
                              activeBorder: '#b45309',
                            },
                            {
                              key: 'regen',
                              label: `🔁 已标待重新生成 ${scopedStats.forceRegen}${scopedStats.vkReturnPending > 0 ? ` (含🔗VK ${scopedStats.vkReturnPending})` : ''}`,
                              activeBg: '#9333ea',
                              activeBorder: '#7e22ce',
                            },
                            {
                              key: 'running',
                              label: `🔄 进行中 ${scopedStats.running}${scopedStats.vkReturnRunning > 0 ? ` (含⚡VK ${scopedStats.vkReturnRunning})` : ''}`,
                              activeBg: '#2563eb',
                              activeBorder: '#1d4ed8',
                            },
                            {
                              key: 'failed',
                              label: `❌ 失败 ${scopedStats.failed}`,
                              activeBg: '#dc2626',
                              activeBorder: '#b91c1c',
                            },
                            {
                              key: 'missing',
                              label: `🖼️ 缺原图素材 ${scopedStats.missing}`,
                              activeBg: '#be123c',
                              activeBorder: '#9f1239',
                            },
                          ];

                          const postVideoItems = [
                            {
                              key: 'done',
                              label: `🎬 全部已有片段 ${scopedStats.hasClipCount}`,
                              activeBg: '#1e293b',
                              activeBorder: '#0f172a',
                            },
                            {
                              key: 'review_pending',
                              label: `⏳ 有片段·待审核 ${scopedStats.reviewPending}`,
                              activeBg: '#0284c7',
                              activeBorder: '#0369a1',
                            },
                            {
                              key: 'review_pass',
                              label: `✓ 有片段·审核合格 ${scopedStats.reviewPass + scopedStats.reviewUsable}`,
                              activeBg: '#059669',
                              activeBorder: '#047857',
                            },
                            {
                              key: 'review_reject',
                              label: `🗑️ 有片段·但不合格 ${scopedStats.reviewReject}${scopedStats.movedToRejectedCount > 0 ? ` (📁已在不合格目录 ${scopedStats.movedToRejectedCount})` : ''}`,
                              activeBg: '#e11d48',
                              activeBorder: '#be123c',
                              highlightReject: scopedStats.reviewReject > 0,
                            },
                          ];

                          return (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setShowSelectedOnly(false);
                                  setRowFilter('all');
                                  setRowPage(1);
                                }}
                                style={{
                                  padding: '6px 14px',
                                  borderRadius: 8,
                                  fontSize: 12,
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  border: `1px solid ${allAct ? '#0f172a' : '#cbd5e1'}`,
                                  background: allAct ? '#1e293b' : '#ffffff',
                                  color: allAct ? '#ffffff' : '#334155',
                                  boxShadow: allAct ? '0 1px 2px rgba(15, 23, 42, 0.2)' : 'none',
                                }}
                              >
                                {rowGroupMode === 'group' ? '本组全部' : '全部任务'} ({scopedStats.total})
                              </button>

                              {/* 第一段：缺片 / 重跑 / VK打回 */}
                              <div
                                style={{
                                  display: 'inline-flex',
                                  flexWrap: 'wrap',
                                  alignItems: 'center',
                                  gap: 4,
                                  padding: 4,
                                  borderRadius: 12,
                                  background: '#f1f5f9',
                                  border: '1px solid #e2e8f0',
                                }}
                              >
                                <span style={{ padding: '0 8px', color: '#475569', fontWeight: 700, fontSize: 12 }}>
                                  ① 缺片 / 重跑 / VK打回：
                                </span>
                                {preVideoItems.map((item) => {
                                  const act = rowFilter === item.key && !showSelectedOnly;
                                  const selInStage = countSelectedInStage(item.key);
                                  return (
                                    <button
                                      key={item.key}
                                      type="button"
                                      onClick={() => {
                                        setShowSelectedOnly(false);
                                        setRowFilter(act ? 'all' : item.key);
                                        setRowPage(1);
                                      }}
                                      style={{
                                        padding: '4px 10px',
                                        borderRadius: 8,
                                        fontSize: 12,
                                        fontWeight: act || (item as any).highlightVk ? 700 : 600,
                                        cursor: 'pointer',
                                        border: `1px solid ${
                                          act
                                            ? item.activeBorder
                                            : (item as any).highlightVk
                                              ? '#818cf8'
                                              : '#e2e8f0'
                                        }`,
                                        background: act
                                          ? item.activeBg
                                          : (item as any).highlightVk
                                            ? '#e0e7ff'
                                            : '#ffffff',
                                        color: act
                                          ? '#ffffff'
                                          : (item as any).highlightVk
                                            ? '#3730a3'
                                            : '#334155',
                                        boxShadow: act ? '0 0 0 2px #a5b4fc' : 'none',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 4,
                                      }}
                                    >
                                      <span>{item.label}</span>
                                      {selInStage > 0 ? (
                                        <span
                                          style={{
                                            padding: '0 6px',
                                            borderRadius: 999,
                                            background: '#f97316',
                                            color: '#ffffff',
                                            fontSize: 11,
                                            fontWeight: 700,
                                          }}
                                        >
                                          🎯{selInStage}
                                        </span>
                                      ) : null}
                                    </button>
                                  );
                                })}
                              </div>

                              {/* 第二段：已有视频片段的审核细分 */}
                              <div
                                style={{
                                  display: 'inline-flex',
                                  flexWrap: 'wrap',
                                  alignItems: 'center',
                                  gap: 4,
                                  padding: 4,
                                  borderRadius: 12,
                                  background: '#f0fdfa',
                                  border: '1px solid #5eead4',
                                }}
                              >
                                <span style={{ padding: '0 8px', color: '#134e4a', fontWeight: 700, fontSize: 12 }}>
                                  ② 已有视频片段 (共 {scopedStats.hasClipCount})：
                                </span>
                                {postVideoItems.map((item) => {
                                  const act = rowFilter === item.key && !showSelectedOnly;
                                  const selInStage = countSelectedInStage(item.key);
                                  return (
                                    <button
                                      key={item.key}
                                      type="button"
                                      onClick={() => {
                                        setShowSelectedOnly(false);
                                        setRowFilter(act ? 'all' : item.key);
                                        setRowPage(1);
                                      }}
                                      style={{
                                        padding: '4px 10px',
                                        borderRadius: 8,
                                        fontSize: 12,
                                        fontWeight: act || item.highlightReject ? 700 : 600,
                                        cursor: 'pointer',
                                        border: `1px solid ${
                                          act
                                            ? item.activeBorder
                                            : item.highlightReject
                                              ? '#fda4af'
                                              : '#99f6e4'
                                        }`,
                                        background: act
                                          ? item.activeBg
                                          : item.highlightReject
                                            ? '#fff1f2'
                                            : '#ffffff',
                                        color: act
                                          ? '#ffffff'
                                          : item.highlightReject
                                            ? '#be123c'
                                            : '#334155',
                                        boxShadow: act ? '0 0 0 2px #fda4af' : 'none',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 4,
                                      }}
                                    >
                                      <span>{item.label}</span>
                                      {selInStage > 0 ? (
                                        <span
                                          style={{
                                            padding: '0 6px',
                                            borderRadius: 999,
                                            background: '#f97316',
                                            color: '#ffffff',
                                            fontSize: 11,
                                            fontWeight: 700,
                                          }}
                                        >
                                          🎯{selInStage}
                                        </span>
                                      ) : null}
                                    </button>
                                  );
                                })}
                              </div>
                            </>
                          );
                        })()}
                      </div>

                      {/* 右侧快捷勾选辅助按钮 */}
                      <Space wrap size={6}>
                        <Button
                          size="small"
                          disabled={!filteredRows.length}
                          style={{ borderRadius: 8, background: '#f8fafc', borderColor: '#cbd5e1', fontWeight: 600, padding: '0 10px' }}
                          onClick={() => {
                            const curIds = filteredRows.map((r) => r.id);
                            const selSet = new Set(selectedRowKeys.map(String));
                            const allSelected = curIds.every((id) => selSet.has(String(id)));
                            if (allSelected) {
                              const removeSet = new Set(curIds.map(String));
                              setSelectedRowKeys((prev) => prev.filter((k) => !removeSet.has(String(k))));
                            } else {
                              setSelectedRowKeys(Array.from(new Set([...selectedRowKeys, ...curIds])));
                            }
                          }}
                        >
                          ☑️ 勾选当前筛选全部 ({filteredRows.length})
                        </Button>
                      </Space>
                    </div>

                    {/* 橙色悬浮「已勾选任务」操作条 + 不在当前筛选内的已勾选任务位置一键跳转定位 */}
                    {selectedRowKeys.length > 0 ? (
                      <div
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          background: '#fff7ed',
                          border: '2px solid #fb923c',
                          boxShadow: '0 1px 3px rgba(234, 88, 12, 0.12)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                padding: '4px 10px',
                                borderRadius: 999,
                                background: '#ea580c',
                                color: '#ffffff',
                                fontWeight: 700,
                                fontSize: 12,
                              }}
                            >
                              🎯 已勾选 {selectedRowKeys.length} 条任务
                            </span>
                            {showSelectedOnly ? (
                              <span style={{ fontSize: 12, fontWeight: 600, color: '#047857' }}>
                                （当前已开启【跨筛选仅看已勾选】，正在展示全部 {selectedRowKeys.length} 条已勾任务）
                              </span>
                            ) : selectionVisibilityInfo.hiddenCount === 0 ? (
                              <span style={{ fontSize: 12, fontWeight: 600, color: '#047857' }}>
                                （✓ 这 {selectedRowKeys.length} 条已勾任务全部在当前列表中可见）
                              </span>
                            ) : (
                              <span style={{ fontSize: 12, fontWeight: 700, color: '#dc2626' }}>
                                ⚠️ 注意：当前列表仅显示其中 {selectionVisibilityInfo.visibleCount} 条，另有 {selectionVisibilityInfo.hiddenCount} 条已勾选任务不在当前筛选范围！
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setShowSelectedOnly((prev) => !prev);
                                setRowPage(1);
                              }}
                              style={{
                                padding: '4px 10px',
                                borderRadius: 8,
                                fontSize: 12,
                                fontWeight: 700,
                                cursor: 'pointer',
                                border: showSelectedOnly
                                  ? '1px solid #ea580c'
                                  : selectionVisibilityInfo.hiddenCount > 0
                                    ? '1px solid #f97316'
                                    : '1px solid #fb923c',
                                background: showSelectedOnly
                                  ? '#ea580c'
                                  : selectionVisibilityInfo.hiddenCount > 0
                                    ? '#f97316'
                                    : '#ffffff',
                                color: showSelectedOnly || selectionVisibilityInfo.hiddenCount > 0 ? '#ffffff' : '#9a3412',
                              }}
                            >
                              {showSelectedOnly
                                ? '↩ 退出「仅看已勾选」，恢复原筛选列表'
                                : selectionVisibilityInfo.hiddenCount > 0
                                  ? `👁 跨筛选直接查看全部已勾选 (${selectedRowKeys.length})`
                                  : `👁 仅看已勾选 (${selectedRowKeys.length})`}
                            </button>
                          </div>

                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontSize: 12, color: '#9a3412' }}>对已勾选任务执行：</span>
                            <Popconfirm
                              title={`确定立即重新生成已勾选的 ${selectedRowKeys.length} 条任务？（包含覆盖已完成视频 ${selectedStats.done} 条）`}
                              onConfirm={() =>
                                run(
                                  () => IPC.send('flowPoolStartSelected', selectedRowKeys as string[], 'regenerate'),
                                  (r) => `🚀 已直接开始重新生成选中的 ${r.count} 条任务`,
                                )
                              }
                            >
                              <Button
                                size="small"
                                type="primary"
                                loading={busy}
                                style={{ borderRadius: 8, background: '#ea580c', borderColor: '#ea580c', fontWeight: 700 }}
                              >
                                🚀 立即强制重跑
                              </Button>
                            </Popconfirm>
                            <Button
                              size="small"
                              style={{ borderRadius: 8, borderColor: '#cbd5e1', background: '#ffffff', color: '#1e293b', fontWeight: 600 }}
                              onClick={() =>
                                run(
                                  () => IPC.send('flowPoolResetRows', selectedRowKeys as string[], false),
                                  (r) => `🔁 已将 ${r.reset} 条已勾选任务标记为「待重新生成」（稍后一起跑）`,
                                )
                              }
                            >
                              🔁 标为待重跑（稍后一起跑）
                            </Button>
                            <Button
                              size="small"
                              onClick={() => {
                                IPC.send('flowPoolSetRowReviewStatus', selectedRowKeys as string[], 'pass').then(() => {
                                  message.success(`✓ 已将选中的 ${selectedRowKeys.length} 条任务标记为审核合格`);
                                  refresh();
                                });
                              }}
                              style={{ borderRadius: 8, borderColor: '#34d399', background: '#ffffff', color: '#065f46', fontWeight: 700 }}
                            >
                              ✓ 标为合格
                            </Button>
                            <Button
                              size="small"
                              onClick={() => {
                                IPC.send('flowPoolSetRowReviewStatus', selectedRowKeys as string[], 'reject').then(() => {
                                  message.success(`🗑️ 已将选中的 ${selectedRowKeys.length} 条任务标为审核不合格`);
                                  refresh();
                                });
                              }}
                              style={{ borderRadius: 8, borderColor: '#fda4af', background: '#ffffff', color: '#be123c', fontWeight: 700 }}
                            >
                              🗑️ 移入「不合格」目录
                            </Button>
                            <Popover
                              trigger="click"
                              placement="bottom"
                              title={`批量切换已勾选 ${selectedRowKeys.length} 行的生成模式`}
                              content={
                                <Space direction="vertical" size={6} style={{ minWidth: 185 }}>
                                  <Button
                                    size="small"
                                    block
                                    onClick={() => handleSetRowsMode(selectedRowKeys as string[], 'VIDEO_FRAMES')}
                                  >
                                    🎞 设为帧模式（首尾帧）
                                  </Button>
                                  <Button
                                    size="small"
                                    block
                                    onClick={() => handleSetRowsMode(selectedRowKeys as string[], 'VIDEO_REFERENCES')}
                                  >
                                    🧩 设为素材模式（参考图）
                                  </Button>
                                  <Button
                                    size="small"
                                    block
                                    onClick={() => handleSetRowsMode(selectedRowKeys as string[], null)}
                                  >
                                    ↩ 恢复跟随全局设置
                                  </Button>
                                </Space>
                              }
                            >
                              <Button
                                size="small"
                                style={{ borderRadius: 8, borderColor: '#c4b5fd', background: '#ffffff', color: '#6d28d9', fontWeight: 600 }}
                              >
                                🎞 切换帧/素材模式
                              </Button>
                            </Popover>
                            <Button
                              size="small"
                              style={{ borderRadius: 8 }}
                              onClick={() =>
                                run(
                                  () => IPC.send('flowPoolFlipRows', selectedRowKeys as string[], true, true),
                                  (r) => `已将 ${r.count} 行水平翻转并加入待生成`,
                                )
                              }
                            >
                              ↔ 翻转素材并标重跑
                            </Button>
                            <Button
                              size="small"
                              loading={busy}
                              onClick={() => pushToVk({ scope: 'selected', rowIds: selectedRowKeys.map(String), autoAnalyze: false })}
                              style={{ borderRadius: 8, borderColor: '#a5b4fc', background: '#ffffff', color: '#3730a3', fontWeight: 600 }}
                            >
                              ✂️ 推所属组到 VK
                            </Button>
                            <Button
                              size="small"
                              style={{ borderRadius: 8 }}
                              onClick={() => {
                                const selSet = new Set(selectedRowKeys.map(String));
                                copyRowsAsDeliveryTable(
                                  rows.filter((r) => selSet.has(String(r.id))),
                                  '已勾选',
                                );
                              }}
                            >
                              📄 复制 4 列数据
                            </Button>
                            <Popconfirm
                              title={`确定删除已勾选的 ${selectedRowKeys.length} 条任务？`}
                              okText="确认删除"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              onConfirm={() =>
                                run(async () => {
                                  await IPC.send('flowPoolDeleteRows', selectedRowKeys as string[]);
                                  setSelectedRowKeys([]);
                                })
                              }
                            >
                              <Button size="small" danger style={{ borderRadius: 8 }}>
                                🗑️ 删除所选
                              </Button>
                            </Popconfirm>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedRowKeys([]);
                                setShowSelectedOnly(false);
                              }}
                              style={{
                                padding: '4px 8px',
                                border: 'none',
                                background: 'transparent',
                                color: '#475569',
                                fontWeight: 600,
                                fontSize: 12,
                                cursor: 'pointer',
                              }}
                            >
                              ✕ 取消勾选
                            </button>
                          </div>
                        </div>

                        {/* 当有已勾选任务被当前分组或状态筛选隐藏时，明确告知位置并提供一键跳转按钮 */}
                        {selectionVisibilityInfo.hiddenCount > 0 && !showSelectedOnly ? (
                          <div
                            style={{
                              paddingTop: 8,
                              borderTop: '1px solid #fed7aa',
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              gap: 8,
                            }}
                          >
                            <span style={{ fontSize: 12, color: '#7c2d12', fontWeight: 700 }}>
                              🔍 未显示的已勾选任务在这里：
                            </span>
                            {selectionVisibilityInfo.hiddenBuckets.map((b) => (
                              <button
                                key={b.key}
                                type="button"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  padding: '4px 12px',
                                  borderRadius: 8,
                                  border: '1px solid #fdba74',
                                  background: '#ffedd5',
                                  color: '#431407',
                                  fontWeight: 600,
                                  fontSize: 12,
                                  cursor: 'pointer',
                                  textAlign: 'left',
                                  wordBreak: 'break-all',
                                }}
                                onClick={() => {
                                  setActiveRowGroup(b.groupKey);
                                  setRowGroupMode('group');
                                  localStorage.setItem('flowPool_rowGroupMode', 'group');
                                  setRowFilter(b.filterKey);
                                  setShowSelectedOnly(false);
                                  setRowPage(1);
                                }}
                              >
                                <span>
                                  📍 在分组【<b>{b.groupKey}</b>】· 状态【<b>{b.filterLabel}</b>】中有 <b>{b.count}</b> 条
                                </span>
                                <span
                                  style={{
                                    padding: '2px 6px',
                                    borderRadius: 4,
                                    background: '#ea580c',
                                    color: '#ffffff',
                                    fontWeight: 700,
                                    fontSize: 11,
                                    whiteSpace: 'nowrap',
                                  }}
                                >
                                  点击直接跳过去看 ➔
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {rows.length ? (
                    <>
                      {filteredRows.length > 0 ? (
                        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
                          <Pagination
                            size="small"
                            current={effectiveRowPage}
                            pageSize={rowPageSize}
                            total={filteredRows.length}
                            showSizeChanger
                            pageSizeOptions={[5, 10, 15, 20, 30, 50, 100, 200]}
                            showTotal={(t, range) => `${selectedRowKeys.length ? `已选 ${selectedRowKeys.length} 条 · ` : ''}第 ${range[0]}-${range[1]} 条 / 共 ${t} 条`}
                            onChange={(page, size) => {
                              setRowPage(page);
                              if (size && size !== rowPageSize) {
                                setRowPageSize(size);
                                localStorage.setItem('flowPool_rowPageSize_v2', String(size));
                              }
                            }}
                          />
                        </div>
                      ) : null}
                      <Table
                        size="small"
                        rowKey="id"
                        dataSource={pagedFilteredRows}
                        columns={rowColumns as any}
                        locale={{
                          emptyText: (
                            <div style={{ padding: '20px 12px', textAlign: 'center' }}>
                              <div style={{ fontSize: 14, fontWeight: 700, color: '#334155', marginBottom: 6 }}>
                                📭 当前筛选条件下暂无匹配任务（共 0 条）
                              </div>
                              <div style={{ fontSize: 12.5, color: '#64748b', marginBottom: 10 }}>
                                {rowGroupMode === 'group' && currentGroupBucket
                                  ? `当前查看分组「${currentGroupBucket.key}」（本组共 ${currentGroupBucket.total} 条任务），但在当前状态筛选下为 0 条；全部 ${rows.length} 条任务均完好未丢失！`
                                  : `当前任务表共有 ${rows.length} 条任务，均完好保存在其他状态分类中，没有丢失！`}
                              </div>
                              <Space wrap>
                                {rowFilter !== 'all' ? (
                                  <Button
                                    type="primary"
                                    onClick={() => {
                                      setRowFilter('all');
                                      setShowSelectedOnly(false);
                                      setRowPage(1);
                                    }}
                                  >
                                    ↩ 显示{rowGroupMode === 'group' && currentGroupBucket ? `本组全部任务 (${currentGroupBucket.total})` : `全部任务 (${rows.length})`}
                                  </Button>
                                ) : null}
                                {rowGroupMode === 'group' ? (
                                  <Button
                                    onClick={() => {
                                      setRowGroupMode('flat');
                                      localStorage.setItem('flowPool_rowGroupMode', 'flat');
                                      setRowFilter('all');
                                      setShowSelectedOnly(false);
                                      setRowPage(1);
                                    }}
                                  >
                                    📂 切回「全部任务 ({rows.length})」
                                  </Button>
                                ) : null}
                              </Space>
                            </div>
                          ),
                        }}
                        pagination={false}
                        rowSelection={taskTableRowSelection}
                        scroll={{ x: 2220 }}
                      />
                      {filteredRows.length > 0 ? (
                        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
                          <Pagination
                            size="small"
                            current={effectiveRowPage}
                            pageSize={rowPageSize}
                            total={filteredRows.length}
                            showSizeChanger
                            pageSizeOptions={[5, 10, 15, 20, 30, 50, 100, 200]}
                            showTotal={(t, range) => `${selectedRowKeys.length ? `已选 ${selectedRowKeys.length} 条 · ` : ''}第 ${range[0]}-${range[1]} 条 / 共 ${t} 条`}
                            onChange={(page, size) => {
                              setRowPage(page);
                              if (size && size !== rowPageSize) {
                                setRowPageSize(size);
                                localStorage.setItem('flowPool_rowPageSize_v2', String(size));
                              }
                            }}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : <Empty description="还没有任务：在 AI 创作工具包复制「图＋词交付表格」，回到这里点「📋 粘贴表格」按钮" />}
                </>
              ) : null,
            },
            {
              key: 'accounts',
              label: `${curToolPoolSpec.icon} ${curToolPoolSpec.label}账号池（已选 ${selectedIds.length} / 参与组共 ${groupFilteredAccounts.length}）`,
              children: mainTabKey === 'accounts' ? (
                <>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 8, padding: '8px 10px', background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', justifyContent: 'space-between', paddingBottom: 6, borderBottom: '1px dashed #cbd5e1' }}>
                      <Space size={6} wrap>
                        <Tooltip title="每个批量工具（Flow 生视频 / Flow 生图 / GPT 生图 / Dola / RH）各自独立保存账号组与勾选，切换或并行运行时互不串号！点击可快速切换工具配置对应账号组。">
                          <Text strong>按工具独立账号组：</Text>
                        </Tooltip>
                        {TOOL_POOL_SPECS.map((spec) => {
                          const isCur = spec.kind === workbenchKind;
                          const poolCfg = settings?.accountPoolsByKind?.[spec.kind];
                          const cnt = isCur ? selectedIds.length : (poolCfg?.accountIds?.length ?? 0);
                          const grpCnt = isCur ? enabledGroups.length : (poolCfg?.enabledGroups?.length ?? 0);
                          return (
                            <Tooltip
                              key={spec.kind}
                              title={
                                isCur
                                  ? `当前正在配置【${spec.label}】的专属账号组（已选 ${cnt} 个账号）`
                                  : `点击切换到【${spec.label}】配置其专属账号组（当前已选 ${cnt} 个账号${grpCnt ? `，${grpCnt} 个分组` : ''}）`
                              }
                            >
                              <Tag
                                color={isCur ? '#722ed1' : 'default'}
                                onClick={() => { if (!isCur) void handleSwitchWorkbenchKind(spec.kind); }}
                                style={{
                                  margin: 0,
                                  padding: '2px 8px',
                                  cursor: isCur ? 'default' : 'pointer',
                                  userSelect: 'none',
                                  fontWeight: isCur ? 600 : 400,
                                  border: isCur ? '1px solid #722ed1' : '1px solid #cbd5e1',
                                }}
                              >
                                {spec.icon} {spec.label} ({cnt})
                              </Tag>
                            </Tooltip>
                          );
                        })}
                      </Space>
                      <Select
                        size="small"
                        value={undefined}
                        placeholder="📋 从其他工具复制账号组…"
                        style={{ width: 200 }}
                        onChange={(srcKind: FlowWorkbenchKind) => copyAccountPoolFromKind(srcKind)}
                        options={TOOL_POOL_SPECS.filter((t) => t.kind !== workbenchKind).map((t) => {
                          const cnt = settings?.accountPoolsByKind?.[t.kind]?.accountIds?.length ?? 0;
                          return { value: t.kind, label: `复制 ${t.icon} ${t.label} (${cnt}号)` };
                        })}
                      />
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', paddingBottom: 6, borderBottom: '1px dashed #cbd5e1' }}>
                      <Tooltip title="可添加多批账号预设（第一批、第二批、第三批…），每批单独记住参与分组与勾选。默认各批次独立不去重；如需后面批次自动剔除与前序批次重叠的账号，可勾选右侧「批次间自动去重」。">
                        <Text strong>账号批次预设：</Text>
                      </Tooltip>
                      {batchBuckets.buckets.map((bk) => {
                        const isAct = bk.batch.id === activeBatchId;
                        const cnt = bk.dedupedAccounts.length;
                        const dup = bk.duplicateCount;
                        const gLen = (bk.batch.groups || []).length;
                        const tipLines = [
                          `【${bk.batch.name}】`,
                          gLen ? `包含分组（${gLen}个）：${bk.batch.groups.join('、')}` : '尚未选择分组（点此切换后在下方选择分组）',
                          `当前批次可用账号：${cnt} 个`,
                          dup > 0 ? `已自动去重：${dup} 个（与第一批/前序批次重叠的账号以第一批为准自动剔除）` : '',
                        ].filter(Boolean).join('\n');
                        return (
                          <Tooltip key={bk.batch.id} title={<div style={{ whiteSpace: 'pre-wrap' }}>{tipLines}</div>}>
                            <Tag
                              color={isAct ? '#1677ff' : 'default'}
                              closable={accountBatches.length > 1}
                              onClose={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                removeAccountBatch(bk.batch.id);
                              }}
                              onClick={() => switchAccountBatch(bk.batch.id)}
                              style={{
                                margin: 0,
                                padding: '2px 10px',
                                cursor: 'pointer',
                                userSelect: 'none',
                                fontWeight: isAct ? 600 : 400,
                                fontSize: 13,
                                border: isAct ? '1px solid #1677ff' : '1px solid #cbd5e1',
                              }}
                            >
                              📦 {bk.batch.name}{' '}
                              {gLen === 0 && bk.idx > 0
                                ? '(待选分组)'
                                : `(${cnt}${dup > 0 ? ` · 已去重${dup}` : ''})`}
                            </Tag>
                          </Tooltip>
                        );
                      })}
                      <Button size="small" type="dashed" onClick={addAccountBatch}>
                        + 新增第{ZH_NUMS[accountBatches.length + 1] || accountBatches.length + 1}批账号
                      </Button>
                      <Tooltip title="关闭（默认）：各批次完全独立，不剔除与前面批次重叠的账号；开启：后面批次自动剔除与前序批次重叠的账号（以第一批为准）">
                        <Checkbox
                          checked={dedupeAccountBatches}
                          onChange={(e) => toggleDedupeAccountBatches(e.target.checked)}
                          style={{ marginLeft: 6, fontSize: 12 }}
                        >
                          批次间自动去重
                        </Checkbox>
                      </Tooltip>
                      {activeBucket && activeBucket.duplicateCount > 0 ? (
                        <Text type="secondary" style={{ fontSize: 12, marginLeft: 4 }}>
                          （已自动剔除与前序批次重复的 {activeBucket.duplicateCount} 个账号，以第一批为准）
                        </Text>
                      ) : null}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                      <Text strong>{activeBatch?.name || '当前批次'}参与分组（自动记住）：</Text>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        placeholder={
                          activeBatchIndex === 0
                            ? '默认包含全部分组（点此只选第一批要参与轮换的分组）'
                            : dedupeAccountBatches
                              ? `点此选择「${activeBatch?.name}」包含的分组（与前序批次重叠的账号会自动去重）`
                              : `点此选择「${activeBatch?.name}」包含的分组（独立计算，不与前序批次去重）`
                        }
                        style={{ minWidth: 300, flex: 1 }}
                        value={enabledGroups}
                        onChange={(vals) => updateGroupFilter(vals, excludedGroups)}
                        options={groupSelectOptions}
                      />
                      <Text strong style={{ marginLeft: 8 }}>排除不参与的组：</Text>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        placeholder="选择不参与轮换的分组（直接隐藏）"
                        style={{ minWidth: 240, flex: 1 }}
                        value={excludedGroups}
                        onChange={(vals) => updateGroupFilter(enabledGroups, vals)}
                        options={excludedGroupSelectOptions}
                      />
                    </div>
                    {poolSubTags.entries.length > 0 ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', paddingTop: 4, borderTop: '1px dashed #cbd5e1' }}>
                        <Text strong style={{ fontSize: 12 }}>当前池内标签筛选：</Text>
                        <Tag
                          color={subTagsInclude.length === 0 ? 'blue' : undefined}
                          style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                          onClick={() => { setSubTagsInclude([]); setAccountPage(1); }}
                        >
                          全部 ({groupFilteredAccounts.length})
                        </Tag>
                        {poolSubTags.entries.map(([t, cnt]) => {
                          const active = subTagsInclude.includes(t);
                          return (
                            <Tag
                              key={t}
                              color={active ? 'blue' : 'green'}
                              style={{ margin: 0, cursor: 'pointer', userSelect: 'none', fontWeight: active ? 600 : 400 }}
                              onClick={() => toggleSubTagInclude(t)}
                            >
                              {t} ({cnt})
                            </Tag>
                          );
                        })}
                        {poolSubTags.noSubTag > 0 ? (
                          <Tag
                            color={subTagsInclude.includes(NO_SUBTAG_KEY) ? 'blue' : undefined}
                            style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                            onClick={() => toggleSubTagInclude(NO_SUBTAG_KEY)}
                          >
                            无其他子标签 ({poolSubTags.noSubTag})
                          </Tag>
                        ) : null}
                        <Select
                          size="small"
                          mode="multiple"
                          allowClear
                          maxTagCount="responsive"
                          placeholder="排除池内某标签"
                          style={{ minWidth: 180, marginLeft: 'auto' }}
                          value={subTagsExclude}
                          onChange={(vals) => { setSubTagsExclude(vals); setAccountPage(1); }}
                          options={[
                            ...poolSubTags.entries.map(([t, cnt]) => ({ value: t, label: `排除: ${t} (${cnt})` })),
                            ...(poolSubTags.noSubTag > 0 ? [{ value: NO_SUBTAG_KEY, label: `排除: 无其他子标签 (${poolSubTags.noSubTag})` }] : []),
                          ]}
                        />
                      </div>
                    ) : null}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 4, borderTop: '1px dashed #cbd5e1' }}>
                      <Text strong style={{ fontSize: 12 }}>多维筛选：</Text>
                      <Tooltip title="选择「6h/12h/24h 内外」判断所依据的时间基准">
                        <Segmented
                          size="small"
                          value={timeBasis}
                          onChange={(v) => {
                            const next = v as 'pool' | 'any';
                            setTimeBasis(next);
                            localStorage.setItem('flowPool_timeBasis', next);
                            setAccountPage(1);
                          }}
                          options={[
                            { label: '按轮换池时间', value: 'pool' },
                            { label: '含手动打开时间', value: 'any' },
                          ]}
                        />
                      </Tooltip>
                      <Select
                        size="small"
                        style={{ width: 205 }}
                        value={timeFilter}
                        onChange={(v) => { setTimeFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `🕒 全部使用时间 (${groupFilteredAccounts.length})` },
                          { value: 'out_6h', label: `🟢 6h 外未用 (${filterCounts.out_6h})` },
                          { value: 'out_12h', label: `🟢 12h 外未用 (${filterCounts.out_12h})` },
                          { value: 'out_24h', label: `🟢 24h 外未用 (${filterCounts.out_24h})` },
                          { value: 'out_48h', label: `🟢 48h 外未用 (${filterCounts.out_48h})` },
                          { value: 'never', label: `🆕 从未用过 (${filterCounts.never})` },
                          { value: 'in_6h', label: `⚡ 6h 内用过 (${filterCounts.in_6h})` },
                          { value: 'in_12h', label: `⚡ 12h 内用过 (${filterCounts.in_12h})` },
                          { value: 'in_24h', label: `⚡ 24h 内用过 (${filterCounts.in_24h})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 210 }}
                        value={pointsFilter}
                        onChange={(v) => { setPointsFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `💎 全部剩余积分 (${groupFilteredAccounts.length})` },
                          { value: 'reset_ready', label: `🔄 已过更新时间·已刷新 (${filterCounts.reset_ready})` },
                          { value: 'gt_50', label: `🌟 > 50 分高额号 (${filterCounts.gt_50})` },
                          { value: 'ge_50', label: `💎 ≥ 50 分 (${filterCounts.ge_50})` },
                          { value: 'ge_20', label: `💎 ≥ 20 分充足 (${filterCounts.ge_20})` },
                          { value: 'gt_0', label: `✅ > 0 分可用 (${filterCounts.gt_0})` },
                          { value: 'unknown', label: `❓ 未知积分 (${filterCounts.unknown})` },
                          { value: 'exhausted', label: `🪫 积分不足/耗尽 (${filterCounts.exhausted})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 225 }}
                        value={outputFilter}
                        onChange={(v) => { setOutputFilter(v); setAccountPage(1); }}
                        options={
                          isImageMode
                            ? [
                                { value: 'all', label: `🖼 全部生图状态 (${groupFilteredAccounts.length})` },
                                { value: 'usable_now', label: `🟢 还可继续生图 (${filterCounts.usable_now})` },
                                { value: 'today_0', label: `🌱 今日未生图 (${filterCounts.today_0})` },
                                { value: 'today_partial', label: `🎨 今日已生·还可继续 (${filterCounts.today_partial})` },
                                { value: 'today_full', label: `🪫 今日生图额度已满 (${filterCounts.today_full})` },
                                { value: 'total_0', label: `🆕 累计未生过图 (${filterCounts.total_0})` },
                                { value: 'total_gt_0', label: `🖼 累计生过图 (${filterCounts.total_gt_0})` },
                              ]
                            : [
                                { value: 'all', label: `🎬 全部产出状态 (${groupFilteredAccounts.length})` },
                                { value: 'usable_now', label: `✅ 当前可继续使用 (${filterCounts.usable_now})` },
                                { value: 'today_0', label: `🌱 今日 0 产 (${filterCounts.today_0})` },
                                { value: 'today_partial', label: `⏳ 今日已产未满 (${filterCounts.today_partial})` },
                                { value: 'today_full', label: `🏁 今日已满上限 (${filterCounts.today_full})` },
                                { value: 'total_0', label: `🆕 累计 0 产 (${filterCounts.total_0})` },
                                { value: 'total_gt_0', label: `🎬 累计有产出 (${filterCounts.total_gt_0})` },
                              ]
                        }
                      />
                      <Select
                        size="small"
                        style={{ width: 215 }}
                        value={abnormalFilter}
                        onChange={(v) => { setAbnormalFilter(v); setAccountPage(1); }}
                        options={[
                          { value: 'all', label: `🛡️ 全部异常状态 (${groupFilteredAccounts.length})` },
                          { value: 'abn_today', label: `🚨 今日异常·当天暂停 (${filterCounts.abn_today})` },
                          { value: 'abn_relieved', label: `🟢 异常暂时缓解 (${filterCounts.abn_relieved})` },
                          { value: 'abn_1', label: `🚨 异常 ≥ 1 次 (${filterCounts.abn_1})` },
                          { value: 'abn_2', label: `🚨 异常 ≥ 2 次 (${filterCounts.abn_2})` },
                          { value: 'abn_3', label: `💀 异常 ≥ 3 次·建议取缔 (${filterCounts.abn_3})` },
                          { value: 'abn_0', label: `✅ 无异常/已缓解 (${filterCounts.abn_0})` },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ width: 185 }}
                        value={sortBy}
                        onChange={(v) => { setSortBy(v); setAccountPage(1); }}
                        options={[
                          { value: 'default', label: '↕ 默认列表顺序' },
                          { value: 'oldest_used', label: '⏳ 最久未用优先（推荐）' },
                          { value: 'newest_used', label: '⚡ 最近使用优先' },
                          { value: 'points_desc', label: '💎 剩余积分：高 → 低' },
                          { value: 'points_asc', label: '💎 剩余积分：低 → 高' },
                          { value: 'today_asc', label: '🌱 今日产出：少 → 多' },
                          { value: 'total_desc', label: '🎬 累计产出：高 → 低' },
                          { value: 'abnormal_desc', label: '🚨 异常次数：多 → 少' },
                          { value: 'reset_time_asc', label: '🕒 每日更新时间：早 → 晚' },
                        ]}
                      />
                      {hasExtraFilter ? (
                        <Button size="small" type="link" onClick={resetExtraFilters} style={{ padding: '0 4px' }}>
                          重置筛选 (当前命中 {shownAccounts.length}/{groupFilteredAccounts.length})
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Space wrap style={{ marginBottom: 8, justifyContent: 'space-between', width: '100%' }}>
                    <Space wrap>
                      <Segmented
                        value={accountView}
                        onChange={(v) => { setAccountView(String(v)); setAccountPage(1); }}
                        options={[
                          { label: `所选组全部 ${accountStats.total}`, value: 'all' },
                          { label: `本批勾选所有 ${accountStats.selected}`, value: 'selected' },
                          { label: `本批勾选等待中 ${accountStats.waiting}`, value: 'waiting' },
                          { label: `本批勾选进行中 ${accountStats.active}`, value: 'active' },
                          { label: `本批勾选已耗尽 ${accountStats.exhausted}`, value: 'exhausted' },
                          { label: `本批勾选有问题 ${accountStats.problem}`, value: 'problem' },
                        ]}
                      />
                      <Input.Search allowClear placeholder="搜索邮箱/标签/备注" style={{ width: 190 }} value={search} onSearch={(v) => { setSearch(v); setAccountPage(1); }} onChange={(e) => { setSearch(e.target.value); setAccountPage(1); }} />
                    </Space>
                    <Space wrap>
                      <span>置顶运行中 <Switch size="small" checked={pinActive} onChange={setPinActive} /></span>
                      <Tooltip title="清空之前的勾选，只勾选当前筛选出来的这些账号（运行中窗口不受影响）">
                        <Button size="small" type="primary" onClick={() => setAccountSelection(shownAccounts.map((a) => a.id))}>仅勾选当前列表 ({shownAccounts.length})</Button>
                      </Tooltip>
                      <Tooltip title="在原有已勾选基础上，把当前筛选出的账号也勾上">
                        <Button size="small" type="primary" ghost onClick={() => setAccountSelection([...selectedIds, ...shownAccounts.map((a) => a.id)])}>追加全选 ({shownAccounts.length})</Button>
                      </Tooltip>
                      <Button size="small" onClick={() => setAccountSelection([...selectedIds, ...shownAccounts.filter((a) => !isUsedToday(a.id)).map((a) => a.id)])}>
                        {isImageMode ? '勾选今日未生图' : '勾选今日未用'}
                      </Button>
                      <Button
                        size="small"
                        onClick={() => {
                          const shownSet = new Set(shownAccounts.map((a) => a.id));
                          setAccountSelection(selectedIds.filter((id) => !shownSet.has(id)));
                        }}
                      >
                        取消当前列表
                      </Button>
                      {filterCounts.abn_1 > 0 ? (
                        <Tooltip title="一键把所有带「🚨异常」记录的账号从已勾选队列中剔除（不参与轮换）">
                          <Button
                            size="small"
                            danger
                            onClick={() => {
                              const next = selectedIds.filter((id) => !(state.accountRecords[id]?.abnormalCount));
                              const removed = selectedIds.length - next.length;
                              setAccountSelection(next);
                              message.success(removed > 0 ? `已从勾选队列中剔除 ${removed} 个异常账号` : '当前已勾选里没有异常账号');
                            }}
                          >
                            🚫 剔除异常号 ({filterCounts.abn_1})
                          </Button>
                        </Tooltip>
                      ) : null}
                      {shownAccounts.some((a) => (state.accountRecords[a.id]?.abnormalCount || 0) > 0) ? (
                        <Popconfirm
                          title="清零当前列表中所有异常账号的累计异常次数，并移除「🚨异常账号」标签？"
                          onConfirm={() => IPC.send('flowPoolMarkAbnormal', shownAccounts.map((a) => a.id), 'clear')}
                        >
                          <Button size="small">批量清异常</Button>
                        </Popconfirm>
                      ) : null}
                      <Popconfirm title={`清除当前列表 ${shownAccounts.length} 个账号上次记住的项目链接（下次运行时自动新建项目）？`} onConfirm={() => IPC.send('flowPoolClearAccountProject', shownAccounts.map((a) => a.id))}>
                        <Button size="small">批量清项目链接</Button>
                      </Popconfirm>
                      <Tooltip title="一键解除当前列表所有账号的「今日异常限制」与「额度/积分冷却」（不抹除历史异常次数），若任务正在运行中会立即拉起">
                        <Button
                          size="small"
                          style={{ borderColor: '#d97706', color: '#b45309', background: '#fffbeb', fontWeight: 600 }}
                          onClick={async () => {
                            const ids = shownAccounts.map((a) => a.id);
                            if (!ids.length) return;
                            await IPC.send('flowPoolForceUseAccounts', ids);
                            message.success(`⚡ 已强制启用当前列表 ${ids.length} 个账号`);
                          }}
                        >
                          ⚡ 批量强制使用
                        </Button>
                      </Tooltip>
                      <Button size="small" onClick={() => IPC.send('flowPoolClearCooldown', shownAccounts.map((a) => a.id))}>批量清冷却</Button>
                    </Space>
                  </Space>
                  {isImageMode ? (
                    <div
                      style={{
                        marginBottom: 8,
                        padding: '7px 12px',
                        borderRadius: 8,
                        background: '#f5f3ff',
                        border: '1px solid #ddd6fe',
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 12,
                        fontSize: 12,
                      }}
                    >
                      <span style={{ fontWeight: 700, color: '#5b21b6' }}>🖼 今日生图账号看板：</span>
                      <span>
                        今日已生图 <b style={{ color: '#0369a1' }}>{filterCounts.today_image_used_accounts}</b> 个号（共生 <b style={{ color: '#0369a1' }}>{filterCounts.today_image_total_tasks}</b> 条）
                      </span>
                      <span>
                        今日未生图 <b style={{ color: '#0f766e' }}>{filterCounts.today_0}</b> 个号
                      </span>
                      <span>
                        🟢 当前还可继续生图 <b style={{ color: '#15803d' }}>{filterCounts.usable_now}</b> 个号
                      </span>
                      <span>
                        🪫 今日额度已满（冷却中） <b style={{ color: '#c2410c' }}>{filterCounts.today_full}</b> 个号
                      </span>
                    </div>
                  ) : null}
                  <Table
                    size="small"
                    rowKey="id"
                    dataSource={pagedAccounts}
                    columns={accountColumns as any}
                    pagination={false}
                    rowSelection={accountRowSelection}
                  />
                  {shownAccounts.length > 0 ? (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
                      <Pagination
                        size="small"
                        current={effectiveAccountPage}
                        pageSize={accountPageSize}
                        total={shownAccounts.length}
                        showSizeChanger
                        pageSizeOptions={[20, 50, 100, 200, 500]}
                        showTotal={(t, range) => `第 ${range[0]}-${range[1]} 个 / 共 ${t} 个账号`}
                        onChange={(page, size) => {
                          if (size && size !== accountPageSize) {
                            setAccountPageSize(size);
                            setAccountPage(1);
                            localStorage.setItem('flowPool_accountPageSize', String(size));
                          } else {
                            setAccountPage(page);
                          }
                        }}
                      />
                    </div>
                  ) : null}
                </>
              ) : null,
            },
            {
              key: 'logs',
              label: '运行日志',
              children: mainTabKey === 'logs' ? (
                <div style={{ maxHeight: 520, overflow: 'auto', fontFamily: 'Menlo, monospace', fontSize: 12 }}>
                  {[...state.logs].reverse().map((l, i) => (
                    <div key={i} style={{ color: logColor[l.level] }}>
                      [{formatTimeFast(l.ts)}] {l.text}
                    </div>
                  ))}
                  {!state.logs.length ? <Empty description="暂无日志" /> : null}
                </div>
              ) : null,
            },
          ]}
        />
      </Card>

      <Modal
        open={!!pastePreview}
        title={`识别到 ${pastePreview?.rows.length || 0} 行 · ${pastePreview?.format || ''}${pasteMatchAnalysis.explicitScriptCount > 0 ? ` · 📋 含独立文案列 ${pasteMatchAnalysis.explicitScriptCount} 条` : ''}`}
        width={1360}
        style={{ maxWidth: '96vw' }}
        onCancel={() => setPastePreview(null)}
        footer={[
          <Button key="c" onClick={() => setPastePreview(null)}>取消</Button>,
          <Button key="a" disabled={!rows.length} onClick={() => confirmPaste('append')}>追加到表格末尾</Button>,
          rows.length > 0 && pasteMatchAnalysis.matchedExplicitScriptCount > 0 ? (
            <Tooltip
              key="sync-script-only-tip"
              title="仅将本次粘贴的「独立文案列」补充/更新到当前已匹配任务中（供审核、核对、搜索与发送到 VK 剪辑使用）；生成视频仍使用原第 4 列描述词，不重置任务状态、不影响任何已有成片！"
            >
              <Button
                key="sync-script-only"
                type="primary"
                style={{ background: '#059669', borderColor: '#059669' }}
                onClick={confirmSyncSpokenScriptsOnly}
              >
                📋 仅同步独立文案列 ({pasteMatchAnalysis.matchedExplicitScriptCount}条 · 不重跑)
              </Button>
            </Tooltip>
          ) : null,
          pasteMatchAnalysis.matchedCount > 0 &&
          (pasteMatchAnalysis.scriptChangedCount > 0 || pasteMatchAnalysis.promptChangedCount > 0) ? (
            <Popover
              key="r-guard"
              trigger="click"
              placement="top"
              title="⚠️ 注意：「覆盖当前表格」不会重跑已有同名旧视频！"
              content={
                <div style={{ maxWidth: 420, fontSize: 12.5, lineHeight: 1.6 }}>
                  <div style={{ color: '#475569', marginBottom: 10 }}>
                    本次粘贴有 <b style={{ color: '#cf1322' }}>{pasteMatchAnalysis.scriptChangedCount || pasteMatchAnalysis.promptChangedCount}</b> 条修改了文案/描述词，且当前表格中已有对应任务。
                    <br />
                    如果只换新版描述词对比，推荐点右侧<b>「🧬 整批换新版」</b>；若需整表覆盖，也会自动为您保留 <b>V1/V2</b> 描述词版本并将改动行标为待重新生成。
                  </div>
                  <Space wrap>
                    <Button
                      size="small"
                      type="primary"
                      style={{ background: '#0891b2', borderColor: '#0891b2' }}
                      onClick={() => confirmBatchReplacePromptVersion(false)}
                    >
                      🧬 整批换新版·待重跑（推荐）
                    </Button>
                    <Button
                      size="small"
                      onClick={() => confirmPaste('replace')}
                    >
                      确认整表覆盖并记录新版本
                    </Button>
                  </Space>
                </div>
              }
            >
              <Button key="r" disabled={running && rows.length > 0}>
                覆盖当前表格
              </Button>
            </Popover>
          ) : (
            <Button
              key="r"
              type={pasteMatchAnalysis.matchedCount > 0 ? 'default' : 'primary'}
              disabled={running && rows.length > 0}
              onClick={() => confirmPaste('replace')}
            >
              覆盖当前表格
            </Button>
          ),
          rows.length > 0 && pasteMatchAnalysis.matchedCount > 0 ? (
            <Tooltip key="batch-update-only-tip" title="更新匹配任务的描述词、图片和独立文案，保留描述词历史版本；不改变任务状态、勾选或重跑标记。未匹配的行不会追加。">
              <Button key="batch-update-only" type="primary" style={{ background: '#0f766e', borderColor: '#0f766e' }} onClick={confirmUpdateVersionOnly}>
                🧬 仅替换新版·不标记重跑 ({pasteMatchAnalysis.matchedCount}条)
              </Button>
            </Tooltip>
          ) : null,
          rows.length > 0 && pasteMatchAnalysis.matchedCount > 0 && pasteMatchAnalysis.promptChangedCount > 0 ? (
            <Tooltip
              key="batch-ver-mark-tip"
              title="仅将描述词发生变化的片段自动存为新版（V2/V3…），口播文案和未改词的片段保持不动，并可保留旧版视频在审核界面并排对比"
            >
              <Button
                key="batch-ver-mark"
                type="primary"
                style={{ background: '#0891b2', borderColor: '#0891b2' }}
                onClick={() => confirmBatchReplacePromptVersion(false)}
              >
                🧬 整批换新版·待重跑 ({pasteMatchAnalysis.promptChangedCount}条)
              </Button>
            </Tooltip>
          ) : null,
          rows.length > 0 && pasteMatchAnalysis.matchedCount > 0 && pasteMatchAnalysis.promptChangedCount > 0 ? (
            <Tooltip
              key="batch-ver-start-tip"
              title="仅将描述词发生变化的片段自动存为新版（V2/V3…），保留旧版视频对比并立即开始重新生成"
            >
              <Button
                key="batch-ver-start"
                type="primary"
                style={{ background: '#6d28d9', borderColor: '#6d28d9' }}
                onClick={() => confirmBatchReplacePromptVersion(true)}
              >
                🚀 整批换新版并立即重跑 ({pasteMatchAnalysis.promptChangedCount}条)
              </Button>
            </Tooltip>
          ) : null,
          rows.length > 0 ? (
            <Tooltip
              key="prob-mark-tip"
              title="根据「图片组名字 / 片段名」匹配当前表格里的任务，将其标记为「⚠️ 片段有问题 · 待重新生成」（如果粘贴内容修改了描述词或图片，会自动同步更新，并自动只勾选这些任务）"
            >
              <Button
                key="prob-mark"
                type="primary"
                style={{ background: '#fa8c16', borderColor: '#fa8c16' }}
                disabled={effectiveProblemMatchedCount === 0 && !appendUnmatchedOnProblem}
                onClick={() => confirmMarkProblemRows(false, effectiveProblemTargetRows)}
              >
                ⚠️ {onlyMarkScriptChanged && pasteMatchAnalysis.scriptChangedCount > 0 && pasteMatchAnalysis.scriptChangedCount < pasteMatchAnalysis.matchedCount ? '仅标记文案已变片段' : '匹配标记「片段有问题」'}待重新生成 ({effectiveProblemMatchedCount + (appendUnmatchedOnProblem ? pasteMatchAnalysis.unmatchedCount : 0)})
              </Button>
            </Tooltip>
          ) : null,
          rows.length > 0 ? (
            <Tooltip
              key="prob-start-tip"
              title="匹配并标记这些有问题需修改的片段（同步更新修改后的描述词/图片），同时只勾选它们并立即开始重新生成！"
            >
              <Button
                key="prob-start"
                type="primary"
                style={{ background: '#722ed1', borderColor: '#722ed1' }}
                disabled={effectiveProblemMatchedCount === 0 && !appendUnmatchedOnProblem}
                onClick={() => confirmMarkProblemRows(true, effectiveProblemTargetRows)}
              >
                🚀 {onlyMarkScriptChanged && pasteMatchAnalysis.scriptChangedCount > 0 && pasteMatchAnalysis.scriptChangedCount < pasteMatchAnalysis.matchedCount ? '仅重跑文案已变片段' : '匹配并直接重新生成'} ({effectiveProblemMatchedCount + (appendUnmatchedOnProblem ? pasteMatchAnalysis.unmatchedCount : 0)})
              </Button>
            </Tooltip>
          ) : null,
        ]}
      >
        {rows.length > 0 ? (
          <div
            style={{
              marginBottom: 10,
              padding: '10px 12px',
              background:
                pasteMatchAnalysis.scriptChangedCount > 0
                  ? '#fff2f0'
                  : pasteMatchAnalysis.matchedCount > 0
                    ? '#fff7e6'
                    : '#f8fafc',
              border: `1px solid ${
                pasteMatchAnalysis.scriptChangedCount > 0
                  ? '#ffccc7'
                  : pasteMatchAnalysis.matchedCount > 0
                    ? '#ffd591'
                    : '#e2e8f0'
              }`,
              borderRadius: 6,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {/* 第一行：总体匹配 + 口播文案核对结论 */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
              <Space wrap size={6}>
                <Text
                  strong
                  style={{
                    color:
                      pasteMatchAnalysis.scriptChangedCount > 0
                        ? '#cf1322'
                        : pasteMatchAnalysis.matchedCount > 0
                          ? '#d46b08'
                          : undefined,
                  }}
                >
                  🎯 问题片段匹配识别：已在当前任务表（共 {rows.length} 条）中匹配到 {pasteMatchAnalysis.matchedCount} / {pastePreview?.rows.length || 0} 个任务
                </Text>

                {pasteMatchAnalysis.explicitScriptCount > 0 ? (
                  <Tag color="cyan" style={{ fontWeight: 700, fontSize: 12.5, padding: '2px 8px' }}>
                    📋 已识别独立文案列 {pasteMatchAnalysis.explicitScriptCount} 条（仅用于审核/核对/搜索/VK剪辑，生成仍用描述词列）
                  </Tag>
                ) : null}

                {/* 口播文案核对结果标签 */}
                {pasteMatchAnalysis.scriptChangedCount > 0 ? (
                  <Tag color="error" style={{ fontWeight: 700, fontSize: 12.5, padding: '2px 8px' }}>
                    🚨 核对文案：发现 {pasteMatchAnalysis.scriptChangedCount} 条口播文案已变化！（另有 {pasteMatchAnalysis.scriptSameCount} 条一致 · 已去标点忽略大小写）
                  </Tag>
                ) : pasteMatchAnalysis.scriptSameCount > 0 ? (
                  <Tag color="success" style={{ fontWeight: 700, fontSize: 12.5, padding: '2px 8px' }}>
                    ✅ 核对文案：全部 {pasteMatchAnalysis.scriptSameCount} 条口播文案一致（已去标点忽略大小写）
                  </Tag>
                ) : null}

                {pasteMatchAnalysis.onlyPresetChangedCount > 0 ? (
                  <Tag color="blue">
                    ✏️ {pasteMatchAnalysis.onlyPresetChangedCount} 条仅修改了描述词/预设模板（文案未变）
                  </Tag>
                ) : pasteMatchAnalysis.promptChangedCount > 0 ? (
                  <Tag color="blue">✏️ {pasteMatchAnalysis.promptChangedCount} 条修改了描述词（将同步更新）</Tag>
                ) : null}

                {pasteMatchAnalysis.imageChangedCount > 0 ? (
                  <Tag color="purple">🖼️ {pasteMatchAnalysis.imageChangedCount} 条更换了图片（将自动重找素材）</Tag>
                ) : null}
                {pasteMatchAnalysis.unmatchedCount > 0 ? (
                  <Tag color="default">🆕 {pasteMatchAnalysis.unmatchedCount} 条未在当前表中找到</Tag>
                ) : null}
              </Space>

              <Space wrap size={12}>
                {pasteMatchAnalysis.matchedCount > 0 && pasteMatchAnalysis.promptChangedCount > 0 ? (
                  <Tooltip title="勾选后，本次批量替换会将上一版描述词存为 V1、新描述词存为 V2/V3，且重跑时不覆盖 V1 视频，方便在审核界面并排对比挑最佳效果（口播文案保持不变）">
                    <Checkbox
                      checked={keepOldOnPaste}
                      onChange={(e) => setKeepOldOnPaste(e.target.checked)}
                      style={{ fontWeight: 700, color: '#6d28d9' }}
                    >
                      🧬 保留 V1/V2 历史词与旧版视频对比（不覆盖旧片）
                    </Checkbox>
                  </Tooltip>
                ) : null}
                {pasteMatchAnalysis.scriptChangedCount > 0 &&
                pasteMatchAnalysis.scriptChangedCount < pasteMatchAnalysis.matchedCount ? (
                  <Checkbox
                    checked={onlyMarkScriptChanged}
                    onChange={(e) => setOnlyMarkScriptChanged(e.target.checked)}
                    style={{ fontWeight: 600, color: '#cf1322' }}
                  >
                    仅针对「文案已变」的 {pasteMatchAnalysis.scriptChangedCount} 条标记/重跑（跳过文案一致片段）
                  </Checkbox>
                ) : null}
                {pasteMatchAnalysis.unmatchedCount > 0 ? (
                  <Checkbox
                    checked={appendUnmatchedOnProblem}
                    onChange={(e) => setAppendUnmatchedOnProblem(e.target.checked)}
                  >
                    未匹配到的 {pasteMatchAnalysis.unmatchedCount} 行同时作为新问题片段追加
                  </Checkbox>
                ) : null}
              </Space>
            </div>

            {/* 第二行：快速筛选（按文案变化状态 + 多套时按套筛选） */}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 8,
                alignItems: 'center',
                paddingTop: 6,
                borderTop: '1px dashed rgba(0, 0, 0, 0.09)',
              }}
            >
              <Text type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>
                🔍 核对文案筛选：
              </Text>
              <Segmented
                size="small"
                value={pasteScriptFilter}
                onChange={(val) => setPasteScriptFilter(val as any)}
                options={[
                  { label: `全部 (${pasteMatchAnalysis.items.length})`, value: 'all' },
                  {
                    label: `🚨 文案已变 (${pasteMatchAnalysis.scriptChangedCount})`,
                    value: 'script_changed',
                  },
                  {
                    label: `✓ 文案一致 (${pasteMatchAnalysis.scriptSameCount})`,
                    value: 'script_same',
                  },
                  ...(pasteMatchAnalysis.unmatchedCount > 0
                    ? [
                        {
                          label: `🆕 未匹配新片段 (${pasteMatchAnalysis.unmatchedCount})`,
                          value: 'unmatched',
                        },
                      ]
                    : []),
                ]}
              />

              {pasteMatchAnalysis.suites.length > 1 ? (
                <Space wrap size={4} style={{ marginLeft: 6 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    分套核对：
                  </Text>
                  <Tag
                    color={!pasteSuiteFilter ? 'blue' : undefined}
                    style={{ margin: 0, cursor: 'pointer', userSelect: 'none' }}
                    onClick={() => setPasteSuiteFilter('')}
                  >
                    全部套 ({pasteMatchAnalysis.suites.length})
                  </Tag>
                  {pasteMatchAnalysis.suites.map((s) => {
                    const active = pasteSuiteFilter === s.suiteName;
                    const hasDiff = s.scriptChanged > 0 || s.unmatched > 0;
                    return (
                      <Tag
                        key={s.suiteName}
                        color={active ? 'blue' : s.scriptChanged > 0 ? 'error' : s.unmatched > 0 ? 'warning' : 'success'}
                        style={{
                          margin: 0,
                          cursor: 'pointer',
                          userSelect: 'none',
                          fontWeight: active || hasDiff ? 600 : 400,
                        }}
                        onClick={() => setPasteSuiteFilter(active ? '' : s.suiteName)}
                      >
                        {s.suiteName} ·{' '}
                        {s.scriptChanged > 0
                          ? `🚨${s.scriptChanged}条文案变`
                          : s.unmatched > 0
                            ? `🆕${s.unmatched}条新增`
                            : `✓全一致(${s.scriptSame || s.total})`}
                      </Tag>
                    );
                  })}
                </Space>
              ) : null}
            </div>
          </div>
        ) : null}
        <Table
          size="small"
          rowKey={(item) => String(item.rowIdx)}
          dataSource={filteredPasteItems.slice(0, 500)}
          pagination={false}
          scroll={{ y: 440 }}
          columns={[
            ...(rows.length > 0
              ? [
                  {
                    title: '匹配与文案状态',
                    width: 190,
                    render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => {
                      if (!item.matched) {
                        return <Tag color="warning">🆕 未匹配（新片段）</Tag>;
                      }
                      const st = item.matched.status;
                      const stLabel =
                        st === 'done' || st === 'generated' ? '已有成片' : st === 'failed' ? '原失败' : '待生成';
                      return (
                        <Space size={4} wrap>
                          <Tag color="orange" style={{ margin: 0 }}>
                            🎯 已匹配 ({stLabel})
                          </Tag>
                          {item.scriptChanged ? (
                            <Tag color="error" style={{ margin: 0, fontWeight: 700 }}>
                              🚨 文案已变
                            </Tag>
                          ) : item.scriptSame ? (
                            <Tag color="success" style={{ margin: 0 }}>
                              ✓ 文案一致
                            </Tag>
                          ) : null}
                          {item.onlyPresetChanged ? (
                            <Tag color="blue" style={{ margin: 0 }}>
                              ✏️ 仅改预设
                            </Tag>
                          ) : item.promptChanged && !item.scriptChanged ? (
                            <Tag color="blue" style={{ margin: 0 }}>
                              ✏️ 词已改
                            </Tag>
                          ) : null}
                          {item.imageChanged ? (
                            <Tag color="purple" style={{ margin: 0 }}>
                              🖼️ 图已改
                            </Tag>
                          ) : null}
                        </Space>
                      );
                    },
                  },
                ]
              : []),
            {
              title: '图片组 / 片段名',
              width: 235,
              render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => {
                const gName = item.p.groupName || '';
                const segMatch = gName.match(/^(.*?)([-_—\s]*片段\s*\d+(?:[(（]\d+[)）])?.*)$/i);
                return (
                  <div style={{ lineHeight: 1.35 }}>
                    <div style={{ fontSize: 12, wordBreak: 'break-all', color: '#1e293b' }}>
                      {segMatch ? (
                        <>
                          <span>{segMatch[1]}</span>
                          <strong style={{ color: '#1677ff' }}>{segMatch[2]}</strong>
                        </>
                      ) : (
                        gName
                      )}
                    </div>
                    {item.p.imageName ? (
                      <div
                        title={item.p.imageName}
                        style={{
                          fontSize: 11,
                          color: '#64748b',
                          wordBreak: 'break-all',
                          marginTop: 2,
                        }}
                      >
                        🖼️ {item.p.imageName}
                      </div>
                    ) : null}
                    {item.p.endImageName ? (
                      <div
                        title={item.p.endImageName}
                        style={{
                          fontSize: 11,
                          color: '#7c3aed',
                          wordBreak: 'break-all',
                          marginTop: 1,
                        }}
                      >
                        🖼️ 图2 / 尾帧：{item.p.endImageName}
                      </div>
                    ) : null}
                  </div>
                );
              },
            },
            {
              title: '📜 老文案（当前表）',
              width: 285,
              render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => {
                if (!item.matched) {
                  return (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      —（当前表无此片段）
                    </Text>
                  );
                }
                if (!item.oldScript) {
                  return (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      （原表未识别到独立文案）
                    </Text>
                  );
                }
                return (
                  <div
                    style={{
                      padding: '4px 8px',
                      borderRadius: 4,
                      background: item.scriptChanged ? '#fff1f0' : '#f8fafc',
                      borderLeft: `3px solid ${item.scriptChanged ? '#ff4d4f' : '#94a3b8'}`,
                      color: item.scriptChanged ? '#cf1322' : '#334155',
                      fontSize: 12,
                      lineHeight: 1.45,
                      wordBreak: 'break-word',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-block',
                        marginRight: 5,
                        padding: '0 4px',
                        borderRadius: 3,
                        fontSize: 10,
                        fontWeight: 700,
                        background: item.oldScriptSource === 'column' ? '#d1fae5' : '#e0e7ff',
                        color: item.oldScriptSource === 'column' ? '#065f46' : '#3730a3',
                      }}
                    >
                      {item.oldScriptSource === 'column' ? '📋 文案列' : '🤖 自动提取'}
                    </span>
                    {item.oldScript}
                  </div>
                );
              },
            },
            {
              title: '🆕 新文案（本次粘贴）',
              width: 285,
              render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) => {
                if (!String(item.p.prompt || '').trim() && !item.newScript) {
                  return (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      —（未粘描述词/文案，沿用老文案）
                    </Text>
                  );
                }
                if (!item.newScript) {
                  return (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      （未识别到独立文案，请看右侧描述词）
                    </Text>
                  );
                }
                const sourceBadge = (
                  <span
                    style={{
                      display: 'inline-block',
                      marginRight: 5,
                      padding: '0 4px',
                      borderRadius: 3,
                      fontSize: 10,
                      fontWeight: 700,
                      background: item.newScriptSource === 'column' ? '#d1fae5' : '#e0e7ff',
                      color: item.newScriptSource === 'column' ? '#065f46' : '#3730a3',
                    }}
                  >
                    {item.newScriptSource === 'column' ? '📋 文案列' : '🤖 自动提取'}
                  </span>
                );
                if (!item.matched) {
                  return (
                    <div
                      style={{
                        padding: '4px 8px',
                        borderRadius: 4,
                        background: '#eff6ff',
                        borderLeft: '3px solid #3b82f6',
                        color: '#1e3a8a',
                        fontSize: 12,
                        lineHeight: 1.45,
                        wordBreak: 'break-word',
                      }}
                    >
                      {sourceBadge}
                      {item.newScript}
                    </div>
                  );
                }
                if (item.scriptChanged) {
                  return (
                    <div
                      style={{
                        padding: '4px 8px',
                        borderRadius: 4,
                        background: '#fffbe6',
                        borderLeft: '3px solid #faad14',
                        color: '#ad6800',
                        fontSize: 12,
                        fontWeight: 600,
                        lineHeight: 1.45,
                        wordBreak: 'break-word',
                      }}
                    >
                      {sourceBadge}
                      {item.newScript}
                    </div>
                  );
                }
                return (
                  <div
                    style={{
                      padding: '4px 8px',
                      borderRadius: 4,
                      background: '#f6ffed',
                      borderLeft: '3px solid #52c41a',
                      color: '#1e293b',
                      fontSize: 12,
                      lineHeight: 1.45,
                      wordBreak: 'break-word',
                    }}
                  >
                    {sourceBadge}
                    {item.newScript}
                  </div>
                );
              },
            },
            {
              title: '最终描述词',
              ellipsis: true,
              render: (_: any, item: (typeof pasteMatchAnalysis.items)[number]) =>
                item.p.prompt ? (
                  <span title={item.p.prompt}>{item.p.prompt}</span>
                ) : (
                  <Text type="secondary">（沿用原任务描述词）</Text>
                ),
            },
          ]}
        />
        {filteredPasteItems.length > 500 ? (
          <Text type="secondary">当前共 {filteredPasteItems.length} 行，只预览前 500 行</Text>
        ) : null}
      </Modal>

      <Modal
        open={!!state.alert}
        title={<span style={{ color: '#cf1322' }}>🚨 {state.alert?.title}</span>}
        closable={false}
        maskClosable={false}
        footer={[
          <Button key="ack" onClick={() => IPC.send('flowPoolAckAlert')}>知道了（保持暂停）</Button>,
          <Button key="resume" type="primary" onClick={() => run(() => IPC.send('flowPoolResume'))}>已处理，继续运行</Button>,
        ]}
      >
        <div style={{ whiteSpace: 'pre-wrap' }}>{state.alert?.message}</div>
      </Modal>
      <Modal
        open={!!promptEdit}
        title={
          promptEdit?.isSplitNew
            ? `✂️ 拆分新任务：${promptEdit.groupName}（可更换图片 · 自动更新图片名字 · 修改描述词）`
            : `✏️ 查看 / 修改任务指令：${promptEdit?.groupName || '最终描述词'}`
        }
        onCancel={() => setPromptEdit(null)}
        width={820}
        footer={
          promptEdit ? (
            <Space wrap>
              {promptEdit.isSplitNew ? (
                <Button
                  key="undo-split"
                  danger
                  onClick={async () => {
                    const cur = promptEdit;
                    setPromptEdit(null);
                    await run(
                      async () => {
                        await IPC.send('flowPoolDeleteRows', [cur.rowId]);
                        setSelectedRowKeys((prev) => prev.filter((k) => String(k) !== cur.rowId));
                      },
                      () => `已撤销拆分任务「${cur.groupName}」`,
                    );
                  }}
                >
                  🗑 撤销此次拆分
                </Button>
              ) : null}
              <Button
                key="copy-text"
                onClick={async () => {
                  await navigator.clipboard.writeText(promptEdit.prompt || '');
                  message.success('已复制描述词文本');
                }}
              >
                📋 复制指令文本
              </Button>
              <Button
                key="copy-row"
                onClick={() =>
                  copyRowsAsDeliveryTable(
                    [
                      {
                        id: promptEdit.rowId,
                        imageName: promptEdit.imageName,
                        endImageName: promptEdit.endImageName,
                        groupName: promptEdit.groupName,
                        prompt: promptEdit.prompt,
                        status: 'pending',
                        attempts: 0,
                      },
                    ],
                    `「${promptEdit.groupName}」`,
                  )
                }
              >
                📄 复制此条 4 列表格数据
              </Button>
              <Button key="cancel" onClick={() => setPromptEdit(null)}>
                {promptEdit.isSplitNew ? '稍后再改（保留此行）' : '取 消'}
              </Button>
              <Button
                key="save-only"
                type={promptEdit.isSplitNew ? 'primary' : 'default'}
                onClick={async () => {
                  const cur = promptEdit;
                  const origRow = rows.find((r) => r.id === cur.rowId);
                  const contentChanged = Boolean(
                    origRow &&
                      (String(cur.prompt || '').trim() !== String(origRow.prompt || '').trim() ||
                        String(cur.imagePath || '').trim() !== String(origRow.imagePath || '').trim() ||
                        String(cur.imageName || '').trim() !== String(origRow.imageName || '').trim() ||
                        String(cur.endImagePath || '').trim() !== String(origRow.endImagePath || '').trim() ||
                        String(cur.endImageName || '').trim() !== String(origRow.endImageName || '').trim()),
                  );
                  const wasInFlight = origRow?.status === 'assigned' || origRow?.status === 'running';
                  const wasCompletedOrFailed =
                    origRow?.status === 'done' || origRow?.status === 'generated' || origRow?.status === 'failed';
                  updateRowSpokenScriptOnEdit(origRow, cur.prompt, cur.spokenScript, state?.activeTaskTabId);
                  setPromptEdit(null);
                  await run(
                    () =>
                      IPC.send('flowPoolUpdateRowFromReview', {
                        rowId: cur.rowId,
                        imageName: cur.imageName,
                        imagePath: cur.imagePath,
                        endImageName: cur.endImageName ?? '',
                        endImagePath: cur.endImagePath,
                        clearEndImage: !String(cur.endImageName || '').trim() && !cur.endImagePath,
                        mode: cur.mode || '',
                        groupName: cur.groupName,
                        prompt: cur.prompt,
                        sourceRowId: cur.editSourcePrompt ? cur.sourceRowId : undefined,
                        sourcePrompt: cur.editSourcePrompt ? cur.sourcePrompt : undefined,
                        markRegen: false,
                        autoStart: false,
                        keepOldVideo: cur.isSplitNew ? undefined : cur.keepOldVideo,
                        targetVersion: cur.targetVersion,
                      }),
                    () => {
                      if (cur.isSplitNew) {
                        return `✅ 已保存拆分新任务「${cur.groupName}」（图片：${cur.imageName}）`;
                      }
                      if (contentChanged && wasInFlight) {
                        return `💾 已保存「${cur.groupName}」的新内容，将在当前批次结束后自动重新生成`;
                      }
                      if (contentChanged && wasCompletedOrFailed) {
                        return `💾 已保存「${cur.groupName}」的修改，并已自动转为「待重新生成」`;
                      }
                      return `💾 已保存「${cur.groupName}」的修改`;
                    },
                  );
                }}
              >
                {promptEdit.isSplitNew ? '💾 确认保存新任务（待生成）' : '💾 保存修改'}
              </Button>
              {!promptEdit.isSplitNew ? (
                <Button
                  key="save-mark"
                  style={{ background: '#fa8c16', borderColor: '#fa8c16', color: '#fff' }}
                  onClick={async () => {
                    const cur = promptEdit;
                    const origRow = rows.find((r) => r.id === cur.rowId);
                    updateRowSpokenScriptOnEdit(origRow, cur.prompt, cur.spokenScript, state?.activeTaskTabId);
                    setPromptEdit(null);
                    await run(
                      async () => {
                        const res = await IPC.send('flowPoolUpdateRowFromReview', {
                          rowId: cur.rowId,
                          imageName: cur.imageName,
                          imagePath: cur.imagePath,
                          endImageName: cur.endImageName ?? '',
                          endImagePath: cur.endImagePath,
                          clearEndImage: !String(cur.endImageName || '').trim() && !cur.endImagePath,
                          mode: cur.mode || '',
                          groupName: cur.groupName,
                          prompt: cur.prompt,
                          markRegen: true,
                          autoStart: false,
                          keepOldVideo: cur.isSplitNew ? undefined : cur.keepOldVideo,
                          targetVersion: cur.targetVersion,
                        });
                        setSelectedRowKeys([cur.rowId]);
                        return res;
                      },
                      () => `⚠️ 已保存修改并将「${cur.groupName}」标为「待重新生成」`,
                    );
                  }}
                >
                  ⚠️ 保存并标为「待重新生成」
                </Button>
              ) : null}
              <Button
                key="save-run"
                type="primary"
                style={promptEdit.isSplitNew ? { background: '#ea580c', borderColor: '#ea580c' } : undefined}
                onClick={async () => {
                  const cur = promptEdit;
                  const origRow = rows.find((r) => r.id === cur.rowId);
                  updateRowSpokenScriptOnEdit(origRow, cur.prompt, cur.spokenScript, state?.activeTaskTabId);
                  setPromptEdit(null);
                  await run(
                    async () => {
                      const res = await IPC.send('flowPoolUpdateRowFromReview', {
                        rowId: cur.rowId,
                        imageName: cur.imageName,
                        imagePath: cur.imagePath,
                        endImageName: cur.endImageName ?? '',
                        endImagePath: cur.endImagePath,
                        clearEndImage: !String(cur.endImageName || '').trim() && !cur.endImagePath,
                        mode: cur.mode || '',
                        groupName: cur.groupName,
                        prompt: cur.prompt,
                        sourceRowId: cur.editSourcePrompt ? cur.sourceRowId : undefined,
                        sourcePrompt: cur.editSourcePrompt ? cur.sourcePrompt : undefined,
                        markRegen: true,
                        autoStart: true,
                        keepOldVideo: cur.isSplitNew ? undefined : cur.keepOldVideo,
                        targetVersion: cur.targetVersion,
                      });
                      setSelectedRowKeys((prev) => Array.from(new Set([...prev, cur.rowId])));
                      return res;
                    },
                    () =>
                      cur.isSplitNew
                        ? `🚀 已保存并立即开始生成拆分任务「${cur.groupName}」`
                        : `🚀 已保存修改并立即重新生成「${cur.groupName}」`,
                  );
                }}
              >
                {promptEdit.isSplitNew ? '🚀 保存并立即生成此新任务' : '🚀 保存并立即重新生成'}
              </Button>
            </Space>
          ) : null
        }
      >
        {promptEdit && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {promptEdit.isSplitNew ? (
              <div
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: '#f5f3ff',
                  border: '1px solid #c4b5fd',
                  color: '#4c1d95',
                  fontSize: 12,
                }}
              >
                ✂️ 已在「<b>{promptEdit.sourceGroupName}</b>」正下方新增拆分任务「<b>{promptEdit.groupName}</b>」。
                更换图片后<b>图片名字会自动同步为新图文件名</b>，修改下方描述词后即是一条独立的新任务。
              </div>
            ) : null}

            {/* 图片预览 + 选择新图片按钮 + 同目录图片快捷点选 */}
            <div
              style={{
                padding: 10,
                borderRadius: 8,
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                {promptEdit.imagePath ? (
                  <ImageThumb
                    key={`${promptEdit.imagePath}|${promptEdit.imageName}`}
                    path={promptEdit.imagePath}
                    version={promptEdit.imageName}
                    thumbHeight={86}
                  />
                ) : (
                  <div
                    style={{
                      width: 54,
                      height: 86,
                      borderRadius: 6,
                      background: '#f1f5f9',
                      border: '1px dashed #cbd5e1',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11,
                      color: '#64748b',
                      flex: 'none',
                    }}
                  >
                    无图
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                    <Text strong style={{ fontSize: 13 }}>
                      任务图片（更换图片后自动更新「图片名字」）：
                    </Text>
                    <Button
                      type="primary"
                      size="small"
                      onClick={async () => {
                        const res = await IPC.send('flowPoolPickRowImage', {
                          currentImagePath: promptEdit.imagePath,
                        });
                        if (!res?.canceled && res?.imagePath && res?.imageName) {
                          setPromptEdit((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  imagePath: res.imagePath,
                                  imageName: res.imageName!,
                                }
                              : null,
                          );
                          loadSiblingImagesFor(res.imagePath, promptEdit.groupName);
                          message.success(`🖼 已选择新图片：${res.imageName}`);
                        }
                      }}
                    >
                      📂 从文件夹选择新图片…
                    </Button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        图片名字（第 1 列 · 换图时自动同步）：
                      </Text>
                      <Input
                        value={promptEdit.imageName}
                        onChange={(e) => {
                          const nextName = e.target.value;
                          const matchedSibling = siblingImages.find(
                            (img) => img.name.toLowerCase() === nextName.trim().toLowerCase(),
                          );
                          setPromptEdit({
                            ...promptEdit,
                            imageName: nextName,
                            imagePath: matchedSibling ? matchedSibling.path : promptEdit.imagePath,
                          });
                        }}
                      />
                    </div>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        图片组名字 / 导出文件名（第 3 列 · 默认加(2)）：
                      </Text>
                      <Input
                        value={promptEdit.groupName}
                        onChange={(e) => setPromptEdit({ ...promptEdit, groupName: e.target.value })}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* 第 2 张图（尾帧 / 参考图2）+ 单行生成模式 */}
              <div
                style={{
                  borderTop: '1px dashed #cbd5e1',
                  paddingTop: 8,
                  display: 'flex',
                  gap: 12,
                  alignItems: 'center',
                }}
              >
                {promptEdit.endImagePath ? (
                  <ImageThumb
                    key={`${promptEdit.endImagePath}|${promptEdit.endImageName || ''}`}
                    path={promptEdit.endImagePath}
                    version={promptEdit.endImageName || ''}
                    thumbHeight={72}
                  />
                ) : (
                  <div
                    style={{
                      width: 46,
                      height: 72,
                      borderRadius: 6,
                      background: '#f1f5f9',
                      border: '1px dashed #cbd5e1',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11,
                      color: '#64748b',
                      flex: 'none',
                    }}
                  >
                    单图
                  </div>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
                    <Text strong style={{ fontSize: 12.5 }}>
                      {(promptEdit.mode || settings?.mode) === 'VIDEO_FRAMES'
                        ? '尾帧图片（第 2 张图 · 可选）：'
                        : '第 2 张参考图（可选）：'}
                    </Text>
                    <Button
                      size="small"
                      onClick={async () => {
                        const res = await IPC.send('flowPoolPickRowImage', {
                          currentImagePath: promptEdit.endImagePath || promptEdit.imagePath,
                          slot: 'end',
                        });
                        if (!res?.canceled && res?.imagePath && res?.imageName) {
                          setPromptEdit((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  endImagePath: res.imagePath,
                                  endImageName: res.imageName!,
                                }
                              : null,
                          );
                          loadSiblingImagesFor(res.imagePath, promptEdit.groupName);
                          message.success(`🖼 已选择第 2 张图：${res.imageName}`);
                        }
                      }}
                    >
                      📂 选择第 2 张图…
                    </Button>
                    {promptEdit.endImageName || promptEdit.endImagePath ? (
                      <>
                        <Button
                          size="small"
                          onClick={() =>
                            setPromptEdit((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    imageName: prev.endImageName || '',
                                    imagePath: prev.endImagePath,
                                    endImageName: prev.imageName || '',
                                    endImagePath: prev.imagePath,
                                  }
                                : null,
                            )
                          }
                        >
                          ⇄ 互换顺序
                        </Button>
                        <Button
                          size="small"
                          danger
                          onClick={() =>
                            setPromptEdit((prev) =>
                              prev ? { ...prev, endImageName: '', endImagePath: undefined } : null,
                            )
                          }
                        >
                          ✕ 移除图2
                        </Button>
                      </>
                    ) : null}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        第 2 张图名字（空白/尾帧列 · 留空则单图生成）：
                      </Text>
                      <Input
                        placeholder="留空为单图，可输入尾帧文件名自动匹配"
                        value={promptEdit.endImageName || ''}
                        onChange={(e) => {
                          const nextName = e.target.value;
                          const matchedSibling = siblingImages.find(
                            (img) => img.name.toLowerCase() === nextName.trim().toLowerCase(),
                          );
                          setPromptEdit({
                            ...promptEdit,
                            endImageName: nextName,
                            endImagePath: !nextName.trim()
                              ? undefined
                              : matchedSibling
                                ? matchedSibling.path
                                : undefined,
                          });
                        }}
                      />
                    </div>
                    <div>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 3, fontSize: 12 }}>
                        本行生成模式（默认跟随全局 · 可单行覆盖）：
                      </Text>
                      <Segmented
                        size="small"
                        block
                        value={promptEdit.mode || 'GLOBAL'}
                        options={[
                          { label: `跟随全局(${settings?.mode === 'VIDEO_FRAMES' ? '帧' : '素材'})`, value: 'GLOBAL' },
                          { label: '🎞 帧(首尾)', value: 'VIDEO_FRAMES' },
                          { label: '🧩 素材', value: 'VIDEO_REFERENCES' },
                        ]}
                        onChange={(v) =>
                          setPromptEdit({
                            ...promptEdit,
                            mode: v === 'GLOBAL' ? undefined : (v as 'VIDEO_FRAMES' | 'VIDEO_REFERENCES'),
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* 同文件夹图片缩略图一键切换条（保持原图比例展示 + 悬浮看大图） */}
              {siblingImages.length > 0 ? (
                <div style={{ borderTop: '1px dashed #cbd5e1', paddingTop: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      📸 同文件夹图片快速点选（共 {siblingImages.length} 张 · 悬停看大图 · 点击填入所选槽位）：
                    </Text>
                    <Segmented
                      size="small"
                      value={siblingPickTarget}
                      options={[
                        {
                          label: (promptEdit.mode || settings?.mode) === 'VIDEO_FRAMES' ? '点击填入：首帧(图1)' : '点击填入：图1',
                          value: 'primary',
                        },
                        {
                          label: (promptEdit.mode || settings?.mode) === 'VIDEO_FRAMES' ? '点击填入：尾帧(图2)' : '点击填入：图2',
                          value: 'end',
                        },
                      ]}
                      onChange={(v) => setSiblingPickTarget(v as 'primary' | 'end')}
                    />
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      gap: 10,
                      overflowX: 'auto',
                      paddingBottom: 6,
                      alignItems: 'stretch',
                    }}
                  >
                    {siblingImages.map((img) => {
                      const isPrimary =
                        img.path === promptEdit.imagePath ||
                        img.name.toLowerCase() === (promptEdit.imageName || '').trim().toLowerCase();
                      const isEnd =
                        Boolean(promptEdit.endImagePath || promptEdit.endImageName) &&
                        (img.path === promptEdit.endImagePath ||
                          img.name.toLowerCase() === (promptEdit.endImageName || '').trim().toLowerCase());
                      const isCurrent = isPrimary || isEnd;
                      const src = mediaUrl(img.path, (img as any).mtimeMs || img.name);
                      return (
                        <Popover
                          key={img.path}
                          placement="top"
                          mouseEnterDelay={0.2}
                          mouseLeaveDelay={0.05}
                          destroyTooltipOnHide
                          overlayStyle={{ pointerEvents: 'none' }}
                          overlayInnerStyle={{ padding: 6, pointerEvents: 'none' }}
                          content={
                            <div style={{ textAlign: 'center' }}>
                              <img
                                src={src}
                                alt={img.name}
                                style={{
                                  display: 'block',
                                  width: 'auto',
                                  height: 'auto',
                                  maxWidth: 'min(70vw, 560px)',
                                  maxHeight: 'min(72vh, 640px)',
                                  objectFit: 'contain',
                                  background: '#0f172a',
                                  borderRadius: 6,
                                }}
                              />
                              <div style={{ fontSize: 11, color: '#64748b', marginTop: 4 }}>
                                {img.name}
                              </div>
                            </div>
                          }
                        >
                          <div
                            onClick={() => {
                              if (siblingPickTarget === 'end') {
                                setPromptEdit({
                                  ...promptEdit,
                                  endImagePath: img.path,
                                  endImageName: img.name,
                                });
                              } else {
                                setPromptEdit({
                                  ...promptEdit,
                                  imagePath: img.path,
                                  imageName: img.name,
                                });
                              }
                            }}
                            style={{
                              flex: 'none',
                              minWidth: 78,
                              maxWidth: 196,
                              padding: 5,
                              borderRadius: 8,
                              cursor: 'pointer',
                              border: isPrimary
                                ? '2px solid #7c3aed'
                                : isEnd
                                  ? '2px solid #db2777'
                                  : '1px solid #cbd5e1',
                              background: isPrimary ? '#ede9fe' : isEnd ? '#fce7f3' : '#ffffff',
                              boxShadow: isCurrent ? '0 2px 6px rgba(124, 58, 237, 0.22)' : 'none',
                              textAlign: 'center',
                              transition: 'all .15s',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                            }}
                          >
                            <div
                              style={{
                                height: 116,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                background: '#f8fafc',
                                borderRadius: 5,
                                overflow: 'hidden',
                                width: '100%',
                              }}
                            >
                              <img
                                src={src}
                                alt={img.name}
                                style={{
                                  height: 116,
                                  width: 'auto',
                                  maxWidth: 184,
                                  objectFit: 'contain',
                                  borderRadius: 4,
                                  display: 'block',
                                }}
                              />
                            </div>
                            <div
                              style={{
                                marginTop: 4,
                                width: '100%',
                                maxWidth: 170,
                                fontSize: 11,
                                fontWeight: isCurrent ? 700 : 400,
                                color: isCurrent ? '#5b21b6' : '#334155',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {isCurrent ? '✓ ' : ''}
                              {img.name}
                            </div>
                          </div>
                        </Popover>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {promptEdit.isSplitNew && promptEdit.sourceRowId ? (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                }}
              >
                <Checkbox
                  checked={!!promptEdit.editSourcePrompt}
                  onChange={(e) =>
                    setPromptEdit({ ...promptEdit, editSourcePrompt: e.target.checked })
                  }
                >
                  <span style={{ fontSize: 12, fontWeight: 600, color: '#92400e' }}>
                    同时修改原任务（第 1 段：{promptEdit.sourceGroupName}）的描述词
                  </span>
                </Checkbox>
                {promptEdit.editSourcePrompt ? (
                  <div style={{ marginTop: 6 }}>
                    <Input.TextArea
                      rows={4}
                      value={promptEdit.sourcePrompt || ''}
                      onChange={(e) =>
                        setPromptEdit({ ...promptEdit, sourcePrompt: e.target.value })
                      }
                      style={{ fontSize: 12, lineHeight: 1.55 }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}

            {(() => {
              const editTargetRow = rows.find((r) => r.id === promptEdit.rowId);
              return (
                <PromptVersionBar
                  row={editTargetRow}
                  currentInputPrompt={promptEdit.prompt}
                  onSelectVersion={(entry) =>
                    setPromptEdit({
                      ...promptEdit,
                      prompt: entry.prompt,
                      targetVersion: entry.version,
                    })
                  }
                  keepOldVideo={Boolean(promptEdit.keepOldVideo)}
                  onChangeKeepOldVideo={(checked) =>
                    setPromptEdit({ ...promptEdit, keepOldVideo: checked })
                  }
                  hasExistingVideo={Boolean(
                    editTargetRow?.outputPath ||
                      (editTargetRow?.outputPaths && editTargetRow.outputPaths.length > 0) ||
                      editTargetRow?.rejectedOutputPath,
                  )}
                  isSplitNew={promptEdit.isSplitNew}
                />
              );
            })()}

            <div>
              <Text type="secondary" style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
                {promptEdit.isSplitNew
                  ? `新拆分任务（${promptEdit.groupName}）的最终描述词 / 生成指令（第 4 列 · 视频生成实际使用）：`
                  : '最终描述词 / 生成指令（第 4 列 · 视频生成实际使用，可直接编辑）：'}
              </Text>
              <Input.TextArea
                rows={8}
                autoFocus
                value={promptEdit.prompt}
                onChange={(e) => setPromptEdit({ ...promptEdit, prompt: e.target.value })}
                style={{ fontSize: 13, lineHeight: 1.65 }}
              />
            </div>

            <div>
              <Text type="secondary" style={{ display: 'block', marginBottom: 4, fontSize: 12 }}>
                📋 独立口播文案（第 5 列 · 可选，仅用于审核/核对/搜索/VK剪辑；留空则自动从上方描述词提取）：
              </Text>
              <Input.TextArea
                rows={2}
                placeholder={
                  extractSpokenScriptFromPrompt(promptEdit.prompt || '')
                    ? `当前留空自动提取：${extractSpokenScriptFromPrompt(promptEdit.prompt || '')}`
                    : '可粘贴独立口播文案；留空则自动从上方描述词提取'
                }
                value={
                  promptEdit.spokenScript !== undefined
                    ? promptEdit.spokenScript
                    : getExplicitSpokenScript(rows.find((r) => r.id === promptEdit.rowId), state?.activeTaskTabId)
                }
                onChange={(e) => setPromptEdit({ ...promptEdit, spokenScript: e.target.value })}
                style={{ fontSize: 13, lineHeight: 1.55 }}
              />
            </div>
          </div>
        )}
      </Modal>
      <VisualReviewModal
        open={visualReviewOpen}
        onClose={() => {
          setVisualReviewOpen(false);
          refresh();
        }}
        outputDir={settings.outputDir || ''}
        initialReviewDir={detectedReviewDir}
        vkBatchGroups={vkBatchGroups}
        rows={rows}
        running={running}
        onSelectAndFocusRows={(ids) => {
          setSelectedRowKeys((prev) =>
            ids.length === 1 ? Array.from(new Set([...prev, ...ids])) : ids,
          );
        }}
        onPushToVk={pushToVk}
      />
      <Modal
        open={Boolean(vkTargetPickerModal)}
        title="🎯 检测到多个 VideoKit 正在运行，请选择要推送到的目标窗口"
        onCancel={() => setVkTargetPickerModal(null)}
        footer={null}
        width={620}
        zIndex={2300}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 8 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            点击下方任意一个窗口即可将当前批次定向推送过去（其他未选中的 VideoKit 窗口不会受任何影响）：
          </Text>
          {(vkStatus.instances || []).map((inst) => (
            <div
              key={inst.instanceId}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '12px 14px',
                borderRadius: 8,
                border: '1px solid #cbd5e1',
                background: '#f8fafc',
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Tag color={inst.mode === 'dev' ? 'blue' : 'purple'} style={{ margin: 0, fontWeight: 700 }}>
                    {inst.mode === 'dev' ? '🛠️ 开发版' : '📦 打包版'}
                  </Tag>
                  {inst.port ? (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      端口 :{inst.port}
                    </Text>
                  ) : null}
                </div>
                <div style={{ marginTop: 5, fontSize: 13, fontWeight: 600, color: '#0f172a' }}>
                  {typeof inst.taskCount === 'number'
                    ? inst.taskCount === 0
                      ? '✨ 当前空闲（未载入任何任务）'
                      : `📂 已载入 ${inst.taskCount} 套任务${
                          inst.taskNames?.length ? `：${inst.taskNames.join('、')}` : ''
                        }`
                    : '🟢 在线就绪'}
                </div>
              </div>
              <Space size={6}>
                <Button
                  type="primary"
                  style={{ background: '#4f46e5', borderColor: '#4f46e5', fontWeight: 600 }}
                  onClick={() => {
                    const pendingOpts = vkTargetPickerModal?.opts;
                    setVkTargetPickerModal(null);
                    executePushToVk(pendingOpts, `inst:${inst.instanceId}`, vkStatus);
                  }}
                >
                  推送到此窗口
                </Button>
                <Tooltip title="推送到此窗口，并将工具栏下拉框锁定为该窗口（后续不再每次弹窗）">
                  <Button
                    size="small"
                    onClick={() => {
                      const pendingOpts = vkTargetPickerModal?.opts;
                      const val = `inst:${inst.instanceId}`;
                      handleChangeVkTarget(val);
                      setVkTargetPickerModal(null);
                      executePushToVk(pendingOpts, val, vkStatus);
                    }}
                  >
                    设为默认并推送
                  </Button>
                </Tooltip>
              </Space>
            </div>
          ))}
          <div
            style={{
              marginTop: 4,
              paddingTop: 10,
              borderTop: '1px dashed #e2e8f0',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <Space size={6}>
              <Button
                size="small"
                onClick={() => {
                  const pendingOpts = vkTargetPickerModal?.opts;
                  setVkTargetPickerModal(null);
                  executePushToVk(pendingOpts, 'mode:dev', vkStatus);
                }}
              >
                🛠️ 仅推开发版
              </Button>
              <Button
                size="small"
                onClick={() => {
                  const pendingOpts = vkTargetPickerModal?.opts;
                  setVkTargetPickerModal(null);
                  executePushToVk(pendingOpts, 'mode:packaged', vkStatus);
                }}
              >
                📦 仅推打包版
              </Button>
              <Button
                size="small"
                onClick={() => {
                  const pendingOpts = vkTargetPickerModal?.opts;
                  setVkTargetPickerModal(null);
                  executePushToVk(pendingOpts, 'all', vkStatus);
                }}
              >
                📡 同时广播给全部已开 VK
              </Button>
            </Space>
            <Button size="small" onClick={() => setVkTargetPickerModal(null)}>
              取消
            </Button>
          </div>
        </div>
      </Modal>
    </div>
    </ConfigProvider>
  );
}
