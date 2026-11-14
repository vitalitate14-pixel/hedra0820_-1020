import React, { useEffect, useRef, useState } from 'react';
import { Dropdown, Popover, message } from 'antd';
import { IPC } from '@renderer/IPC';

/** 本地视频/图片 → hedra-media:// 地址（主进程 mediaProtocol 提供，支持 version/mtime 破除浏览器缓存） */
export function mediaUrl(p: string, mtime?: number | string) {
  const enc = p.split('/').map(encodeURIComponent).join('/');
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

/** 表格里的成片缩略图，鼠标悬浮弹出自动播放的大窗口预览（React.memo 防止轮询刷新时重复重绘视频节点造成卡顿） */
export const VideoThumb = React.memo(function VideoThumb({ path, rate, size, mtime, sound = true }: { path: string; rate: number; size: 'large' | 'original'; mtime?: number; sound?: boolean }) {
  const src = mediaUrl(path, mtime);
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
      <video
        src={`${src}#t=0.5`}
        preload="metadata"
        muted
        playsInline
        style={{ width: 40, height: 64, objectFit: 'cover', background: '#000', borderRadius: 4, display: 'block', cursor: 'zoom-in' }}
      />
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
