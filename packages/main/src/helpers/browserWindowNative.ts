import { app } from 'electron';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { unprotectBrowserPid } from './focusGuard';
const run = promisify(execFile);
export async function runBrowserWindowNative(args = ['list']): Promise<any> {
  if (process.platform !== 'darwin') return { error: '浏览器窗口切换目前支持 macOS。', windows: [] };
  // 软件主动把某个浏览器切到前台（切窗 / 人工处理 / 浏览器切换器）= 用户要看它，先解除焦点保安对它的保护
  if (args[0] === 'activate-app' || args[0] === 'activate') {
    const pid = Number(String(args[1] || '').split(':')[0]);
    if (Number.isInteger(pid) && pid > 0) await unprotectBrowserPid(pid);
  }
  try {
    const { stdout } = await run(join(app.getAppPath(), 'buildResources/browser-switcher/browser-windows'), args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error: any) {
    return { error: `窗口识别失败：${error.code === 'ENOENT' ? '请先构建 macOS 窗口助手。' : error.message}`, windows: [] };
  }
}
