import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, Modal, Space, Tag, Tooltip, message } from 'antd';
import { IPC } from '@renderer/IPC';
import type { FlowRow } from '../../../../main/src/flowPool/types';
import { mediaUrl } from './VideoPreview';
import { normalizeSegmentKey, normalizeSuiteSegmentKey } from './toolkitParser';

export type ReviewStatus = 'pass' | 'usable' | 'reject';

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
}

interface SegmentCandidateGroup {
  key: string; // 如 "片段 1", "片段 2"
  rawKey: string;
  suiteName: string;
  segNumber: number | null;
  files: ScannedVideoFile[];
  matchedRow?: FlowRow;
}

interface SuiteBucket {
  suiteName: string;
  collapsed: boolean;
  groupingMode: 'name' | 'folder';
  groups: SegmentCandidateGroup[];
  missingRows: FlowRow[];
}

/** 与 VideoKit 的 visualReviewGroupKey 100% 一致的片段组命名提取规则 */
function visualReviewGroupKey(
  fileName: string,
  numericSuffix = false,
): { label: string; segNum: number | null } {
  const stem = String(fileName || '').replace(/\.[^.]+$/, '');
  const withoutCopySuffix = stem.replace(/(?:\s+[(（]\s*\d+\s*[)）])+\s*$/u, '').trim();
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

/** 与 VideoKit 的 visualReviewNameSubgroups 100% 一致：按文件夹分组时内部保留同名子分组框 */
function visualReviewNameSubgroups(
  files: ScannedVideoFile[],
  numericSuffix = false,
): Array<{ key: string; segNum: number | null; files: ScannedVideoFile[] }> {
  const groups = new Map<string, { segNum: number | null; files: ScannedVideoFile[] }>();
  for (const file of files || []) {
    const { label, segNum } = visualReviewGroupKey(file.name, numericSuffix);
    let g = groups.get(label);
    if (!g) {
      g = { segNum, files: [] };
      groups.set(label, g);
    }
    g.files.push(file);
  }
  return [...groups.entries()]
    .map(([key, val]) => ({
      key,
      segNum: val.segNum,
      files: val.files.sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true }),
      ),
    }))
    .sort((a, b) => {
      if (a.segNum !== null && b.segNum !== null && a.segNum !== b.segNum) {
        return a.segNum - b.segNum;
      }
      return a.key.localeCompare(b.key, 'zh-CN', { numeric: true });
    });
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

  const src = useMemo(() => mediaUrl(file.path, file.mtimeMs), [file.path, file.mtimeMs]);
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
    v.loop = true;
    try {
      v.currentTime = 0;
    } catch {}
    v.playbackRate = hoverRate || 2;
    v.preservesPitch = true;
    v.muted = !hoverAudio;
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
    });
  };

  const handleVideoMouseLeave = () => {
    setIsCardHovering(false);
    const v = videoRef.current;
    if (!v) return;
    if (groupPlaying) {
      v.muted = true;
      v.playbackRate = 4;
      v.play().catch(() => {});
    } else {
      v.pause();
      try {
        v.currentTime = 0.05;
      } catch {}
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
        }}
      >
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

      {/* 9:16 视频画面区域 */}
      {inView ? (
        <video
          ref={videoRef}
          src={src}
          preload="metadata"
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

      {/* 文件名与分辨率行 */}
      <div
        title={`${file.name}\n右键可打开菜单（在访达中定位、复制文件名、标为淘汰等）`}
        style={{
          padding: '5px 6px',
          fontSize: 10,
          color: '#e2e8f0',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {file.name}{' '}
        {resolution ? <span style={{ color: '#94a3b8' }}>{resolution}</span> : null}
      </div>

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
  rows: FlowRow[];
  running: boolean;
  onSelectAndFocusRows: (rowIds: string[]) => void;
}

export const VisualReviewModal: React.FC<VisualReviewModalProps> = ({
  open,
  onClose,
  outputDir,
  rows,
  running,
  onSelectAndFocusRows,
}) => {
  const [loading, setLoading] = useState(false);
  const [customDir, setCustomDir] = useState<string>('');
  const [onlyCurrentTasks, setOnlyCurrentTasks] = useState<boolean>(true);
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
  const [groupNeedsReviewOnly, setGroupNeedsReviewOnly] = useState(false);
  const [hoverRate, setHoverRate] = useState<number>(2);
  const [hoverAudio, setHoverAudio] = useState<boolean>(true);
  const [groupHoverPreview, setGroupHoverPreview] = useState<boolean>(true); // VideoKit 默认开启同组 4× 静音联播
  const [cardWidth, setCardWidth] = useState<number>(210);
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
    imageName: string;
    imagePath?: string;
    groupName: string;
    isSplitNew?: boolean;
  } | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadReviewData = useCallback(
    async (targetDir = customDir || outputDir, filterCurrent = onlyCurrentTasks) => {
      if (!targetDir) return;
      setLoading(true);
      try {
        const res = await IPC.send('flowPoolVisualReviewScan', targetDir, filterCurrent);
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
    [customDir, outputDir, onlyCurrentTasks],
  );

  useEffect(() => {
    if (open && (customDir || outputDir)) {
      loadReviewData(customDir || outputDir, onlyCurrentTasks);
    }
  }, [open, customDir, outputDir, onlyCurrentTasks, loadReviewData]);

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
        IPC.send('flowPoolVisualReviewSave', {
          rootDir: curRoot,
          batchName: curBatch,
          statuses: nextStatuses,
        }).catch(() => {});
      }, 250);
    },
    [rootDir, batchName],
  );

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
    for (const r of rows) {
      const ssk = normalizeSuiteSegmentKey(r.groupName);
      if (ssk && !bySuiteSeg.has(ssk)) bySuiteSeg.set(ssk, r);
      const sk = normalizeSegmentKey(r.groupName);
      if (sk && !bySeg.has(sk)) bySeg.set(sk, r);
    }
    return { bySuiteSeg, bySeg };
  }, [rows]);

  // 组装与 VideoKit visualReviewBuildSuites 一致的「套 -> 片段组」结构
  const suites = useMemo<SuiteBucket[]>(() => {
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

    for (const f of files) {
      const suite = ensureSuite(f.suiteName);
      const suiteMode = suiteGroupingModes[suite.suiteName] || groupingMode;
      const { label: groupLabel, segNum } =
        suiteMode === 'folder'
          ? { label: visualReviewFolderGroupKey(f, suite.suiteName), segNum: null }
          : visualReviewGroupKey(f.name, numericSuffix);
      let grp = suite.groupMap.get(groupLabel);
      if (!grp) {
        const ssk = normalizeSuiteSegmentKey(f.relativePath || f.name);
        const matchedRow =
          (ssk ? rowIndex.bySuiteSeg.get(ssk) : undefined) ||
          (f.segmentKey ? rowIndex.bySeg.get(f.segmentKey) : undefined);
        if (matchedRow) suite.matchedRowIds.add(matchedRow.id);
        grp = {
          key: groupLabel,
          rawKey: `${suite.suiteName}::${groupLabel}`,
          suiteName: suite.suiteName,
          segNumber: segNum,
          files: [],
          matchedRow,
        };
        suite.groupMap.set(groupLabel, grp);
      } else {
        const ssk = normalizeSuiteSegmentKey(f.relativePath || f.name);
        const matchedRow =
          (ssk ? rowIndex.bySuiteSeg.get(ssk) : undefined) ||
          (f.segmentKey ? rowIndex.bySeg.get(f.segmentKey) : undefined);
        if (matchedRow) suite.matchedRowIds.add(matchedRow.id);
      }
      grp.files.push(f);
    }

    // 找出当前任务表格中尚未生成任何视频文件的「缺失片段」
    const allMatchedRowIds = new Set<string>();
    for (const s of suiteMap.values()) {
      for (const id of s.matchedRowIds) allMatchedRowIds.add(id);
    }

    const missingBySuite = new Map<string, FlowRow[]>();
    if (scanMeta.filteredToCurrentTasks || suiteMap.size === 0) {
      for (const r of rows) {
        if (allMatchedRowIds.has(r.id)) continue;
        const sk = normalizeSegmentKey(r.groupName);
        const ssk = normalizeSuiteSegmentKey(r.groupName);
        const hasFile = files.some(
          (f) => (sk && f.segmentKey === sk) || (ssk && normalizeSuiteSegmentKey(f.relativePath) === ssk),
        );
        if (hasFile) continue;
        const g = String(r.groupName || '').replace(/\.mp4$/i, '').trim();
        const dashIdx = g.lastIndexOf('-');
        const suiteName = (dashIdx > 0 ? g.slice(0, dashIdx) : g).trim() || '未分套';
        const arr = missingBySuite.get(suiteName) || [];
        arr.push(r);
        missingBySuite.set(suiteName, arr);
      }
    }

    const result: SuiteBucket[] = [];
    for (const s of suiteMap.values()) {
      const suiteMode = suiteGroupingModes[s.suiteName] || groupingMode;
      const groups = [...s.groupMap.values()].sort((a, b) => {
        if (a.segNumber !== null && b.segNumber !== null && a.segNumber !== b.segNumber) {
          return a.segNumber - b.segNumber;
        }
        return a.key.localeCompare(b.key, 'zh-CN', { numeric: true });
      });
      for (const g of groups) {
        g.files.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'zh-CN', { numeric: true }));
      }
      result.push({
        suiteName: s.suiteName,
        collapsed: Boolean(collapsedSuites[s.suiteName]),
        groupingMode: suiteMode,
        groups,
        missingRows: missingBySuite.get(s.suiteName) || [],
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

  const isGroupChosen = useCallback(
    (g: SegmentCandidateGroup) =>
      g.files.some((f) => statuses[f.path] === 'pass' || statuses[f.path] === 'usable'),
    [statuses],
  );

  // 统计汇总（与 VideoKit 审核报告逻辑一致：未选出 pass/usable 的片段组均视为未合格）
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

    // 核对所有缺失片段
    const coveredRowIds = new Set<string>();
    for (const s of suites) {
      const suiteRows: ReportRowItem[] = [];
      for (const g of s.groups) {
        const selectedFiles = g.files.filter(
          (f) => statuses[f.path] === 'pass' || statuses[f.path] === 'usable',
        );
        const selected = selectedFiles.length > 0;
        if (g.matchedRow) {
          coveredRowIds.add(g.matchedRow.id);
          if (!selected) {
            unqualifiedRowIds.add(g.matchedRow.id);
          }
        }
        const rowItem: ReportRowItem = {
          suite: s.suiteName,
          groupKey: g.key,
          groupRawKey: g.rawKey,
          files: g.files,
          selectedFiles,
          selected,
          matchedRow: g.matchedRow,
        };
        allReportRows.push(rowItem);
        suiteRows.push(rowItem);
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
        if (coveredRowIds.has(r.id)) continue;
        const sk = normalizeSegmentKey(r.groupName);
        const ssk = normalizeSuiteSegmentKey(r.groupName);
        const matchedFile = files.find(
          (f) => (sk && f.segmentKey === sk) || (ssk && normalizeSuiteSegmentKey(f.relativePath) === ssk),
        );
        if (!matchedFile) {
          missingRowsList.push(r);
          unqualifiedRowIds.add(r.id);
        }
      }
    }

    let passCount = 0;
    let usableCount = 0;
    let rejectCount = 0;
    for (const f of files) {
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
      unqualifiedAndMissingRowIds: [...unqualifiedRowIds],
      passCount,
      usableCount,
      rejectCount,
    };
  }, [suites, files, statuses, rows, scanMeta.filteredToCurrentTasks]);

  // 1:1 复刻 VideoKit visualReviewLocateReportTarget：从审核报告点击缩略图或文字直接定位到主审核卡片并闪烁高亮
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
        const target = filePath
          ? (document.querySelector(
              `[data-review-card="${CSS.escape(encodeURIComponent(filePath))}"]`,
            ) as HTMLElement | null)
          : (document.querySelector(
              `[data-review-group="${CSS.escape(encodeURIComponent(groupRawKey))}"]`,
            ) as HTMLElement | null);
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
        if (rootDir) {
          await IPC.send('flowPoolVisualReviewSave', {
            rootDir,
            batchName,
            statuses,
          }).catch(() => {});
        }
        await IPC.send('flowPoolStartSelected', [targetRow.id], 'regenerate');
        onSelectAndFocusRows([targetRow.id]);
        message.success(`🚀 已直接开始重新生成：${targetRow.groupName}（可继续审核其他片段）`);
      } catch (e: any) {
        message.error(e?.message || String(e));
      }
    },
    [rootDir, batchName, statuses, onSelectAndFocusRows],
  );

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
            💡 当前任务表格中的任务尚未在「{rootDir}」下生成对应的视频文件，已为您自动加载该目录下的现有视频（共 {scanMeta.totalInDirCount} 个）供预览审核。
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
            placeholder="搜索套名或编号"
            style={{
              width: 220,
              padding: '5px 10px',
              borderRadius: 6,
              border: '1px solid #334155',
              background: '#0f172a',
              color: '#e2e8f0',
              fontSize: 12,
            }}
          />
          <span style={{ fontSize: 12, color: '#94a3b8' }}>
            {suites.length} 套会全部连续显示，无需切换。
          </span>
          <label
            title="只显示至少有一个片段组尚未选中合格或勉强素材的套"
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
              onChange={(e) => setSuiteNeedsReviewOnly(e.target.checked)}
            />{' '}
            仅显示分段未合格的套
          </label>
          <label
            title="只显示尚未选中合格或勉强素材的片段组（隐藏各套中已完成的片段组）"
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
              onChange={(e) => setGroupNeedsReviewOnly(e.target.checked)}
            />{' '}
            仅显示未合格片段组
          </label>
        </div>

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
              if (
                suiteQuery &&
                !suite.suiteName.toLowerCase().includes(suiteQuery.toLowerCase())
              ) {
                return null;
              }
              const unselected = suite.groups.filter((g) => !isGroupChosen(g)).length;
              if (suiteNeedsReviewOnly && unselected === 0) return null;
              const countInfo = groupNeedsReviewOnly
                ? unselected === 0
                  ? '✅ 全合格'
                  : `${unselected} 待选 / ${suite.groups.length} 组`
                : `${suite.groups.length} 组`;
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
              const currentSuiteOffset = runningGlobalGroupOffset;
              runningGlobalGroupOffset += suite.groups.length;

              if (
                suiteQuery &&
                !suite.suiteName.toLowerCase().includes(suiteQuery.toLowerCase())
              ) {
                return null;
              }
              const chosenGroups = suite.groups.filter(isGroupChosen).length;
              const unselectedGroups = suite.groups.length - chosenGroups;
              if (suiteNeedsReviewOnly && unselectedGroups === 0) return null;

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
                    },
                    originalGroupIndex,
                  }))
                  .filter(({ group }) => group.files.length > 0);
              } else if (isNeedsReview) {
                filteredGroups = groupsWithIndex.filter(
                  ({ group }) => !isGroupChosen(group),
                );
              }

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
                    <strong style={{ fontSize: 16, color: '#f8fafc' }}>{suite.suiteName}</strong>
                    <span style={{ fontSize: 12, color: '#94a3b8' }}>
                      {suite.groups.length} 个片段组 ·{' '}
                      <span>{chosenGroups} 组已有合格/勉强</span>
                      {isNeedsReview ? (
                        <span style={{ color: '#f59e0b', fontWeight: 700 }}>
                          {' '}
                          · 筛选未合格：{unselectedGroups} 组
                        </span>
                      ) : null}
                    </span>
                    <button
                      type="button"
                      style={btnSecondaryStyle}
                      onClick={() => {
                        const firstFile = suite.groups[0]?.files[0];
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
                        const allFilesInSuite = suite.groups.flatMap((g) =>
                          g.files.length > 0 ? [g.files[0]] : [],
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
                          const passCount = group.files.filter(
                            (f) => statuses[f.path] === 'pass',
                          ).length;
                          const usableCount = group.files.filter(
                            (f) => statuses[f.path] === 'usable',
                          ).length;
                          const rejectCount = group.files.filter(
                            (f) => statuses[f.path] === 'reject',
                          ).length;
                          const badge = formatGroupBadge(passCount, usableCount, rejectCount);
                          const allPassed =
                            group.files.length > 0 && passCount === group.files.length;
                          const row = group.matchedRow;
                          const nameSubgroups =
                            suite.groupingMode === 'folder'
                              ? visualReviewNameSubgroups(group.files, numericSuffix)
                              : [];

                          return (
                            <section
                              key={group.rawKey}
                              data-review-group={encodeURIComponent(group.rawKey)}
                              onMouseEnter={() => {
                                if (groupHoverPreview) setPlayingGroupKey(group.rawKey);
                              }}
                              onMouseLeave={() => {
                                if (playingGroupKey === group.rawKey) setPlayingGroupKey(null);
                              }}
                              style={{
                                minWidth: 0,
                                gridColumn:
                                  group.files.length > 3 || suite.groupingMode === 'folder'
                                    ? '1 / -1'
                                    : undefined,
                                border:
                                  passCount > 0
                                    ? '1px solid rgba(74, 222, 128, 0.25)'
                                    : '1px solid #1e293b',
                                borderRadius: 7,
                                padding: 6,
                                background:
                                  passCount > 0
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
                                <strong style={{ minWidth: 100, color: '#f8fafc', fontSize: 13 }}>
                                  {currentSuiteOffset + originalGroupIndex + 1}. {row?.groupName || `${suite.suiteName} - ${group.key}`}
                                </strong>
                                <span style={{ fontSize: 12, color: '#94a3b8' }}>
                                  {group.files.length} 个{view === 'pass' ? '已选' : '候选'}
                                </span>
                                <span style={badge.style}>{badge.text}</span>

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
                                          row.status === 'assigned' || row.status === 'running'
                                            ? `正在后台重新生成此片段：${row.groupName}`
                                            : `立即在后台开始重新生成此片段（不关闭当前审核界面，可继续往下审核）\n关联图片：${row.imageName || '未填'}\n生成命名：${row.groupName}`
                                        }
                                      >
                                        <button
                                          type="button"
                                          disabled={row.status === 'assigned' || row.status === 'running'}
                                          onClick={() => handleDirectRegenerateRow(row)}
                                          style={{
                                            padding: '2px 9px',
                                            fontSize: 11,
                                            fontWeight: 700,
                                            background:
                                              row.status === 'assigned' || row.status === 'running'
                                                ? 'linear-gradient(135deg, #1677ff, #0958d9)'
                                                : row.status === 'pending' &&
                                                    (row.forceRegenerate || /重新生成/.test(row.message || ''))
                                                  ? 'linear-gradient(135deg, #8b5cf6, #6d28d9)'
                                                  : 'linear-gradient(135deg, #f97316, #ea580c)',
                                            border:
                                              row.status === 'assigned' || row.status === 'running'
                                                ? '1px solid #3b82f6'
                                                : row.status === 'pending' &&
                                                    (row.forceRegenerate || /重新生成/.test(row.message || ''))
                                                  ? '1px solid #a78bfa'
                                                  : '1px solid #fb923c',
                                            borderRadius: 4,
                                            color: '#ffffff',
                                            cursor:
                                              row.status === 'assigned' || row.status === 'running'
                                                ? 'default'
                                                : 'pointer',
                                            boxShadow: '0 1px 4px rgba(0, 0, 0, 0.28)',
                                          }}
                                        >
                                          {row.status === 'assigned' || row.status === 'running'
                                            ? '🔄 重新生成中…'
                                            : row.status === 'pending' &&
                                                (row.forceRegenerate || /重新生成/.test(row.message || ''))
                                              ? '🚀 重新生成 (已排队)'
                                              : '🚀 重新生成'}
                                        </button>
                                      </Tooltip>
                                      <Tooltip
                                        title={`关联图片：${row.imageName || '未填'}\n生成命名：${row.groupName}\n描述词：${(row.prompt || '').slice(0, 140)}…\n点击可直接修改描述词并重跑`}
                                      >
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setEditingRow({
                                              row,
                                              prompt: row.prompt || '',
                                              imageName: row.imageName || '',
                                              imagePath: row.imagePath,
                                              groupName: row.groupName || '',
                                              isSplitNew: false,
                                            })
                                          }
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
                                  {allPassed ? (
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
                                  )}
                                  {!allPassed && (passCount > 0 || usableCount > 0 || rejectCount > 0) && (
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

                              {/* 组内候选视频卡片列表（按文件夹分组时 1:1 复刻 VideoKit 彩色名称子分组框） */}
                              {nameSubgroups.length > 0 ? (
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
                                    const color = visualReviewNameGroupColor(subgroup.key);
                                    const columns = Math.min(3, subgroup.files.length);
                                    const subgroupWidth =
                                      columns * cardWidth + (columns - 1) * 6 + 10;
                                    return (
                                      <div
                                        key={subgroup.key}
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
                                            whiteSpace: 'nowrap',
                                            overflow: 'hidden',
                                            textOverflow: 'ellipsis',
                                          }}
                                        >
                                          {subgroup.key} · {subgroup.files.length} 个
                                        </div>
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                                          {subgroup.files.map((file) => (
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
                                              onActivate={setActivePath}
                                              onSetStatus={handleSetFileStatus}
                                              onOpenPreview={setPreviewFile}
                                              onContextMenu={(e, f) =>
                                                setContextMenu({
                                                  x: e.clientX,
                                                  y: e.clientY,
                                                  file: f,
                                                })
                                              }
                                            />
                                          ))}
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
                                  {group.files.map((file) => (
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
                                      onActivate={setActivePath}
                                      onSetStatus={handleSetFileStatus}
                                      onOpenPreview={setPreviewFile}
                                      onContextMenu={(e, f) =>
                                        setContextMenu({ x: e.clientX, y: e.clientY, file: f })
                                      }
                                    />
                                  ))}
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
            <b style={{ color: '#facc15' }}>{reportData.usableCount}</b> · 未标记默认不合格（待重跑/缺失{' '}
            <b style={{ color: '#fb923c' }}>{reportData.unqualifiedAndMissingRowIds.length}</b> 组）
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
            {reportData.missingRowsList.length > 0 && (
              <>
                {' '}
                ·{' '}
                <span style={{ color: '#fbbf24', fontWeight: 700 }}>
                  {reportData.missingRowsList.length} 条缺失未生成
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
                                没有合格或勉强素材（{r.files.length} 个候选）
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
                                      whiteSpace: 'nowrap',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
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
            <video
              key={reportHoverPreview.file.path}
              ref={reportPreviewVideoRef}
              src={mediaUrl(reportHoverPreview.file.path, reportHoverPreview.file.mtimeMs)}
              autoPlay
              loop
              playsInline
              muted={!hoverAudio}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                v.playbackRate = hoverRate || 2;
                v.preservesPitch = true;
                v.muted = !hoverAudio;
                v.play().catch(() => {
                  v.muted = true;
                  v.play().catch(() => {});
                });
              }}
              style={{
                display: 'block',
                width: '100%',
                height: 'min(44vh, 360px)',
                objectFit: 'contain',
                background: '#000',
              }}
            />
            <div
              style={{
                color: '#e2e8f0',
                fontSize: 12,
                overflowWrap: 'anywhere',
                paddingTop: 6,
              }}
            >
              {reportHoverPreview.file.name} · {hoverRate}× · {hoverAudio ? '有声' : '静音'}
            </div>
          </div>
        )}
      </Modal>

      {/* 双击视频放大独立原声播放器弹窗 */}
      <Modal
        open={!!previewFile}
        onCancel={() => setPreviewFile(null)}
        footer={null}
        width={520}
        centered
        destroyOnClose
        title={previewFile?.name || '视频原声预览'}
      >
        {previewFile && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' }}>
            <video
              src={mediaUrl(previewFile.path, previewFile.mtimeMs)}
              controls
              autoPlay
              loop
              style={{ width: '100%', maxHeight: '75vh', background: '#000', borderRadius: 8 }}
            />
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
                    await IPC.send('flowPoolUpdateRowFromReview', {
                      rowId: editingRow.row.id,
                      imageName: editingRow.imageName,
                      imagePath: editingRow.imagePath,
                      groupName: editingRow.groupName,
                      prompt: editingRow.prompt,
                      markRegen: !editingRow.isSplitNew,
                      autoStart: false,
                    });
                    message.success(
                      editingRow.isSplitNew
                        ? `✅ 已保存拆分新任务「${editingRow.groupName}」`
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
                    await IPC.send('flowPoolUpdateRowFromReview', {
                      rowId: editingRow.row.id,
                      imageName: editingRow.imageName,
                      imagePath: editingRow.imagePath,
                      groupName: editingRow.groupName,
                      prompt: editingRow.prompt,
                      markRegen: true,
                      autoStart: true,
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
            <div>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>
                最终描述词（第 4 列）：
              </div>
              <Input.TextArea
                rows={7}
                value={editingRow.prompt}
                onChange={(e) => setEditingRow({ ...editingRow, prompt: e.target.value })}
              />
            </div>
          </div>
        )}
      </Modal>
    </>
  );
};
