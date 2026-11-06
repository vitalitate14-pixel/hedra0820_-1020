import { clipboard, dialog, shell } from 'electron';
import { existsSync } from 'node:fs';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { flowPoolManager } from '@main/flowPool/manager';

/** Flow 批量（浏览器轮换池）IPC —— 只新增，不改动原有任何消息 */
export function FlowPoolHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  IPC.on('flowPoolGetState', async () => {
    flowPoolManager.refreshImages();
    return flowPoolManager.getState();
  });
  IPC.on('flowPoolUpdateSettings', async (patch) => flowPoolManager.updateSettings(patch || {}));
  IPC.on('flowPoolPickFolder', async (kind) => {
    const curDir = kind === 'material' ? flowPoolManager.getState().settings.materialDir : flowPoolManager.getState().settings.outputDir;
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: curDir && existsSync(curDir) ? curDir : undefined,
      title: kind === 'material' ? '选择素材文件夹（会搜索该文件夹及其全部子文件夹）' : '选择视频保存文件夹',
    });
    if (res.canceled || !res.filePaths.length) return null;
    const p = res.filePaths[0];
    flowPoolManager.updateSettings(kind === 'material' ? { materialDir: p } : { outputDir: p });
    return p;
  });
  IPC.on('flowPoolOpenFolder', async (kind) => {
    const st = flowPoolManager.getState();
    let dir = kind === 'material' ? st.settings.materialDir : st.settings.outputDir;
    if (kind === 'material' && (!dir || !existsSync(dir))) {
      // 没填素材文件夹（全盘查找）时，打开第一张已匹配图片所在的文件夹
      const hit = st.rows.find((r) => r.imagePath && existsSync(r.imagePath));
      if (hit?.imagePath) {
        shell.showItemInFolder(hit.imagePath);
        return hit.imagePath;
      }
    }
    if (!dir || !existsSync(dir)) throw new Error(kind === 'material' ? '还没有素材文件夹，也没有已匹配的图片' : '请先选择视频保存文件夹');
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return dir;
  });
  IPC.on('flowPoolSetReplaceOld', async (ids, value) => flowPoolManager.setReplaceOld(Array.isArray(ids) ? ids : [], value !== false));
  IPC.on('flowPoolSetRows', async (rows, mode) => flowPoolManager.setRows(Array.isArray(rows) ? rows : [], mode === 'append' ? 'append' : 'replace'));
  IPC.on('flowPoolDeleteRows', async (ids) => flowPoolManager.deleteRows(Array.isArray(ids) ? ids : []));
  IPC.on('flowPoolFindAssets', async (pickFolder) => {
    const curDir = flowPoolManager.getState().settings.materialDir?.trim() || '';
    if (pickFolder || !curDir || !existsSync(curDir)) {
      const res = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: curDir && existsSync(curDir) ? curDir : undefined,
        title: '选择素材文件夹（仅在该文件夹及其子文件夹内查找）',
      });
      if (res.canceled || !res.filePaths.length) {
        return { found: 0, missing: 0, indexed: 0, canceled: true, dir: curDir };
      }
      const p = res.filePaths[0];
      flowPoolManager.updateSettings({ materialDir: p });
    }
    return flowPoolManager.findAssets();
  });
  IPC.on('flowPoolRefreshImages', async () => flowPoolManager.refreshImages());
  IPC.on('flowPoolCheckGenerated', async () => flowPoolManager.checkGenerated());
  IPC.on('flowPoolResetRows', async (ids, onlyFailed) => flowPoolManager.resetRows(ids, !!onlyFailed));
  IPC.on('flowPoolFlipRows', async (ids, flip, rerun) => flowPoolManager.flipRows(Array.isArray(ids) ? ids : [], flip !== false, !!rerun));
  IPC.on('flowPoolStart', async (fromStart) => flowPoolManager.start(typeof fromStart === 'boolean' ? fromStart : undefined));
  IPC.on('flowPoolPause', async () => flowPoolManager.pause());
  IPC.on('flowPoolResume', async () => flowPoolManager.resume());
  IPC.on('flowPoolStop', async () => flowPoolManager.stop());
  IPC.on('flowPoolSkipAccount', async (id) => flowPoolManager.skipAccount(Number(id)));
  IPC.on('flowPoolSkipAndMark', async (target, opts) => flowPoolManager.skipAndMarkAccount(target || {}, opts));
  IPC.on('flowPoolAckAlert', async () => flowPoolManager.ackAlert());
  IPC.on('flowPoolClearAccountProject', async (id) => flowPoolManager.clearAccountProject(Array.isArray(id) ? id.map(Number) : Number(id)));
  IPC.on('flowPoolClearCooldown', async (id) => flowPoolManager.clearCooldown(Array.isArray(id) ? id.map(Number) : Number(id)));
  IPC.on('flowPoolMarkAbnormal', async (id, mode) => flowPoolManager.markAbnormal(Array.isArray(id) ? id.map(Number) : Number(id), mode === 'clear' ? 'clear' : 'inc'));
  IPC.on('flowPoolOpenPath', async (p) => {
    if (p && existsSync(p)) shell.showItemInFolder(p);
  });
  IPC.on('flowPoolReadClipboard', async () => ({ html: clipboard.readHTML() || '', text: clipboard.readText() || '' }));
}
