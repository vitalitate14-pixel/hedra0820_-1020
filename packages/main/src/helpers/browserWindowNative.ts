import { app } from 'electron';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
export async function runBrowserWindowNative(args = ['list']): Promise<any> {
  if (process.platform !== 'darwin') return { error: '浏览器窗口切换目前支持 macOS。', windows: [] };
  try {
    const { stdout } = await run(join(app.getAppPath(), 'buildResources/browser-switcher/browser-windows'), args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error: any) {
    return { error: `窗口识别失败：${error.code === 'ENOENT' ? '请先构建 macOS 窗口助手。' : error.message}`, windows: [] };
  }
}
