import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Space, Tag, Tooltip, message } from 'antd';
import { IPC } from '@renderer/IPC';
import type { FlowRow } from '../../../../main/src/flowPool/types';
import {
  getRowPromptVersions,
  resolveVideoPromptRecord,
} from '../../../../main/src/flowPool/promptVersions';
import {
  PromptVersionBar,
  PromptVersionComparePanel,
  getVersionBadgeColor,
} from './PromptVersionBar';
import { mediaUrl } from './VideoPreview';
import {
  SPOKEN_SCRIPT_EVENT,
  extractSpokenScriptFromPrompt,
  getEffectiveSpokenScript,
  getExplicitSpokenScript,
  normalizeScriptForCompare,
  normalizeSegmentKey,
  normalizeSuiteSegmentKey,
  updateRowSpokenScriptOnEdit,
} from './toolkitParser';

export type ReviewStatus = 'pass' | 'usable' | 'reject';

const IMAGE_MEDIA_RE = /\.(jpe?g|png|webp|gif|bmp|avif|heic)$/i;
function isImageMediaPath(filePath?: string): boolean {
  return IMAGE_MEDIA_RE.test(String(filePath || '').trim());
}

function ReferenceImageThumbnail({ path, name }: { path: string; name: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [path]);
  const src = mediaUrl(path);
  return (
    <Tooltip
      placement="right"
      mouseEnterDelay={0.25}
      title={
        <div style={{ textAlign: 'center' }}>
          {failed ? '参考图无法加载' : (
            <img src={src} alt={name} style={{ display: 'block', maxWidth: 'min(420px, 60vw)', maxHeight: '65vh', objectFit: 'contain' }} />
          )}
          <div style={{ marginTop: 4, wordBreak: 'break-all' }}>{name}</div>
        </div>
      }
      overlayInnerStyle={{ maxWidth: 'none' }}
      overlayStyle={{ maxWidth: 'none' }}
    >
      <span tabIndex={0} aria-label={`原始参考图：${name}`} style={{ display: 'inline-flex', minWidth: failed ? 50 : undefined, height: 50, alignItems: 'center', justifyContent: 'center', border: '1px solid #475569', borderRadius: 5, overflow: 'hidden', background: '#111827', color: '#94a3b8', fontSize: 10, cursor: 'zoom-in' }}>
        {failed ? '无法加载' : <img src={src} alt={name} onError={() => setFailed(true)} style={{ display: 'block', width: 'auto', height: '100%', maxWidth: 100, objectFit: 'contain' }} />}
      </span>
    </Tooltip>
  );
}

function ReferenceImages({ row }: { row: FlowRow }) {
  const images = [
    { path: row.imagePath, name: row.imageName },
    { path: row.endImagePath, name: row.endImageName },
    ...(row.extraImagePaths || []).map((path, i) => ({ path, name: row.extraImageNames?.[i] })),
  ].filter((image): image is { path: string; name: string | undefined } => Boolean(image.path));
  if (!images.length) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
      <span style={{ fontSize: 11, color: '#94a3b8' }}>原始参考图</span>
      {images.map((image, i) => <ReferenceImageThumbnail key={`${image.path}-${i}`} path={image.path} name={image.name || `参考图 ${i + 1}`} />)}
    </div>
  );
}

export interface ScannedVideoFile {
  path: string;
  name: string;
  relativePath: string;
  suiteName: string;
  segmentKey: string;
  mtimeMs: number;
  size: number;
  inSelectedFolder?: boolean;
  matchesCurrentTask?: boolean;
  regenCount?: number;
  isRegenerated?: boolean;
}

interface PlaceholderSegmentItem {
  key: string; // 如 "片段 16"
  segNumber: number | null;
  rowOrder: number | null;
  matchedRow?: FlowRow;
}

interface SegmentCandidateGroup {
  key: string; // 如 "片段 1", "片段 2" 或 "文件夹：套根目录"
  rawKey: string;
  suiteName: string;
  segNumber: number | null;
  rowOrder?: number | null;
  files: ScannedVideoFile[];
  matchedRow?: FlowRow;
  /** 按文件夹分组时，归属到该文件夹内的「已移入不合格 / 尚未生成」片段占位项（按片段序号原位混排） */
  placeholderItems?: PlaceholderSegmentItem[];
}

interface SuiteBucket {
  suiteName: string;
  collapsed: boolean;
  groupingMode: 'name' | 'folder';
  groups: SegmentCandidateGroup[];
  missingRows: FlowRow[];
  rejectedMovedRows: FlowRow[];
}

function isRowMovedToRejected(r?: FlowRow): boolean {
  if (!r) return false;
  return (
    Boolean(r.rejectedOutputPath) ||
    (r.reviewStatus === 'reject' && (r.status === 'done' || r.status === 'generated'))
  );
}

/** 判断某行是否已被标记为「待生成 / 待重新生成」 */
function isRowMarkedForRegen(r?: FlowRow): boolean {
  if (!r) return false;
  return (
    r.status === 'pending' &&
    Boolean(
      r.forceRegenerate ||
        r.vkReturnState === 'pending_regen' ||
        /重新生成|待生成|待重跑/.test(r.message || ''),
    )
  );
}

/** 判断某行是否正在后台执行重新生成 */
function isRowRegeneratingNow(r?: FlowRow): boolean {
  if (!r) return false;
  return r.status === 'running' || r.status === 'assigned';
}

/** 获取某个片段组累计重新生成的次数（融合任务行 regenCount、磁盘回收站/淘汰记录、副本文件名） */
function getGroupRegenCount(group: { files: ScannedVideoFile[]; matchedRow?: FlowRow }, row?: FlowRow): number {
  const r = row || group.matchedRow;
  const rowRegen = r?.regenCount || 0;
  const vkSynced = r?.vkReturnState === 'synced_back' ? 1 : 0;
  let fileRegen = 0;
  for (const f of group.files) {
    if (f.regenCount && f.regenCount > fileRegen) fileRegen = f.regenCount;
    else if (f.isRegenerated && fileRegen === 0) fileRegen = 1;
    else if (/[\(_（](?:副本|\d+)[\)_）]/i.test(f.name) && fileRegen === 0) fileRegen = 1;
  }
  return Math.max(rowRegen, vkSynced, fileRegen);
}

/** 与 VideoKit 的 visualReviewGroupKey 100% 一致的片段组命名提取规则 */
function visualReviewGroupKey(
  fileName: string,
  numericSuffix = false,
): { label: string; segNum: number | null } {
  const isImg = isImageMediaPath(fileName);
  const stem = String(fileName || '').replace(/\.[^.]+$/, '');
  const withoutCopySuffix = stem
    .replace(/(?:\s+[(（]\s*\d+\s*[)）])+\s*$/u, '')
    .replace(isImg ? /_\d+$/u : /(?!)/, '')
    .trim();
  const explicitSeg = withoutCopySuffix.match(
    /(?:片段|镜头|分镜|段落|part|seg|clip|scene|shot)[-_—\s#]*(\d{1,4})(?:[(（](\d{1,3})[)）])?/i,
  );
  if (explicitSeg) {
    const n = Number(explicitSeg[1]);
    const sub = explicitSeg[2] ? Number(explicitSeg[2]) : null;
    return {
      label: sub ? `片段 ${n}(${sub})` : `片段 ${n}`,
      segNum: sub ? n + sub / 1000 : n,
    };
  }
  const mediaOrFrameSegment = withoutCopySuffix.match(
    /^.+?[_-](\d+)(?=[_-](?:素材|帧)(?:[_-].*)?$)/u,
  );
  if (mediaOrFrameSegment) {
    const n = Number(mediaOrFrameSegment[1]);
    return { label: `片段 ${n}`, segNum: n };
  }
  const namedSegment = withoutCopySuffix.match(/^.+?[_-](\d+)(?:[(（](\d{1,3})[)）])?$/u);
  if (namedSegment) {
    const n = Number(namedSegment[1]);
    const sub = namedSegment[2] ? Number(namedSegment[2]) : null;
    return {
      label: sub ? `片段 ${n}(${sub})` : `片段 ${n}`,
      segNum: sub ? n + sub / 1000 : n,
    };
  }
  const numbered = withoutCopySuffix.match(/(?:^|[_\-\s])(\d+)[_\-\s](\d+)$/u);
  if (numbered) {
    const n = Number(numbered[1]);
    return { label: `片段 ${n}`, segNum: n };
  }
  const singleNumbered = withoutCopySuffix.match(/(?:^|[_\-\s])(\d+)$/u);
  if (singleNumbered) {
    const n = Number(singleNumbered[1]);
    return { label: `片段 ${n}`, segNum: n };
  }
  const strict = /(?:\s+[(（]\s*(?:v(?:ersion)?\s*)?\d+\s*[)）]?|\s*[-_]v\d+|\s*[-_]?副本\s*\d*)$/iu;
  const numeric = /(?:\s*[-_]\d+)$/u;
  const cleaned =
    withoutCopySuffix.replace(numericSuffix ? numeric : strict, '').trim() || stem;
  return { label: cleaned, segNum: null };
}

/** 与 VideoKit 的 visualReviewFolderGroupKey 100% 一致的按文件夹分组规则 */
function visualReviewFolderGroupKey(item: ScannedVideoFile, suiteKey: string): string {
  const parts = String(item.relativePath || item.name || '')
    .split(/[/\\]/)
    .filter(Boolean);
  const relativeToSuite = suiteKey === '未分套' ? parts : parts.slice(1);
  const folders = relativeToSuite.slice(0, -1);
  return folders.length ? `文件夹：${folders.join('/')}` : '文件夹：套根目录';
}

function compareSegmentOrder(
  a: { key: string; segNum?: number | null; segNumber?: number | null; rowOrder?: number | null },
  b: { key: string; segNum?: number | null; segNumber?: number | null; rowOrder?: number | null },
): number {
  const aSeg = a.segNum !== undefined ? a.segNum : (a.segNumber ?? null);
  const bSeg = b.segNum !== undefined ? b.segNum : (b.segNumber ?? null);
  if (aSeg !== null && bSeg !== null && aSeg !== bSeg) {
    return aSeg - bSeg;
  }
  if (a.rowOrder != null && b.rowOrder != null && a.rowOrder !== b.rowOrder) {
    return a.rowOrder - b.rowOrder;
  }
  if (aSeg !== null && bSeg === null) return -1;
  if (aSeg === null && bSeg !== null) return 1;
  return a.key.localeCompare(b.key, 'zh-CN', { numeric: true });
}

/** 与 VideoKit 的 visualReviewNameSubgroups 一致：按文件夹分组时内部保留同名子分组框，并将缺失/不合格占位片段按原序号原位混排 */
function visualReviewNameSubgroups(
  files: ScannedVideoFile[],
  numericSuffix = false,
  placeholderItems?: PlaceholderSegmentItem[],
): Array<{
  key: string;
  segNum: number | null;
  rowOrder: number | null;
  files: ScannedVideoFile[];
  placeholderRow?: FlowRow;
}> {
  const groups = new Map<
    string,
    { segNum: number | null; rowOrder: number | null; files: ScannedVideoFile[]; placeholderRow?: FlowRow }
  >();
  for (const file of files || []) {
    const { label, segNum } = visualReviewGroupKey(file.name, numericSuffix);
    let g = groups.get(label);
    if (!g) {
      g = { segNum, rowOrder: null, files: [] };
      groups.set(label, g);
    }
    g.files.push(file);
  }
  for (const ph of placeholderItems || []) {
    if (!groups.has(ph.key)) {
      groups.set(ph.key, {
        segNum: ph.segNumber,
        rowOrder: ph.rowOrder,
        files: [],
        placeholderRow: ph.matchedRow,
      });
    }
  }
  return [...groups.entries()]
    .map(([key, val]) => ({
      key,
      segNum: val.segNum,
      rowOrder: val.rowOrder,
      files: val.files.sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true }),
      ),
      placeholderRow: val.placeholderRow,
    }))
    .sort(compareSegmentOrder);
}

/** 与 VideoKit 的 visualReviewNameGroupColor 100% 一致的子分组配色板 */
function visualReviewNameGroupColor(key: string): string {
  const palette = [
    '#38bdf8',
    '#a78bfa',
    '#34d399',
    '#fbbf24',
    '#fb7185',
    '#22d3ee',
    '#f472b6',
    '#a3e635',
  ];
  let hash = 0;
  for (const char of String(key || '')) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return palette[Math.abs(hash) % palette.length];
}

/** 与 VideoKit 的 visualReviewFormatGroupBadge 100% 一致的组状态胶囊样式 */
function formatGroupBadge(passCount: number, usableCount: number, rejectCount: number) {
  const total = passCount + usableCount;
  if (total === 0) {
    if (rejectCount > 0) {
      return {
        text: `已淘汰 (${rejectCount})`,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '1px 8px',
          borderRadius: 12,
          fontSize: 12,
          fontWeight: 700,
          color: '#fda4af',
          background: 'rgba(244, 63, 94, 0.16)',
          border: '1px solid rgba(251, 113, 133, 0.4)',
        } as React.CSSProperties,
      };
    }
    return {
      text: '已选 0 个',
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 8px',
        borderRadius: 12,
        fontSize: 12,
        color: '#94a3b8',
        background: 'rgba(148, 163, 184, 0.12)',
        border: '1px solid rgba(148, 163, 184, 0.25)',
      } as React.CSSProperties,
    };
  }
  let detail = '';
  if (passCount > 0 && usableCount > 0) {
    detail = ` (${passCount}合格 · ${usableCount}勉强)`;
  } else if (passCount > 0) {
    detail = passCount > 1 ? ` (${passCount}合格)` : ' (合格)';
  } else {
    detail = usableCount > 1 ? ` (${usableCount}勉强)` : ' (勉强)';
  }
  const isPass = passCount > 0;
  return {
    text: `已选 ${total} 个${detail}`,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      padding: '1px 8px',
      borderRadius: 12,
      fontSize: 12,
      fontWeight: 700,
      background: isPass ? 'rgba(74, 222, 128, 0.16)' : 'rgba(250, 204, 21, 0.16)',
      color: isPass ? '#4ade80' : '#facc15',
      border: isPass ? '1px solid rgba(74, 222, 128, 0.35)' : '1px solid rgba(250, 204, 21, 0.35)',
    } as React.CSSProperties,
  };
}

function getRowCreatedAtMs(row?: FlowRow): number {
  if (!row?.id) return 0;
  const m = row.id.match(/^([0-9a-z]{7,10})_/);
  if (!m) return 0;
  const ts = parseInt(m[1], 36);
  return Number.isFinite(ts) && ts > 1_700_000_000_000 ? ts : 0;
}

/**
 * 判断磁盘上的 .mp4 是否早于当前表格行粘贴/覆盖时间（即「覆盖当前表格」后沿用的同名旧成片，尚未按本表新词真正重新生成）。
 * 注：refreshGenerated 在覆盖表格后 1~3 秒内从 Downloads 找回旧片时 mtimeMs 约等于 createdMs+1s，而真实 AI 生成至少耗时 25s+ 且 status==='done'。
 */
function isFileOlderThanRowPaste(file: ScannedVideoFile, row?: FlowRow): boolean {
  if (!row || row.status === 'done') return false;
  const createdMs = getRowCreatedAtMs(row);
  if (!createdMs) return false;
  return file.mtimeMs < createdMs + 15_000;
}

function isCrossBatchVideoFile(file: ScannedVideoFile, rootDir?: string): boolean {
  if (!rootDir) return false;
  const cleanRoot = rootDir.normalize('NFC').replace(/[\\/]+$/, '');
  const cleanPath = file.path.normalize('NFC').replace(/\\/g, '/');
  const normRoot = cleanRoot.replace(/\\/g, '/');
  return Boolean(normRoot && !cleanPath.startsWith(`${normRoot}/`));
}

/**
 * 识别两类异常混入的旧视频（排除用户已明确审过标为「✓合格/△勉强」的正常本批成片）：
 * 1. 跨批次目录串入（如从「第十批」串入「第12批」）；
 * 2. 原片移入「不合格」后，覆盖表格时被自动从系统 ~/Downloads 下载目录误找回的旧废片（status !== 'done' 且未标合格）。
 */
function isSuspectOldOrCrossBatchFile(
  file: ScannedVideoFile,
  row: FlowRow | undefined,
  status: ReviewStatus | undefined,
  rootDir?: string,
): boolean {
  if (isCrossBatchVideoFile(file, rootDir)) return true;
  if (status === 'pass' || status === 'usable') return false;
  return isFileOlderThanRowPaste(file, row);
}

function formatShortDateTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

let activeHoverVideoEl: HTMLVideoElement | null = null;

/** 统一启动悬停预览播放：先释放上一个悬停视频的音频流，且仅在 NotAllowedError 时静音兜底 */
function startHoverVideoPlayback(v: HTMLVideoElement, hoverRate: number, hoverAudio: boolean) {
  if (activeHoverVideoEl && activeHoverVideoEl !== v) {
    activeHoverVideoEl.muted = true;
    activeHoverVideoEl.pause();
  }
  activeHoverVideoEl = v;
  v.loop = true;
  if (v.currentTime >= 0.15) {
    try {
      v.currentTime = 0;
    } catch {}
  }
  v.playbackRate = hoverRate || 2;
  v.preservesPitch = true;
  v.muted = !hoverAudio;
  v.play()
    .then(() => {
      if (activeHoverVideoEl === v) {
        v.muted = !hoverAudio;
      }
    })
    .catch((err: any) => {
      if (activeHoverVideoEl !== v) return;
      if (err?.name === 'NotAllowedError') {
        v.muted = true;
        v.play().catch(() => {});
      }
    });
}

/** 统一停止悬停预览播放：立即静音切断音频流再暂停复位 */
function stopHoverVideoPlayback(v: HTMLVideoElement, resetFrame = true) {
  if (activeHoverVideoEl === v) {
    activeHoverVideoEl = null;
  }
  v.muted = true;
  v.pause();
  if (resetFrame && v.readyState >= 1) {
    try {
      v.currentTime = 0.05;
    } catch {}
  }
}

/**
 * 1:1 复刻 VideoKit 的 visualReviewCard 组件：
 * - IntersectionObserver 可视区懒加载（滑出可视区自动释放解码器，保证上百个视频秒出画面不黑屏）
 * - 元数据加载后自动定位首帧（0.05s）确保静态预览画面清晰可见
 * - 支持同组 4× 静音联播 + 单卡悬停倍速有声播放 + 底部进度条 + 右键菜单
 */
const VKVideoCard = React.memo(function VKVideoCard({
  file,
  status,
  isActive,
  cardWidth,
  hoverRate,
  hoverAudio,
  groupPlaying,
  showCardInfo,
  showFileName,
  showScriptText,
  showFinalPrompt,
  scriptText,
  finalPrompt,
  isPrePasteOldVideo,
  prePasteBadgeText,
  isTrulyDoneInCurrentRow,
  prePasteTooltip,
  promptVersion,
  showPromptVersionBadge,
  onActivate,
  onSetStatus,
  onOpenPreview,
  onContextMenu,
}: {
  file: ScannedVideoFile;
  status?: ReviewStatus;
  isActive: boolean;
  cardWidth: number;
  hoverRate: number;
  hoverAudio: boolean;
  groupPlaying: boolean;
  showCardInfo: boolean;
  showFileName: boolean;
  showScriptText: boolean;
  showFinalPrompt: boolean;
  scriptText?: string;
  finalPrompt?: string;
  isPrePasteOldVideo?: boolean;
  prePasteBadgeText?: string;
  isTrulyDoneInCurrentRow?: boolean;
  prePasteTooltip?: string;
  promptVersion?: number;
  showPromptVersionBadge?: boolean;
  onActivate: (filePath: string) => void;
  onSetStatus: (filePath: string, next?: ReviewStatus) => void;
  onOpenPreview: (file: ScannedVideoFile) => void;
  onContextMenu: (e: React.MouseEvent, file: ScannedVideoFile) => void;
}) {
  const articleRef = useRef<HTMLElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [inView, setInView] = useState(false);
  const [isCardHovering, setIsCardHovering] = useState(false);
  const [resolution, setResolution] = useState('');
  const [progress, setProgress] = useState(0);

  const src = useMemo(
    () => mediaUrl(file.path, `${file.mtimeMs}_${file.size}`),
    [file.path, file.mtimeMs, file.size],
  );
  const isPass = status === 'pass';
  const isUsable = status === 'usable';
  const isReject = status === 'reject';
  const isCopy = /[\(_（](?:副本|\d+)[\)_）]/i.test(file.name);

  // IntersectionObserver：只加载可视区附近 600px 的视频，彻底避免 Chromium WebMediaPlayer 解码器耗尽导致黑屏
  useEffect(() => {
    const el = articleRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setInView(entry.isIntersecting);
        }
      },
      { root: null, rootMargin: '600px 0px', threshold: 0.01 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // 同组 4× 静音预览联播控制
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !inView) return;
    if (isCardHovering) return;
    if (groupPlaying) {
      v.loop = true;
      v.muted = true;
      v.playbackRate = 4;
      v.play().catch(() => {});
    } else {
      v.pause();
      if (v.readyState >= 1) {
        try {
          v.currentTime = 0.05;
        } catch {}
      }
      setProgress(0);
    }
  }, [groupPlaying, isCardHovering, inView]);

  const handleVideoMouseEnter = () => {
    setIsCardHovering(true);
    const v = videoRef.current;
    if (!v) return;
    startHoverVideoPlayback(v, hoverRate, hoverAudio);
  };

  const handleVideoMouseLeave = () => {
    setIsCardHovering(false);
    const v = videoRef.current;
    if (!v) return;
    if (groupPlaying) {
      if (activeHoverVideoEl === v) activeHoverVideoEl = null;
      v.muted = true;
      v.playbackRate = 4;
      v.play().catch(() => {});
    } else {
      stopHoverVideoPlayback(v);
      setProgress(0);
    }
  };

  const borderColor = isPass ? '#00ff66' : isUsable ? '#facc15' : isReject ? '#fb7185' : '#334155';
  const borderWidth = isPass || isUsable ? '2.5px' : '2px';
  const shadows: string[] = [];
  if (isPass) {
    shadows.push('0 0 14px rgba(0, 255, 102, 0.65)', 'inset 0 0 6px rgba(0, 255, 102, 0.25)');
  } else if (isUsable) {
    shadows.push('0 0 12px rgba(250, 204, 21, 0.55)', 'inset 0 0 6px rgba(250, 204, 21, 0.2)');
  } else if (isReject) {
    shadows.push('0 0 10px rgba(251, 113, 133, 0.35)');
  }
  if (isActive) {
    shadows.push('0 0 0 4px #60a5fa');
  }

  return (
    <article
      ref={articleRef}
      data-review-card={encodeURIComponent(file.path)}
      onClick={() => onActivate(file.path)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, file);
      }}
      style={{
        position: 'relative',
        width: cardWidth,
        flex: `0 0 ${cardWidth}px`,
        border: `${borderWidth} solid ${borderColor}`,
        borderRadius: 7,
        overflow: 'hidden',
        background: '#10121b',
        transition: 'border-color .15s, box-shadow .15s',
        boxShadow: shadows.length ? shadows.join(', ') : undefined,
        opacity: isReject && !isCardHovering ? 0.6 : 1,
      }}
    >
      {/* 左上角角标 */}
      <div
        style={{
          position: 'absolute',
          zIndex: 3,
          top: 6,
          left: 6,
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
          pointerEvents: 'none',
          maxWidth: 'calc(100% - 12px)',
        }}
      >
        {showPromptVersionBadge && promptVersion ? (
          <span
            title={`此视频使用的描述词版本：V${promptVersion}${finalPrompt ? `\n${finalPrompt}` : ''}`}
            style={{
              padding: '2px 7px',
              borderRadius: 4,
              background: getVersionBadgeColor(promptVersion),
              color: '#ffffff',
              fontSize: 11,
              fontWeight: 800,
              boxShadow: '0 2px 6px rgba(0, 0, 0, 0.45)',
              border: '1px solid rgba(255, 255, 255, 0.32)',
              pointerEvents: 'auto',
              cursor: 'help',
              alignSelf: 'flex-start',
            }}
          >
            🧬 V{promptVersion}
          </span>
        ) : null}
        {isPrePasteOldVideo && (
          <span
            title={prePasteTooltip}
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: 'linear-gradient(135deg, #d97706, #b45309)',
              color: '#fffbeb',
              fontSize: 10.5,
              fontWeight: 800,
              boxShadow: '0 2px 6px rgba(180, 83, 9, 0.65)',
              border: '1px solid rgba(253, 230, 138, 0.75)',
              pointerEvents: 'auto',
              cursor: 'help',
              lineHeight: 1.3,
            }}
          >
            {prePasteBadgeText || '⚠️ 误找回旧片·未重跑'}
          </span>
        )}
        {!isPrePasteOldVideo && isTrulyDoneInCurrentRow && (
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: 'linear-gradient(135deg, #0284c7, #0369a1)',
              color: '#ffffff',
              fontSize: 10.5,
              fontWeight: 800,
              boxShadow: '0 2px 6px rgba(2, 132, 199, 0.55)',
              border: '1px solid rgba(125, 211, 252, 0.65)',
            }}
          >
            ✨ 本表新生成
          </span>
        )}
        {(file.isRegenerated || (file.regenCount && file.regenCount > 0)) && (
          <span
            style={
              isPrePasteOldVideo
                ? {
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: 'rgba(51, 65, 85, 0.88)',
                    color: '#cbd5e1',
                    fontSize: 10.5,
                    fontWeight: 700,
                    border: '1px solid rgba(148, 163, 184, 0.45)',
                  }
                : {
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: 'linear-gradient(135deg, #0d9488, #0f766e)',
                    color: '#ffffff',
                    fontSize: 11,
                    fontWeight: 800,
                    boxShadow: '0 2px 6px rgba(13, 148, 136, 0.55)',
                    border: '1px solid rgba(94, 234, 212, 0.5)',
                  }
            }
          >
            {isPrePasteOldVideo
              ? `🕒 历史曾重跑${(file.regenCount || 0) > 1 ? ` ×${file.regenCount}` : ''}`
              : `🔁 重生成${(file.regenCount || 0) > 1 ? ` ×${file.regenCount}` : ''}`}
          </span>
        )}
        {isCopy && (
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: '#8b5cf6',
              color: '#ffffff',
              fontSize: 11,
              fontWeight: 700,
              boxShadow: '0 2px 6px rgba(139,92,246,0.5)',
            }}
          >
            📑 副本
          </span>
        )}
        {isReject && (
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: '#e11d48',
              color: '#ffffff',
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            ✕ 已淘汰
          </span>
        )}
      </div>

      {/* 9:16 画面区域（自动兼容视频与生成图片） */}
      {inView ? (
        isImageMediaPath(file.path) ? (
          <img
            key={src}
            src={src}
            alt={file.name}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth && img.naturalHeight) {
                setResolution(`${img.naturalWidth}×${img.naturalHeight}`);
              }
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenPreview(file);
            }}
            style={{
              display: 'block',
              width: '100%',
              aspectRatio: '9 / 16',
              objectFit: 'contain',
              background: '#000',
              cursor: 'pointer',
            }}
          />
        ) : (
          <video
            key={src}
            ref={videoRef}
            src={src}
            preload="auto"
            muted
            playsInline
            onMouseEnter={handleVideoMouseEnter}
            onMouseLeave={handleVideoMouseLeave}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenPreview(file);
            }}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.videoWidth && v.videoHeight) {
                setResolution(`${v.videoWidth}×${v.videoHeight}`);
              }
              // 确保首帧立刻解码显示出来，绝不黑屏
              if (v.paused && v.currentTime === 0) {
                try {
                  v.currentTime = 0.05;
                } catch {}
              }
            }}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              if (Number.isFinite(v.duration) && v.duration > 0) {
                setProgress(v.currentTime / v.duration);
              }
            }}
            style={{
              display: 'block',
              width: '100%',
              aspectRatio: '9 / 16',
              objectFit: 'cover',
              background: '#000',
              cursor: 'pointer',
            }}
          />
        )
      ) : (
        <div
          style={{
            width: '100%',
            aspectRatio: '9 / 16',
            background: '#05070a',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#475569',
            fontSize: 12,
          }}
        >
          加载中…
        </div>
      )}

      {/* VideoKit 同款 6px 播放进度条 */}
      <progress
        max={1}
        value={progress}
        style={{
          display: 'block',
          width: '100%',
          height: 6,
          pointerEvents: 'none',
          accentColor: '#60a5fa',
          margin: 0,
        }}
      />

      {/* 画面下方信息区（受总开关及「文件名字 / 文案内容 / 最终描述词」独立开关控制） */}
      {showCardInfo && (showFileName || showScriptText || showFinalPrompt) && (
        <div
          onDoubleClick={(e) => e.stopPropagation()}
          style={{
            padding: '5px 6px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            userSelect: 'text',
          }}
        >
          {showFileName && (
            <div
              title={`${file.name}\n右键可打开菜单（在访达中定位、复制文件名、标为淘汰等）`}
              style={{
                fontSize: 10,
                color: '#e2e8f0',
                whiteSpace: 'normal',
                wordBreak: 'break-all',
                lineHeight: 1.35,
              }}
            >
              {file.name}{' '}
              {resolution ? <span style={{ color: '#94a3b8' }}>{resolution}</span> : null}
            </div>
          )}

          {showScriptText && (
            <div
              title={
                scriptText
                  ? `文案内容：\n${scriptText}`
                  : finalPrompt
                    ? '当前描述词中未识别到独立台词引号/标记，可开启「最终描述词」查看完整内容'
                    : '当前视频未匹配到对应的任务行文案'
              }
              style={{
                padding: '4px 6px',
                borderRadius: 4,
                background: 'rgba(14, 116, 144, 0.16)',
                borderLeft: '2.5px solid #38bdf8',
                fontSize: 11.5,
                color: scriptText ? '#f8fafc' : '#64748b',
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  marginRight: 5,
                  padding: '0 4px',
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontWeight: 700,
                  lineHeight: 1.4,
                  background: 'rgba(56, 189, 248, 0.2)',
                  color: '#7dd3fc',
                  verticalAlign: 'baseline',
                }}
              >
                文案
              </span>
              {scriptText || (finalPrompt ? '（未提取到独立文案，可点开最终描述词）' : '（无关联文案）')}
            </div>
          )}

          {showFinalPrompt && (
            <div
              title={finalPrompt || '当前视频未匹配到对应的任务描述词'}
              style={{
                padding: '4px 6px',
                borderRadius: 4,
                background: 'rgba(30, 41, 59, 0.78)',
                borderLeft: '2.5px solid #a78bfa',
                fontSize: 10.5,
                color: finalPrompt ? '#cbd5e1' : '#64748b',
                lineHeight: 1.4,
                maxHeight: 130,
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  marginRight: 5,
                  padding: '0 4px',
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontWeight: 700,
                  lineHeight: 1.4,
                  background: 'rgba(167, 139, 250, 0.22)',
                  color: '#ddd6fe',
                  verticalAlign: 'baseline',
                }}
              >
                {showPromptVersionBadge && promptVersion ? `V${promptVersion} 描述词` : '最终描述词'}
              </span>
              {finalPrompt || '（无关联描述词）'}
            </div>
          )}
        </div>
      )}

      {/* VideoKit 同款底部双大按钮：✓ 合格 | △ 勉强（40px 高，大字易点；未标记默认视为不合格） */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
          borderTop: '1px solid #1e293b',
        }}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSetStatus(file.path, isPass ? undefined : 'pass');
          }}
          style={{
            minHeight: 40,
            border: 0,
            borderRight: '1px solid #1e293b',
            cursor: 'pointer',
            fontSize: 13,
            letterSpacing: 0.5,
            transition: 'all .15s',
            ...(isPass
              ? {
                  background: 'linear-gradient(180deg, #16a34a 0%, #15803d 100%)',
                  color: '#ffffff',
                  fontWeight: 900,
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.4), 0 0 10px rgba(34,197,94,0.5)',
                  opacity: 1,
                }
              : {
                  background: 'rgba(20, 83, 45, 0.22)',
                  color: '#86efac',
                  fontWeight: 700,
                  opacity: 0.8,
                }),
          }}
        >
          ✓ 合格
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSetStatus(file.path, isUsable ? undefined : 'usable');
          }}
          style={{
            minHeight: 40,
            border: 0,
            cursor: 'pointer',
            fontSize: 13,
            letterSpacing: 0.5,
            transition: 'all .15s',
            ...(isUsable
              ? {
                  background: 'linear-gradient(180deg, #eab308 0%, #ca8a04 100%)',
                  color: '#ffffff',
                  fontWeight: 900,
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.4), 0 0 10px rgba(234,179,8,0.5)',
                  opacity: 1,
                }
              : {
                  background: 'rgba(161, 98, 7, 0.2)',
                  color: '#fde047',
                  fontWeight: 700,
                  opacity: 0.8,
                }),
          }}
        >
          △ 勉强
        </button>
      </div>
    </article>
  );
});

/**
 * 原位占位卡片（与 VKVideoCard 同宽、同 9:16 比例）：
 * 无论「按文件夹分组」还是「按文件名分组」，当某个序号的片段已移入「不合格」目录或尚未生成视频时，
 * 直接在该片段原本应该所处的位置（如 片段15 与 片段17 之间）原位展示，不再被拆到末尾独立区域。
 */
const InPlaceProblemCard = React.memo(function InPlaceProblemCard({
  segmentLabel,
  suiteName,
  row,
  cardWidth,
  hoverRate,
  hoverAudio,
  showCardInfo,
  showFileName,
  showScriptText,
  showFinalPrompt,
  scriptText,
  finalPrompt,
  onToggleMarkRegen,
  onDirectRegenerate,
  onEditRow,
  onRescueRejected,
  onOpenPreview,
  onLocateRejected,
}: {
  segmentLabel: string;
  suiteName: string;
  row?: FlowRow;
  cardWidth: number;
  hoverRate: number;
  hoverAudio: boolean;
  showCardInfo: boolean;
  showFileName: boolean;
  showScriptText: boolean;
  showFinalPrompt: boolean;
  scriptText?: string;
  finalPrompt?: string;
  onToggleMarkRegen: (row: FlowRow) => void;
  onDirectRegenerate: (row: FlowRow) => void;
  onEditRow: (row: FlowRow) => void;
  onRescueRejected: (row: FlowRow) => void;
  onOpenPreview: (file: ScannedVideoFile) => void;
  onLocateRejected: (filePath: string) => void;
}) {
  const isMovedRejected = isRowMovedToRejected(row);
  const rowMarked = isRowMarkedForRegen(row);
  const rowRunning = isRowRegeneratingNow(row);
  const rejectedPath = row?.rejectedOutputPath || '';
  const rejectedFileName = rejectedPath ? rejectedPath.split(/[/\\]/).pop() || '' : '';
  const displayName =
    rejectedFileName || (row?.groupName ? `${row.groupName}.mp4` : `${suiteName} - ${segmentLabel}`);

  const borderColor = rowRunning
    ? '#3b82f6'
    : rowMarked
      ? '#a855f7'
      : isMovedRejected
        ? '#fb7185'
        : '#f87171';

  return (
    <article
      style={{
        position: 'relative',
        width: cardWidth,
        flex: `0 0 ${cardWidth}px`,
        border: `2px ${rowRunning ? 'solid' : 'dashed'} ${borderColor}`,
        borderRadius: 7,
        overflow: 'hidden',
        background: '#10121b',
        boxShadow: isMovedRejected
          ? '0 0 10px rgba(251, 113, 133, 0.25)'
          : '0 0 10px rgba(248, 113, 113, 0.22)',
      }}
    >
      {/* 左上角状态角标 */}
      <div
        style={{
          position: 'absolute',
          zIndex: 3,
          top: 6,
          left: 6,
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
          pointerEvents: 'none',
        }}
      >
        <span
          style={{
            padding: '2px 6px',
            borderRadius: 4,
            background: isMovedRejected ? '#be123c' : '#b91c1c',
            color: '#ffffff',
            fontSize: 11,
            fontWeight: 800,
            boxShadow: '0 2px 6px rgba(0, 0, 0, 0.45)',
          }}
        >
          {isMovedRejected ? '🗑️ 在「不合格」' : '⚠️ 缺失未生成'}
        </span>
        {rowRunning && (
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: '#2563eb',
              color: '#ffffff',
              fontSize: 10.5,
              fontWeight: 800,
            }}
          >
            🔄 重生成中…
          </span>
        )}
        {!rowRunning && rowMarked && (
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 4,
              background: '#7c3aed',
              color: '#ffffff',
              fontSize: 10.5,
              fontWeight: 800,
            }}
          >
            ⏳ 已标待生成
          </span>
        )}
      </div>

      {/* 9:16 画面区：不合格目录已有成片时直接原位可悬停播放；未生成时显示同尺寸缺失占位 */}
      {rejectedPath ? (
        <div
          style={{ position: 'relative', width: '100%', aspectRatio: '9 / 16', background: '#000' }}
          title="悬停倍速预览已淘汰成片 · 双击打开大窗原声预览"
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onOpenPreview({
              path: rejectedPath,
              name: rejectedFileName || row?.groupName || segmentLabel,
              relativePath: rejectedPath,
              suiteName,
              segmentKey: normalizeSegmentKey(row?.groupName || segmentLabel),
              mtimeMs: row?.updatedAt || Date.now(),
              size: 0,
            });
          }}
        >
          {isImageMediaPath(rejectedPath) ? (
            <img
              key={`${rejectedPath}_${row?.updatedAt || 0}`}
              src={mediaUrl(rejectedPath, row?.updatedAt)}
              alt={rejectedFileName || segmentLabel}
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                background: '#000',
                cursor: 'pointer',
                opacity: 0.85,
              }}
            />
          ) : (
            <video
              key={`${rejectedPath}_${row?.updatedAt || 0}`}
              src={mediaUrl(rejectedPath, row?.updatedAt)}
              preload="auto"
              loop
              playsInline
              muted={!hoverAudio}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.paused && v.currentTime === 0) {
                  try {
                    v.currentTime = 0.05;
                  } catch {}
                }
              }}
              onMouseEnter={(e) => {
                startHoverVideoPlayback(e.currentTarget, hoverRate, hoverAudio);
              }}
              onMouseLeave={(e) => {
                stopHoverVideoPlayback(e.currentTarget);
              }}
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                cursor: 'pointer',
                opacity: 0.85,
              }}
            />
          )}
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              padding: '4px 6px',
              background: 'linear-gradient(180deg, transparent, rgba(136, 19, 55, 0.9))',
              color: '#ffe4e6',
              fontSize: 10.5,
              fontWeight: 700,
              textAlign: 'center',
              pointerEvents: 'none',
            }}
          >
            🗑️ 已移入「不合格」目录
          </div>
        </div>
      ) : (
        <div
          style={{
            width: '100%',
            aspectRatio: '9 / 16',
            background: isMovedRejected
              ? 'linear-gradient(180deg, rgba(136, 19, 55, 0.35), rgba(15, 23, 42, 0.96))'
              : 'linear-gradient(180deg, rgba(127, 29, 29, 0.35), rgba(15, 23, 42, 0.96))',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '12px 10px',
            textAlign: 'center',
            gap: 8,
          }}
        >
          <span style={{ fontSize: 28 }}>{isMovedRejected ? '🗑️' : '🚨'}</span>
          <strong style={{ fontSize: 13, color: isMovedRejected ? '#fda4af' : '#fca5a5' }}>
            {segmentLabel}
          </strong>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 4,
              fontSize: 11,
              fontWeight: 700,
              background: rowRunning
                ? 'rgba(37, 99, 235, 0.25)'
                : row?.status === 'failed'
                  ? 'rgba(239, 68, 68, 0.25)'
                  : 'rgba(245, 158, 11, 0.18)',
              color: rowRunning ? '#93c5fd' : row?.status === 'failed' ? '#fca5a5' : '#fde68a',
              border: '1px solid rgba(255, 255, 255, 0.12)',
              wordBreak: 'break-word',
            }}
          >
            {rowRunning
              ? '🔄 正在后台生成中…'
              : isMovedRejected
                ? '成片已移入「不合格」'
                : row?.status === 'failed'
                  ? `❌ 生成失败${row.message ? `：${row.message}` : ''}`
                  : row
                    ? '⏳ 尚未生成视频'
                    : '📂 文件夹缺少此序号成片'}
          </span>
          {row?.imageName && (
            <div
              style={{
                fontSize: 10.5,
                color: '#94a3b8',
                wordBreak: 'break-all',
                lineHeight: 1.35,
              }}
            >
              🖼️ {row.imageName}
            </div>
          )}
        </div>
      )}

      {/* 画面下方信息区（与正常视频卡完全一致，受顶部总开关与 3 个子开关控制） */}
      {showCardInfo && (showFileName || showScriptText || showFinalPrompt) && (
        <div
          onDoubleClick={(e) => e.stopPropagation()}
          style={{
            padding: '5px 6px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            userSelect: 'text',
            borderTop: '1px solid #1e293b',
          }}
        >
          {showFileName && (
            <div
              title={displayName}
              style={{
                fontSize: 10,
                color: isMovedRejected ? '#fda4af' : '#fca5a5',
                whiteSpace: 'normal',
                wordBreak: 'break-all',
                lineHeight: 1.35,
              }}
            >
              {displayName}
            </div>
          )}

          {showScriptText && (
            <div
              title={scriptText ? `文案内容：\n${scriptText}` : undefined}
              style={{
                padding: '4px 6px',
                borderRadius: 4,
                background: 'rgba(14, 116, 144, 0.16)',
                borderLeft: '2.5px solid #38bdf8',
                fontSize: 11.5,
                color: scriptText ? '#f8fafc' : '#64748b',
                lineHeight: 1.45,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  marginRight: 5,
                  padding: '0 4px',
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontWeight: 700,
                  lineHeight: 1.4,
                  background: 'rgba(56, 189, 248, 0.2)',
                  color: '#7dd3fc',
                }}
              >
                文案
              </span>
              {scriptText || (finalPrompt ? '（未提取到独立文案，可点开最终描述词）' : '（无关联文案）')}
            </div>
          )}

          {showFinalPrompt && (
            <div
              title={finalPrompt || undefined}
              style={{
                padding: '4px 6px',
                borderRadius: 4,
                background: 'rgba(30, 41, 59, 0.78)',
                borderLeft: '2.5px solid #a78bfa',
                fontSize: 10.5,
                color: finalPrompt ? '#cbd5e1' : '#64748b',
                lineHeight: 1.4,
                maxHeight: 130,
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  marginRight: 5,
                  padding: '0 4px',
                  borderRadius: 3,
                  fontSize: 9.5,
                  fontWeight: 700,
                  lineHeight: 1.4,
                  background: 'rgba(167, 139, 250, 0.22)',
                  color: '#ddd6fe',
                }}
              >
                {(() => {
                  const { versions, activeVersion } = getRowPromptVersions(row);
                  return versions.length >= 2 || activeVersion > 1 ? `V${activeVersion} 描述词` : '最终描述词';
                })()}
              </span>
              {finalPrompt || '（无关联描述词）'}
            </div>
          )}
        </div>
      )}

      {/* 底部快捷操作区 */}
      {row && (
        <div style={{ borderTop: '1px solid #1e293b', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
            <button
              type="button"
              disabled={rowRunning}
              onClick={(e) => {
                e.stopPropagation();
                onDirectRegenerate(row);
              }}
              style={{
                minHeight: 34,
                border: 0,
                borderRight: '1px solid #1e293b',
                cursor: rowRunning ? 'default' : 'pointer',
                fontSize: 11.5,
                fontWeight: 800,
                background: rowRunning
                  ? '#1d4ed8'
                  : 'linear-gradient(180deg, #f97316 0%, #ea580c 100%)',
                color: '#ffffff',
              }}
            >
              {rowRunning ? '🔄 生成中…' : isMovedRejected ? '🚀 立即重跑' : '🚀 立即生成'}
            </button>
            <button
              type="button"
              disabled={rowRunning}
              onClick={(e) => {
                e.stopPropagation();
                onToggleMarkRegen(row);
              }}
              style={{
                minHeight: 34,
                border: 0,
                cursor: rowRunning ? 'default' : 'pointer',
                fontSize: 11.5,
                fontWeight: 700,
                background: rowMarked ? '#6d28d9' : 'rgba(245, 158, 11, 0.18)',
                color: rowMarked ? '#ffffff' : '#fde68a',
              }}
            >
              {rowMarked ? '⏳ 取消待生' : '⏳ 标待生成'}
            </button>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMovedRejected
                ? rejectedPath
                  ? '1fr 1fr auto'
                  : '1fr 1fr'
                : '1fr',
              borderTop: '1px solid #1e293b',
            }}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onEditRow(row);
              }}
              style={{
                minHeight: 28,
                border: 0,
                borderRight: isMovedRejected ? '1px solid #1e293b' : 0,
                cursor: 'pointer',
                fontSize: 11,
                background: 'rgba(59, 130, 246, 0.14)',
                color: '#93c5fd',
                fontWeight: 600,
              }}
            >
              ✏️ 改词重跑
            </button>
            {isMovedRejected && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRescueRejected(row);
                }}
                title="将视频从「不合格」文件夹移回原套文件夹，并标为「✓ 合格」"
                style={{
                  minHeight: 28,
                  border: 0,
                  borderRight: rejectedPath ? '1px solid #1e293b' : 0,
                  cursor: 'pointer',
                  fontSize: 11,
                  background: 'rgba(22, 163, 74, 0.22)',
                  color: '#86efac',
                  fontWeight: 700,
                }}
              >
                ✓ 救回合格
              </button>
            )}
            {isMovedRejected && rejectedPath && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onLocateRejected(rejectedPath);
                }}
                title="在访达中定位不合格文件"
                style={{
                  minHeight: 28,
                  padding: '0 7px',
                  border: 0,
                  cursor: 'pointer',
                  fontSize: 11,
                  background: 'rgba(255, 255, 255, 0.06)',
                  color: '#cbd5e1',
                }}
              >
                📂
              </button>
            )}
          </div>
        </div>
      )}
    </article>
  );
});

// ── VideoKit 审核报告候选缩略图缓存与顺序生成器（1:1 复刻 batchCutGenThumb + hydrateVisualReviewReportThumbnails） ──
const reportThumbCache = new Map<string, string>();
let reportThumbQueue: Promise<void> = Promise.resolve();

function generateSingleReportThumb(file: ScannedVideoFile): Promise<string> {
  const cacheKey = `${file.path}::${file.mtimeMs || 0}`;
  const cached = reportThumbCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);

  return new Promise<string>((resolve) => {
    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    const src = mediaUrl(file.path, file.mtimeMs);
    video.src = src;

    let settled = false;
    const finish = (val: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      if (val) {
        reportThumbCache.set(cacheKey, val);
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(''), 4000);

    video.addEventListener(
      'loadeddata',
      () => {
        try {
          video.currentTime = Math.min(1, (video.duration || 0) * 0.1 || 0.08);
        } catch {
          finish('');
        }
      },
      { once: true },
    );

    video.addEventListener(
      'seeked',
      () => {
        try {
          const canvas = document.createElement('canvas');
          const sourceW = Math.max(1, video.videoWidth || 320);
          const sourceH = Math.max(1, video.videoHeight || 180);
          const scale = Math.min(240 / sourceW, 240 / sourceH);
          const w = Math.max(1, Math.round(sourceW * scale));
          const h = Math.max(1, Math.round(sourceH * scale));
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(video, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
            canvas.width = 0;
            canvas.height = 0;
            finish(dataUrl);
            return;
          }
        } catch {}
        finish('');
      },
      { once: true },
    );

    video.addEventListener('error', () => finish(''), { once: true });
  });
}

function enqueueReportThumb(file: ScannedVideoFile): Promise<string> {
  const cacheKey = `${file.path}::${file.mtimeMs || 0}`;
  const cached = reportThumbCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const next = reportThumbQueue.then(() => generateSingleReportThumb(file));
  reportThumbQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

const ReportCandidateThumb: React.FC<{ file: ScannedVideoFile }> = React.memo(({ file }) => {
  const cacheKey = `${file.path}::${file.mtimeMs || 0}`;
  const [thumbUrl, setThumbUrl] = useState<string>(() => reportThumbCache.get(cacheKey) || '');
  const [fallbackVideo, setFallbackVideo] = useState<boolean>(false);
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [inView, setInView] = useState<boolean>(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setInView(true);
          }
        }
      },
      { root: null, rootMargin: '300px 0px', threshold: 0.01 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!inView) return;
    const existing = reportThumbCache.get(cacheKey);
    if (existing) {
      setThumbUrl(existing);
      return;
    }
    let cancelled = false;
    enqueueReportThumb(file).then((url) => {
      if (cancelled) return;
      if (url) {
        setThumbUrl(url);
      } else {
        setFallbackVideo(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [inView, file, cacheKey]);

  if (isImageMediaPath(file.path)) {
    return (
      <img
        src={mediaUrl(file.path, file.mtimeMs)}
        alt={file.name}
        style={{
          display: 'block',
          width: 'auto',
          height: 50,
          maxWidth: 118,
          margin: '0 auto',
          objectFit: 'contain',
          background: '#000',
        }}
      />
    );
  }

  if (thumbUrl) {
    return (
      <img
        src={thumbUrl}
        alt={file.name}
        style={{
          display: 'block',
          width: 'auto',
          height: 50,
          maxWidth: 118,
          margin: '0 auto',
          objectFit: 'contain',
          background: '#000',
        }}
      />
    );
  }

  if (fallbackVideo && inView) {
    return (
      <video
        src={mediaUrl(file.path, file.mtimeMs)}
        preload="metadata"
        muted
        playsInline
        onLoadedMetadata={(e) => {
          try {
            e.currentTarget.currentTime = 0.05;
          } catch {}
        }}
        style={{
          display: 'block',
          width: 'auto',
          height: 50,
          maxWidth: 118,
          margin: '0 auto',
          objectFit: 'contain',
          background: '#000',
          pointerEvents: 'none',
        }}
      />
    );
  }

  return (
    <span
      ref={hostRef}
      style={{
        display: 'grid',
        placeItems: 'center',
        width: '100%',
        height: 50,
        background: '#05070a',
        color: '#94a3b8',
        fontSize: 9,
      }}
    >
      加载缩略图
    </span>
  );
});

export interface VisualReviewModalProps {
  open: boolean;
  onClose: () => void;
  outputDir: string;
  initialReviewDir?: string;
  vkBatchGroups?: string[];
  rows: FlowRow[];
  running: boolean;
  onSelectAndFocusRows: (rowIds: string[]) => void;
  onPushToVk?: (opts?: {
    scope?: 'all' | 'suite' | 'selected' | 'approved';
    suiteName?: string;
    rowIds?: string[];
    folderMode?: 'suite' | 'selected_assets';
    autoAnalyze?: boolean;
  }) => void;
}

export const VisualReviewModal: React.FC<VisualReviewModalProps> = ({
  open,
  onClose,
  outputDir,
  initialReviewDir,
  vkBatchGroups = [],
  rows,
  running,
  onSelectAndFocusRows,
  onPushToVk,
}) => {
  const [loading, setLoading] = useState(false);
  const [excludeVkGroups, setExcludeVkGroups] = useState(false);
  const [customDir, setCustomDir] = useState<string>('');
  useEffect(() => {
    if (initialReviewDir) setCustomDir(initialReviewDir);
  }, [initialReviewDir]);
  const [onlyCurrentTasks, setOnlyCurrentTasks] = useState<boolean>(true);
  const [includeOldVersions] = useState(false);
  const [rootDir, setRootDir] = useState('');
  const [batchName, setBatchName] = useState('');
  const [files, setFiles] = useState<ScannedVideoFile[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ReviewStatus>>({});
  const [scanMeta, setScanMeta] = useState<{
    filteredToCurrentTasks: boolean;
    matchedTaskCount: number;
    totalInDirCount: number;
  }>({ filteredToCurrentTasks: true, matchedTaskCount: 0, totalInDirCount: 0 });

  // 与 VideoKit 100% 一致的 visualReviewState 状态
  const [view, setView] = useState<'review' | 'pass'>('review');
  const [groupingMode, setGroupingMode] = useState<'name' | 'folder'>('name');
  const [suiteGroupingModes, setSuiteGroupingModes] = useState<Record<string, 'name' | 'folder'>>(
    {},
  );
  const [numericSuffix, setNumericSuffix] = useState<boolean>(false);
  const [suiteQuery, setSuiteQuery] = useState('');
  const [suiteNeedsReviewOnly, setSuiteNeedsReviewOnly] = useState(false);
  const [suiteApprovedOnly, setSuiteApprovedOnly] = useState(false);
  const [suiteHasVideoOnly, setSuiteHasVideoOnly] = useState(false);
  const [groupNeedsReviewOnly, setGroupNeedsReviewOnly] = useState(false);
  const [vkReturnedOnly, setVkReturnedOnly] = useState(false);
  const [rejectedMovedOnly, setRejectedMovedOnly] = useState(false);
  const [markedRegenOnly, setMarkedRegenOnly] = useState(false);
  const [regeneratedOnly, setRegeneratedOnly] = useState(false);
  const [prePasteOldOnly, setPrePasteOldOnly] = useState(false);
  const [hoverRate, setHoverRate] = useState<number>(2);
  const [hoverAudio, setHoverAudio] = useState<boolean>(true);
  const [groupHoverPreview, setGroupHoverPreview] = useState<boolean>(true); // VideoKit 默认开启同组 4× 静音联播
  const [cardWidth, setCardWidth] = useState<number>(210);
  // 画面下方文字信息显示开关：总开关及三个独立子项，默认显示并记住用户选择。
  const [cardInfoMaster, setCardInfoMaster] = useState<boolean>(
    () => localStorage.getItem('flowPool_vr_cardInfoMaster') !== '0',
  );
  const [showCardFileName, setShowCardFileName] = useState<boolean>(
    () => localStorage.getItem('flowPool_vr_showCardFileName') !== '0',
  );
  const [showCardScript, setShowCardScript] = useState<boolean>(
    () => localStorage.getItem('flowPool_vr_showCardScript') !== '0',
  );
  const [showCardPrompt, setShowCardPrompt] = useState<boolean>(
    () => localStorage.getItem('flowPool_vr_showCardPrompt') !== '0',
  );

  const handleToggleCardInfoMaster = useCallback(
    (next: boolean) => {
      setCardInfoMaster(next);
      localStorage.setItem('flowPool_vr_cardInfoMaster', next ? '1' : '0');
      if (next && !showCardFileName && !showCardScript && !showCardPrompt) {
        setShowCardFileName(true);
        setShowCardScript(true);
        localStorage.setItem('flowPool_vr_showCardFileName', '1');
        localStorage.setItem('flowPool_vr_showCardScript', '1');
      }
    },
    [showCardFileName, showCardScript, showCardPrompt],
  );

  const handleToggleCardInfoItem = useCallback(
    (item: 'fileName' | 'script' | 'prompt') => {
      if (!cardInfoMaster) {
        setCardInfoMaster(true);
        localStorage.setItem('flowPool_vr_cardInfoMaster', '1');
        if (item === 'fileName') {
          setShowCardFileName(true);
          localStorage.setItem('flowPool_vr_showCardFileName', '1');
        } else if (item === 'script') {
          setShowCardScript(true);
          localStorage.setItem('flowPool_vr_showCardScript', '1');
        } else {
          setShowCardPrompt(true);
          localStorage.setItem('flowPool_vr_showCardPrompt', '1');
        }
        return;
      }
      if (item === 'fileName') {
        setShowCardFileName((prev) => {
          const next = !prev;
          localStorage.setItem('flowPool_vr_showCardFileName', next ? '1' : '0');
          return next;
        });
      } else if (item === 'script') {
        setShowCardScript((prev) => {
          const next = !prev;
          localStorage.setItem('flowPool_vr_showCardScript', next ? '1' : '0');
          return next;
        });
      } else {
        setShowCardPrompt((prev) => {
          const next = !prev;
          localStorage.setItem('flowPool_vr_showCardPrompt', next ? '1' : '0');
          return next;
        });
      }
    },
    [cardInfoMaster],
  );
  const [preserveSelectedHierarchy, setPreserveSelectedHierarchy] = useState<boolean>(true);
  const [preserveRejectHierarchy, setPreserveRejectHierarchy] = useState<boolean>(true);
  const [collapsedSuites, setCollapsedSuites] = useState<Record<string, boolean>>({});
  const [activePath, setActivePath] = useState<string>('');
  const [playingGroupKey, setPlayingGroupKey] = useState<string | null>(null);

  // 右键上下文菜单（与 VideoKit visualReviewShowContextMenu 一致）
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    file: ScannedVideoFile;
  } | null>(null);

  // VideoKit「📋 当前审核报告」弹窗状态与共享悬浮解码器预览状态
  const [reportOpen, setReportOpen] = useState(false);
  const [reportFilter, setReportFilter] = useState<'all' | 'failed' | 'passed'>('all');
  const [reportHoverPreview, setReportHoverPreview] = useState<{
    file: ScannedVideoFile;
    left: number;
    top: number;
  } | null>(null);
  const reportPreviewVideoRef = useRef<HTMLVideoElement | null>(null);

  // 独立视频放大预览弹窗
  const [previewFile, setPreviewFile] = useState<ScannedVideoFile | null>(null);

  // 单段修改描述词/图片名 或 拆分新增片段弹窗
  const [editingRow, setEditingRow] = useState<{
    row: FlowRow;
    prompt: string;
    spokenScript?: string;
    imageName: string;
    imagePath?: string;
    groupName: string;
    isSplitNew?: boolean;
    keepOldVideo?: boolean;
    targetVersion?: number;
  } | null>(null);
  // 审核界面按片段展开「多版本描述词对照」面板
  const [expandedVersionCompareKeys, setExpandedVersionCompareKeys] = useState<Record<string, boolean>>({});

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadReviewData = useCallback(
    async (targetDir = customDir || outputDir, filterCurrent = onlyCurrentTasks) => {
      if (!targetDir) return;
      setLoading(true);
      try {
        const res = await IPC.send('flowPoolVisualReviewScan', targetDir, filterCurrent, includeOldVersions);
        setRootDir(res.rootDir);
        setBatchName(res.batchName);
        setFiles(res.files || []);
        setStatuses(res.statuses || {});
        setScanMeta({
          filteredToCurrentTasks: Boolean(res.filteredToCurrentTasks),
          matchedTaskCount: res.matchedTaskCount ?? (res.files?.length || 0),
          totalInDirCount: res.totalInDirCount ?? (res.files?.length || 0),
        });
      } catch (e: any) {
        message.error(e?.message || String(e));
      } finally {
        setLoading(false);
      }
    },
    [customDir, outputDir, onlyCurrentTasks, includeOldVersions],
  );

  useEffect(() => {
    if (open && (customDir || outputDir)) {
      loadReviewData(customDir || outputDir, onlyCurrentTasks);
    }
  }, [open, customDir, outputDir, onlyCurrentTasks, loadReviewData]);

  // 当后台有片段新生成完成或重生成出新版本时，才自动刷新审核目录文件列表，实时显示新视频与「🔁 已重新生成」标记；
  // 单纯将已有片段标记为待生成/重新生成（done -> pending）或取消标记（版本未变）不触发全量磁盘扫描
  const doneVersionMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of rows) {
      if (r.status === 'done' || r.status === 'generated') {
        map.set(r.id, `${r.outputPath || ''}:${r.regenCount || 0}`);
      }
    }
    return map;
  }, [rows]);
  const seenDoneVersionRef = useRef<Map<string, string>>(new Map());
  const hasInitDoneVersionRef = useRef(false);
  useEffect(() => {
    if (!open) {
      seenDoneVersionRef.current = new Map(doneVersionMap);
      hasInitDoneVersionRef.current = false;
      return;
    }
    if (!hasInitDoneVersionRef.current) {
      seenDoneVersionRef.current = new Map(doneVersionMap);
      hasInitDoneVersionRef.current = true;
      return;
    }
    let hasNewOrUpdatedDone = false;
    for (const [id, sig] of doneVersionMap.entries()) {
      if (seenDoneVersionRef.current.get(id) !== sig) {
        hasNewOrUpdatedDone = true;
        seenDoneVersionRef.current.set(id, sig);
      }
    }
    if (hasNewOrUpdatedDone) {
      loadReviewData(customDir || outputDir, onlyCurrentTasks);
    }
  }, [open, doneVersionMap, customDir, outputDir, onlyCurrentTasks, loadReviewData]);

  const [scriptStoreVer, setScriptStoreVer] = useState(0);
  useEffect(() => {
    const onScriptStoreChange = () => setScriptStoreVer((v) => v + 1);
    window.addEventListener(SPOKEN_SCRIPT_EVENT, onScriptStoreChange);
    return () => window.removeEventListener(SPOKEN_SCRIPT_EVENT, onScriptStoreChange);
  }, []);

  // 点击空白处关闭右键菜单
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [contextMenu]);

  const persistStatuses = useCallback(
    (nextStatuses: Record<string, ReviewStatus>, curRoot = rootDir, curBatch = batchName) => {
      if (!curRoot) return;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        IPC.send('flowPoolVisualReviewSave', {
          rootDir: curRoot,
          batchName: curBatch,
          statuses: nextStatuses,
        }).catch(() => {});
      }, 250);
    },
    [rootDir, batchName],
  );

  // 仅当存在未落盘的防抖保存任务时才立即同步保存，避免每次点标记/重生成都阻塞等待全量保存与广播
  const flushPendingStatusesSave = useCallback(async () => {
    if (!saveTimerRef.current || !rootDir) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    await IPC.send('flowPoolVisualReviewSave', {
      rootDir,
      batchName,
      statuses,
    }).catch(() => {});
  }, [rootDir, batchName, statuses]);

  const handleCardContextMenu = useCallback((e: React.MouseEvent, file: ScannedVideoFile) => {
    setContextMenu({ x: e.clientX, y: e.clientY, file });
  }, []);

  const handleSetFileStatus = useCallback(
    (filePath: string, next?: ReviewStatus) => {
      setStatuses((prev) => {
        const copy = { ...prev };
        if (!next) delete copy[filePath];
        else copy[filePath] = next;
        persistStatuses(copy);
        return copy;
      });
    },
    [persistStatuses],
  );

  const handlePassGroup = useCallback(
    (groupFiles: ScannedVideoFile[], passAll: boolean) => {
      setStatuses((prev) => {
        const copy = { ...prev };
        for (const f of groupFiles) {
          if (passAll) copy[f.path] = 'pass';
          else delete copy[f.path];
        }
        persistStatuses(copy);
        return copy;
      });
    },
    [persistStatuses],
  );

  // 建立 FlowRow 映射字典，使每个视频片段组自动绑定对应的生成任务行
  const rowIndex = useMemo(() => {
    const bySuiteSeg = new Map<string, FlowRow>();
    const bySeg = new Map<string, FlowRow>();
    const byPath = new Map<string, FlowRow>();
    const scriptByRowId = new Map<string, string>();
    const rowOrderById = new Map<string, number>();
    rows.forEach((r, idx) => {
      rowOrderById.set(r.id, idx);
      if (r.outputPath) byPath.set(r.outputPath.normalize('NFC'), r);
      if (Array.isArray(r.outputPaths)) {
        for (const p of r.outputPaths) {
          if (p) byPath.set(p.normalize('NFC'), r);
        }
      }
      const ssk = normalizeSuiteSegmentKey(r.groupName);
      if (ssk && !bySuiteSeg.has(ssk)) bySuiteSeg.set(ssk, r);
      const sk = normalizeSegmentKey(r.groupName);
      if (sk && !bySeg.has(sk)) bySeg.set(sk, r);
      scriptByRowId.set(r.id, getEffectiveSpokenScript(r));
    });
    return { bySuiteSeg, bySeg, byPath, scriptByRowId, rowOrderById };
  }, [rows, scriptStoreVer]);

  const resolveRowInfoFromRow = useCallback(
    (matched?: FlowRow) => {
      if (!matched) return { scriptText: '', finalPrompt: '' };
      return {
        scriptText: rowIndex.scriptByRowId.get(matched.id) ?? '',
        finalPrompt: String(matched.prompt || '').trim(),
      };
    },
    [rowIndex],
  );

  const resolveCardRowInfo = useCallback(
    (file: ScannedVideoFile, fallbackRow?: FlowRow) => {
      const ssk = normalizeSuiteSegmentKey(file.relativePath || file.name);
      const matched =
        rowIndex.byPath.get(file.path.normalize('NFC')) ||
        (ssk ? rowIndex.bySuiteSeg.get(ssk) : undefined) ||
        (file.segmentKey ? rowIndex.bySeg.get(file.segmentKey) : undefined) ||
        fallbackRow;
      const info = resolveRowInfoFromRow(matched);
      const videoPromptRec = resolveVideoPromptRecord(matched, file.path);
      const { versions } = getRowPromptVersions(matched);
      const showPromptVersionBadge = Boolean(
        videoPromptRec && (versions.length >= 2 || videoPromptRec.version > 1),
      );
      const st = statuses[file.path];
      const crossBatch = isCrossBatchVideoFile(file, rootDir);
      const isPrePasteOldVideo = isSuspectOldOrCrossBatchFile(file, matched, st, rootDir);
      const createdMs = getRowCreatedAtMs(matched);
      const prePasteBadgeText = crossBatch
        ? '⚠️ 跨批串入旧片'
        : '⚠️ 下载夹误找回旧片';
      const prePasteTooltip = isPrePasteOldVideo
        ? crossBatch
          ? `视频真实路径：${file.path}\n当前审核目录：${rootDir}\n说明：此视频来自其他批次文件夹（非当前批次目录），因此口播与当前批次文案不一致！`
          : `视频文件时间：${formatShortDateTime(file.mtimeMs)}\n当前表格时间：${formatShortDateTime(createdMs)}\n说明：原片移入「不合格」后，覆盖表格时程序从系统「~/Downloads 下载文件夹」误找回了之前残留的同名旧废片（并未真正按新词重新生成）！\n请点右上角「重新生成」或顶部一键重跑这批误找回旧片。`
        : undefined;
      return {
        ...info,
        finalPrompt: videoPromptRec?.prompt || info.finalPrompt,
        promptVersion: videoPromptRec?.version,
        showPromptVersionBadge,
        matchedRow: matched,
        isPrePasteOldVideo,
        prePasteBadgeText,
        isTrulyDoneInCurrentRow: matched?.status === 'done',
        prePasteTooltip,
      };
    },
    [rowIndex, resolveRowInfoFromRow, statuses, rootDir],
  );

  // 组装与 VideoKit visualReviewBuildSuites 一致的「套 -> 片段组」结构（缺失与已移入不合格的片段均在原序号位置原位混排）
  const allSuites = useMemo<SuiteBucket[]>(() => {
    const suiteMap = new Map<
      string,
      {
        suiteName: string;
        groupMap: Map<string, SegmentCandidateGroup>;
        matchedRowIds: Set<string>;
      }
    >();

    const ensureSuite = (suiteName: string) => {
      const key = suiteName || '未分套';
      let s = suiteMap.get(key);
      if (!s) {
        s = { suiteName: key, groupMap: new Map(), matchedRowIds: new Set() };
        suiteMap.set(key, s);
      }
      return s;
    };

    const getOrCreateTargetFolderGroup = (suite: {
      suiteName: string;
      groupMap: Map<string, SegmentCandidateGroup>;
    }): SegmentCandidateGroup => {
      const rootFolder = suite.groupMap.get('文件夹：套根目录');
      if (rootFolder) return rootFolder;
      let best: SegmentCandidateGroup | undefined;
      for (const candidate of suite.groupMap.values()) {
        if (!best || candidate.files.length > best.files.length) {
          best = candidate;
        }
      }
      if (best) return best;
      const fallbackKey = '文件夹：套根目录';
      const created: SegmentCandidateGroup = {
        key: fallbackKey,
        rawKey: `${suite.suiteName}::${fallbackKey}`,
        suiteName: suite.suiteName,
        segNumber: null,
        rowOrder: null,
        files: [],
        placeholderItems: [],
      };
      suite.groupMap.set(fallbackKey, created);
      return created;
    };

    for (const f of files) {
      const ssk = normalizeSuiteSegmentKey(f.relativePath || f.name);
      const matchedRow =
        rowIndex.byPath.get(f.path.normalize('NFC')) ||
        (ssk ? rowIndex.bySuiteSeg.get(ssk) : undefined) ||
        (f.segmentKey ? rowIndex.bySeg.get(f.segmentKey) : undefined);
      const taskName = String(matchedRow?.groupName || '')
        .replace(/\.mp4$/i, '')
        .trim();
      const firstDash = taskName.indexOf('-');
      const taskSuite = taskName
        ? firstDash > 0
          ? taskName.slice(0, firstDash).trim()
          : taskName
        : '';
      const suite = ensureSuite(taskSuite || f.suiteName);
      const suiteMode = suiteGroupingModes[suite.suiteName] || groupingMode;
      const primaryFile = f.path.split(/[/\\]/).includes('_旧视频回收站')
        ? files.find(
            (candidate) =>
              !candidate.path.split(/[/\\]/).includes('_旧视频回收站') &&
              candidate.segmentKey === f.segmentKey,
          )
        : undefined;
      const { label: rawGroupLabel, segNum } =
        suiteMode === 'folder'
          ? { label: visualReviewFolderGroupKey(primaryFile || f, suite.suiteName), segNum: null }
          : visualReviewGroupKey(f.name, numericSuffix);
      const groupLabel = rawGroupLabel;
      const rOrder = matchedRow ? (rowIndex.rowOrderById.get(matchedRow.id) ?? null) : null;
      let grp = suite.groupMap.get(groupLabel);
      if (!grp) {
        if (matchedRow) suite.matchedRowIds.add(matchedRow.id);
        grp = {
          key: groupLabel,
          rawKey: `${suite.suiteName}::${groupLabel}`,
          suiteName: suite.suiteName,
          segNumber: segNum,
          rowOrder: rOrder,
          files: [],
          matchedRow,
        };
        suite.groupMap.set(groupLabel, grp);
      } else {
        if (matchedRow) {
          suite.matchedRowIds.add(matchedRow.id);
          if (grp.rowOrder == null && rOrder != null) grp.rowOrder = rOrder;
        }
      }
      grp.files.push(f);
    }

    // 找出任务表格中「已移入不合格目录」或「尚未生成任何视频文件」的片段，按其原始片段序号原位并入对应套（按文件夹分组时直接进入该文件夹子组，按文件名分组时直接排在相邻片段之间）
    const allMatchedRowIds = new Set<string>();
    for (const s of suiteMap.values()) {
      for (const id of s.matchedRowIds) allMatchedRowIds.add(id);
    }

    const missingBySuite = new Map<string, FlowRow[]>();
    const rejectedMovedBySuite = new Map<string, FlowRow[]>();
    const includeAllTaskSuites = scanMeta.filteredToCurrentTasks || suiteMap.size === 0;
    for (const r of rows) {
      if (allMatchedRowIds.has(r.id)) continue;
      const sk = normalizeSegmentKey(r.groupName);
      const ssk = normalizeSuiteSegmentKey(r.groupName);
      const hasFile = files.some(
        (f) =>
          (sk && f.segmentKey === sk) ||
          (ssk && normalizeSuiteSegmentKey(f.relativePath) === ssk),
      );
      if (hasFile) continue;
      const g = String(r.groupName || '')
        .replace(/\.mp4$/i, '')
        .trim();
      const dashIdx = g.indexOf('-');
      const suiteName = (dashIdx > 0 ? g.slice(0, dashIdx) : g).trim() || '未分套';
      if (!includeAllTaskSuites && !suiteMap.has(suiteName)) continue;

      if (isRowMovedToRejected(r)) {
        const rejArr = rejectedMovedBySuite.get(suiteName) || [];
        rejArr.push(r);
        rejectedMovedBySuite.set(suiteName, rejArr);
      } else {
        const arr = missingBySuite.get(suiteName) || [];
        arr.push(r);
        missingBySuite.set(suiteName, arr);
      }

      const suite = ensureSuite(suiteName);
      const suiteMode = suiteGroupingModes[suite.suiteName] || groupingMode;
      const { label: rawLabel, segNum } = visualReviewGroupKey(g || r.groupName, numericSuffix);
      const rOrder = rowIndex.rowOrderById.get(r.id) ?? null;
      suite.matchedRowIds.add(r.id);

      if (suiteMode === 'folder') {
        const targetFolderGrp = getOrCreateTargetFolderGroup(suite);
        if (!targetFolderGrp.placeholderItems) targetFolderGrp.placeholderItems = [];
        const existingPh = new Set(targetFolderGrp.placeholderItems.map((p) => p.key));
        const phKey = existingPh.has(rawLabel) ? `${rawLabel} (${r.groupName || r.id})` : rawLabel;
        targetFolderGrp.placeholderItems.push({
          key: phKey,
          segNumber: segNum,
          rowOrder: rOrder,
          matchedRow: r,
        });
      } else {
        const groupLabel = suite.groupMap.has(rawLabel)
          ? `${rawLabel} (${r.groupName || r.id})`
          : rawLabel;
        suite.groupMap.set(groupLabel, {
          key: groupLabel,
          rawKey: `${suite.suiteName}::${groupLabel}`,
          suiteName: suite.suiteName,
          segNumber: segNum,
          rowOrder: rOrder,
          files: [],
          matchedRow: r,
        });
      }
    }

    // 纯外部磁盘文件夹（未匹配任何任务行）的序号断号检测：例如文件夹内有 片段1..15、17..22，自动在 16 号位置原位提示缺失
    for (const s of suiteMap.values()) {
      if (s.matchedRowIds.size > 0) continue;
      const presentInts = new Set<number>();
      for (const grp of s.groupMap.values()) {
        for (const f of grp.files) {
          const { segNum } = visualReviewGroupKey(f.name, numericSuffix);
          if (segNum !== null && Number.isInteger(segNum) && segNum > 0) {
            presentInts.add(segNum);
          }
        }
      }
      if (presentInts.size < 2) continue;
      const maxSeg = Math.max(...presentInts);
      const gapCount = maxSeg - presentInts.size;
      if (maxSeg > 300 || gapCount <= 0 || gapCount > 40) continue;
      const suiteMode = suiteGroupingModes[s.suiteName] || groupingMode;
      for (let k = 1; k <= maxSeg; k++) {
        if (presentInts.has(k)) continue;
        const rawLabel = `片段 ${k}`;
        if (suiteMode === 'folder') {
          const targetFolderGrp = getOrCreateTargetFolderGroup(s);
          if (!targetFolderGrp.placeholderItems) targetFolderGrp.placeholderItems = [];
          if (!targetFolderGrp.placeholderItems.some((p) => p.key === rawLabel)) {
            targetFolderGrp.placeholderItems.push({
              key: rawLabel,
              segNumber: k,
              rowOrder: null,
            });
          }
        } else if (!s.groupMap.has(rawLabel)) {
          s.groupMap.set(rawLabel, {
            key: rawLabel,
            rawKey: `${s.suiteName}::${rawLabel}`,
            suiteName: s.suiteName,
            segNumber: k,
            rowOrder: null,
            files: [],
          });
        }
      }
    }

    const result: SuiteBucket[] = [];
    for (const s of suiteMap.values()) {
      const suiteMode = suiteGroupingModes[s.suiteName] || groupingMode;
      const groups = [...s.groupMap.values()].sort((a, b) => compareSegmentOrder(a, b));
      for (const g of groups) {
        g.files.sort((a, b) =>
          a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true }),
        );
      }
      result.push({
        suiteName: s.suiteName,
        collapsed: Boolean(collapsedSuites[s.suiteName]),
        groupingMode: suiteMode,
        groups,
        missingRows: missingBySuite.get(s.suiteName) || [],
        rejectedMovedRows: rejectedMovedBySuite.get(s.suiteName) || [],
      });
    }

    return result.sort((a, b) => a.suiteName.localeCompare(b.suiteName, 'zh-CN', { numeric: true }));
  }, [
    files,
    rows,
    rowIndex,
    collapsedSuites,
    groupingMode,
    suiteGroupingModes,
    numericSuffix,
    scanMeta.filteredToCurrentTasks,
  ]);

  const isVkRow = useCallback((row: FlowRow) => {
    const name = String(row.groupName || row.imageName || '').replace(/\.mp4$/i, '').trim();
    const index = name.indexOf('-');
    const group = index > 0 ? name.slice(0, index).trim() : name;
    return vkBatchGroups.includes(group) || Boolean(row.vkDeliveredAt);
  }, [vkBatchGroups]);

  const suites = useMemo(() => {
    if (!excludeVkGroups) return allSuites;
    return allSuites
      .map((suite) => ({
        ...suite,
        groups: suite.groups
          .map((group) =>
            group.placeholderItems?.length
              ? {
                  ...group,
                  placeholderItems: group.placeholderItems.filter(
                    (ph) => !ph.matchedRow || !isVkRow(ph.matchedRow),
                  ),
                }
              : group,
          )
          .filter((group) => {
            const keepByVk = group.matchedRow
              ? !isVkRow(group.matchedRow)
              : !vkBatchGroups.includes(suite.suiteName);
            if (!keepByVk) return false;
            return (
              group.files.length > 0 ||
              Boolean(group.placeholderItems?.length) ||
              Boolean(group.matchedRow)
            );
          }),
        missingRows: suite.missingRows.filter((row) => !isVkRow(row)),
        rejectedMovedRows: suite.rejectedMovedRows.filter((row) => !isVkRow(row)),
      }))
      .filter(
        (suite) =>
          suite.groups.length || suite.missingRows.length || suite.rejectedMovedRows.length,
      );
  }, [allSuites, excludeVkGroups, isVkRow, vkBatchGroups]);

  /** 统一提取某个 Group 下的「单片段原子单元」（按文件夹分组时展开为排好序的子片段数组，含缺失/不合格原位占位；按文件名分组时即为自身） */
  const getGroupUnits = useCallback(
    (
      group: SegmentCandidateGroup,
      mode: 'name' | 'folder',
    ): Array<{
      key: string;
      segNum: number | null;
      rowOrder: number | null;
      files: ScannedVideoFile[];
      row?: FlowRow;
    }> => {
      if (mode === 'folder') {
        const subs = visualReviewNameSubgroups(group.files, numericSuffix, group.placeholderItems);
        const mapped = subs.map((sub) => {
          if (sub.files.length > 0) {
            const first = sub.files[0];
            const ssk = normalizeSuiteSegmentKey(first.relativePath || first.name);
            const r =
              rowIndex.byPath.get(first.path.normalize('NFC')) ||
              (ssk ? rowIndex.bySuiteSeg.get(ssk) : undefined) ||
              (first.segmentKey ? rowIndex.bySeg.get(first.segmentKey) : undefined);
            const rOrder = r ? (rowIndex.rowOrderById.get(r.id) ?? sub.rowOrder) : sub.rowOrder;
            return { key: sub.key, segNum: sub.segNum, rowOrder: rOrder, files: sub.files, row: r };
          }
          const r = sub.placeholderRow;
          const rOrder = r ? (rowIndex.rowOrderById.get(r.id) ?? sub.rowOrder) : sub.rowOrder;
          return { key: sub.key, segNum: sub.segNum, rowOrder: rOrder, files: [], row: r };
        });
        return mapped.sort((a, b) => compareSegmentOrder(a, b));
      }
      const rOrder =
        group.rowOrder ??
        (group.matchedRow ? (rowIndex.rowOrderById.get(group.matchedRow.id) ?? null) : null);
      return [
        {
          key: group.key,
          segNum: group.segNumber,
          rowOrder: rOrder,
          files: group.files,
          row: group.matchedRow,
        },
      ];
    },
    [numericSuffix, rowIndex],
  );

  const groupNeedsAttention = useCallback(
    (group: SegmentCandidateGroup, mode: 'name' | 'folder') => {
      const parts = getGroupUnits(group, mode);
      return (
        !parts.length ||
        parts.some(
          (part) =>
            !part.files.some(
              (file) => statuses[file.path] === 'pass' || statuses[file.path] === 'usable',
            ),
        )
      );
    },
    [statuses, getGroupUnits],
  );

  const isSuiteFullyApproved = useCallback(
    (suite: SuiteBucket) =>
      !vkBatchGroups.includes(suite.suiteName) &&
      !suite.groups.some((group) =>
        getGroupUnits(group, suite.groupingMode).some((u) => u.row && isVkRow(u.row)),
      ) &&
      suite.missingRows.length === 0 &&
      suite.rejectedMovedRows.length === 0 &&
      suite.groups.length > 0 &&
      suite.groups.every((group) => {
        const parts = getGroupUnits(group, suite.groupingMode);
        return (
          parts.length > 0 &&
          parts.every((part) =>
            part.files.some(
              (file) => statuses[file.path] === 'pass' || statuses[file.path] === 'usable',
            ),
          )
        );
      }),
    [statuses, getGroupUnits, vkBatchGroups, isVkRow],
  );

  const groupMatchesQuery = useCallback(
    (group: SuiteBucket['groups'][number], mode: 'name' | 'folder', rawQuery: string): boolean => {
      const kw = rawQuery.trim().toLowerCase();
      if (!kw) return true;
      if (group.key.toLowerCase().includes(kw) || group.rawKey.toLowerCase().includes(kw)) return true;
      if (group.files.some((f) => f.name.toLowerCase().includes(kw))) return true;
      const normKw = normalizeScriptForCompare(rawQuery);
      const units = getGroupUnits(group, mode);
      for (const u of units) {
        const r = u.row;
        if (!r) continue;
        if (String(r.groupName || '').toLowerCase().includes(kw)) return true;
        if (String(r.imageName || '').toLowerCase().includes(kw)) return true;
        const script = getEffectiveSpokenScript(r);
        if (script && script.toLowerCase().includes(kw)) return true;
        if (normKw.length >= 2 && script && normalizeScriptForCompare(script).includes(normKw)) return true;
        if (String(r.prompt || '').toLowerCase().includes(kw)) return true;
      }
      return false;
    },
    [getGroupUnits, scriptStoreVer],
  );

  const suiteMatchesQuery = useCallback(
    (suite: SuiteBucket, rawQuery: string): boolean => {
      const kw = rawQuery.trim().toLowerCase();
      if (!kw) return true;
      if (suite.suiteName.toLowerCase().includes(kw)) return true;
      return suite.groups.some((g) => groupMatchesQuery(g, suite.groupingMode, rawQuery));
    },
    [groupMatchesQuery],
  );

  // 统计汇总（与 VideoKit 审核报告逻辑一致：未选出 pass/usable 的片段组均视为未合格；同时清晰区分「已移入不合格目录」与「真正缺失未生成」）
  const reportData = useMemo(() => {
    type ReportRowItem = {
      suite: string;
      groupKey: string;
      groupRawKey: string;
      files: ScannedVideoFile[];
      selectedFiles: ScannedVideoFile[];
      selected: boolean;
      matchedRow?: FlowRow;
    };
    const allReportRows: ReportRowItem[] = [];
    const reportSuites: Array<{
      name: string;
      rows: ReportRowItem[];
      missing: number;
    }> = [];

    const unqualifiedRowIds = new Set<string>();
    const missingRowsList: FlowRow[] = [];
    const rejectedMovedRowsList: FlowRow[] = [];

    // 核对所有缺失片段与已移入不合格片段
    const coveredRowIds = new Set<string>();
    for (const s of suites) {
      const suiteRows: ReportRowItem[] = [];
      for (const g of s.groups) {
        const parts = getGroupUnits(g, s.groupingMode);
        for (const part of parts) {
          const selectedFiles = part.files.filter(
            (f) => statuses[f.path] === 'pass' || statuses[f.path] === 'usable',
          );
          const selected = selectedFiles.length > 0;
          if (part.row) {
            coveredRowIds.add(part.row.id);
            if (!selected) {
              unqualifiedRowIds.add(part.row.id);
            }
            if (part.files.length === 0) {
              if (isRowMovedToRejected(part.row)) {
                rejectedMovedRowsList.push(part.row);
              } else {
                missingRowsList.push(part.row);
              }
            }
          }
          const rowItem: ReportRowItem = {
            suite: s.suiteName,
            groupKey: part.key,
            groupRawKey: s.groupingMode === 'folder' ? `${g.rawKey}::${part.key}` : g.rawKey,
            files: part.files,
            selectedFiles,
            selected,
            matchedRow: part.row,
          };
          allReportRows.push(rowItem);
          suiteRows.push(rowItem);
        }
      }
      if (suiteRows.length > 0) {
        reportSuites.push({
          name: s.suiteName,
          rows: suiteRows,
          missing: suiteRows.filter((item) => !item.selected).length,
        });
      }
    }

    if (scanMeta.filteredToCurrentTasks) {
      for (const r of rows) {
        if (excludeVkGroups && isVkRow(r)) continue;
        if (coveredRowIds.has(r.id)) continue;
        const sk = normalizeSegmentKey(r.groupName);
        const ssk = normalizeSuiteSegmentKey(r.groupName);
        const matchedFile = files.find(
          (f) => (sk && f.segmentKey === sk) || (ssk && normalizeSuiteSegmentKey(f.relativePath) === ssk),
        );
        if (!matchedFile) {
          if (isRowMovedToRejected(r)) {
            rejectedMovedRowsList.push(r);
          } else {
            missingRowsList.push(r);
          }
          unqualifiedRowIds.add(r.id);
        }
      }
    }

    let passCount = 0;
    let usableCount = 0;
    let rejectCount = 0;
    const reportFiles = excludeVkGroups ? allReportRows.flatMap((row) => row.files) : files;
    for (const f of reportFiles) {
      const st = statuses[f.path];
      if (st === 'pass') passCount++;
      else if (st === 'usable') usableCount++;
      else if (st === 'reject') rejectCount++;
    }

    const chosenGroupCount = allReportRows.filter((r) => r.selected).length;
    const unselectedGroupCount = allReportRows.length - chosenGroupCount;

    return {
      allReportRows,
      reportSuites,
      totalGroups: allReportRows.length,
      chosenGroupCount,
      unselectedGroupCount,
      missingRowsList,
      rejectedMovedRowsList,
      unqualifiedAndMissingRowIds: [...unqualifiedRowIds],
      passCount,
      usableCount,
      rejectCount,
    };
  }, [suites, files, statuses, rows, scanMeta.filteredToCurrentTasks, excludeVkGroups, isVkRow, getGroupUnits]);

  // 识别「已移入不合格却从系统 ~/Downloads 下载夹误找回的旧废片」及「跨批次目录串入的同名旧片」（排除已标 ✓合格 的正常成片）
  const prePasteOldSummary = useMemo(() => {
    const rowMap = new Map<string, FlowRow>();
    const filePaths = new Set<string>();
    let trulyDoneCount = 0;
    for (const r of rows) {
      if (r.status === 'done') trulyDoneCount++;
    }
    for (const suite of suites) {
      for (const g of suite.groups) {
        for (const u of getGroupUnits(g, suite.groupingMode)) {
          if (!u.row || u.files.length === 0) continue;
          const oldFiles = u.files.filter((f) =>
            isSuspectOldOrCrossBatchFile(f, u.row, statuses[f.path], rootDir),
          );
          if (oldFiles.length > 0 && oldFiles.length === u.files.length) {
            rowMap.set(u.row.id, u.row);
            for (const f of oldFiles) filePaths.add(f.path);
          }
        }
      }
    }
    const allOldRows = [...rowMap.values()];
    const unmarkedRows = allOldRows.filter(
      (r) => !isRowMarkedForRegen(r) && !isRowRegeneratingNow(r),
    );
    return {
      rows: allOldRows,
      rowIds: allOldRows.map((r) => r.id),
      unmarkedRowIds: unmarkedRows.map((r) => r.id),
      filePaths: [...filePaths],
      trulyDoneCount,
    };
  }, [suites, rows, getGroupUnits, statuses, rootDir]);

  const handleBatchPrePasteOldRows = useCallback(
    async (autoStart: boolean) => {
      const targetIds = prePasteOldSummary.unmarkedRowIds.length
        ? prePasteOldSummary.unmarkedRowIds
        : prePasteOldSummary.rowIds;
      if (!targetIds.length) {
        message.info('当前没有需要处理的旧成片');
        return;
      }
      try {
        // 同时清除这些旧成片上残留的「合格/勉强」标记，避免新视频覆盖同名文件后误显示已合格
        const nextStatuses = { ...statuses };
        let statusCleared = 0;
        for (const fp of prePasteOldSummary.filePaths) {
          if (nextStatuses[fp] === 'pass' || nextStatuses[fp] === 'usable') {
            delete nextStatuses[fp];
            statusCleared++;
          }
        }
        if (statusCleared > 0) {
          setStatuses(nextStatuses);
        }
        if (rootDir) {
          await IPC.send('flowPoolVisualReviewSave', {
            rootDir,
            batchName,
            statuses: statusCleared > 0 ? nextStatuses : statuses,
          }).catch(() => {});
        }
        if (autoStart) {
          await IPC.send('flowPoolStartSelected', targetIds, 'regenerate');
          onSelectAndFocusRows(targetIds);
          message.success(
            `🚀 已开始按当前新表格重新生成 ${targetIds.length} 个旧成片${statusCleared > 0 ? `（并已清除 ${statusCleared} 个旧合格标记）` : ''}！`,
          );
        } else {
          await IPC.send('flowPoolResetRows', targetIds, false);
          onSelectAndFocusRows(targetIds);
          message.success(
            `⏳ 已将 ${targetIds.length} 个旧成片标为「待重新生成」并在任务表勾选${statusCleared > 0 ? `（已同步清除 ${statusCleared} 个旧合格标记）` : ''}`,
          );
        }
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [prePasteOldSummary, statuses, rootDir, batchName, onSelectAndFocusRows],
  );

  // 1:1 复刻 VideoKit visualReviewLocateReportTarget：从审核报告点击缩略图或文字直接定位到主审核卡片并闪烁高亮（支持定位按文件夹分组内的原位子片段）
  const handleLocateReportTarget = useCallback(
    (suiteName: string, groupRawKey: string, filePath?: string) => {
      setReportHoverPreview(null);
      setReportOpen(false);
      setSuiteQuery('');
      setSuiteNeedsReviewOnly(false);
      setGroupNeedsReviewOnly(false);
      setView('review');
      setCollapsedSuites((prev) => ({ ...prev, [suiteName]: false }));
      if (filePath) setActivePath(filePath);
      setTimeout(() => {
        const parentGroupKey = groupRawKey.includes('::文件夹：')
          ? groupRawKey.split('::').slice(0, 2).join('::')
          : groupRawKey;
        const target = filePath
          ? (document.querySelector(
              `[data-review-card="${CSS.escape(encodeURIComponent(filePath))}"]`,
            ) as HTMLElement | null)
          : ((document.querySelector(
              `[data-review-subgroup="${CSS.escape(encodeURIComponent(groupRawKey))}"]`,
            ) ||
              document.querySelector(
                `[data-review-group="${CSS.escape(encodeURIComponent(groupRawKey))}"]`,
              ) ||
              document.querySelector(
                `[data-review-group="${CSS.escape(encodeURIComponent(parentGroupKey))}"]`,
              )) as HTMLElement | null);
        if (!target) {
          message.info('未找到对应卡片，请刷新后重试');
          return;
        }
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
        target.animate?.(
          [
            { outline: '3px solid #facc15', outlineOffset: '3px' },
            { outline: '3px solid transparent', outlineOffset: '3px' },
          ],
          { duration: 2200 },
        );
      }, 120);
    },
    [],
  );

  // 1:1 复刻 VideoKit visualReviewInitReportPreview：悬停报告内候选卡片时弹出悬浮视频播放器（沿用外部倍速与声音开关）
  const handleReportCandidateHoverEnter = useCallback(
    (cardEl: HTMLElement, file: ScannedVideoFile) => {
      const rect = cardEl.getBoundingClientRect();
      const previewW = Math.min(280, window.innerWidth * 0.45);
      const previewH = Math.min(window.innerHeight * 0.44, 360) + 46;
      const rawLeft = rect.left > previewW + 20 ? rect.left - previewW - 12 : rect.right + 12;
      const left = Math.max(8, Math.min(window.innerWidth - previewW - 8, rawLeft));
      const top = Math.max(8, Math.min(window.innerHeight - previewH - 8, rect.top));
      setReportHoverPreview({ file, left, top });
    },
    [],
  );

  // 触发选择其他文件夹
  const handlePickCustomFolder = async () => {
    const picked = await IPC.send('flowPoolPickReviewFolder', rootDir || outputDir);
    if (picked) {
      setCustomDir(picked);
      setOnlyCurrentTasks(false);
    }
  };

  // 移动合格＋勉强到各套/已选素材，或移动淘汰素材到本批/不合格
  const handleMoveFiles = async (mode: 'selected' | 'reject', markedOnly = false) => {
    let payloadStatuses = { ...statuses };
    if (mode === 'reject' && !markedOnly) {
      // VideoKit 的「移动未选素材到本批/不合格」：把未标记为 pass/usable 的素材标为 reject 一并移走
      for (const f of files) {
        if (payloadStatuses[f.path] !== 'pass' && payloadStatuses[f.path] !== 'usable') {
          payloadStatuses[f.path] = 'reject';
        }
      }
    }
    const targetCount = Object.values(payloadStatuses).filter((v) =>
      mode === 'selected' ? v === 'pass' || v === 'usable' : v === 'reject',
    ).length;
    if (targetCount <= 0) {
      message.warning(
        mode === 'selected'
          ? '还没有标记为「✓ 合格」或「△ 勉强」的素材'
          : '没有可移动的不合格素材',
      );
      return;
    }
    try {
      const res = await IPC.send('flowPoolVisualReviewMove', {
        rootDir,
        batchName,
        statuses: payloadStatuses,
        mode,
        preserveHierarchy: mode === 'selected' ? preserveSelectedHierarchy : preserveRejectHierarchy,
      });
      setStatuses(res.statuses || {});
      setBatchName(res.batchName || batchName);
      message.success(
        mode === 'selected'
          ? `📦 已移动 ${res.movedCount} 个合格/勉强素材到「已选素材」`
          : `🗑️ 已移动 ${res.movedCount} 个未选/不合格素材到「${res.batchName}/不合格」`,
      );
      await loadReviewData(rootDir, onlyCurrentTasks);
    } catch (e: any) {
      message.error(e?.message || String(e));
    }
  };

  // 单段直接重新生成（立即开始生成该片段，不关闭审核界面，方便边审边重跑）
  const handleDirectRegenerateRow = useCallback(
    async (targetRow: FlowRow) => {
      try {
        await flushPendingStatusesSave();
        await IPC.send('flowPoolStartSelected', [targetRow.id], 'regenerate');
        onSelectAndFocusRows([targetRow.id]);
        message.success(`🚀 已直接开始重新生成：${targetRow.groupName}（可继续审核其他片段）`);
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [flushPendingStatusesSave, onSelectAndFocusRows],
  );

  // 单段一键切换「标记为待生成 / 取消待生成」（只标记不立即启动浏览器，方便先把所有要重跑的片段标出来）
  const handleToggleMarkRegenRow = useCallback(
    async (targetRow: FlowRow) => {
      try {
        if (isRowMarkedForRegen(targetRow)) {
          await IPC.send('flowPoolCancelRegenerate', [targetRow.id]);
          message.info(`↺ 已取消「${targetRow.groupName}」的待生成标记`);
        } else {
          await flushPendingStatusesSave();
          await IPC.send('flowPoolResetRows', [targetRow.id], false);
          onSelectAndFocusRows([targetRow.id]);
          message.success(`⏳ 已将「${targetRow.groupName}」标记为「待生成 / 待重新生成」`);
        }
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [flushPendingStatusesSave, onSelectAndFocusRows],
  );

  const handleEditRowFromCard = useCallback((r: FlowRow, presetPrompt?: string, targetVersion?: number) => {
    const hasExisting = Boolean(
      r.outputPath || (r.outputPaths && r.outputPaths.length > 0) || r.rejectedOutputPath || r.replaceOld === false,
    );
    const { activeVersion } = getRowPromptVersions(r);
    setEditingRow({
      row: r,
      prompt: presetPrompt !== undefined ? presetPrompt : r.prompt || '',
      imageName: r.imageName || '',
      imagePath: r.imagePath,
      groupName: r.groupName || '',
      isSplitNew: false,
      keepOldVideo: hasExisting,
      targetVersion: targetVersion ?? activeVersion,
    });
  }, []);

  const handleSwitchPromptVersion = useCallback(
    async (targetRow: FlowRow, version: number, mode: 'use' | 'regen') => {
      try {
        if (mode === 'regen') {
          await flushPendingStatusesSave();
        }
        await IPC.send('flowPoolSwitchPromptVersion', {
          rowId: targetRow.id,
          version,
          markRegen: mode === 'regen',
          autoStart: mode === 'regen',
          keepOldVideo: mode === 'regen' ? true : undefined,
        });
        if (mode === 'regen') {
          onSelectAndFocusRows([targetRow.id]);
          message.success(`🚀 已切换至 V${version} 描述词并保留旧片开始重新生成：${targetRow.groupName}`);
        } else {
          message.success(`🧬 已将「${targetRow.groupName}」当前生效描述词切回 V${version}`);
        }
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [flushPendingStatusesSave, onSelectAndFocusRows],
  );

  const handleRescueRejectedFromCard = useCallback(
    async (r: FlowRow) => {
      try {
        await IPC.send('flowPoolSetRowReviewStatus', [r.id], 'pass');
        message.success(`✅ 已将「${r.groupName}」从不合格目录移回本套并标为「✓ 合格」`);
        await loadReviewData(rootDir || customDir || outputDir, onlyCurrentTasks);
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [rootDir, customDir, outputDir, onlyCurrentTasks, loadReviewData],
  );

  const handleLocateRejectedFromCard = useCallback((filePath: string) => {
    IPC.send('flowPoolOpenPath', filePath);
  }, []);

  // 一键将未合格＋缺失片段标记为「待重新生成」（并可选立即开始重跑，保持审核界面开启不关闭）
  const handleApplyToFlowPool = async (autoStart: boolean) => {
    const targetIds = reportData.unqualifiedAndMissingRowIds;
    if (!targetIds.length) {
      message.info('当前所有片段组均已选出合格/勉强素材，且无缺失片段！');
      return;
    }
    const idSet = new Set(targetIds);
    const targetRowsPayload = rows
      .filter((r) => idSet.has(r.id))
      .map((r) => ({
        imageName: r.imageName,
        groupName: r.groupName,
        prompt: r.prompt,
        keepExistingPrompt: true,
      }));

    try {
      if (rootDir) {
        await IPC.send('flowPoolVisualReviewSave', {
          rootDir,
          batchName,
          statuses,
        }).catch(() => {});
      }
      const res = await IPC.send('flowPoolMarkProblemRows', targetRowsPayload, {
        appendUnmatched: false,
        autoStart,
        fromStart: false,
      });
      const finalIds = res.matchedIds.length ? res.matchedIds : targetIds;
      onSelectAndFocusRows(finalIds);
      if (autoStart) {
        message.success(
          `🚀 已将 ${finalIds.length} 个未合格/缺失片段标记并直接开始重新生成！（审核界面保持开启，可继续审核）`,
        );
      } else {
        message.success(
          `⚠️ 已将 ${finalIds.length} 个未合格/缺失片段标记为「待重新生成」，并在任务表中勾选！（可继续审核）`,
        );
      }
    } catch (e: any) {
      message.error(e?.message || String(e));
    }
  };

  // 复制未合格/缺失片段的 4 列生成资料
  const handleCopyUnqualifiedGenerationRows = async (onlyMissing = false) => {
    const targetRows = onlyMissing
      ? reportData.missingRowsList
      : rows.filter((r) => reportData.unqualifiedAndMissingRowIds.includes(r.id));
    if (!targetRows.length) {
      message.info(onlyMissing ? '当前没有缺失片段' : '当前没有未合格或缺失片段');
      return;
    }
    const escapeCell = (val: string) => `"${String(val || '').replace(/"/g, '""')}"`;
    const tsv = targetRows
      .map((r) => [r.imageName || '', '', r.groupName || '', r.prompt || ''].map(escapeCell).join('\t'))
      .join('\n');
    await navigator.clipboard.writeText(tsv);
    message.success(`✓ 已复制 ${targetRows.length} 条${onlyMissing ? '缺失' : '未合格＋缺失'}片段的 4 列生成资料`);
  };

  // 复制 VideoKit 格式的审核报告 TSV
  const handleCopyReportTsv = async (failedOnly: boolean) => {
    const source = failedOnly
      ? reportData.allReportRows.filter((r) => !r.selected)
      : reportData.allReportRows;
    const text = [
      `当前审核报告${failedOnly ? '（仅不合格片段）' : ''}`,
      '套/文件夹\t片段组\t审核结果\t候选数\t合格/勉强素材',
      ...source.map((r) =>
        [
          r.suite,
          r.groupKey,
          r.selected ? '有合格/勉强' : '没有合格或勉强素材',
          r.files.length,
          r.selectedFiles.length
            ? r.selectedFiles
                .map((f) => `${f.name}（${statuses[f.path] === 'pass' ? '合格' : '勉强'}）`)
                .join('、')
            : '—',
        ].join('\t'),
      ),
    ].join('\n');
    await navigator.clipboard.writeText(text);
    message.success(
      failedOnly ? `✓ 仅不合格报告已复制（${source.length} 组）` : '✓ 当前审核报告已复制',
    );
  };

  // 供滚动快速定位套
  const scrollToSuite = (idx: number) => {
    const el = document.getElementById(`hedra-vr-suite-${idx}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // 按钮通用深色样式（复刻 VideoKit 的 .btn .btn-secondary / .btn-primary）
  const btnSecondaryStyle: React.CSSProperties = {
    padding: '5px 11px',
    fontSize: 12,
    borderRadius: 6,
    border: '1px solid #334155',
    background: '#1e293b',
    color: '#e2e8f0',
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
  };

  const btnPrimaryStyle: React.CSSProperties = {
    padding: '5px 12px',
    fontSize: 12,
    fontWeight: 700,
    borderRadius: 6,
    border: '1px solid #2563eb',
    background: 'linear-gradient(135deg, #3b82f6, #2563eb)',
    color: '#ffffff',
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
  };

  let runningGlobalGroupOffset = 0;

  return (
    <>
      <Modal
        open={open}
        onCancel={onClose}
        closable={false}
        footer={null}
        width="96vw"
        style={{ top: 12, maxWidth: 1800, paddingBottom: 0 }}
        styles={{
          content: {
            background: '#0b0f19',
            color: '#e2e8f0',
            border: '1px solid #1e293b',
            borderRadius: 12,
            padding: 0,
            overflow: 'hidden',
          },
          header: {
            background: '#0b0f19',
            borderBottom: '1px solid #1e293b',
            padding: '10px 16px',
            marginBottom: 0,
          },
          body: {
            padding: '10px 16px 14px',
            height: 'calc(94vh - 52px)',
            overflowY: 'auto',
            background: '#0b0f19',
            color: '#e2e8f0',
          },
        }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <Space size={10} wrap>
              <span style={{ fontSize: 16, fontWeight: 800, color: '#f8fafc' }}>
                🎬 素材快速审核
              </span>
              {scanMeta.filteredToCurrentTasks ? (
                <Tag color="green" style={{ margin: 0 }}>
                  🎯 仅本次任务文件夹（{suites.length} 套 · {files.length} 个视频）
                </Tag>
              ) : (
                <Tag color="blue" style={{ margin: 0 }}>
                  📂 当前目录全部素材（{suites.length} 套 · {files.length} 个视频）
                </Tag>
              )}
              {batchName && (
                <Tag color="purple" style={{ margin: 0 }}>
                  {batchName}
                </Tag>
              )}
            </Space>
            <Space size={8} wrap>
              <button
                type="button"
                style={{
                  ...btnPrimaryStyle,
                  background: '#d97706',
                  borderColor: '#d97706',
                }}
                onClick={() => handleApplyToFlowPool(false)}
              >
                ⚠️ 将未合格＋缺失标为「待重新生成」({reportData.unqualifiedAndMissingRowIds.length})
              </button>
              <button
                type="button"
                style={{
                  ...btnPrimaryStyle,
                  background: '#ea580c',
                  borderColor: '#ea580c',
                }}
                onClick={() => handleApplyToFlowPool(true)}
              >
                🚀 立即重新生成未合格＋缺失 ({reportData.unqualifiedAndMissingRowIds.length})
              </button>
              <button
                type="button"
                onClick={onClose}
                style={{
                  ...btnSecondaryStyle,
                  background: '#334155',
                  borderColor: '#64748b',
                  color: '#ffffff',
                  fontWeight: 800,
                  padding: '5px 14px',
                }}
                title="关闭审核界面，返回任务列表 (也可按 ESC 键)"
              >
                ✕ 关闭审核
              </button>
            </Space>
          </div>
        }
      >
        {/* 1. VideoKit 顶部「审核标签」栏 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '8px 10px',
            border: '1px solid #1e293b',
            borderRadius: 8,
            background: '#111827',
          }}
        >
          <strong style={{ color: '#f8fafc' }}>审核标签：</strong>
          <button
            type="button"
            style={!customDir && onlyCurrentTasks ? btnPrimaryStyle : btnSecondaryStyle}
            onClick={() => {
              setCustomDir('');
              setOnlyCurrentTasks(true);
            }}
            title={outputDir}
          >
            🎯 本次任务所属文件夹 ({scanMeta.matchedTaskCount} 个视频)
          </button>
          {scanMeta.totalInDirCount > scanMeta.matchedTaskCount && (
            <button
              type="button"
              style={!customDir && !onlyCurrentTasks ? btnPrimaryStyle : btnSecondaryStyle}
              onClick={() => {
                setCustomDir('');
                setOnlyCurrentTasks(false);
              }}
              title="查看保存目录下的所有套文件夹（含历史生成的文件夹）"
            >
              📂 保存目录全部套 ({scanMeta.totalInDirCount} 个视频)
            </button>
          )}
          {customDir && (
            <span style={{ display: 'inline-flex', alignItems: 'stretch' }}>
              <button
                type="button"
                style={{ ...btnPrimaryStyle, borderRadius: '6px 0 0 6px' }}
                title={customDir}
              >
                📁 {customDir.split(/[/\\]/).filter(Boolean).pop() || customDir}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCustomDir('');
                  setOnlyCurrentTasks(true);
                }}
                style={{
                  ...btnSecondaryStyle,
                  borderRadius: '0 6px 6px 0',
                  borderLeft: 0,
                  padding: '0 8px',
                }}
                title="关闭此自定义文件夹，返回本次任务文件夹"
              >
                ×
              </button>
            </span>
          )}
          <button type="button" style={btnSecondaryStyle} onClick={handlePickCustomFolder}>
            ＋ 选择其他文件夹
          </button>
          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() => loadReviewData(customDir || outputDir, onlyCurrentTasks)}
          >
            ↻ 刷新当前文件夹
          </button>
          <span style={{ fontSize: 12, color: '#94a3b8', marginLeft: 'auto' }}>
            当前路径：{rootDir || outputDir} · 已自动绑定当前任务表 <b>{rows.length}</b> 条生成资料
          </span>
        </div>

        {/* 如果当前任务表中的任务在输出目录下还没有生成出任何视频，但系统自动展示了目录内现有视频，给出清晰提示 */}
        {onlyCurrentTasks && scanMeta.matchedTaskCount === 0 && scanMeta.totalInDirCount > 0 && (
          <div
            style={{
              marginTop: 8,
              padding: '8px 12px',
              borderRadius: 6,
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.4)',
              color: '#fde68a',
              fontSize: 12,
            }}
          >
            当前文件夹中没有匹配任务表的视频（目录内有 {scanMeta.totalInDirCount} 个其他视频）。请检查路径，或切换到“保存目录全部套”查看。
          </div>
        )}

        {/* 2. VideoKit「全部套」搜索与筛选行 + 快速定位套按钮 */}
        <div
          style={{
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            flexWrap: 'wrap',
            marginTop: 10,
          }}
        >
          <strong>全部套：</strong>
          <input
            value={suiteQuery}
            onChange={(e) => setSuiteQuery(e.target.value)}
            placeholder="搜索套名、片段名或口播文案..."
            style={{
              width: 245,
              padding: '5px 10px',
              borderRadius: 6,
              border: '1px solid #334155',
              background: '#0f172a',
              color: '#e2e8f0',
              fontSize: 12,
            }}
          />
          <span style={{ fontSize: 12, color: '#94a3b8' }}>
            当前显示 {suites.filter((suite) => (!suiteHasVideoOnly || suite.groups.some((g) => g.files.length > 0)) && suiteMatchesQuery(suite, suiteQuery) && (!suiteNeedsReviewOnly || suite.groups.some((g) => groupNeedsAttention(g, suite.groupingMode))) && (!suiteApprovedOnly || isSuiteFullyApproved(suite)) && (!vkReturnedOnly || suite.groups.some((g) => getGroupUnits(g, suite.groupingMode).some((u) => Boolean(u.row?.vkReturnState)))) && (!rejectedMovedOnly || suite.rejectedMovedRows.length > 0 || suite.groups.some((g) => getGroupUnits(g, suite.groupingMode).some((u) => u.files.length === 0 && isRowMovedToRejected(u.row)))) && (!markedRegenOnly || suite.groups.some((g) => getGroupUnits(g, suite.groupingMode).some((u) => isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row)))) && (!regeneratedOnly || suite.groups.some((g) => getGroupUnits(g, suite.groupingMode).some((u) => getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0)))).length} / {suites.length} 组。
          </span>
          <label title="排除 VK 批次目录中的组，以及已确认送达 VK 的任务；文件夹存在不代表 VK 已确认接收" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#94a3b8', cursor: 'pointer' }}>
            <input type="checkbox" checked={excludeVkGroups} onChange={(e) => setExcludeVkGroups(e.target.checked)} /> 排除 VK 批次 / 已送入组
          </label>
          <label title="只显示当前审核文件夹里至少有一个成片的任务组；仅影响显示，不改变批量操作范围" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#94a3b8', cursor: 'pointer' }}>
            <input type="checkbox" checked={suiteHasVideoOnly} onChange={(e) => setSuiteHasVideoOnly(e.target.checked)} /> 仅显示有成片的任务组
          </label>
          <label
            title="只显示缺失成片或仍有片段尚无合格/勉强版本的任务组；同一片段有一个可用版本即通过"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              color: '#94a3b8',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={suiteNeedsReviewOnly}
              onChange={(e) => { setSuiteNeedsReviewOnly(e.target.checked); if (e.target.checked) setSuiteApprovedOnly(false); }}
            />{' '}
            仅显示分段未合格的套
          </label>
          <label title="组内所有片段均已有合格或勉强可用的成片；已进入 VK 批次、已送入 VK、缺少成片或仍有未通过片段的组不显示" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#94a3b8', cursor: 'pointer' }}>
            <input type="checkbox" checked={suiteApprovedOnly} onChange={(e) => {
              setSuiteApprovedOnly(e.target.checked);
              if (e.target.checked) { setSuiteNeedsReviewOnly(false); setGroupNeedsReviewOnly(false); setVkReturnedOnly(false); setRejectedMovedOnly(false); setMarkedRegenOnly(false); setRegeneratedOnly(false); }
            }} /> 仅显示完全通过的组
          </label>
          <label
            title="仅显示缺失成片或没有任何合格/勉强版本的片段；同一片段有一个可用版本即通过"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              color: groupNeedsReviewOnly ? '#f59e0b' : '#94a3b8',
              fontWeight: groupNeedsReviewOnly ? 700 : 500,
              cursor: 'pointer',
              padding: '2px 8px',
              borderRadius: 6,
              background: groupNeedsReviewOnly ? 'rgba(245, 158, 11, 0.15)' : 'transparent',
              border: groupNeedsReviewOnly
                ? '1px solid rgba(245, 158, 11, 0.45)'
                : '1px solid transparent',
            }}
          >
            <input
              type="checkbox"
              checked={groupNeedsReviewOnly}
              onChange={(e) => { setGroupNeedsReviewOnly(e.target.checked); if (e.target.checked) setSuiteApprovedOnly(false); }}
            />{' '}
            仅显示未合格片段组
          </label>
          <label
            title="仅显示已标记为「待生成/待重新生成」或正在后台重新生成中的片段组"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              color: markedRegenOnly ? '#d8b4fe' : '#94a3b8',
              fontWeight: markedRegenOnly ? 700 : 500,
              cursor: 'pointer',
              padding: '2px 8px',
              borderRadius: 6,
              background: markedRegenOnly ? 'rgba(139, 92, 246, 0.22)' : 'transparent',
              border: markedRegenOnly
                ? '1px solid rgba(192, 132, 252, 0.55)'
                : '1px solid transparent',
            }}
          >
            <input
              type="checkbox"
              checked={markedRegenOnly}
              onChange={(e) => {
                setMarkedRegenOnly(e.target.checked);
                if (e.target.checked) setSuiteApprovedOnly(false);
              }}
            />{' '}
            ⏳ 仅看「待生成/重跑中」({suites.reduce((acc, s) => acc + s.groups.reduce((gAcc, g) => gAcc + getGroupUnits(g, s.groupingMode).filter((u) => isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row)).length, 0), 0)})
          </label>
          <label
            title="仅显示已经重新生成过的片段组（含点击重新生成过的片段、_旧视频回收站或不合格目录有旧版的片段）"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 12,
              color: regeneratedOnly ? '#fde68a' : '#94a3b8',
              fontWeight: regeneratedOnly ? 700 : 500,
              cursor: 'pointer',
              padding: '2px 8px',
              borderRadius: 6,
              background: regeneratedOnly ? 'rgba(217, 119, 6, 0.22)' : 'transparent',
              border: regeneratedOnly
                ? '1px solid rgba(251, 191, 36, 0.55)'
                : '1px solid transparent',
            }}
          >
            <input
              type="checkbox"
              checked={regeneratedOnly}
              onChange={(e) => {
                setRegeneratedOnly(e.target.checked);
                if (e.target.checked) setSuiteApprovedOnly(false);
              }}
            />{' '}
            🔁 仅看「已重新生成」({suites.reduce((acc, s) => acc + s.groups.reduce((gAcc, g) => gAcc + getGroupUnits(g, s.groupingMode).filter((u) => getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0).length, 0), 0)})
          </label>
          {reportData.rejectedMovedRowsList.length > 0 && (
            <label
              title="仅显示已有视频但被移入「不合格」目录的片段组（可预览、一键重跑或救回本套）"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                color: rejectedMovedOnly ? '#fda4af' : '#94a3b8',
                fontWeight: rejectedMovedOnly ? 700 : 500,
                cursor: 'pointer',
                padding: '2px 8px',
                borderRadius: 6,
                background: rejectedMovedOnly ? 'rgba(244, 63, 94, 0.18)' : 'transparent',
                border: rejectedMovedOnly
                  ? '1px solid rgba(251, 113, 133, 0.5)'
                  : '1px solid transparent',
              }}
            >
              <input
                type="checkbox"
                checked={rejectedMovedOnly}
                onChange={(e) => {
                  setRejectedMovedOnly(e.target.checked);
                  if (e.target.checked) setSuiteApprovedOnly(false);
                }}
              />{' '}
              🗑️ 仅看已移入「不合格」({reportData.rejectedMovedRowsList.length})
            </label>
          )}
          {prePasteOldSummary.rows.length > 0 && (
            <label
              title="仅显示粘贴/覆盖当前表格之前就已经在文件夹里的同名旧视频（尚未按当前新表格文案重新生成，口播声音还是旧文案）"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                color: prePasteOldOnly ? '#fef08a' : '#fbbf24',
                fontWeight: 700,
                cursor: 'pointer',
                padding: '2px 8px',
                borderRadius: 6,
                background: prePasteOldOnly
                  ? 'rgba(217, 119, 6, 0.35)'
                  : 'rgba(217, 119, 6, 0.14)',
                border: prePasteOldOnly
                  ? '1px solid rgba(253, 224, 71, 0.8)'
                  : '1px solid rgba(245, 158, 11, 0.45)',
              }}
            >
              <input
                type="checkbox"
                checked={prePasteOldOnly}
                onChange={(e) => {
                  setPrePasteOldOnly(e.target.checked);
                  if (e.target.checked) setSuiteApprovedOnly(false);
                }}
              />{' '}
              ⚠️ 仅看「误找回/跨批旧片」({prePasteOldSummary.rows.length})
            </label>
          )}
          {rows.some((r) => Boolean(r.vkReturnState)) && (
            <label
              title="仅显示从 VideoKit 打回要求重新生成的片段组"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                color: vkReturnedOnly ? '#fdba74' : '#94a3b8',
                fontWeight: vkReturnedOnly ? 700 : 500,
                cursor: 'pointer',
                padding: '2px 8px',
                borderRadius: 6,
                background: vkReturnedOnly ? 'rgba(234, 88, 12, 0.2)' : 'transparent',
                border: vkReturnedOnly
                  ? '1px solid rgba(251, 146, 60, 0.55)'
                  : '1px solid transparent',
              }}
            >
              <input
                type="checkbox"
                checked={vkReturnedOnly}
                onChange={(e) => {
                  setVkReturnedOnly(e.target.checked);
                  if (e.target.checked) setSuiteApprovedOnly(false);
                }}
              />{' '}
              🔗 仅看 VK 打回片段 ({rows.filter((r) => Boolean(r.vkReturnState)).length})
            </label>
          )}
        </div>

        {/* 当检测到从 ~/Downloads 误找回的旧废片或跨批次串入旧片时，给出直观醒目说明与一键重跑按钮（不碰已标 ✓合格 的正常视频） */}
        {prePasteOldSummary.rows.length > 0 && (
          <div
            style={{
              marginTop: 8,
              padding: '7px 12px',
              borderRadius: 7,
              background: 'linear-gradient(90deg, rgba(120, 53, 15, 0.42), rgba(30, 41, 59, 0.92))',
              border: '1px solid rgba(245, 158, 11, 0.6)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: 12,
              color: '#fef3c7',
            }}
          >
            <span>
              ⚠️ 精准定位到 <b style={{ color: '#fbbf24' }}>{prePasteOldSummary.rows.length}</b> 个异常旧视频（移入「不合格」后被系统从 <code>~/Downloads</code> 下载夹误找回，或跨批次串入；已排除您标了「✓合格」的成片），它们播的还是旧台词：
            </span>
            <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => handleBatchPrePasteOldRows(false)}
                disabled={prePasteOldSummary.unmarkedRowIds.length === 0}
                style={{
                  padding: '3px 10px',
                  borderRadius: 5,
                  fontSize: 11.5,
                  fontWeight: 700,
                  cursor: prePasteOldSummary.unmarkedRowIds.length === 0 ? 'default' : 'pointer',
                  background:
                    prePasteOldSummary.unmarkedRowIds.length === 0
                      ? '#334155'
                      : 'rgba(245, 158, 11, 0.25)',
                  border: '1px solid rgba(251, 191, 36, 0.7)',
                  color: '#fef3c7',
                }}
              >
                {prePasteOldSummary.unmarkedRowIds.length === 0
                  ? '✓ 已全部标为待重跑'
                  : `⏳ 将这 ${prePasteOldSummary.unmarkedRowIds.length} 个误找回旧片标为待重跑`}
              </button>
              <button
                type="button"
                onClick={() => handleBatchPrePasteOldRows(true)}
                style={{
                  padding: '3px 10px',
                  borderRadius: 5,
                  fontSize: 11.5,
                  fontWeight: 800,
                  cursor: 'pointer',
                  background: 'linear-gradient(135deg, #ea580c, #c2410c)',
                  border: '1px solid #fb923c',
                  color: '#ffffff',
                }}
              >
                🚀 立即重跑这{' '}
                {prePasteOldSummary.unmarkedRowIds.length || prePasteOldSummary.rows.length} 个误找回旧片
              </button>
            </span>
          </div>
        )}

        {/* 快速定位套按钮栏 */}
        {suites.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: 6,
              flexWrap: 'wrap',
              maxHeight: 130,
              overflow: 'auto',
              marginTop: 7,
              padding: '2px 0 6px',
            }}
          >
            {suites.map((suite, idx) => {
              if (suiteApprovedOnly && !isSuiteFullyApproved(suite)) return null;
              if (suiteHasVideoOnly && !suite.groups.some((group) => group.files.length > 0)) return null;
              const suiteUnits = suite.groups.flatMap((g) => getGroupUnits(g, suite.groupingMode));
              if (vkReturnedOnly && !suiteUnits.some((u) => Boolean(u.row?.vkReturnState))) return null;
              if (rejectedMovedOnly && suite.rejectedMovedRows.length === 0 && !suiteUnits.some((u) => u.files.length === 0 && isRowMovedToRejected(u.row))) return null;
              if (markedRegenOnly && !suiteUnits.some((u) => isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row))) return null;
              if (regeneratedOnly && !suiteUnits.some((u) => getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0)) return null;
              if (prePasteOldOnly && !suiteUnits.some((u) => u.files.length > 0 && u.files.every((f) => isSuspectOldOrCrossBatchFile(f, u.row, statuses[f.path], rootDir)))) return null;
              if (suiteQuery && !suiteMatchesQuery(suite, suiteQuery)) {
                return null;
              }
              const unselected = suiteUnits.filter((u) => !u.files.some((f) => statuses[f.path] === 'pass' || statuses[f.path] === 'usable')).length;
              if (suiteNeedsReviewOnly && unselected === 0) return null;
              const countInfo = groupNeedsReviewOnly
                ? unselected === 0
                  ? '所有片段均有可用版本'
                  : `${unselected} 待选 / ${suiteUnits.length} 片段`
                : `${suiteUnits.length} 片段`;
              return (
                <button
                  key={suite.suiteName}
                  type="button"
                  style={btnSecondaryStyle}
                  onClick={() => scrollToSuite(idx)}
                >
                  {suite.suiteName} · {countInfo}
                </button>
              );
            })}
          </div>
        )}

        {/* 3. VideoKit「全部套 · 逐组审核」播放倍速、声音、同组 4× 静音预览、分组方式、卡片宽度控制栏 */}
        <div
          style={{
            marginTop: 10,
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            flexWrap: 'wrap',
            paddingBottom: 8,
            borderBottom: '1px solid #1e293b',
          }}
        >
          <strong style={{ fontSize: 15, color: '#f8fafc' }}>
            {view === 'pass' ? '全部套 · 已选二次检查' : '全部套 · 逐组审核'}
          </strong>
          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() => {
              const next: Record<string, boolean> = {};
              for (const s of suites) next[s.suiteName] = true;
              setCollapsedSuites(next);
            }}
          >
            全部折叠
          </button>
          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() => setCollapsedSuites({})}
          >
            全部展开
          </button>

          {/* 1:1 复刻 VideoKit 统一设置所有套分组（按文件名分组 / 按文件夹分组） */}
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              color: '#cbd5e1',
            }}
          >
            统一设置所有套分组
            <select
              value={
                new Set(suites.map((s) => s.groupingMode)).size > 1
                  ? 'mixed'
                  : suites[0]?.groupingMode || groupingMode
              }
              onChange={(e) => {
                const nextMode = e.target.value === 'folder' ? 'folder' : 'name';
                setGroupingMode(nextMode);
                setSuiteGroupingModes({});
              }}
              style={{
                padding: '3px 7px',
                borderRadius: 5,
                border: '1px solid #334155',
                background: '#0f172a',
                color: '#e2e8f0',
                fontSize: 12,
              }}
            >
              {new Set(suites.map((s) => s.groupingMode)).size > 1 && (
                <option value="mixed" disabled>
                  各套分别设置
                </option>
              )}
              <option value="name">按文件名分组</option>
              <option value="folder">按文件夹分组</option>
            </select>
          </label>

          {/* 快捷一键切换按钮：按文件名分组 vs 按文件夹分组 */}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              style={
                suites.every((s) => s.groupingMode === 'name')
                  ? btnPrimaryStyle
                  : btnSecondaryStyle
              }
              onClick={() => {
                setGroupingMode('name');
                setSuiteGroupingModes({});
              }}
              title="按片段文件名（片段1、片段2…）归组显示"
            >
              🔤 按文件名分组
            </button>
            <button
              type="button"
              style={
                suites.length > 0 && suites.every((s) => s.groupingMode === 'folder')
                  ? btnPrimaryStyle
                  : btnSecondaryStyle
              }
              onClick={() => {
                setGroupingMode('folder');
                setSuiteGroupingModes({});
              }}
              title="按文件夹层级归组显示，内部同时保留同名片段彩色边框子组"
            >
              📁 按文件夹分组
            </button>
          </span>

          <label
            title="开启后额外去掉 -1、_2 等纯数字尾缀归为同组"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
              color: '#94a3b8',
              cursor: 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={numericSuffix}
              onChange={(e) => setNumericSuffix(e.target.checked)}
            />{' '}
            数字尾缀也视为版本（如 -1、_2）
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
            有声悬停倍速{' '}
            <select
              value={hoverRate}
              onChange={(e) => setHoverRate(Number(e.target.value) || 2)}
              style={{
                padding: '3px 7px',
                borderRadius: 5,
                border: '1px solid #334155',
                background: '#0f172a',
                color: '#e2e8f0',
                fontSize: 12,
              }}
            >
              {[0.5, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((r) => (
                <option key={r} value={r}>
                  {r}×
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={hoverAudio}
              onChange={(e) => setHoverAudio(e.target.checked)}
            />{' '}
            悬停声音
          </label>

          <label
            title="鼠标移入某个片段组时，组内所有候选视频自动 4× 静音循环预览；鼠标移到单个视频上时按悬停倍速有声播放"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              checked={groupHoverPreview}
              onChange={(e) => setGroupHoverPreview(e.target.checked)}
            />{' '}
            同组静音预览（固定 4×）
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            卡片宽度{' '}
            <input
              type="range"
              min={120}
              max={360}
              step={10}
              value={cardWidth}
              onChange={(e) => setCardWidth(Number(e.target.value) || 210)}
            />{' '}
            {cardWidth}px
          </label>

          {/* 画面下方显示信息：总开关 + 三个独立子项开关（文件名字 / 文案内容 / 最终描述词） */}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 8px',
              borderRadius: 7,
              background: 'rgba(15, 23, 42, 0.92)',
              border: cardInfoMaster ? '1px solid rgba(56, 189, 248, 0.45)' : '1px solid #334155',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: 12, color: '#cbd5e1', fontWeight: 600 }}>画面下方显示：</span>
            <button
              type="button"
              onClick={() => handleToggleCardInfoMaster(!cardInfoMaster)}
              title="画面下方文字总开关：关闭后隐藏画面下方所有文字，开启后按右侧单选项显示"
              style={{
                padding: '2px 8px',
                borderRadius: 5,
                fontSize: 11.5,
                fontWeight: 800,
                cursor: 'pointer',
                border: cardInfoMaster ? '1px solid #0284c7' : '1px solid #475569',
                background: cardInfoMaster
                  ? 'linear-gradient(135deg, #0284c7, #0369a1)'
                  : '#1e293b',
                color: cardInfoMaster ? '#ffffff' : '#94a3b8',
              }}
            >
              {cardInfoMaster ? '🟢 总开关：开' : '⚪ 总开关：关'}
            </button>
            <button
              type="button"
              onClick={() => handleToggleCardInfoItem('fileName')}
              title="单独控制是否在画面下方显示「文件名字＋分辨率」"
              style={{
                padding: '2px 7px',
                borderRadius: 5,
                fontSize: 11.5,
                fontWeight: showCardFileName && cardInfoMaster ? 700 : 500,
                cursor: 'pointer',
                opacity: cardInfoMaster ? 1 : 0.55,
                border:
                  showCardFileName && cardInfoMaster
                    ? '1px solid rgba(148, 163, 184, 0.7)'
                    : '1px solid #334155',
                background:
                  showCardFileName && cardInfoMaster ? 'rgba(51, 65, 85, 0.85)' : 'transparent',
                color: showCardFileName && cardInfoMaster ? '#f8fafc' : '#94a3b8',
              }}
            >
              {showCardFileName ? '✓ ' : ''}文件名字
            </button>
            <button
              type="button"
              onClick={() => handleToggleCardInfoItem('script')}
              title="单独控制是否在画面下方显示提取出的口播「文案内容」"
              style={{
                padding: '2px 7px',
                borderRadius: 5,
                fontSize: 11.5,
                fontWeight: showCardScript && cardInfoMaster ? 700 : 500,
                cursor: 'pointer',
                opacity: cardInfoMaster ? 1 : 0.55,
                border:
                  showCardScript && cardInfoMaster
                    ? '1px solid rgba(56, 189, 248, 0.75)'
                    : '1px solid #334155',
                background:
                  showCardScript && cardInfoMaster ? 'rgba(14, 116, 144, 0.35)' : 'transparent',
                color: showCardScript && cardInfoMaster ? '#7dd3fc' : '#94a3b8',
              }}
            >
              {showCardScript ? '✓ ' : ''}文案内容
            </button>
            <button
              type="button"
              onClick={() => handleToggleCardInfoItem('prompt')}
              title="单独控制是否在画面下方显示完整「最终描述词」（超长自动可滚动）"
              style={{
                padding: '2px 7px',
                borderRadius: 5,
                fontSize: 11.5,
                fontWeight: showCardPrompt && cardInfoMaster ? 700 : 500,
                cursor: 'pointer',
                opacity: cardInfoMaster ? 1 : 0.55,
                border:
                  showCardPrompt && cardInfoMaster
                    ? '1px solid rgba(167, 139, 250, 0.75)'
                    : '1px solid #334155',
                background:
                  showCardPrompt && cardInfoMaster ? 'rgba(109, 40, 217, 0.28)' : 'transparent',
                color: showCardPrompt && cardInfoMaster ? '#ddd6fe' : '#94a3b8',
              }}
            >
              {showCardPrompt ? '✓ ' : ''}最终描述词
            </button>
          </span>

          <span style={{ fontSize: 12, color: '#64748b' }}>
            每套标题旁可单独切换分组方式；统一设置会应用到所有套。操作：悬停预览视频 · 双击查看大图/原声 · 右键功能菜单 · 底部标记
          </span>
        </div>

        {/* 4. 主体：各套与片段组双列网格（1:1 复刻 VideoKit visualReviewSuiteSection） */}
        <div style={{ marginTop: 10 }}>
          {suites.length === 0 ? (
            <div
              style={{
                padding: '48px 20px',
                textAlign: 'center',
                color: '#94a3b8',
                border: '1px dashed #334155',
                borderRadius: 8,
                marginTop: 12,
              }}
            >
              当前文件夹（{rootDir || outputDir}）下还没有找到已生成的 .mp4 视频文件。
              <div style={{ marginTop: 10 }}>
                <button type="button" style={btnSecondaryStyle} onClick={handlePickCustomFolder}>
                  📂 选择其他审核文件夹
                </button>
              </div>
            </div>
          ) : (
            suites.map((suite, suiteIndex) => {
              if (suiteApprovedOnly && !isSuiteFullyApproved(suite)) return null;
              if (suiteHasVideoOnly && !suite.groups.some((group) => group.files.length > 0)) return null;
              const suiteUnits = suite.groups.flatMap((g) => getGroupUnits(g, suite.groupingMode));
              if (vkReturnedOnly && !suiteUnits.some((u) => Boolean(u.row?.vkReturnState))) return null;
              if (
                rejectedMovedOnly &&
                suite.rejectedMovedRows.length === 0 &&
                !suiteUnits.some((u) => u.files.length === 0 && isRowMovedToRejected(u.row))
              )
                return null;
              if (
                markedRegenOnly &&
                !suiteUnits.some((u) => isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row))
              )
                return null;
              if (
                regeneratedOnly &&
                !suiteUnits.some(
                  (u) => getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0,
                )
              )
                return null;
              if (
                prePasteOldOnly &&
                !suiteUnits.some(
                  (u) =>
                    u.files.length > 0 &&
                    u.files.every((f) =>
                      isSuspectOldOrCrossBatchFile(f, u.row, statuses[f.path], rootDir),
                    ),
                )
              )
                return null;
              const currentSuiteOffset = runningGlobalGroupOffset;
              runningGlobalGroupOffset += suite.groups.length;

              if (suiteQuery && !suiteMatchesQuery(suite, suiteQuery)) {
                return null;
              }
              const totalUnits = suiteUnits.length;
              const chosenUnits = suiteUnits.filter((u) =>
                u.files.some((file) => statuses[file.path] === 'pass' || statuses[file.path] === 'usable'),
              ).length;
              const unselectedUnits = totalUnits - chosenUnits;
              if (suiteNeedsReviewOnly && unselectedUnits === 0) return null;

              const isNeedsReview = groupNeedsReviewOnly && view !== 'pass';
              const groupsWithIndex = suite.groups.map((group, originalGroupIndex) => ({
                group,
                originalGroupIndex,
              }));

              let filteredGroups = groupsWithIndex;
              if (view === 'pass') {
                filteredGroups = groupsWithIndex
                  .map(({ group, originalGroupIndex }) => ({
                    group: {
                      ...group,
                      files: group.files.filter(
                        (f) => statuses[f.path] === 'pass' || statuses[f.path] === 'usable',
                      ),
                      placeholderItems: [],
                    },
                    originalGroupIndex,
                  }))
                  .filter(({ group }) => group.files.length > 0);
              } else {
                if (isNeedsReview) {
                  filteredGroups = filteredGroups.filter(
                    ({ group }) => groupNeedsAttention(group, suite.groupingMode),
                  );
                }
                if (vkReturnedOnly) {
                  filteredGroups = filteredGroups.filter(({ group }) =>
                    getGroupUnits(group, suite.groupingMode).some((u) => Boolean(u.row?.vkReturnState)),
                  );
                }
                if (rejectedMovedOnly) {
                  filteredGroups = filteredGroups.filter(({ group }) =>
                    getGroupUnits(group, suite.groupingMode).some(
                      (u) => u.files.length === 0 && isRowMovedToRejected(u.row),
                    ),
                  );
                }
                if (markedRegenOnly) {
                  filteredGroups = filteredGroups.filter(({ group }) =>
                    getGroupUnits(group, suite.groupingMode).some(
                      (u) => isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row),
                    ),
                  );
                }
                if (regeneratedOnly) {
                  filteredGroups = filteredGroups.filter(({ group }) =>
                    getGroupUnits(group, suite.groupingMode).some(
                      (u) => getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0,
                    ),
                  );
                }
                if (prePasteOldOnly) {
                  filteredGroups = filteredGroups.filter(({ group }) =>
                    getGroupUnits(group, suite.groupingMode).some(
                      (u) =>
                        u.files.length > 0 &&
                        u.files.every((f) =>
                          isSuspectOldOrCrossBatchFile(f, u.row, statuses[f.path], rootDir),
                        ),
                    ),
                  );
                }
              }

              if (
                suiteQuery.trim() &&
                !suite.suiteName.toLowerCase().includes(suiteQuery.trim().toLowerCase())
              ) {
                filteredGroups = filteredGroups.filter(({ group }) =>
                  groupMatchesQuery(group, suite.groupingMode, suiteQuery),
                );
              }

              const suiteInVk =
                vkBatchGroups.includes(suite.suiteName) ||
                suiteUnits.some((u) => Boolean(u.row?.vkDeliveredAt));

              return (
                <section
                  key={suite.suiteName}
                  id={`hedra-vr-suite-${suiteIndex}`}
                  style={{
                    border: '1px solid #1e293b',
                    borderRadius: 8,
                    padding: 9,
                    background: '#111827',
                    marginTop: 10,
                  }}
                >
                  {/* 套标题栏 */}
                  <div
                    style={{
                      display: 'flex',
                      gap: 8,
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      marginBottom: suite.collapsed ? 0 : 7,
                    }}
                  >
                    <button
                      type="button"
                      style={btnSecondaryStyle}
                      onClick={() =>
                        setCollapsedSuites((prev) => ({
                          ...prev,
                          [suite.suiteName]: !prev[suite.suiteName],
                        }))
                      }
                    >
                      {suite.collapsed ? '▶ 展开本套' : '▼ 折叠本套'}
                    </button>
                    <strong style={{ fontSize: 16, color: '#f8fafc', wordBreak: 'break-all' }}>{suite.suiteName}</strong>
                    {suiteInVk && (
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: 999,
                          fontSize: 11,
                          fontWeight: 700,
                          background: 'rgba(59, 130, 246, 0.2)',
                          color: '#93c5fd',
                          border: '1px solid rgba(96, 165, 250, 0.45)',
                        }}
                      >
                        📦 已推送 VK
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: '#94a3b8' }}>
                      {totalUnits} 个片段 ·{' '}
                      <span>{chosenUnits} 个已有合格/勉强</span>
                      {suite.rejectedMovedRows.length > 0 ? (
                        <span style={{ color: '#fda4af', fontWeight: 800 }}>
                          {' '}
                          · 🗑️ {suite.rejectedMovedRows.length} 个已移入「不合格」目录（已在原序号位置显示）
                        </span>
                      ) : null}
                      {suite.missingRows.length > 0 ? (
                        <span style={{ color: '#f87171', fontWeight: 800 }}>
                          {' '}
                          · ⚠️ {suite.missingRows.length} 个片段尚未生成视频（已在原序号位置显示）
                        </span>
                      ) : null}
                      {isNeedsReview ? (
                        <span style={{ color: '#f59e0b', fontWeight: 700 }}>
                          {' '}
                          · 筛选未合格：{unselectedUnits} 个片段
                        </span>
                      ) : null}
                    </span>
                    {suite.rejectedMovedRows.length > 0 && (
                      <button
                        type="button"
                        style={{
                          ...btnPrimaryStyle,
                          background: 'linear-gradient(135deg, #e11d48, #be123c)',
                          borderColor: '#fb7185',
                          color: '#fff',
                          fontWeight: 700,
                        }}
                        onClick={async () => {
                          try {
                            const ids = suite.rejectedMovedRows.map((r) => r.id);
                            await IPC.send('flowPoolStartSelected', ids, 'regenerate');
                            onSelectAndFocusRows(ids);
                            message.success(
                              `🚀 已立即开始重新生成本套 ${ids.length} 个「已移入不合格」片段（可继续审核）`,
                            );
                          } catch (e: any) {
                            message.error(e?.message || String(e));
                          }
                        }}
                        title={`一键重新生成本套已移入「不合格」目录的 ${suite.rejectedMovedRows.length} 个片段`}
                      >
                        🚀 重跑本套不合格 ({suite.rejectedMovedRows.length})
                      </button>
                    )}
                    {suite.missingRows.length > 0 && (
                      <button
                        type="button"
                        style={{
                          ...btnPrimaryStyle,
                          background: 'linear-gradient(135deg, #ea580c, #dc2626)',
                          borderColor: '#f97316',
                          color: '#fff',
                          fontWeight: 700,
                        }}
                        onClick={async () => {
                          try {
                            const ids = suite.missingRows.map((r) => r.id);
                            await IPC.send('flowPoolStartSelected', ids, 'regenerate');
                            onSelectAndFocusRows(ids);
                            message.success(
                              `🚀 已立即开始补生本套 ${ids.length} 个未生成片段（可继续审核）`,
                            );
                          } catch (e: any) {
                            message.error(e?.message || String(e));
                          }
                        }}
                        title={`一键开始生成本套尚未生成视频的 ${suite.missingRows.length} 个缺失片段`}
                      >
                        🚀 一键补生本套未生成 ({suite.missingRows.length})
                      </button>
                    )}
                    <button
                      type="button"
                      style={{
                        ...btnSecondaryStyle,
                        borderColor: 'rgba(129, 140, 248, 0.45)',
                        color: '#a5b4fc',
                      }}
                      onClick={() => {
                        const opts = {
                          scope: 'suite' as const,
                          suiteName: suite.suiteName,
                          folderMode: 'selected_assets' as const,
                          autoAnalyze: false,
                        };
                        if (onPushToVk) {
                          onPushToVk(opts);
                          return;
                        }
                        IPC.send('flowPoolPushToVideoKit', opts)
                          .then((res) =>
                            message.success(
                              `✂️ 已推送「${suite.suiteName}」（${res.rowCount} 条生成资料）到 VideoKit`,
                            ),
                          )
                          .catch((e: any) => message.error(e?.message || String(e)));
                      }}
                      title={
                        suiteInVk
                          ? `该套已推送过 VK；若 VK 重启或需重新载入，点击可重新推送本套「${suite.suiteName}」到 VideoKit`
                          : `仅将本套「${suite.suiteName}」推送到 VideoKit 文案自动剪辑`
                      }
                    >
                      {suiteInVk ? '🔄 重推本套到 VK' : '✂️ 推送本套到 VK'}
                    </button>
                    <button
                      type="button"
                      style={btnSecondaryStyle}
                      onClick={() => {
                        const firstFile = suite.groups.find((g) => g.files.length > 0)?.files[0];
                        if (firstFile) IPC.send('flowPoolOpenPath', firstFile.path);
                      }}
                    >
                      📂 打开本套文件夹
                    </button>
                    <label
                      style={{
                        display: 'inline-flex',
                        gap: 5,
                        alignItems: 'center',
                        fontSize: 12,
                        color: '#cbd5e1',
                      }}
                    >
                      本套分组
                      <select
                        value={suite.groupingMode}
                        onChange={(e) => {
                          const nextMode = e.target.value === 'folder' ? 'folder' : 'name';
                          setSuiteGroupingModes((prev) => ({
                            ...prev,
                            [suite.suiteName]: nextMode,
                          }));
                        }}
                        style={{
                          width: 'auto',
                          padding: '3px 7px',
                          borderRadius: 5,
                          border: '1px solid #334155',
                          background: '#0f172a',
                          color: '#e2e8f0',
                          fontSize: 12,
                        }}
                      >
                        <option value="name">按文件名分组</option>
                        <option value="folder">按文件夹分组</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      style={{
                        ...btnSecondaryStyle,
                        borderColor: 'rgba(74, 222, 128, 0.35)',
                        color: '#4ade80',
                      }}
                      onClick={() => {
                        const allFilesInSuite = suiteUnits.flatMap((u) =>
                          u.files.length > 0 ? [u.files[0]] : [],
                        );
                        handlePassGroup(allFilesInSuite, true);
                      }}
                      title="将本套所有片段组的首个候选视频一键标为「✓ 合格」，随后只需把少数有问题的片段取消或改标即可"
                    >
                      ✅ 本套全部标为合格
                    </button>
                  </div>

                  {/* 套内片段组双列自适应网格（与 VideoKit minmax(660px, 1fr) 完全一致） */}
                  {!suite.collapsed &&
                    (filteredGroups.length > 0 ? (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(660px, 1fr))',
                          gap: 6,
                          alignItems: 'start',
                        }}
                      >
                        {filteredGroups.map(({ group, originalGroupIndex }) => {
                          const isFolderMode = suite.groupingMode === 'folder';
                          const folderUnits = isFolderMode ? getGroupUnits(group, 'folder') : [];
                          const isMissingClipGroup = !isFolderMode && group.files.length === 0;
                          const row = isFolderMode
                            ? folderUnits.length === 1
                              ? folderUnits[0].row
                              : undefined
                            : group.matchedRow;
                          const isMovedRejectedGroup =
                            isMissingClipGroup && isRowMovedToRejected(row);
                          const groupRegenCount = getGroupRegenCount(group, row);
                          const rowMarkedForRegen = isRowMarkedForRegen(row);
                          const rowRegeneratingNow = isRowRegeneratingNow(row);
                          const passCount = group.files.filter(
                            (f) => statuses[f.path] === 'pass',
                          ).length;
                          const usableCount = group.files.filter(
                            (f) => statuses[f.path] === 'usable',
                          ).length;
                          const rejectCount = group.files.filter(
                            (f) => statuses[f.path] === 'reject',
                          ).length;
                          const folderRejectedCount = isFolderMode
                            ? folderUnits.filter((u) => u.files.length === 0 && isRowMovedToRejected(u.row)).length
                            : 0;
                          const folderMissingCount = isFolderMode
                            ? folderUnits.filter((u) => u.files.length === 0 && !isRowMovedToRejected(u.row)).length
                            : 0;
                          const badge = isMovedRejectedGroup
                            ? {
                                text: '🗑️ 已移入「不合格」目录',
                                style: {
                                  display: 'inline-block',
                                  padding: '1px 8px',
                                  borderRadius: 999,
                                  fontSize: 11,
                                  fontWeight: 800,
                                  background: 'rgba(244, 63, 94, 0.24)',
                                  color: '#fda4af',
                                  border: '1px solid rgba(251, 113, 133, 0.65)',
                                } as React.CSSProperties,
                              }
                            : isMissingClipGroup
                              ? {
                                  text: '⚠️ 尚未生成视频',
                                  style: {
                                    display: 'inline-block',
                                    padding: '1px 7px',
                                    borderRadius: 999,
                                    fontSize: 11,
                                    fontWeight: 800,
                                    background: 'rgba(239, 68, 68, 0.22)',
                                    color: '#fca5a5',
                                    border: '1px solid rgba(248, 113, 113, 0.55)',
                                  } as React.CSSProperties,
                                }
                              : formatGroupBadge(passCount, usableCount, rejectCount);
                          const allPassed =
                            group.files.length > 0 && passCount === group.files.length;
                          const nameSubgroups = isFolderMode
                            ? folderUnits.filter((u) => {
                                if (view === 'pass') return u.files.length > 0;
                                if (
                                  isNeedsReview &&
                                  u.files.some(
                                    (f) =>
                                      statuses[f.path] === 'pass' || statuses[f.path] === 'usable',
                                  )
                                ) {
                                  return false;
                                }
                                if (vkReturnedOnly && !u.row?.vkReturnState) return false;
                                if (
                                  rejectedMovedOnly &&
                                  !(u.files.length === 0 && isRowMovedToRejected(u.row))
                                ) {
                                  return false;
                                }
                                if (
                                  markedRegenOnly &&
                                  !(isRowMarkedForRegen(u.row) || isRowRegeneratingNow(u.row))
                                ) {
                                  return false;
                                }
                                if (
                                  regeneratedOnly &&
                                  !(getGroupRegenCount({ files: u.files, matchedRow: u.row }, u.row) > 0)
                                ) {
                                  return false;
                                }
                                if (
                                  prePasteOldOnly &&
                                  !(
                                    u.files.length > 0 &&
                                    u.files.every((f) =>
                                      isSuspectOldOrCrossBatchFile(
                                        f,
                                        u.row,
                                        statuses[f.path],
                                        rootDir,
                                      ),
                                    )
                                  )
                                ) {
                                  return false;
                                }
                                return true;
                              })
                            : [];

                          return (
                            <section
                              key={group.rawKey}
                              data-review-group={encodeURIComponent(group.rawKey)}
                              onMouseEnter={() => {
                                if (groupHoverPreview && !isMissingClipGroup)
                                  setPlayingGroupKey(group.rawKey);
                              }}
                              onMouseLeave={() => {
                                if (playingGroupKey === group.rawKey) setPlayingGroupKey(null);
                              }}
                              style={{
                                minWidth: 0,
                                gridColumn:
                                  group.files.length > 3 || isFolderMode
                                    ? '1 / -1'
                                    : undefined,
                                border: rowRegeneratingNow
                                  ? '1.5px solid rgba(59, 130, 246, 0.8)'
                                  : rowMarkedForRegen
                                    ? '1.5px dashed rgba(168, 85, 247, 0.8)'
                                    : isMovedRejectedGroup
                                      ? '1.5px dashed rgba(251, 113, 133, 0.7)'
                                      : isMissingClipGroup
                                        ? '1.5px dashed rgba(248, 113, 113, 0.65)'
                                        : passCount > 0
                                          ? '1px solid rgba(74, 222, 128, 0.25)'
                                          : '1px solid #1e293b',
                                borderRadius: 7,
                                padding: 6,
                                background: rowRegeneratingNow
                                  ? 'linear-gradient(135deg, rgba(30, 58, 138, 0.28), rgba(15, 23, 42, 0.96))'
                                  : rowMarkedForRegen
                                    ? 'linear-gradient(135deg, rgba(88, 28, 135, 0.26), rgba(15, 23, 42, 0.96))'
                                    : isMovedRejectedGroup
                                      ? 'linear-gradient(135deg, rgba(136, 19, 55, 0.26), rgba(15, 23, 42, 0.96))'
                                      : isMissingClipGroup
                                        ? 'linear-gradient(135deg, rgba(127, 29, 29, 0.24), rgba(15, 23, 42, 0.96))'
                                        : passCount > 0
                                          ? 'linear-gradient(rgba(74, 222, 128, .03), rgba(74, 222, 128, .03)), #0f172a'
                                          : '#0f172a',
                              }}
                            >
                              {/* 片段组头部：1. 片段 1 | 1 个候选 | 已选 0 个 | 改词/标重跑/整组通过 */}
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 8,
                                  marginBottom: 5,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <strong
                                  style={{
                                    minWidth: 100,
                                    color: isMovedRejectedGroup
                                      ? '#fda4af'
                                      : isMissingClipGroup
                                        ? '#fca5a5'
                                        : '#f8fafc',
                                    fontSize: 13,
                                    wordBreak: 'break-all',
                                  }}
                                >
                                  {currentSuiteOffset + originalGroupIndex + 1}.{' '}
                                  {isFolderMode
                                    ? group.key
                                    : row?.groupName || `${suite.suiteName} - ${group.key}`}
                                </strong>
                                <span
                                  style={{
                                    fontSize: 12,
                                    color: isMovedRejectedGroup
                                      ? '#fda4af'
                                      : isMissingClipGroup
                                        ? '#f87171'
                                        : '#94a3b8',
                                    fontWeight: isMissingClipGroup ? 700 : 400,
                                  }}
                                >
                                  {isMovedRejectedGroup
                                    ? '成片在「不合格」'
                                    : isMissingClipGroup
                                      ? '0 个候选（缺失）'
                                      : `${group.files.length} 个${view === 'pass' ? '已选' : '候选'}`}
                                </span>
                                <span style={badge.style}>{badge.text}</span>
                                {isFolderMode && folderRejectedCount > 0 && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(244, 63, 94, 0.22)',
                                      color: '#fda4af',
                                      border: '1px solid rgba(251, 113, 133, 0.6)',
                                    }}
                                  >
                                    🗑️ {folderRejectedCount} 个不合格已在原位标出
                                  </span>
                                )}
                                {isFolderMode && folderMissingCount > 0 && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(239, 68, 68, 0.2)',
                                      color: '#fca5a5',
                                      border: '1px solid rgba(248, 113, 113, 0.55)',
                                    }}
                                  >
                                    ⚠️ {folderMissingCount} 个缺失已在原位标出
                                  </span>
                                )}
                                {rowRegeneratingNow && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(37, 99, 235, 0.28)',
                                      color: '#93c5fd',
                                      border: '1px solid rgba(96, 165, 250, 0.7)',
                                    }}
                                  >
                                    🔄 正在重新生成中…
                                  </span>
                                )}
                                {!rowRegeneratingNow && rowMarkedForRegen && (
                                  <span
                                    title="此片段已标记为「待生成/待重新生成」，已在主界面任务表中勾选，可随时统一批量启动生成"
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 8px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(139, 92, 246, 0.28)',
                                      color: '#e9d5ff',
                                      border: '1px solid rgba(192, 132, 252, 0.7)',
                                    }}
                                  >
                                    ⏳ 已标记「待生成」
                                  </span>
                                )}
                                {(() => {
                                  const isGroupPrePasteOld =
                                    !isFolderMode &&
                                    group.files.length > 0 &&
                                    group.files.every((f) =>
                                      isSuspectOldOrCrossBatchFile(f, row, statuses[f.path], rootDir),
                                    );
                                  if (isGroupPrePasteOld) {
                                    const anyCross = group.files.some((f) =>
                                      isCrossBatchVideoFile(f, rootDir),
                                    );
                                    return (
                                      <span
                                        title={`此片段原视频移入「不合格」后，被系统从 ~/Downloads 下载夹误找回或跨批次串入旧视频（并非新生成）${groupRegenCount > 0 ? `；历史曾重跑 ${groupRegenCount} 次` : ''}`}
                                        style={{
                                          display: 'inline-block',
                                          padding: '1px 8px',
                                          borderRadius: 999,
                                          fontSize: 11,
                                          fontWeight: 800,
                                          background: 'rgba(217, 119, 6, 0.28)',
                                          color: '#fef08a',
                                          border: '1px solid rgba(251, 191, 36, 0.75)',
                                        }}
                                      >
                                        {anyCross ? '⚠️ 跨批串入旧片' : '⚠️ 下载夹误找回旧片'}
                                        {groupRegenCount > 0 ? `（历史×${groupRegenCount}）` : ''}
                                      </span>
                                    );
                                  }
                                  if (groupRegenCount > 0) {
                                    return (
                                      <span
                                        title={`此片段是重新生成的成片（累计重生成 ${groupRegenCount} 次；旧版本已备份在 _旧视频回收站 或 不合格 目录）`}
                                        style={{
                                          display: 'inline-block',
                                          padding: '1px 8px',
                                          borderRadius: 999,
                                          fontSize: 11,
                                          fontWeight: 800,
                                          background: 'rgba(217, 119, 6, 0.26)',
                                          color: '#fde68a',
                                          border: '1px solid rgba(251, 191, 36, 0.65)',
                                        }}
                                      >
                                        🔁 已重新生成{groupRegenCount > 1 ? ` ×${groupRegenCount}` : ''}
                                      </span>
                                    );
                                  }
                                  return null;
                                })()}
                                {row?.vkReturnState === 'pending_regen' && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 7px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(234, 88, 12, 0.25)',
                                      color: '#fdba74',
                                      border: '1px solid rgba(251, 146, 60, 0.6)',
                                    }}
                                  >
                                    🔗 VK打回·待重跑
                                  </span>
                                )}
                                {row?.vkReturnState === 'running_regen' && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 7px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(37, 99, 235, 0.25)',
                                      color: '#93c5fd',
                                      border: '1px solid rgba(96, 165, 250, 0.6)',
                                    }}
                                  >
                                    ⚡ VK打回·重跑中
                                  </span>
                                )}
                                {row?.vkReturnState === 'synced_back' && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 7px',
                                      borderRadius: 999,
                                      fontSize: 11,
                                      fontWeight: 800,
                                      background: 'rgba(22, 163, 74, 0.22)',
                                      color: '#86efac',
                                      border: '1px solid rgba(74, 222, 128, 0.5)',
                                    }}
                                  >
                                    ✅ VK重跑已回传
                                  </span>
                                )}
                                {row?.vkUpdatedPrompt && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 6px',
                                      borderRadius: 4,
                                      fontSize: 10,
                                      fontWeight: 700,
                                      background: 'rgba(124, 58, 237, 0.25)',
                                      color: '#ddd6fe',
                                      border: '1px solid rgba(167, 139, 250, 0.5)',
                                    }}
                                  >
                                    ✏️ VK已同步改词
                                  </span>
                                )}
                                {row?.vkUpdatedImage && (
                                  <span
                                    style={{
                                      display: 'inline-block',
                                      padding: '1px 6px',
                                      borderRadius: 4,
                                      fontSize: 10,
                                      fontWeight: 700,
                                      background: 'rgba(8, 145, 178, 0.25)',
                                      color: '#a5f3fc',
                                      border: '1px solid rgba(34, 211, 238, 0.5)',
                                    }}
                                  >
                                    🖼 VK已换图
                                  </span>
                                )}

                                <div
                                  style={{
                                    marginLeft: 'auto',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 6,
                                  }}
                                >
                                  {row && (
                                    <>
                                      <Tooltip
                                        title={
                                          rowMarkedForRegen
                                            ? `当前已标记为「待生成」并在主表勾选；点击可取消待生成标记并恢复为已完成`
                                            : `仅将此片段标记为「待生成/待重新生成」并在任务表中自动勾选（不立即启动浏览器，方便全部审完后统一生成或通过顶部「⏳ 仅看已标待生成」快速回看）`
                                        }
                                      >
                                        <button
                                          type="button"
                                          disabled={rowRegeneratingNow}
                                          onClick={() => handleToggleMarkRegenRow(row)}
                                          style={{
                                            padding: '2px 8px',
                                            fontSize: 11,
                                            fontWeight: 700,
                                            background: rowMarkedForRegen
                                              ? 'linear-gradient(135deg, #7c3aed, #6d28d9)'
                                              : 'rgba(245, 158, 11, 0.16)',
                                            border: rowMarkedForRegen
                                              ? '1px solid #c084fc'
                                              : '1px solid rgba(251, 191, 36, 0.5)',
                                            borderRadius: 4,
                                            color: rowMarkedForRegen ? '#ffffff' : '#fde68a',
                                            cursor: rowRegeneratingNow ? 'default' : 'pointer',
                                            boxShadow: rowMarkedForRegen
                                              ? '0 1px 4px rgba(124, 58, 237, 0.35)'
                                              : 'none',
                                          }}
                                        >
                                          {rowMarkedForRegen ? '⏳ 已标待生成 (取消)' : '⏳ 标记为待生成'}
                                        </button>
                                      </Tooltip>
                                      <Tooltip
                                        title={
                                          rowRegeneratingNow
                                            ? `正在后台重新生成此片段：${row.groupName}`
                                            : `立即在后台开始重新生成此片段（不关闭当前审核界面，可继续往下审核）\n关联图片：${row.imageName || '未填'}\n生成命名：${row.groupName}${groupRegenCount > 0 ? `\n此片段已重新生成过 ${groupRegenCount} 次` : ''}`
                                        }
                                      >
                                        <button
                                          type="button"
                                          disabled={rowRegeneratingNow}
                                          onClick={() => handleDirectRegenerateRow(row)}
                                          style={{
                                            padding: '2px 9px',
                                            fontSize: 11,
                                            fontWeight: 700,
                                            background: rowRegeneratingNow
                                              ? 'linear-gradient(135deg, #1677ff, #0958d9)'
                                              : rowMarkedForRegen
                                                ? 'linear-gradient(135deg, #8b5cf6, #6d28d9)'
                                                : 'linear-gradient(135deg, #f97316, #ea580c)',
                                            border: rowRegeneratingNow
                                              ? '1px solid #3b82f6'
                                              : rowMarkedForRegen
                                                ? '1px solid #a78bfa'
                                                : '1px solid #fb923c',
                                            borderRadius: 4,
                                            color: '#ffffff',
                                            cursor: rowRegeneratingNow ? 'default' : 'pointer',
                                            boxShadow: '0 1px 4px rgba(0, 0, 0, 0.28)',
                                          }}
                                        >
                                          {rowRegeneratingNow
                                            ? '🔄 重新生成中…'
                                            : rowMarkedForRegen
                                              ? '🚀 立即生成 (已标待生成)'
                                              : groupRegenCount > 0
                                                ? `🚀 再次重生成 (已重跑${groupRegenCount}次)`
                                                : '🚀 重新生成'}
                                        </button>
                                      </Tooltip>
                                      <Tooltip
                                        title={`关联图片：${row.imageName || '未填'}\n生成命名：${row.groupName}\n描述词：${(row.prompt || '').slice(0, 140)}…\n点击可直接修改描述词并重跑（自动保留 V1/V2/V3 历史版本）`}
                                      >
                                        <button
                                          type="button"
                                          onClick={() => handleEditRowFromCard(row)}
                                          style={{
                                            padding: '2px 8px',
                                            fontSize: 11,
                                            background: 'rgba(59, 130, 246, 0.14)',
                                            border: '1px solid rgba(96, 165, 250, 0.35)',
                                            borderRadius: 4,
                                            color: '#93c5fd',
                                            cursor: 'pointer',
                                          }}
                                        >
                                          ✏️ 改词重跑
                                        </button>
                                      </Tooltip>
                                      {(() => {
                                        const { versions } = getRowPromptVersions(row);
                                        if (versions.length < 2) return null;
                                        const isExpanded = Boolean(expandedVersionCompareKeys[group.rawKey]);
                                        return (
                                          <Tooltip title="展开/收起 V1/V2/V3 各版描述词对照（可一键切回某版或用某版重跑）">
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setExpandedVersionCompareKeys((prev) => ({
                                                  ...prev,
                                                  [group.rawKey]: !prev[group.rawKey],
                                                }))
                                              }
                                              style={{
                                                padding: '2px 8px',
                                                fontSize: 11,
                                                fontWeight: 700,
                                                background: isExpanded
                                                  ? 'rgba(124, 58, 237, 0.35)'
                                                  : 'rgba(139, 92, 246, 0.16)',
                                                border: '1px solid rgba(167, 139, 250, 0.5)',
                                                borderRadius: 4,
                                                color: '#e9d5ff',
                                                cursor: 'pointer',
                                              }}
                                            >
                                              🧬 对比版本 ({versions.length}版)
                                            </button>
                                          </Tooltip>
                                        );
                                      })()}
                                      <Tooltip title="将当前片段拆分为两个片段：自动生成「原名字(2)」新任务，可更换图片（自动同步图片名字）并修改描述词">
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            try {
                                              const res = await IPC.send('flowPoolSplitRow', {
                                                sourceRowId: row.id,
                                              });
                                              const nr: FlowRow = res.newRow;
                                              onSelectAndFocusRows([nr.id]);
                                              setEditingRow({
                                                row: nr,
                                                prompt: nr.prompt || '',
                                                imageName: nr.imageName || '',
                                                imagePath: nr.imagePath,
                                                groupName: nr.groupName || '',
                                                isSplitNew: true,
                                              });
                                              message.success(
                                                `✂️ 已拆分新增「${nr.groupName}」，请更换图片并修改描述词`,
                                              );
                                            } catch (e: any) {
                                              message.error(e?.message || String(e));
                                            }
                                          }}
                                          style={{
                                            padding: '2px 8px',
                                            fontSize: 11,
                                            background: 'rgba(139, 92, 246, 0.18)',
                                            border: '1px solid rgba(167, 139, 250, 0.45)',
                                            borderRadius: 4,
                                            color: '#ddd6fe',
                                            cursor: 'pointer',
                                          }}
                                        >
                                          ➕ 拆分
                                        </button>
                                      </Tooltip>
                                    </>
                                  )}
                                  {!isMissingClipGroup &&
                                    (allPassed ? (
                                      <button
                                        type="button"
                                        onClick={() => handlePassGroup(group.files, false)}
                                        style={{
                                          padding: '2px 8px',
                                          fontSize: 11,
                                          background: 'rgba(34, 197, 94, 0.2)',
                                          border: '1px solid #16a34a',
                                          borderRadius: 4,
                                          color: '#86efac',
                                          cursor: 'pointer',
                                        }}
                                      >
                                        ✓ 全组已合格 (点击清除)
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => handlePassGroup(group.files, true)}
                                        style={{
                                          padding: '2px 8px',
                                          fontSize: 11,
                                          background: 'rgba(34, 197, 94, 0.12)',
                                          border: '1px solid rgba(74, 222, 128, 0.3)',
                                          borderRadius: 4,
                                          color: '#4ade80',
                                          cursor: 'pointer',
                                        }}
                                      >
                                        ✅ 整组通过
                                      </button>
                                    ))}
                                  {!isMissingClipGroup &&
                                    !allPassed &&
                                    (passCount > 0 || usableCount > 0 || rejectCount > 0) && (
                                      <button
                                        type="button"
                                        onClick={() => handlePassGroup(group.files, false)}
                                        style={{
                                          padding: '2px 8px',
                                          fontSize: 11,
                                          background: 'rgba(255, 255, 255, 0.06)',
                                          border: '1px solid rgba(255, 255, 255, 0.15)',
                                          borderRadius: 4,
                                          color: '#94a3b8',
                                          cursor: 'pointer',
                                        }}
                                      >
                                        ↺ 清除本组
                                      </button>
                                    )}
                                </div>
                              </div>

                              {!isFolderMode && row && <ReferenceImages row={row} />}

                              {row && expandedVersionCompareKeys[group.rawKey] && (
                                <PromptVersionComparePanel
                                  row={row}
                                  busy={rowRegeneratingNow}
                                  onSwitchVersion={(ver, mode) =>
                                    handleSwitchPromptVersion(row, ver, mode)
                                  }
                                  onEditFromVersion={(entry) =>
                                    handleEditRowFromCard(row, entry.prompt, entry.version)
                                  }
                                />
                              )}

                              {/* 组内候选视频卡片列表（无论「按文件名分组」还是「按文件夹分组」，缺失与已移入不合格的片段均以同尺寸 9:16 占位卡片在原序号位置展示） */}
                              {isMissingClipGroup ? (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    gap: 6,
                                    padding: '1px 1px 5px',
                                  }}
                                >
                                  {(() => {
                                    const phInfo = resolveRowInfoFromRow(row);
                                    return (
                                      <InPlaceProblemCard
                                        segmentLabel={group.key}
                                        suiteName={suite.suiteName}
                                        row={row}
                                        cardWidth={cardWidth}
                                        hoverRate={hoverRate}
                                        hoverAudio={hoverAudio}
                                        showCardInfo={cardInfoMaster}
                                        showFileName={showCardFileName}
                                        showScriptText={showCardScript}
                                        showFinalPrompt={showCardPrompt}
                                        scriptText={phInfo.scriptText}
                                        finalPrompt={phInfo.finalPrompt}
                                        onToggleMarkRegen={handleToggleMarkRegenRow}
                                        onDirectRegenerate={handleDirectRegenerateRow}
                                        onEditRow={handleEditRowFromCard}
                                        onRescueRejected={handleRescueRejectedFromCard}
                                        onOpenPreview={setPreviewFile}
                                        onLocateRejected={handleLocateRejectedFromCard}
                                      />
                                    );
                                  })()}
                                </div>
                              ) : isFolderMode ? (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    gap: 5,
                                    alignItems: 'flex-start',
                                    padding: '1px 1px 5px',
                                  }}
                                >
                                  {nameSubgroups.map((subgroup) => {
                                    const subgroupRow = subgroup.row;
                                    const subMarked = isRowMarkedForRegen(subgroupRow);
                                    const subRunning = isRowRegeneratingNow(subgroupRow);
                                    const subRegenCount = getGroupRegenCount(
                                      { files: subgroup.files, matchedRow: subgroupRow },
                                      subgroupRow,
                                    );
                                    if (subgroup.files.length === 0) {
                                      const subMovedRejected = isRowMovedToRejected(subgroupRow);
                                      const phBorderColor = subRunning
                                        ? '#3b82f6'
                                        : subMarked
                                          ? '#a855f7'
                                          : subMovedRejected
                                            ? '#fb7185'
                                            : '#f87171';
                                      const phBg = subRunning
                                        ? 'rgba(30, 58, 138, 0.24)'
                                        : subMarked
                                          ? 'rgba(88, 28, 135, 0.22)'
                                          : subMovedRejected
                                            ? 'rgba(136, 19, 55, 0.22)'
                                            : 'rgba(127, 29, 29, 0.2)';
                                      const phInfo = resolveRowInfoFromRow(subgroupRow);
                                      return (
                                        <div
                                          key={subgroup.key}
                                          data-review-subgroup={encodeURIComponent(
                                            `${group.rawKey}::${subgroup.key}`,
                                          )}
                                          style={{
                                            display: 'flex',
                                            flexDirection: 'column',
                                            flex: '0 0 auto',
                                            width: cardWidth + 10,
                                            minWidth: 0,
                                            maxWidth: '100%',
                                            boxSizing: 'border-box',
                                            border: `1.5px dashed ${phBorderColor}`,
                                            borderRadius: 5,
                                            padding: 4,
                                            background: phBg,
                                            boxShadow: `inset 0 0 0 1px ${phBorderColor}30`,
                                          }}
                                        >
                                          <div
                                            title={`${subgroup.key}（${subMovedRejected ? '成片在「不合格」目录' : '尚未生成视频'}）`}
                                            style={{
                                              minWidth: 0,
                                              fontSize: 10,
                                              color: subMovedRejected ? '#fda4af' : '#fca5a5',
                                              fontWeight: 800,
                                              margin: '0 1px 4px',
                                              whiteSpace: 'normal',
                                              wordBreak: 'break-all',
                                              lineHeight: 1.35,
                                            }}
                                          >
                                            {subgroup.key} ·{' '}
                                            {subMovedRejected ? '🗑️在「不合格」' : '⚠️缺失未生成'}
                                            {subRegenCount > 0 ? ` · 🔁×${subRegenCount}` : ''}
                                          </div>
                                          <InPlaceProblemCard
                                            segmentLabel={subgroup.key}
                                            suiteName={suite.suiteName}
                                            row={subgroupRow}
                                            cardWidth={cardWidth}
                                            hoverRate={hoverRate}
                                            hoverAudio={hoverAudio}
                                            showCardInfo={cardInfoMaster}
                                            showFileName={showCardFileName}
                                            showScriptText={showCardScript}
                                            showFinalPrompt={showCardPrompt}
                                            scriptText={phInfo.scriptText}
                                            finalPrompt={phInfo.finalPrompt}
                                            onToggleMarkRegen={handleToggleMarkRegenRow}
                                            onDirectRegenerate={handleDirectRegenerateRow}
                                            onEditRow={handleEditRowFromCard}
                                            onRescueRejected={handleRescueRejectedFromCard}
                                            onOpenPreview={setPreviewFile}
                                            onLocateRejected={handleLocateRejectedFromCard}
                                          />
                                        </div>
                                      );
                                    }

                                    const color = visualReviewNameGroupColor(subgroup.key);
                                    const columns = Math.min(3, subgroup.files.length);
                                    const subgroupWidth =
                                      columns * cardWidth + (columns - 1) * 6 + 10;
                                    return (
                                      <div
                                        key={subgroup.key}
                                        data-review-subgroup={encodeURIComponent(
                                          `${group.rawKey}::${subgroup.key}`,
                                        )}
                                        style={{
                                          display: 'flex',
                                          flexDirection: 'column',
                                          flex: '0 0 auto',
                                          width: subgroupWidth,
                                          minWidth: 0,
                                          maxWidth: '100%',
                                          boxSizing: 'border-box',
                                          border: `1px solid ${color}`,
                                          borderRadius: 5,
                                          padding: 4,
                                          background: `${color}12`,
                                          boxShadow: `inset 0 0 0 1px ${color}28`,
                                        }}
                                      >
                                        <div
                                          title={subgroup.key}
                                          style={{
                                            minWidth: 0,
                                            fontSize: 10,
                                            color,
                                            fontWeight: 700,
                                            margin: '0 1px 4px',
                                            whiteSpace: 'normal',
                                            wordBreak: 'break-all',
                                            lineHeight: 1.35,
                                          }}
                                        >
                                          {subgroup.key} · {subgroup.files.length} 个
                                          {subgroup.files.length > 0 &&
                                          subgroup.files.every((f) =>
                                            isSuspectOldOrCrossBatchFile(
                                              f,
                                              subgroupRow,
                                              statuses[f.path],
                                              rootDir,
                                            ),
                                          )
                                            ? ` · ⚠️误找回旧片${subRegenCount > 0 ? `(历史×${subRegenCount})` : ''}`
                                            : subRegenCount > 0
                                              ? ` · 🔁已重生成×${subRegenCount}`
                                              : ''}
                                        </div>
                                        {subgroupRow && (
                                          <div style={{ display: 'flex', gap: 4, marginBottom: 4, flexWrap: 'wrap' }}>
                                            <button
                                              type="button"
                                              disabled={subRunning}
                                              onClick={() => handleToggleMarkRegenRow(subgroupRow)}
                                              style={{
                                                ...btnSecondaryStyle,
                                                fontSize: 10,
                                                padding: '2px 6px',
                                                background: subMarked ? '#7c3aed' : 'rgba(245, 158, 11, 0.16)',
                                                borderColor: subMarked ? '#c084fc' : 'rgba(251, 191, 36, 0.5)',
                                                color: subMarked ? '#fff' : '#fde68a',
                                              }}
                                            >
                                              {subMarked ? '⏳ 已标待生成(取消)' : '⏳ 标记待生成'}
                                            </button>
                                            <button type="button" disabled={subRunning} title={`重新生成此片段：${subgroupRow.groupName}\n关联图片：${subgroupRow.imageName || '未填'}`} onClick={() => handleDirectRegenerateRow(subgroupRow)} style={{ ...btnSecondaryStyle, fontSize: 10, padding: '2px 6px' }}>
                                              {subRunning ? '生成中…' : '🚀 重新生成'}
                                            </button>
                                          </div>
                                        )}
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                          {subgroup.files.map((file) => {
                                            const cardInfo = resolveCardRowInfo(
                                              file,
                                              subgroupRow || row,
                                            );
                                            return (
                                              <VKVideoCard
                                                key={file.path}
                                                file={file}
                                                status={statuses[file.path]}
                                                isActive={activePath === file.path}
                                                cardWidth={cardWidth}
                                                hoverRate={hoverRate}
                                                hoverAudio={hoverAudio}
                                                groupPlaying={
                                                  groupHoverPreview &&
                                                  playingGroupKey === group.rawKey
                                                }
                                                showCardInfo={cardInfoMaster}
                                                showFileName={showCardFileName}
                                                showScriptText={showCardScript}
                                                showFinalPrompt={showCardPrompt}
                                                scriptText={cardInfo.scriptText}
                                                finalPrompt={cardInfo.finalPrompt}
                                                isPrePasteOldVideo={cardInfo.isPrePasteOldVideo}
                                                prePasteBadgeText={cardInfo.prePasteBadgeText}
                                                isTrulyDoneInCurrentRow={
                                                  cardInfo.isTrulyDoneInCurrentRow
                                                }
                                                prePasteTooltip={cardInfo.prePasteTooltip}
                                                promptVersion={cardInfo.promptVersion}
                                                showPromptVersionBadge={cardInfo.showPromptVersionBadge}
                                                onActivate={setActivePath}
                                                onSetStatus={handleSetFileStatus}
                                                onOpenPreview={setPreviewFile}
                                                onContextMenu={handleCardContextMenu}
                                              />
                                            );
                                          })}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div
                                  style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    gap: 6,
                                    padding: '1px 1px 5px',
                                  }}
                                >
                                  {group.files.map((file) => {
                                    const cardInfo = resolveCardRowInfo(file, row);
                                    return (
                                      <VKVideoCard
                                        key={file.path}
                                        file={file}
                                        status={statuses[file.path]}
                                        isActive={activePath === file.path}
                                        cardWidth={cardWidth}
                                        hoverRate={hoverRate}
                                        hoverAudio={hoverAudio}
                                        groupPlaying={
                                          groupHoverPreview && playingGroupKey === group.rawKey
                                        }
                                        showCardInfo={cardInfoMaster}
                                        showFileName={showCardFileName}
                                        showScriptText={showCardScript}
                                        showFinalPrompt={showCardPrompt}
                                        scriptText={cardInfo.scriptText}
                                        finalPrompt={cardInfo.finalPrompt}
                                        isPrePasteOldVideo={cardInfo.isPrePasteOldVideo}
                                        prePasteBadgeText={cardInfo.prePasteBadgeText}
                                        isTrulyDoneInCurrentRow={cardInfo.isTrulyDoneInCurrentRow}
                                        prePasteTooltip={cardInfo.prePasteTooltip}
                                        promptVersion={cardInfo.promptVersion}
                                        showPromptVersionBadge={cardInfo.showPromptVersionBadge}
                                        onActivate={setActivePath}
                                        onSetStatus={handleSetFileStatus}
                                        onOpenPreview={setPreviewFile}
                                        onContextMenu={handleCardContextMenu}
                                      />
                                    );
                                  })}
                                </div>
                              )}
                            </section>
                          );
                        })}
                      </div>
                    ) : (
                      <div
                        style={{
                          padding: '10px 14px',
                          borderRadius: 6,
                          background: 'rgba(74, 222, 128, 0.06)',
                          border: '1px dashed rgba(74, 222, 128, 0.25)',
                          color: '#86efac',
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      >
                        {view === 'pass'
                          ? '本套暂时没有已选素材。'
                          : isNeedsReview
                            ? '🎉 本套所有片段组均已选出合格/勉强素材！（已隐藏全部完成组）'
                            : '本套没有可审核素材。'}
                      </div>
                    ))}
                </section>
              );
            })
          )}
        </div>

        {/* 5. 底部操作栏（1:1 复刻 VideoKit 底部栏 + 当前审核报告 + 一键回流 Hedra 重新生成） */}
        <div
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: '1px solid #1e293b',
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 12, color: '#94a3b8' }}>
            合格 <b style={{ color: '#4ade80' }}>{reportData.passCount}</b> · 勉强{' '}
            <b style={{ color: '#facc15' }}>{reportData.usableCount}</b>
            {reportData.rejectedMovedRowsList.length > 0 && (
              <>
                {' '}
                · 已移入不合格{' '}
                <b style={{ color: '#fda4af' }}>{reportData.rejectedMovedRowsList.length}</b> 组
              </>
            )}
            {reportData.missingRowsList.length > 0 && (
              <>
                {' '}
                · 缺失未生成 <b style={{ color: '#f87171' }}>{reportData.missingRowsList.length}</b> 组
              </>
            )}{' '}
            · 待重跑/缺失合计{' '}
            <b style={{ color: '#fb923c' }}>{reportData.unqualifiedAndMissingRowIds.length}</b> 组
          </span>

          <button
            type="button"
            style={view === 'pass' ? btnPrimaryStyle : btnSecondaryStyle}
            onClick={() => setView(view === 'pass' ? 'review' : 'pass')}
          >
            {view === 'pass' ? '返回全部审核' : '查看已选（二次检查）'}
          </button>

          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              style={btnPrimaryStyle}
              onClick={() => handleMoveFiles('selected', false)}
            >
              移动合格＋勉强到各套/已选素材
            </button>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={preserveSelectedHierarchy}
                onChange={(e) => setPreserveSelectedHierarchy(e.target.checked)}
              />
              保留层级
            </label>
          </span>

          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() =>
              IPC.send('flowPoolOpenFolder', 'output_batch').catch((e: any) =>
                message.error(e?.message || String(e)),
              )
            }
          >
            打开当前审核文件夹
          </button>

          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() => {
              IPC.send('flowPoolVisualReviewSave', {
                rootDir,
                batchName,
                statuses,
              }).then(() => message.success('✓ 已保存本次审核记录'));
            }}
          >
            保存本次审核
          </button>

          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              style={btnSecondaryStyle}
              onClick={() => handleMoveFiles('reject', false)}
            >
              移动未选素材到本批/不合格
            </button>
            <button
              type="button"
              style={btnSecondaryStyle}
              onClick={() => handleMoveFiles('reject', true)}
              title="仅移动明确标记为淘汰/不合格的素材，未标记的不移动"
            >
              仅移动已标记不合格
            </button>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={preserveRejectHierarchy}
                onChange={(e) => setPreserveRejectHierarchy(e.target.checked)}
              />
              保留层级
            </label>
          </span>

          <button
            type="button"
            style={btnSecondaryStyle}
            onClick={() => setReportOpen(true)}
          >
            📋 当前审核报告
          </button>

          <button
            type="button"
            style={{
              ...btnPrimaryStyle,
              background: '#16a34a',
              borderColor: '#16a34a',
            }}
            title="仅将整套所有片段均已有「合格/勉强」成片、且尚未推送过 VK 的套推送到 VideoKit 文案自动剪辑"
            onClick={() => {
              const opts = {
                scope: 'approved' as const,
                folderMode: 'selected_assets' as const,
                autoAnalyze: false,
              };
              if (onPushToVk) {
                onPushToVk(opts);
                return;
              }
              IPC.send('flowPoolPushToVideoKit', opts)
                .then((res) =>
                  message.success(
                    `✂️ 已推送 ${res.suiteCount} 套审核通过的文件夹、${res.rowCount} 条生成资料到 VideoKit`,
                  ),
                )
                .catch((e: any) => message.error(e?.message || String(e)));
            }}
          >
            ✂️ 推审核通过且未推的套到 VK
          </button>

          <button
            type="button"
            style={{
              ...btnPrimaryStyle,
              background: '#4f46e5',
              borderColor: '#4f46e5',
            }}
            title="将本批各套文件夹、生成资料表格、提取口播文案一键推送到 VideoKit「文案自动剪辑 · 批量任务」（若存在『已选素材』子目录则优先使用）"
            onClick={() => {
              const opts = {
                scope: 'all' as const,
                folderMode: 'selected_assets' as const,
                autoAnalyze: false,
              };
              if (onPushToVk) {
                onPushToVk(opts);
                return;
              }
              IPC.send('flowPoolPushToVideoKit', opts)
                .then((res) =>
                  message.success(
                    `✂️ 已推送 ${res.suiteCount} 套文件夹、${res.rowCount} 条生成资料到 VideoKit 文案自动剪辑`,
                  ),
                )
                .catch((e: any) => message.error(e?.message || String(e)));
            }}
          >
            ✂️ 推送全部到 VK
          </button>

          <button
            type="button"
            style={{
              ...btnPrimaryStyle,
              background: '#7c3aed',
              borderColor: '#7c3aed',
            }}
            title="一键推送到 VideoKit「文案自动剪辑 · 批量任务」并立即开始自动分析"
            onClick={() => {
              const opts = {
                scope: 'all' as const,
                folderMode: 'selected_assets' as const,
                autoAnalyze: true,
              };
              if (onPushToVk) {
                onPushToVk(opts);
                return;
              }
              IPC.send('flowPoolPushToVideoKit', opts)
                .then((res) =>
                  message.success(
                    `⚡ 已推送 ${res.suiteCount} 套文件夹到 VideoKit 并启动自动分析`,
                  ),
                )
                .catch((e: any) => message.error(e?.message || String(e)));
            }}
          >
            ⚡ 推送到 VK 并直接分析
          </button>

          <button
            type="button"
            style={{
              ...btnSecondaryStyle,
              fontSize: 12,
              padding: '4px 9px',
            }}
            title="点击检测与 VideoKit（开发版/打包版）的联动连线状态"
            onClick={() => {
              IPC.send('flowPoolGetVkBridgeStatus')
                .then((res) => {
                  if (res?.connected) {
                    message.success(
                      `🟢 VideoKit 已连线（${res.mode === 'dev' ? '开发版' : '打包版'}${typeof res.taskCount === 'number' ? ` · 当前 ${res.taskCount} 套任务` : ''}）`,
                    );
                  } else {
                    message.info('⚪ 当前未检测到运行中的 VideoKit，点击推送将自动唤醒');
                  }
                })
                .catch((e: any) => message.error(e?.message || String(e)));
            }}
          >
            🔗 检测 VK 连线
          </button>

          <button
            type="button"
            style={{
              ...btnPrimaryStyle,
              background: '#d97706',
              borderColor: '#d97706',
            }}
            onClick={() => handleApplyToFlowPool(false)}
          >
            ⚠️ 标记未合格＋缺失为「待重新生成」({reportData.unqualifiedAndMissingRowIds.length})
          </button>

          <button
            type="button"
            style={{
              ...btnPrimaryStyle,
              background: '#ea580c',
              borderColor: '#ea580c',
            }}
            onClick={() => handleApplyToFlowPool(true)}
          >
            🚀 立即重新生成未合格＋缺失 ({reportData.unqualifiedAndMissingRowIds.length})
          </button>

          <button
            type="button"
            onClick={onClose}
            style={{
              ...btnSecondaryStyle,
              marginLeft: 'auto',
              background: '#334155',
              borderColor: '#64748b',
              color: '#ffffff',
              fontWeight: 800,
              padding: '5px 14px',
            }}
          >
            ✕ 关闭审核
          </button>
        </div>
      </Modal>

      {/* VideoKit 同款右键菜单 */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: Math.min(contextMenu.x, window.innerWidth - 240),
            top: Math.min(contextMenu.y, window.innerHeight - 280),
            zIndex: 100000,
            minWidth: 220,
            background: 'rgba(18, 22, 32, 0.96)',
            backdropFilter: 'blur(16px)',
            border: '1px solid rgba(255, 255, 255, 0.14)',
            borderRadius: 9,
            boxShadow: '0 16px 36px rgba(0, 0, 0, 0.65)',
            padding: 6,
            fontSize: 13,
            color: '#e2e8f0',
          }}
        >
          {[
            {
              label: '✓ 标记为 合格',
              color: '#4ade80',
              onClick: () => handleSetFileStatus(contextMenu.file.path, 'pass'),
            },
            {
              label: '△ 标记为 勉强可用',
              color: '#facc15',
              onClick: () => handleSetFileStatus(contextMenu.file.path, 'usable'),
            },
            {
              label: '✕ 标记为 淘汰 / 不合格',
              color: '#fb7185',
              onClick: () => handleSetFileStatus(contextMenu.file.path, 'reject'),
            },
            {
              label: '↺ 清除此素材标记',
              color: '#94a3b8',
              onClick: () => handleSetFileStatus(contextMenu.file.path, undefined),
            },
            {
              label: '🔍 大窗口原声预览',
              color: '#60a5fa',
              onClick: () => setPreviewFile(contextMenu.file),
            },
            {
              label: '📂 在访达 (Finder) 中显示',
              color: '#e2e8f0',
              onClick: () => IPC.send('flowPoolOpenPath', contextMenu.file.path),
            },
            {
              label: '📋 复制文件名（不含后缀）',
              color: '#e2e8f0',
              onClick: () => {
                const stem = contextMenu.file.name.replace(/\.[^.]+$/, '');
                navigator.clipboard.writeText(stem);
                message.success(`已复制：${stem}`);
              },
            },
            {
              label: '📋 复制完整文件路径',
              color: '#e2e8f0',
              onClick: () => {
                navigator.clipboard.writeText(contextMenu.file.path);
                message.success('已复制完整路径');
              },
            },
          ].map((item, idx) => (
            <div
              key={idx}
              onClick={() => {
                item.onClick();
                setContextMenu(null);
              }}
              style={{
                padding: '7px 10px',
                borderRadius: 6,
                cursor: 'pointer',
                color: item.color,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'rgba(255,255,255,0.08)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent';
              }}
            >
              {item.label}
            </div>
          ))}
        </div>
      )}

      {/* 6. 1:1 复刻 VideoKit 的「📋 当前审核报告」弹窗（含分套折叠、右侧候选缩略图卡片、悬停浮动倍速/有声预览、点击缩略图定位原卡片、下方直接标记合格/勉强/不合格） */}
      <Modal
        open={reportOpen}
        onCancel={() => {
          setReportHoverPreview(null);
          setReportOpen(false);
        }}
        closable={false}
        footer={null}
        width={1120}
        style={{ top: 20 }}
        styles={{
          content: {
            background: '#171923',
            color: '#e5e7eb',
            border: '1px solid rgba(96, 165, 250, 0.5)',
            borderRadius: 12,
          },
          header: {
            background: '#171923',
            borderBottom: '1px solid #1e293b',
          },
        }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ color: '#f8fafc', fontWeight: 800, fontSize: 18 }}>
              📋 当前审核报告
            </span>
            <button
              type="button"
              onClick={() => {
                setReportHoverPreview(null);
                setReportOpen(false);
              }}
              style={{
                ...btnSecondaryStyle,
                background: '#334155',
                borderColor: '#64748b',
                color: '#ffffff',
                fontWeight: 700,
              }}
            >
              ✕ 关闭报告
            </button>
          </div>
        }
      >
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          onScrollCapture={() => {
            if (reportHoverPreview) setReportHoverPreview(null);
          }}
        >
          <div style={{ fontSize: 13, color: '#cbd5e1' }}>
            {reportData.totalGroups} 组 ·{' '}
            <span style={{ color: '#86efac', fontWeight: 700 }}>
              {reportData.chosenGroupCount} 组已有合格/勉强
            </span>{' '}
            ·{' '}
            <span style={{ color: '#fca5a5', fontWeight: 700 }}>
              {reportData.unselectedGroupCount} 组没有合格素材
            </span>
            {reportData.rejectedMovedRowsList.length > 0 && (
              <>
                {' '}
                ·{' '}
                <span style={{ color: '#fda4af', fontWeight: 700 }}>
                  🗑️ {reportData.rejectedMovedRowsList.length} 条已移入「不合格」目录
                </span>
              </>
            )}
            {reportData.missingRowsList.length > 0 && (
              <>
                {' '}
                ·{' '}
                <span style={{ color: '#fbbf24', fontWeight: 700 }}>
                  ⚠️ {reportData.missingRowsList.length} 条缺失未生成
                </span>
              </>
            )}
          </div>

          {/* 顶部筛选栏与悬停预览提示（1:1 复刻 VideoKit #0f1320 工具条） */}
          <div
            style={{
              display: 'flex',
              gap: 6,
              flexWrap: 'wrap',
              alignItems: 'center',
              padding: 8,
              background: '#0f1320',
              borderRadius: 7,
            }}
          >
            <span style={{ fontSize: 12, color: '#94a3b8' }}>筛选：</span>
            <button
              type="button"
              style={reportFilter === 'all' ? btnPrimaryStyle : btnSecondaryStyle}
              onClick={() => {
                setReportHoverPreview(null);
                setReportFilter('all');
              }}
            >
              全部 ({reportData.totalGroups})
            </button>
            <button
              type="button"
              style={reportFilter === 'failed' ? btnPrimaryStyle : btnSecondaryStyle}
              onClick={() => {
                setReportHoverPreview(null);
                setReportFilter('failed');
              }}
            >
              仅不合格 ({reportData.unselectedGroupCount})
            </button>
            <button
              type="button"
              style={reportFilter === 'passed' ? btnPrimaryStyle : btnSecondaryStyle}
              onClick={() => {
                setReportHoverPreview(null);
                setReportFilter('passed');
              }}
            >
              已有合格/勉强 ({reportData.chosenGroupCount})
            </button>
            <span style={{ fontSize: 12, color: '#94a3b8', marginLeft: 4 }}>
              悬停候选预览（沿用外部 {hoverRate}× / {hoverAudio ? '有声' : '静音'}）· 下方直接标记 · 点击缩略图定位原卡片
            </span>
          </div>

          {/* 复制与一键回流 Hedra 重跑工具条 */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              style={btnPrimaryStyle}
              onClick={() => handleCopyUnqualifiedGenerationRows(false)}
            >
              📋 复制全部未合格＋缺失片段的生成资料 ({reportData.unqualifiedAndMissingRowIds.length})
            </button>
            <button
              type="button"
              style={{ ...btnPrimaryStyle, background: '#d97706', borderColor: '#d97706' }}
              onClick={() => handleApplyToFlowPool(false)}
            >
              ⚠️ 标记未合格＋缺失为「待重新生成」({reportData.unqualifiedAndMissingRowIds.length})
            </button>
            <button
              type="button"
              style={{ ...btnPrimaryStyle, background: '#ea580c', borderColor: '#ea580c' }}
              onClick={() => handleApplyToFlowPool(true)}
            >
              🚀 一键在 Hedra 中重新生成未合格＋缺失片段 ({reportData.unqualifiedAndMissingRowIds.length})
            </button>
            <span style={{ fontSize: 12, color: '#94a3b8' }}>
              未合格 {reportData.unselectedGroupCount} 组 · 缺失 {reportData.missingRowsList.length} 组
            </span>
          </div>

          {/* 缺失片段核对面板 */}
          <details
            open={reportData.missingRowsList.length > 0}
            style={{
              padding: 12,
              border: '1px solid #f59e0b',
              borderRadius: 8,
              background: 'rgba(245, 158, 11, 0.05)',
            }}
          >
            <summary style={{ cursor: 'pointer', fontWeight: 700, color: '#fbbf24' }}>
              ⚠️ 缺失片段（{reportData.missingRowsList.length}）· 根据当前任务表格核对
            </summary>
            {reportData.missingRowsList.length === 0 ? (
              <div style={{ marginTop: 6, fontSize: 12, color: '#94a3b8' }}>
                未发现完全缺失的片段。
              </div>
            ) : (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  style={btnPrimaryStyle}
                  onClick={() => handleCopyUnqualifiedGenerationRows(true)}
                >
                  📋 复制全部缺失片段的生成资料 ({reportData.missingRowsList.length})
                </button>
                <div
                  style={{
                    marginTop: 8,
                    maxHeight: 180,
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  {reportData.missingRowsList.map((mr) => (
                    <div
                      key={mr.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        padding: '4px 8px',
                        borderBottom: '1px solid rgba(255,255,255,0.08)',
                        fontSize: 12,
                      }}
                    >
                      <span>
                        <b>{mr.groupName}</b> · <span style={{ color: '#94a3b8' }}>{mr.imageName}</span>
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ color: '#fca5a5' }}>未生成视频</span>
                        <button
                          type="button"
                          style={{
                            ...btnPrimaryStyle,
                            background:
                              mr.status === 'assigned' || mr.status === 'running'
                                ? '#1677ff'
                                : '#ea580c',
                            borderColor:
                              mr.status === 'assigned' || mr.status === 'running'
                                ? '#1677ff'
                                : '#ea580c',
                            padding: '2px 8px',
                            fontSize: 11,
                          }}
                          disabled={mr.status === 'assigned' || mr.status === 'running'}
                          onClick={() => handleDirectRegenerateRow(mr)}
                        >
                          {mr.status === 'assigned' || mr.status === 'running'
                            ? '🔄 生成中…'
                            : '🚀 重新生成'}
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </details>

          {/* 按套折叠明细 + 右侧候选视频缩略图卡片 + 悬停播放预览 + 合格/勉强/不合格三键（1:1 复刻 VideoKit showVisualReviewReport） */}
          <div
            style={{
              maxHeight: '58vh',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              paddingRight: 2,
            }}
            onScroll={() => {
              if (reportHoverPreview) setReportHoverPreview(null);
            }}
          >
            {reportData.reportSuites.map((suite) => {
              const visibleRows = suite.rows.filter((r) =>
                reportFilter === 'all' ? true : reportFilter === 'failed' ? !r.selected : r.selected,
              );
              if (visibleRows.length === 0) return null;
              return (
                <details
                  key={suite.name}
                  open
                  onToggle={(e) => {
                    if (!(e.currentTarget as HTMLDetailsElement).open) {
                      setReportHoverPreview(null);
                    }
                  }}
                  style={{
                    padding: 12,
                    border: `1px solid ${suite.missing > 0 ? '#b7791f' : '#37664b'}`,
                    borderRadius: 8,
                    background: '#111622',
                  }}
                >
                  <summary
                    style={{
                      cursor: 'pointer',
                      fontWeight: 700,
                      overflowWrap: 'anywhere',
                      color: '#f8fafc',
                    }}
                  >
                    {suite.name} · {suite.rows.length - suite.missing}/{suite.rows.length} 组已有合格/勉强 ·{' '}
                    {suite.missing} 组待处理
                  </summary>

                  <div style={{ marginTop: 6 }}>
                    {visibleRows.map((r, idx) => (
                      <div
                        key={`${r.suite}-${r.groupKey}-${idx}`}
                        style={{
                          padding: '9px 0',
                          borderBottom: '1px solid #ffffff14',
                          color: r.selected ? '#bbf7d0' : '#fca5a5',
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0, 1fr) auto',
                          gap: 10,
                          alignItems: 'center',
                        }}
                      >
                        {/* 左侧：可点击定位的审核结论 + 可展开的生成资料 */}
                        <div style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                          <div>
                            <button
                              type="button"
                              onClick={() => handleLocateReportTarget(r.suite, r.groupRawKey)}
                              style={{
                                font: 'inherit',
                                color: 'inherit',
                                background: 'none',
                                border: 0,
                                padding: '3px 0',
                                textAlign: 'left',
                                cursor: 'pointer',
                                textDecoration: 'underline',
                                textUnderlineOffset: 3,
                                fontWeight: 700,
                              }}
                              title="点击定位到该片段组"
                            >
                              {r.selected ? '✓' : '✗'} {r.groupKey}：
                            </button>
                            {r.selectedFiles.length === 0 ? (
                              <button
                                type="button"
                                onClick={() => handleLocateReportTarget(r.suite, r.groupRawKey)}
                                style={{
                                  font: 'inherit',
                                  color: 'inherit',
                                  background: 'none',
                                  border: 0,
                                  padding: '3px 0',
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                  textDecoration: 'underline',
                                  textUnderlineOffset: 3,
                                }}
                              >
                                {r.files.length === 0 && isRowMovedToRejected(r.matchedRow)
                                  ? '🗑️ 成片已移入「不合格」目录（点击定位可预览/重跑/救回）'
                                  : `没有合格或勉强素材（${r.files.length} 个候选）`}
                              </button>
                            ) : (
                              r.selectedFiles.map((sf, sIdx) => (
                                <React.Fragment key={sf.path}>
                                  {sIdx > 0 && '、'}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleLocateReportTarget(r.suite, r.groupRawKey, sf.path)
                                    }
                                    style={{
                                      font: 'inherit',
                                      color: 'inherit',
                                      background: 'none',
                                      border: 0,
                                      padding: '3px 0',
                                      textAlign: 'left',
                                      cursor: 'pointer',
                                      textDecoration: 'underline',
                                      textUnderlineOffset: 3,
                                    }}
                                    title="点击定位到此视频卡片"
                                  >
                                    {sf.name}（{statuses[sf.path] === 'pass' ? '合格' : '勉强'}）
                                  </button>
                                </React.Fragment>
                              ))
                            )}
                          </div>

                          {r.matchedRow && (
                            <details
                              style={{
                                marginTop: 6,
                                color: '#cbd5e1',
                                fontSize: 12,
                                whiteSpace: 'normal',
                              }}
                            >
                              <summary style={{ cursor: 'pointer', color: '#94a3b8' }}>
                                生成资料：{r.matchedRow.groupName} · 图片：{r.matchedRow.imageName || '未填'}
                              </summary>
                              <div
                                style={{
                                  marginTop: 6,
                                  padding: 8,
                                  borderRadius: 6,
                                  background: '#0b0f19',
                                  border: '1px solid #1e293b',
                                  fontSize: 11,
                                  color: '#cbd5e1',
                                }}
                              >
                                <div>
                                  <b>图片名：</b>
                                  {r.matchedRow.imageName || '-'}
                                </div>
                                <div style={{ marginTop: 2 }}>
                                  <b>生成命名：</b>
                                  {r.matchedRow.groupName}
                                </div>
                                <div style={{ marginTop: 2 }}>
                                  <b>描述词：</b>
                                  {r.matchedRow.prompt}
                                </div>
                                <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    style={{
                                      ...btnPrimaryStyle,
                                      background:
                                        r.matchedRow.status === 'assigned' || r.matchedRow.status === 'running'
                                          ? '#1677ff'
                                          : '#ea580c',
                                      borderColor:
                                        r.matchedRow.status === 'assigned' || r.matchedRow.status === 'running'
                                          ? '#1677ff'
                                          : '#ea580c',
                                      padding: '3px 10px',
                                    }}
                                    disabled={
                                      r.matchedRow.status === 'assigned' || r.matchedRow.status === 'running'
                                    }
                                    onClick={() => handleDirectRegenerateRow(r.matchedRow!)}
                                  >
                                    {r.matchedRow.status === 'assigned' || r.matchedRow.status === 'running'
                                      ? '🔄 重新生成中…'
                                      : '🚀 重新生成'}
                                  </button>
                                  <button
                                    type="button"
                                    style={btnSecondaryStyle}
                                    onClick={() => {
                                      const row = r.matchedRow!;
                                      const line = [row.imageName || '', '', row.groupName || '', row.prompt || ''].join('\t');
                                      navigator.clipboard.writeText(line);
                                      message.success(`已复制「${row.groupName}」生成资料`);
                                    }}
                                  >
                                    📋 复制此片段生成资料
                                  </button>
                                  <button
                                    type="button"
                                    style={btnSecondaryStyle}
                                    onClick={() =>
                                      setEditingRow({
                                        row: r.matchedRow!,
                                        prompt: r.matchedRow!.prompt || '',
                                        imageName: r.matchedRow!.imageName || '',
                                        groupName: r.matchedRow!.groupName || '',
                                      })
                                    }
                                  >
                                    ✏️ 改词重跑
                                  </button>
                                </div>
                              </div>
                            </details>
                          )}
                        </div>

                        {/* 右侧：1:1 复刻 VideoKit 候选视频缩略图卡片 + 悬停播放预览 + 合格/勉强/不合格三键 */}
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'flex-end',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 6,
                            maxWidth: 'min(42vw, 430px)',
                          }}
                        >
                          {r.files.map((file) => {
                            const st = statuses[file.path];
                            const borderColor =
                              st === 'pass'
                                ? '#4ade80'
                                : st === 'usable'
                                  ? '#facc15'
                                  : st === 'reject'
                                    ? '#fb7185'
                                    : '#475569';
                            return (
                              <div
                                key={file.path}
                                onMouseEnter={(e) =>
                                  handleReportCandidateHoverEnter(e.currentTarget, file)
                                }
                                onMouseLeave={() => {
                                  setReportHoverPreview((prev) =>
                                    prev?.file.path === file.path ? null : prev,
                                  );
                                }}
                                style={{
                                  width: 132,
                                  border: `1px solid ${borderColor}`,
                                  borderRadius: 6,
                                  padding: 4,
                                  background: '#080b12',
                                }}
                              >
                                <button
                                  type="button"
                                  title={`${file.name} · 悬停播放预览，点击定位到素材审核卡片`}
                                  onClick={() =>
                                    handleLocateReportTarget(r.suite, r.groupRawKey, file.path)
                                  }
                                  style={{
                                    width: '100%',
                                    padding: 0,
                                    overflow: 'hidden',
                                    border: '1px solid rgba(148, 163, 184, 0.36)',
                                    borderRadius: 5,
                                    background: '#080b12',
                                    color: '#cbd5e1',
                                    cursor: 'pointer',
                                    textAlign: 'left',
                                  }}
                                >
                                  <ReportCandidateThumb file={file} />
                                  <span
                                    style={{
                                      display: 'block',
                                      maxWidth: 118,
                                      padding: '3px 4px',
                                      fontSize: 9,
                                      whiteSpace: 'normal',
                                      wordBreak: 'break-all',
                                      lineHeight: 1.3,
                                    }}
                                  >
                                    {file.name}
                                  </span>
                                </button>

                                {/* 合格 / 勉强 / 不合格 三个直接标记按钮 */}
                                <div style={{ display: 'flex', gap: 3, marginTop: 4 }}>
                                  {(
                                    [
                                      ['pass', '合格', '#166534'],
                                      ['usable', '勉强', '#854d0e'],
                                      ['reject', '不合格', '#9f1239'],
                                    ] as const
                                  ).map(([stKey, label, activeBg]) => {
                                    const selected = st === stKey;
                                    return (
                                      <button
                                        key={stKey}
                                        type="button"
                                        title={`${file.name}：${label}（再次点击取消标记）`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleSetFileStatus(
                                            file.path,
                                            selected ? undefined : stKey,
                                          );
                                        }}
                                        style={{
                                          flex: 1,
                                          padding: '5px 2px',
                                          fontSize: 11,
                                          whiteSpace: 'nowrap',
                                          color: '#fff',
                                          background: selected ? activeBg : '#1e293b',
                                          border: '1px solid #475569',
                                          borderRadius: 4,
                                          cursor: 'pointer',
                                        }}
                                      >
                                        {label}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              );
            })}
          </div>

          {/* 底部报告复制栏 */}
          <div style={{ marginTop: 4, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              style={btnSecondaryStyle}
              onClick={() => handleCopyReportTsv(true)}
            >
              ⚠️ 仅复制不合格报告
            </button>
            <button
              type="button"
              style={btnPrimaryStyle}
              onClick={() => handleCopyReportTsv(false)}
            >
              📋 复制完整报告
            </button>
          </div>
        </div>

        {/* 1:1 复刻 VideoKit visualReviewInitReportPreview：报告候选卡片悬停浮动视频预览窗 */}
        {reportHoverPreview && (
          <div
            style={{
              position: 'fixed',
              left: reportHoverPreview.left,
              top: reportHoverPreview.top,
              zIndex: 100051,
              pointerEvents: 'none',
              width: 'min(280px, 45vw)',
              padding: 8,
              background: '#080b12',
              border: '1px solid #60a5fa',
              borderRadius: 8,
              boxShadow: '0 8px 32px rgba(0, 0, 0, 0.72)',
            }}
          >
            {isImageMediaPath(reportHoverPreview.file.path) ? (
              <img
                key={`${reportHoverPreview.file.path}_${reportHoverPreview.file.mtimeMs}_${reportHoverPreview.file.size}`}
                src={mediaUrl(
                  reportHoverPreview.file.path,
                  `${reportHoverPreview.file.mtimeMs}_${reportHoverPreview.file.size}`,
                )}
                alt={reportHoverPreview.file.name}
                style={{
                  display: 'block',
                  width: '100%',
                  height: 'min(44vh, 360px)',
                  objectFit: 'contain',
                  background: '#000',
                }}
              />
            ) : (
              <video
                key={`${reportHoverPreview.file.path}_${reportHoverPreview.file.mtimeMs}_${reportHoverPreview.file.size}`}
                ref={reportPreviewVideoRef}
                src={mediaUrl(
                  reportHoverPreview.file.path,
                  `${reportHoverPreview.file.mtimeMs}_${reportHoverPreview.file.size}`,
                )}
                autoPlay
                loop
                playsInline
                muted={!hoverAudio}
                onLoadedMetadata={(e) => {
                  startHoverVideoPlayback(e.currentTarget, hoverRate, hoverAudio);
                }}
                style={{
                  display: 'block',
                  width: '100%',
                  height: 'min(44vh, 360px)',
                  objectFit: 'contain',
                  background: '#000',
                }}
              />
            )}
            <div
              style={{
                color: '#e2e8f0',
                fontSize: 12,
                overflowWrap: 'anywhere',
                paddingTop: 6,
              }}
            >
              {isImageMediaPath(reportHoverPreview.file.path)
                ? reportHoverPreview.file.name
                : `${reportHoverPreview.file.name} · ${hoverRate}× · ${hoverAudio ? '有声' : '静音'}`}
            </div>
          </div>
        )}
      </Modal>

      {/* 双击视频/成图放大独立预览弹窗 */}
      <Modal
        open={!!previewFile}
        onCancel={() => setPreviewFile(null)}
        footer={null}
        width={520}
        centered
        destroyOnClose
        title={previewFile?.name || '素材大图预览'}
      >
        {previewFile && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' }}>
            {isImageMediaPath(previewFile.path) ? (
              <img
                key={`${previewFile.path}_${previewFile.mtimeMs}_${previewFile.size}`}
                src={mediaUrl(previewFile.path, `${previewFile.mtimeMs}_${previewFile.size}`)}
                alt={previewFile.name}
                style={{ width: '100%', maxHeight: '75vh', objectFit: 'contain', background: '#000', borderRadius: 8 }}
              />
            ) : (
              <video
                key={`${previewFile.path}_${previewFile.mtimeMs}_${previewFile.size}`}
                src={mediaUrl(previewFile.path, `${previewFile.mtimeMs}_${previewFile.size}`)}
                controls
                autoPlay
                loop
                style={{ width: '100%', maxHeight: '75vh', background: '#000', borderRadius: 8 }}
              />
            )}
            <Space size={10}>
              <Button
                type={statuses[previewFile.path] === 'pass' ? 'primary' : 'default'}
                onClick={() => handleSetFileStatus(previewFile.path, 'pass')}
              >
                ✓ 标为合格
              </Button>
              <Button onClick={() => handleSetFileStatus(previewFile.path, 'usable')}>
                △ 标为勉强
              </Button>
              <Button
                danger
                type={statuses[previewFile.path] === 'reject' ? 'primary' : 'default'}
                onClick={() => handleSetFileStatus(previewFile.path, 'reject')}
              >
                ✕ 标为淘汰
              </Button>
            </Space>
          </div>
        )}
      </Modal>

      {/* 在审核界面直接修改片段描述词/图片名 或 拆分新片段弹窗 */}
      <Modal
        open={!!editingRow}
        onCancel={() => setEditingRow(null)}
        title={
          editingRow?.isSplitNew
            ? `✂️ 拆分新片段：${editingRow.groupName}（可更换图片 · 自动更新图片名字 · 修改描述词）`
            : `✏️ 修改片段资料并重新生成：${editingRow?.groupName || ''}`
        }
        width={680}
        footer={
          editingRow ? (
            <Space>
              <Button onClick={() => setEditingRow(null)}>取 消</Button>
              <Button
                onClick={async () => {
                  try {
                    updateRowSpokenScriptOnEdit(editingRow.row, editingRow.prompt, editingRow.spokenScript);
                    await IPC.send('flowPoolUpdateRowFromReview', {
                      rowId: editingRow.row.id,
                      imageName: editingRow.imageName,
                      imagePath: editingRow.imagePath,
                      groupName: editingRow.groupName,
                      prompt: editingRow.prompt,
                      markRegen: !editingRow.isSplitNew,
                      autoStart: false,
                      keepOldVideo: editingRow.isSplitNew ? undefined : editingRow.keepOldVideo,
                      targetVersion: editingRow.targetVersion,
                    });
                    message.success(
                      editingRow.isSplitNew
                        ? `✅ 已保存拆分新任务「${editingRow.groupName}」`
                        : editingRow.row.status === 'assigned' || editingRow.row.status === 'running'
                          ? `✏️ 已保存新内容，等当前批次跑完后自动重新生成：${editingRow.groupName}`
                          : '已保存修改并标记为「待重新生成」',
                    );
                    setEditingRow(null);
                  } catch (e: any) {
                    message.error(e?.message || String(e));
                  }
                }}
              >
                {editingRow.isSplitNew ? '💾 保存拆分新任务（待生成）' : '⚠️ 保存修改并标为「待重新生成」'}
              </Button>
              <Button
                type="primary"
                onClick={async () => {
                  try {
                    updateRowSpokenScriptOnEdit(editingRow.row, editingRow.prompt, editingRow.spokenScript);
                    await IPC.send('flowPoolUpdateRowFromReview', {
                      rowId: editingRow.row.id,
                      imageName: editingRow.imageName,
                      imagePath: editingRow.imagePath,
                      groupName: editingRow.groupName,
                      prompt: editingRow.prompt,
                      markRegen: true,
                      autoStart: true,
                      keepOldVideo: editingRow.isSplitNew ? undefined : editingRow.keepOldVideo,
                      targetVersion: editingRow.targetVersion,
                    });
                    onSelectAndFocusRows([editingRow.row.id]);
                    message.success(
                      `🚀 已保存并立即在后台生成：${editingRow.groupName}（审核界面保持开启，可继续审核）`,
                    );
                    setEditingRow(null);
                  } catch (e: any) {
                    message.error(e?.message || String(e));
                  }
                }}
              >
                {editingRow.isSplitNew ? '🚀 保存并立即生成此新片段' : '🚀 保存修改并立即重跑本段'}
              </Button>
            </Space>
          ) : null
        }
      >
        {editingRow && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ fontSize: 12, color: '#64748b' }}>
                  图片名字（第 1 列 · 选择新图片后自动同步）：
                </span>
                <Button
                  size="small"
                  type="primary"
                  onClick={async () => {
                    const res = await IPC.send('flowPoolPickRowImage', {
                      currentImagePath: editingRow.imagePath || editingRow.row.imagePath,
                    });
                    if (!res?.canceled && res?.imagePath && res?.imageName) {
                      setEditingRow({
                        ...editingRow,
                        imagePath: res.imagePath,
                        imageName: res.imageName,
                      });
                      message.success(`🖼 已更换图片为：${res.imageName}`);
                    }
                  }}
                >
                  📂 选择新图片…
                </Button>
              </div>
              <Input
                value={editingRow.imageName}
                onChange={(e) => setEditingRow({ ...editingRow, imageName: e.target.value })}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>
                图片组名字 / 输出文件名（第 3 列 · 拆分默认加(2)）：
              </div>
              <Input
                value={editingRow.groupName}
                onChange={(e) => setEditingRow({ ...editingRow, groupName: e.target.value })}
              />
            </div>
            <PromptVersionBar
              row={editingRow.row}
              currentInputPrompt={editingRow.prompt}
              onSelectVersion={(entry) =>
                setEditingRow({
                  ...editingRow,
                  prompt: entry.prompt,
                  targetVersion: entry.version,
                })
              }
              keepOldVideo={Boolean(editingRow.keepOldVideo)}
              onChangeKeepOldVideo={(checked) =>
                setEditingRow({ ...editingRow, keepOldVideo: checked })
              }
              hasExistingVideo={Boolean(
                editingRow.row.outputPath ||
                  (editingRow.row.outputPaths && editingRow.row.outputPaths.length > 0) ||
                  editingRow.row.rejectedOutputPath,
              )}
              isSplitNew={editingRow.isSplitNew}
            />
            <div>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>
                最终描述词（第 4 列 · 视频生成实际使用）：
              </div>
              <Input.TextArea
                rows={7}
                value={editingRow.prompt}
                onChange={(e) => setEditingRow({ ...editingRow, prompt: e.target.value })}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>
                📋 独立口播文案（第 5 列 · 可选，仅用于审核核对与 VK 剪辑；留空则自动从描述词提取）：
              </div>
              <Input.TextArea
                rows={2}
                placeholder={
                  extractSpokenScriptFromPrompt(editingRow.prompt || '')
                    ? `当前留空自动提取：${extractSpokenScriptFromPrompt(editingRow.prompt || '')}`
                    : '可粘贴独立口播文案；留空则自动从上方描述词提取'
                }
                value={editingRow.spokenScript !== undefined ? editingRow.spokenScript : getExplicitSpokenScript(editingRow.row)}
                onChange={(e) => setEditingRow({ ...editingRow, spokenScript: e.target.value })}
              />
            </div>
          </div>
        )}
      </Modal>
    </>
  );
};
