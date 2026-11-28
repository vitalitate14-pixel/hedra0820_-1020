import { protocol } from 'electron';
import { existsSync, statSync } from 'node:fs';

/**
 * hedra-media://local/<encodeURIComponent(绝对路径)>
 * 让渲染进程（开发模式是 http://localhost）也能直接播放本地成片视频，用于缩略图和悬浮预览。
 * 只放行存在的视频 / 图片文件。
 */
export const MEDIA_SCHEME = 'hedra-media';
const VIDEO_RE = /\.(mp4|mov|webm|m4v|png|jpe?g|webp|bmp|gif)$/i;

/** 必须在 app ready 之前调用 */
export function registerMediaSchemePrivileges() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
        corsEnabled: true,
      },
    },
  ]);
}

/** app ready 之后调用 */
export function registerMediaProtocol() {
  protocol.registerFileProtocol(MEDIA_SCHEME, (request, callback) => {
    try {
      const u = new URL(request.url);
      const p = decodeURIComponent(u.pathname.replace(/^\/+/, '/'));
      if (VIDEO_RE.test(p) && existsSync(p) && statSync(p).isFile()) {
        // 带 ?v= 版本/mtime 参数的资源可安全长缓存，避免切换标签/翻页时重复从磁盘读取解码
        const hasVersion = u.searchParams.has('v');
        callback({
          path: p,
          headers: {
            'Cache-Control': hasVersion
              ? 'public, max-age=31536000, immutable'
              : 'no-cache, no-store, must-revalidate',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS, HEAD',
            'Access-Control-Allow-Headers': '*',
          },
        });
        return;
      }
    } catch { }
    callback({ error: -6 }); // FILE_NOT_FOUND
  });
}
