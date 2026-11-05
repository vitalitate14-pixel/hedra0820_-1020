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
}
