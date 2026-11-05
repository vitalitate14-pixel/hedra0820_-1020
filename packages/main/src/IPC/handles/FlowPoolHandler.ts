import { clipboard, dialog, shell } from 'electron';
import { existsSync } from 'node:fs';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { flowPoolManager } from '@main/flowPool/manager';

/** Flow 批量（浏览器轮换池）IPC —— 只新增，不改动原有任何消息 */
export function FlowPoolHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  IPC.on('flowPoolGetState', async () => flowPoolManager.getState());
  IPC.on('flowPoolUpdateSettings', async (patch) => flowPoolManager.updateSettings(patch || {}));
  IPC.on('flowPoolPickFolder', async (kind) => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: kind === 'material' ? '选择素材文件夹（会搜索全部子文件夹）' : '选择视频保存文件夹',
    });
    if (res.canceled || !res.filePaths.length) return null;
    const p = res.filePaths[0];
    flowPoolManager.updateSettings(kind === 'material' ? { materialDir: p } : { outputDir: p });
    return p;
  });
  IPC.on('flowPoolSetRows', async (rows, mode) => flowPoolManager.setRows(Array.isArray(rows) ? rows : [], mode === 'append' ? 'append' : 'replace'));
  IPC.on('flowPoolDeleteRows', async (ids) => flowPoolManager.deleteRows(Array.isArray(ids) ? ids : []));
  IPC.on('flowPoolFindAssets', async () => flowPoolManager.findAssets());
  IPC.on('flowPoolCheckGenerated', async () => flowPoolManager.checkGenerated());
  IPC.on('flowPoolResetRows', async (ids, onlyFailed) => flowPoolManager.resetRows(ids, !!onlyFailed));
  IPC.on('flowPoolStart', async () => flowPoolManager.start());
  IPC.on('flowPoolPause', async () => flowPoolManager.pause());
  IPC.on('flowPoolResume', async () => flowPoolManager.resume());
  IPC.on('flowPoolStop', async () => flowPoolManager.stop());
  IPC.on('flowPoolSkipAccount', async (id) => flowPoolManager.skipAccount(Number(id)));
  IPC.on('flowPoolAckAlert', async () => flowPoolManager.ackAlert());
  IPC.on('flowPoolClearAccountProject', async (id) => flowPoolManager.clearAccountProject(Number(id)));
  IPC.on('flowPoolClearCooldown', async (id) => flowPoolManager.clearCooldown(Number(id)));
  IPC.on('flowPoolOpenPath', async (p) => {
    if (p && existsSync(p)) shell.showItemInFolder(p);
  });
  IPC.on('flowPoolReadClipboard', async () => ({ html: clipboard.readHTML() || '', text: clipboard.readText() || '' }));
}
