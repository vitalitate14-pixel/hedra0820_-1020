import { clipboard, dialog, nativeImage, shell } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { flowPoolManager } from '@main/flowPool/manager';
import { getFlowPoolDir } from '@main/flowPool/store';

/** Flow 批量（浏览器轮换池）IPC —— 只新增，不改动原有任何消息 */
export function FlowPoolHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  IPC.on('flowPoolGetState', async () => {
    flowPoolManager.refreshImages();
    return flowPoolManager.getState();
  });
  IPC.on('flowPoolGetAccountSnapshot', async () => flowPoolManager.getAccountSnapshot());
  IPC.on('flowPoolGetVkBatchGroups', async () => flowPoolManager.getVkBatchGroups());
  IPC.on('flowPoolGetVkBatches', async () => flowPoolManager.getVkBatches());
  IPC.on('flowPoolBindTaskOutputFolder', async () => {
    const state = flowPoolManager.getState();
    const result = await dialog.showOpenDialog({ title: '绑定当前任务的固定保存目录', properties: ['openDirectory'], defaultPath: state.currentTaskOutputDir || state.settings.outputDir });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    flowPoolManager.bindTaskOutputDir(result.filePaths[0]);
    return { canceled: false, folder: result.filePaths[0] };
  });
  IPC.on('flowPoolOrganizeTaskMedia', async (execute, sourceRoot) => flowPoolManager.organizeTaskMedia(execute === true, undefined, sourceRoot));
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
    let dir =
      kind === 'material'
        ? st.settings.materialDir
        : kind === 'output_batch'
          ? flowPoolManager.getEffectiveOutputDir(false) || st.settings.outputDir
          : st.settings.outputDir;
    if (kind === 'output_batch' && dir && !existsSync(dir)) {
      dir = st.settings.outputDir;
    }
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
  IPC.on('flowPoolNewBatchFolder', async () => flowPoolManager.createNewBatchFolder());
  IPC.on('flowPoolOrganizeOutputDir', async () => flowPoolManager.organizeCurrentBatchToSubdir());
  IPC.on('flowPoolSetReplaceOld', async (ids, value) => flowPoolManager.setReplaceOld(Array.isArray(ids) ? ids : [], value !== false));
  IPC.on('flowPoolSetRows', async (rows, mode, opts) =>
    flowPoolManager.setRows(Array.isArray(rows) ? rows : [], mode === 'append' ? 'append' : 'replace', opts),
  );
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
  IPC.on('flowPoolCheckGenerated', async (chooseFolder) => {
    if (!chooseFolder) return flowPoolManager.checkGenerated();
    const res = await dialog.showOpenDialog({
      title: '选择要检测成片的文件夹',
      properties: ['openDirectory'],
      defaultPath: flowPoolManager.getState().settings.outputDir || undefined,
    });
    if (res.canceled || !res.filePaths.length) return { generated: 0, canceled: true };
    return { ...flowPoolManager.checkGeneratedInFolder(res.filePaths[0]), folder: res.filePaths[0] };
  });
  IPC.on('flowPoolResetRows', async (ids, onlyFailed) => flowPoolManager.resetRows(ids, !!onlyFailed));
  IPC.on('flowPoolCancelRegenerate', async (ids) => flowPoolManager.cancelRegenerate(Array.isArray(ids) ? ids : null));
  IPC.on('flowPoolMarkProblemRows', async (rows, opts) =>
    flowPoolManager.markProblemRowsFromPaste(Array.isArray(rows) ? rows : [], opts || {}),
  );
  IPC.on('flowPoolVisualReviewScan', async (customDir, onlyCurrentTasks, includeOldVersions) =>
    flowPoolManager.visualReviewScan(customDir, onlyCurrentTasks !== false, includeOldVersions === true),
  );
  IPC.on('flowPoolPickReviewFolder', async (defaultDir) => {
    const startDir = defaultDir || flowPoolManager.getState().settings.outputDir;
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      defaultPath: startDir && existsSync(startDir) ? startDir : undefined,
      title: '选择素材快速审核文件夹（支持单套文件夹或总文件夹）',
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  IPC.on('flowPoolVisualReviewSave', async (payload) => flowPoolManager.visualReviewSave(payload || { statuses: {} }));
  IPC.on('flowPoolVisualReviewMove', async (payload) => flowPoolManager.visualReviewMove(payload || { statuses: {}, mode: 'selected' }));
  IPC.on('flowPoolUpdateRowFromReview', async (payload) => flowPoolManager.updateRowFromReview(payload));
  IPC.on('flowPoolSwitchPromptVersion', async (payload) => flowPoolManager.switchPromptVersion(payload));
  IPC.on('flowPoolSplitRow', async (payload) => flowPoolManager.splitRow(payload));
  IPC.on('flowPoolPickRowImage', async (payload) => {
    const st = flowPoolManager.getState();
    const slot: 'primary' | 'end' = payload?.slot === 'end' ? 'end' : 'primary';
    const row = payload?.rowId ? st.rows.find((r) => r.id === payload.rowId) : undefined;
    const refImg =
      payload?.currentImagePath ||
      (slot === 'end' ? row?.endImagePath || row?.imagePath : row?.imagePath) ||
      '';
    const refDir = refImg && existsSync(refImg) ? dirname(refImg) : st.settings.materialDir;
    const res = await dialog.showOpenDialog({
      properties: ['openFile'],
      defaultPath: refDir && existsSync(refDir) ? refDir : undefined,
      title:
        slot === 'end'
          ? '选择第 2 张图片（尾帧 / 参考图2，名字将自动同步）'
          : '选择新图片（图片名字将自动同步更新为所选图片文件名）',
      filters: [
        { name: '图片文件', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif', 'heic'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) {
      return { canceled: true };
    }
    const picked = res.filePaths[0];
    if (payload?.rowId && row) {
      const updated = flowPoolManager.setRowImage(payload.rowId, picked, slot);
      return { canceled: false, ...updated };
    }
    return {
      canceled: false,
      imagePath: picked,
      imageName: basename(picked),
      slot,
    };
  });
  IPC.on('flowPoolSetRowEndImageByName', async (rowId, endImageName) =>
    flowPoolManager.setRowEndImageByName(String(rowId || ''), String(endImageName || '')),
  );
  IPC.on('flowPoolClearRowEndImage', async (rowId) =>
    flowPoolManager.clearRowEndImage(String(rowId || '')),
  );
  IPC.on('flowPoolSwapRowImages', async (rowId) =>
    flowPoolManager.swapRowImages(String(rowId || '')),
  );
  IPC.on('flowPoolSetRowsMode', async (ids, mode) =>
    flowPoolManager.setRowsMode(
      Array.isArray(ids) ? ids : [],
      mode === 'VIDEO_FRAMES' || mode === 'VIDEO_REFERENCES' ? mode : undefined,
    ),
  );
  IPC.on('flowPoolListSiblingImages', async (payload) => flowPoolManager.listSiblingImages(payload));
  IPC.on('flowPoolSetRowReviewStatus', async (rowIds, status) =>
    flowPoolManager.setRowReviewStatus(
      Array.isArray(rowIds) ? rowIds : [],
      status === 'pass' || status === 'usable' || status === 'reject' ? status : undefined,
    ),
  );
  IPC.on('flowPoolOpenAccountManual', async (payload) => flowPoolManager.openAccountManualOnly(payload || {}));
  IPC.on('flowPoolPushToVideoKit', async (payload) => flowPoolManager.pushToVideoKit(payload || {}));
  IPC.on('flowPoolGetVkBridgeStatus', async () => flowPoolManager.getVkBridgeStatus());
  IPC.on('flowPoolFlipRows', async (ids, flip, rerun, target) =>
    flowPoolManager.flipRows(
      Array.isArray(ids) ? ids : [],
      flip !== false,
      !!rerun,
      target === 'end' || target === 'both' ? target : 'primary',
    ),
  );
  IPC.on('flowPoolStart', async (fromStart, targetRowIds) => flowPoolManager.start(typeof fromStart === 'boolean' ? fromStart : undefined, Array.isArray(targetRowIds) ? targetRowIds : null));
  IPC.on('flowPoolStartSelected', async (ids, mode, fromStart) =>
    flowPoolManager.startSelected(
      Array.isArray(ids) ? ids : [],
      mode === 'regenerate' ? 'regenerate' : 'supplement',
      typeof fromStart === 'boolean' ? fromStart : undefined,
    ),
  );
  IPC.on('flowPoolPause', async () => flowPoolManager.pause());
  IPC.on('flowPoolResume', async () => flowPoolManager.resume());
  IPC.on('flowPoolStop', async (stopAll) => flowPoolManager.stop(!!stopAll));
  const normWorkbenchKind = (k: any): 'video' | 'image' | 'gpt_image' | 'dola_video' | 'rh_video' =>
    k === 'image' || k === 'gpt_image' || k === 'dola_video' || k === 'rh_video' ? k : 'video';
  IPC.on('flowPoolSwitchWorkbenchKind', async (kind) =>
    flowPoolManager.switchWorkbenchKind(normWorkbenchKind(kind)),
  );
  IPC.on('flowPoolSwitchTaskTab', async (tabId) => flowPoolManager.switchTaskTab(String(tabId || '')));
  IPC.on('flowPoolAddTaskTab', async (name, kind) =>
    flowPoolManager.addTaskTab(
      name ? String(name) : undefined,
      kind ? normWorkbenchKind(kind) : undefined,
    ),
  );
  IPC.on('flowPoolPickAudio', async (payload) => {
    const st = flowPoolManager.getState();
    const cur = payload?.currentAudioPath || st.settings.rhDefaultAudioPath || '';
    const refDir = cur && existsSync(cur) ? dirname(cur) : st.settings.materialDir;
    const res = await dialog.showOpenDialog({
      properties: ['openFile'],
      defaultPath: refDir && existsSync(refDir) ? refDir : undefined,
      title: '选择音频文件（用于 RunningHub 数字人 / Inf 数字人）',
      filters: [{ name: '音频文件', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'] }],
    });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const picked = res.filePaths[0];
    if (payload?.rowId) {
      flowPoolManager.setRowAudio(String(payload.rowId), picked);
    } else {
      flowPoolManager.updateSettings({ rhDefaultAudioPath: picked });
    }
    return { canceled: false, audioPath: picked, audioName: basename(picked) };
  });
  IPC.on('flowPoolRenameTaskTab', async (tabId, name) => flowPoolManager.renameTaskTab(String(tabId || ''), String(name || '')));
  IPC.on('flowPoolMoveTaskTab', async (tabId, direction) => flowPoolManager.moveTaskTab(String(tabId || ''), Number(direction)));
  IPC.on('flowPoolDeleteTaskTab', async (tabId) => flowPoolManager.deleteTaskTab(String(tabId || '')));
  IPC.on('flowPoolSkipAccount', async (id) => flowPoolManager.skipAccount(Number(id)));
  IPC.on('flowPoolSkipAndMark', async (target, opts) => flowPoolManager.skipAndMarkAccount(target || {}, opts));
  IPC.on('flowPoolAckAlert', async () => flowPoolManager.ackAlert());
  IPC.on('flowPoolClearAccountProject', async (id) => flowPoolManager.clearAccountProject(Array.isArray(id) ? id.map(Number) : Number(id)));
  IPC.on('flowPoolClearCooldown', async (id) => flowPoolManager.clearCooldown(Array.isArray(id) ? id.map(Number) : Number(id)));
  IPC.on('flowPoolForceUseAccounts', async (id) => flowPoolManager.forceUseAccounts(Array.isArray(id) ? id.map(Number) : Number(id)));
  IPC.on('flowPoolMarkAbnormal', async (id, mode) => flowPoolManager.markAbnormal(Array.isArray(id) ? id.map(Number) : Number(id), mode === 'clear' ? 'clear' : 'inc'));
  IPC.on('flowPoolOpenPath', async (p) => {
    if (p && existsSync(p)) shell.showItemInFolder(p);
  });
  IPC.on('flowPoolFirefoxStatus', async () => flowPoolManager.firefoxFlowStatus());
  IPC.on('flowPoolFirefoxLaunch', async (focus) => flowPoolManager.firefoxFlowLaunch(focus !== false));
  IPC.on('flowPoolFirefoxClose', async () => flowPoolManager.firefoxFlowClose());
  IPC.on('flowPoolFirefoxOpenAccount', async (accountId) => flowPoolManager.firefoxFlowOpenAccount(Number(accountId)));
  IPC.on('flowPoolReadClipboard', async () => ({ html: clipboard.readHTML() || '', text: clipboard.readText() || '' }));
  IPC.on('flowPoolWriteClipboard', async (payload) => {
    if (payload && typeof payload === 'object') {
      clipboard.write({
        text: String(payload.text || ''),
        ...(payload.html ? { html: String(payload.html) } : {}),
      });
    }
    return { ok: true };
  });
  IPC.on('flowPoolCopyImageToClipboard', async (imagePath) => {
    const cleanPath = String(imagePath || '').trim();
    if (!cleanPath || !existsSync(cleanPath)) {
      throw new Error('未找到对应的图片文件，请先点击「🖼 查找/刷新素材」');
    }
    let img = nativeImage.createFromPath(cleanPath);
    if (img.isEmpty() && (process.platform === 'darwin' || process.platform === 'win32')) {
      const tmpDir = getFlowPoolDir();
      mkdirSync(tmpDir, { recursive: true });
      const tmpPng = join(tmpDir, `_clip_copy_${Date.now()}.png`);
      try {
        if (process.platform === 'darwin') {
          await new Promise<void>((resolve, reject) => {
            execFile('/usr/bin/sips', ['-s', 'format', 'png', cleanPath, '--out', tmpPng], { timeout: 15000 }, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
        } else {
          // Windows 兜底：使用 .NET System.Drawing 转码为 PNG
          const ps = [
            'Add-Type -AssemblyName System.Drawing',
            `$src = $env:HEDRA_IMG_SRC`,
            `$dst = $env:HEDRA_IMG_DST`,
            `$bmp = [System.Drawing.Image]::FromFile($src)`,
            `try { $bmp.Save($dst, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }`,
          ].join('; ');
          await new Promise<void>((resolve, reject) => {
            execFile(
              'powershell.exe',
              ['-NoProfile', '-NonInteractive', '-Command', ps],
              { timeout: 15000, windowsHide: true, env: { ...process.env, HEDRA_IMG_SRC: cleanPath, HEDRA_IMG_DST: tmpPng } },
              (err) => (err ? reject(err) : resolve()),
            );
          });
        }
        img = nativeImage.createFromPath(tmpPng);
      } finally {
        try {
          unlinkSync(tmpPng);
        } catch {}
      }
    }
    if (img.isEmpty()) {
      throw new Error('读取图片数据失败，不支持该图片格式');
    }
    clipboard.writeImage(img);
    return { ok: true, name: basename(cleanPath), path: cleanPath };
  });
}
