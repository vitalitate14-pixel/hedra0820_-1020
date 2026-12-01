import { writeError } from '@main/utils/errors';
import logger from '../logsModule/index';
import { ipcMain, BrowserWindow } from 'electron';

type MessageObj<T> = {
  [K in keyof T]: (...args: any) => void;
};

const HEAVY_MAIN_ONLY_EVENTS = new Set<string>([
  'flowPoolStateChange',
  'musePoolStateChange',
  'authSheetStateChange',
  'museInvitePoolChange',
]);

function isAuxiliaryOverlayWindow(win: BrowserWindow): boolean {
  try {
    const url = win.webContents.getURL() || '';
    if (!url) return false;
    if (url.startsWith('data:')) return true;
    return /[?&](?:pet|switcher|viewer|browserSwitcher|noteWidget)=/i.test(url);
  } catch {
    return false;
  }
}

export function getMainWindowActivity(): { hasLive: boolean; hasVisible: boolean; hasFocused: boolean } {
  let hasLive = false;
  let hasVisible = false;
  let hasFocused = false;
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) continue;
      if (isAuxiliaryOverlayWindow(win)) continue;
      hasLive = true;
      if (win.isVisible() && !win.isMinimized()) {
        hasVisible = true;
        if (win.isFocused()) hasFocused = true;
      }
    }
  } catch {}
  return { hasLive, hasVisible, hasFocused };
}

export class IPCMain<
  MessageType extends MessageObj<MessageType>,
  BackgroundMessageType extends MessageObj<BackgroundMessageType>,
> {
  channel: string;
  listeners: Partial<Record<keyof MessageType, any>> = {};

  constructor(channel: string = 'IPC-bridge') {
    this.channel = channel;

    this._bindMessage();
  }

  on<T extends keyof MessageType>(
    name: T,
    fn: (...args: Parameters<MessageType[T]>) => ReturnType<MessageType[T]>,
  ): void {
    if (this.listeners[name]) throw new Error(`消息处理器 ${String(name)} 已存在`);
    this.listeners[name] = fn;
  }

  off<T extends keyof MessageType>(action: T): void {
    if (this.listeners[action]) {
      delete this.listeners[action];
    }
  }

  async send<T extends keyof BackgroundMessageType>(
    name: T,
    ...payload: Parameters<BackgroundMessageType[T]>
  ): Promise<void> {
    // 获取所有打开的窗口
    const windows = BrowserWindow.getAllWindows();
    const isHeavyMainOnly = HEAVY_MAIN_ONLY_EVENTS.has(String(name));

    // 向每个健康窗口发送消息（过滤已销毁、已崩溃或不需要接收重型状态广播的辅助小窗）
    windows.forEach((window) => {
      if (!window || window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.isCrashed()) return;
      if (isHeavyMainOnly && isAuxiliaryOverlayWindow(window)) return;
      try {
        // @ts-ignore
        window.webContents.send(this.channel, {
          name: name,
          payload: payload,
        });
      } catch {}
    });
  }

  _bindMessage() {
    ipcMain.handle(this.channel, this._handleReceivingMessage.bind(this));
  }

  async _handleReceivingMessage(_: any, payload: { name: keyof MessageType; payload: any }) {
    try {
      if (this.listeners[payload.name]) {
        const res = await this.listeners[payload.name](...payload.payload);
        return {
          type: 'success',
          result: res,
        };
      } else {
        throw new Error(`未知的 IPC 消息 ${String(payload.name)}`);
      }
    } catch (e: any) {
      writeError(e);
      logger.error(e.toString());
      return {
        type: 'error',
        error: e.toString(),
      };
    }
  }
}
