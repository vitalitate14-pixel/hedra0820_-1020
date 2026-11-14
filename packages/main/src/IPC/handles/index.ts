import { IPCMain } from '@main/IPC/IPCMain';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { SystemHandler } from './SystemHandler';

export function InitIPCHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  SystemHandler(IPC);
  // Keep core IPCs available even if optional feature modules fail to load.
  import('./BatchReplicationHandler')
    .then((mod) => {
      mod.BatchReplicationHandler?.(IPC);
    })
    .catch((error: any) => {
      console.error('[IPC] Failed to load BatchReplicationHandler:', error?.message || error);
    });
  // Flow 批量（浏览器轮换池）：独立模块，加载失败不影响其他功能
  import('./FlowPoolHandler')
    .then((mod) => {
      mod.FlowPoolHandler?.(IPC);
    })
    .catch((error: any) => {
      console.error('[IPC] Failed to load FlowPoolHandler:', error?.message || error);
    });
  // Muse 群控：独立模块，加载失败不影响其他功能
  import('./MusePoolHandler')
    .then((mod) => {
      mod.MusePoolHandler?.(IPC);
    })
    .catch((error: any) => {
      console.error('[IPC] Failed to load MusePoolHandler:', error?.message || error);
    });
}
