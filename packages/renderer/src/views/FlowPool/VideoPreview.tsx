import React, { useEffect, useRef, useState } from 'react';
import { Dropdown, Popover, message } from 'antd';
import { IPC } from '@renderer/IPC';

/** 本地视频/图片 → hedra-media:// 地址（主进程 mediaProtocol 提供，支持 version/mtime 破除浏览器缓存） */
export function mediaUrl(p: string, mtime?: number | string) {
  const normalized = String(p || '').replace(/\\/g, '/');
  const enc = normalized.split('/').map(encodeURIComponent).join('/');
  return `hedra-media://local${enc.startsWith('/') ? '' : '/'}${enc}${mtime !== undefined && mtime !== '' ? `?v=${encodeURIComponent(String(mtime))}` : ''}`;
}

function PreviewPlayer({ src, rate, size, sound }: { src: string; rate: number; size: 'large' | 'original'; sound: boolean }) {
  const [muted, setMuted] = useState(!sound);
  const ref = useRef<HTMLVideoElement>(null);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const applyRate = () => {
    const v = ref.current;
    if (v) v.playbackRate = rate || 1;
  };
  useEffect(applyRate, [rate]);

  const maxW = Math.floor(window.innerWidth * 0.85);
  // 为弹层内边距和底部文字留出空间，避免贴近窗口边缘时溢出。
  const maxH = Math.max(100, Math.min(Math.floor(window.innerHeight * 0.78), window.innerHeight - 80));
  const defaultH = maxH;
  let style: React.CSSProperties;
  if (size === 'original' && nat) {
    // 原始尺寸（按物理像素换算成屏幕上的真实大小），超出屏幕时等比缩小
    const dpr = window.devicePixelRatio || 1;
    const scale = Math.min(1, maxW / (nat.w / dpr), maxH / (nat.h / dpr));
    style = { width: Math.round((nat.w / dpr) * scale), height: Math.round((nat.h / dpr) * scale) };
  } else {
    // 元数据加载前先按 9:16 固定宽高占位，避免加载完后宽度变化导致弹窗跳动重算位置
    const ratio = nat && nat.h > 0 ? nat.w / nat.h : 9 / 16;
    const w = Math.min(maxW, Math.round(defaultH * ratio));
    style = { width: w, height: defaultH };
  }
  return (
    <div style={{ pointerEvents: 'none' }}>
      <video
        ref={ref}
        src={src}
        autoPlay
        muted={muted}
        loop
        playsInline
        style={{ display: 'block', background: '#000', borderRadius: 6, objectFit: 'contain', ...style }}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          setNat({ w: v.videoWidth, h: v.videoHeight });
          applyRate();
          v.preservesPitch = true; // 倍速时保持原音调
          v.play().catch(() => {
            // 有声自动播放被拦截时，退回静音播放
            setMuted(true);
            v.muted = true;
            v.play().catch(() => { });
          });
        }}
        onPlay={applyRate}
      />
      <div style={{ fontSize: 12, color: '#888', marginTop: 4, whiteSpace: 'nowrap' }}>
        {rate}× 倍速预览{nat ? ` · ${nat.w}×${nat.h}` : ''}{muted ? '（静音）' : ''}
      </div>
    </div>
  );
}

/** 右键菜单：在访达中显示 / 复制路径 */
function WithFileMenu({ path, kind, children }: { path: string; kind: '视频' | '图片'; children: React.ReactElement }) {
  return (
    <Dropdown
      trigger={['contextMenu']}
      menu={{
        items: [
          { key: 'reveal', label: `📂 在访达中显示${kind}` },
          { key: 'copy', label: '📋 复制文件路径' },
        ],
        onClick: ({ key }) => {
          if (key === 'reveal') IPC.send('flowPoolOpenPath', path);
          else navigator.clipboard.writeText(path).then(() => message.success('已复制路径'));
        },
      }}
    >
      {children}
    </Dropdown>
  );
}

/**
 * 视频首帧缩略图内存缓存 + 并发限制提取器：
 * 表格里不再常驻大量 <video preload="metadata"> 解码器（50~200 行同时挂 <video> 会严重卡顿），
 * 改为仅在滚动进视口时按最大 3 并发抽取一张 80×128 缩略图并缓存，表格内只渲染轻量 <img>。
 * 鼠标悬浮依然弹出完整 <PreviewPlayer> 播放原视频。
 */
const VIDEO_POSTER_CACHE = new Map<string, string>();
const VIDEO_POSTER_MAX_CACHE = 450;
const VIDEO_POSTER_INFLIGHT = new Map<string, Promise<string | null>>();
const VIDEO_POSTER_QUEUE: Array<() => void> = [];
let videoPosterActive = 0;
const VIDEO_POSTER_MAX_CONCURRENT = 3;

function rememberPoster(key: string, dataUrl: string) {
  if (VIDEO_POSTER_CACHE.has(key)) VIDEO_POSTER_CACHE.delete(key);
  VIDEO_POSTER_CACHE.set(key, dataUrl);
  if (VIDEO_POSTER_CACHE.size > VIDEO_POSTER_MAX_CACHE) {
    const oldest = VIDEO_POSTER_CACHE.keys().next().value;
    if (oldest !== undefined) VIDEO_POSTER_CACHE.delete(oldest);
  }
}

function captureVideoPosterNow(src: string): Promise<string | null> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    let settled = false;
    const finish = (res: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch { }
      resolve(res);
    };
    const grabFrame = () => {
      try {
        const vw = video.videoWidth || 80;
        const vh = video.videoHeight || 128;
        const targetH = 128;
        const targetW = Math.max(40, Math.min(180, Math.round((vw / vh) * targetH)));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(video, 0, 0, targetW, targetH);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
        finish(dataUrl);
      } catch {
        finish(null);
      }
    };
    const timer = setTimeout(() => finish(null), 6000);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.crossOrigin = 'anonymous';
    video.onerror = () => finish(null);
    video.onseeked = grabFrame;
    video.onloadeddata = () => {
      const targetTime = Number.isFinite(video.duration) && video.duration > 0.6 ? 0.5 : 0;
      if (targetTime > 0) {
        try {
          video.currentTime = targetTime;
        } catch {
          grabFrame();
        }
      } else {
        grabFrame();
      }
    };
    video.src = src;
  });
}

function pumpPosterQueue() {
  while (videoPosterActive < VIDEO_POSTER_MAX_CONCURRENT && VIDEO_POSTER_QUEUE.length > 0) {
    const job = VIDEO_POSTER_QUEUE.shift()!;
    videoPosterActive++;
    job();
  }
}

function requestVideoPoster(src: string): Promise<string | null> {
  const cached = VIDEO_POSTER_CACHE.get(src);
  if (cached) return Promise.resolve(cached);
  const inflight = VIDEO_POSTER_INFLIGHT.get(src);
  if (inflight) return inflight;
  const p = new Promise<string | null>((resolve) => {
    VIDEO_POSTER_QUEUE.push(() => {
      void captureVideoPosterNow(src).then((dataUrl) => {
        videoPosterActive = Math.max(0, videoPosterActive - 1);
        VIDEO_POSTER_INFLIGHT.delete(src);
        if (dataUrl) rememberPoster(src, dataUrl);
        resolve(dataUrl);
        pumpPosterQueue();
      });
    });
    pumpPosterQueue();
  });
  VIDEO_POSTER_INFLIGHT.set(src, p);
  return p;
}

/** 表格里的成片缩略图，鼠标悬浮弹出自动播放的大窗口预览（视口懒抽取 + 内存缓存 <img>，杜绝多视频解码器卡顿） */
export const VideoThumb = React.memo(function VideoThumb({ path, rate, size, mtime, sound = true }: { path: string; rate: number; size: 'large' | 'original'; mtime?: number; sound?: boolean }) {
  const src = mediaUrl(path, mtime);
  const holderRef = useRef<HTMLDivElement>(null);
  const [poster, setPoster] = useState<string | null>(() => VIDEO_POSTER_CACHE.get(src) || null);

  useEffect(() => {
    const hit = VIDEO_POSTER_CACHE.get(src);
    if (hit) {
      setPoster(hit);
      return;
    }
    setPoster(null);
    let cancelled = false;
    const startLoad = () => {
      void requestVideoPoster(src).then((url) => {
        if (!cancelled && url) setPoster(url);
      });
    };
    const el = holderRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      startLoad();
      return () => { cancelled = true; };
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          startLoad();
        }
      },
      { rootMargin: '220px 0px' },
    );
    io.observe(el);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [src]);

  return (
    <WithFileMenu path={path} kind="视频">
      <Popover
        placement="right"
        mouseEnterDelay={0.2}
        mouseLeaveDelay={0.05}
        autoAdjustOverflow
        destroyTooltipOnHide
        overlayStyle={{ pointerEvents: 'none' }}
        overlayInnerStyle={{ padding: 6, pointerEvents: 'none' }}
        content={<PreviewPlayer src={src} rate={rate} size={size} sound={sound} />}
      >
        <div
          ref={holderRef}
          style={{
            width: 40,
            height: 64,
            background: '#0f172a',
            borderRadius: 4,
            overflow: 'hidden',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'zoom-in',
            position: 'relative',
          }}
        >
          {poster ? (
            <img
              src={poster}
              alt=""
              decoding="async"
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
          ) : (
            <span style={{ color: '#94a3b8', fontSize: 13, lineHeight: 1 }}>▶</span>
          )}
        </div>
      </Popover>
    </WithFileMenu>
  );
});

/** 原始素材图缩略图，鼠标悬浮显示大图（带 version 防止同名替换图片后使用旧缓存，保持原图比例不裁切） */
export const ImageThumb = React.memo(function ImageThumb({
  path,
  version,
  thumbHeight = 64,
}: {
  path: string;
  version?: string | number;
  thumbHeight?: number;
}) {
  const src = mediaUrl(path, version);
  const maxH = Math.floor(window.innerHeight * 0.78);
  const maxW = Math.floor(window.innerWidth * 0.75);
  return (
    <WithFileMenu path={path} kind="图片">
    <Popover
      placement="right"
      mouseEnterDelay={0.2}
      mouseLeaveDelay={0.05}
      autoAdjustOverflow
      destroyTooltipOnHide
      overlayStyle={{ pointerEvents: 'none' }}
      overlayInnerStyle={{ padding: 6, pointerEvents: 'none' }}
      content={
        <img
          src={src}
          style={{
            display: 'block',
            width: 'auto',
            height: 'auto',
            maxWidth: maxW,
            maxHeight: maxH,
            objectFit: 'contain',
            background: '#111',
            borderRadius: 6,
            pointerEvents: 'none',
          }}
        />
      }
    >
      <img
        src={src}
        loading="lazy"
        decoding="async"
        style={{
          height: thumbHeight,
          width: 'auto',
          minWidth: 36,
          maxWidth: Math.round(thumbHeight * 1.85),
          objectFit: 'contain',
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderRadius: 4,
          display: 'block',
          cursor: 'zoom-in',
          flex: 'none',
        }}
      />
    </Popover>
    </WithFileMenu>
  );
});
