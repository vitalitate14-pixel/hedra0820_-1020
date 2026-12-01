import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';
import type { MuseChatMessage } from './types';

const WebSocketServer: any = (WebSocket as any).Server || (WebSocket as any).WebSocketServer;
const WS_OPEN = 1;

export const MUSE_PLUGIN_PORT = 18198;

export interface MusePluginSnapshot {
  loginRequired?: boolean;
  url: string;
  title: string;
  instanceId: string;
  detectedEmployee: string;
  assignedEmployeeName: string;
  working: boolean;
  typingBubble?: boolean;
  approvalHint?: string;
  composerLocked?: boolean;
  hasRetryButton?: boolean;
  retryHint?: string;
  hasComposer: boolean;
  visible?: boolean;
  /** Muse 右侧状态文字（已连接 / 正在预热 / 正在连接… / 各种工作中文字） */
  museStatus?: string;
  /** 状态分类：loading / warming / connecting / ready / unknown / approval / disconnected / error / out_of_credits */
  museStage?: string;
  messages: MuseChatMessage[];
  ffInstanceId?: string;
  ffCookieStoreId?: string;
  ffContainerName?: string;
  ffTabId?: number;
  ffWindowId?: number;
}

export interface MusePluginClient {
  loginRequired?: boolean;
  id: string;
  socket: any;
  remotePort: number;
  clientRole?: 'muse_tab' | 'firefox_controller';
  ffInstanceId?: string;
  ffCookieStoreId?: string;
  ffContainerName?: string;
  ffTabId?: number;
  ffWindowId?: number;
  instanceId: string;
  url: string;
  title: string;
  detectedEmployee: string;
  assignedEmployeeName: string;
  working: boolean;
  typingBubble: boolean;
  approvalHint: string;
  composerLocked?: boolean;
  hasRetryButton?: boolean;
  retryHint?: string;
  hasComposer: boolean;
  visible: boolean;
  museStatus?: string;
  museStage?: string;
  messages: MuseChatMessage[];
  connectedAt: number;
  lastSeen: number;
  lastActiveAt: number;
}

type Pending = {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

function isAllowedMuseOrigin(origin?: string): boolean {
  if (!origin) return true;
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === 'muse.ai' ||
      host.endsWith('.muse.ai') ||
      host === 'meta.ai' ||
      host.endsWith('.meta.ai') ||
      host === 'localhost' ||
      host === '127.0.0.1'
    );
  } catch {
    return false;
  }
}

export class MusePluginServer extends EventEmitter {
  private servers: any[] = [];
  private counter = 1;
  private pending = new Map<string, Pending>();
  private pingTimer: NodeJS.Timeout | null = null;
  clients = new Map<string, MusePluginClient>();

  get listening(): boolean {
    return this.servers.length > 0;
  }

  async start(): Promise<{ ok: boolean; error?: string }> {
    if (this.servers.length) return { ok: true };
    const errors: string[] = [];
    for (const host of ['127.0.0.1', '::1']) {
      try {
        const wss = await new Promise<any>((resolve, reject) => {
          const s = new WebSocketServer({ host, port: MUSE_PLUGIN_PORT });
          s.once('listening', () => resolve(s));
          s.once('error', (err: any) => {
            try { s.close(); } catch {}
            reject(err);
          });
        });
        wss.on('connection', (socket: any, req: IncomingMessage) => this.onConnection(socket, req));
        wss.on('error', (err: any) => console.error('[MusePluginServer] error', err));
        this.servers.push(wss);
      } catch (e: any) {
        errors.push(`${host}: ${e?.code || e?.message || e}`);
      }
    }
    if (!this.servers.length) {
      return {
        ok: false,
        error: `Muse 插件通信端口 ${MUSE_PLUGIN_PORT} 启动失败：${errors.join('；')}`,
      };
    }
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => this.pingAll(), 20_000);
    }
    return { ok: true };
  }

  stop() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const c of this.clients.values()) {
      try { c.socket.close(); } catch {}
    }
    this.clients.clear();
    for (const s of this.servers) {
      try { s.close(); } catch {}
    }
    this.servers = [];
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Muse 通信服务已停止'));
      this.pending.delete(id);
    }
  }

  private pingAll() {
    for (const c of this.clients.values()) {
      this.sendRaw(c, { action: 'ping', request_id: '' });
    }
  }

  private onConnection(socket: any, req: IncomingMessage) {
    const origin = (req.headers.origin as string) || '';
    if (!isAllowedMuseOrigin(origin)) {
      try { socket.terminate(); } catch {}
      return;
    }

    const id = `M${this.counter++}`;
    const client: MusePluginClient = {
      id,
      socket,
      remotePort: req.socket.remotePort || 0,
      instanceId: '',
      url: '',
      title: '',
      detectedEmployee: '',
      assignedEmployeeName: '',
      working: false,
      typingBubble: false,
      approvalHint: '',
      hasComposer: false,
      visible: true,
      messages: [],
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      lastActiveAt: Date.now(),
    };

    this.clients.set(id, client);
    this.sendRaw(client, { type: 'server_hello', server: 'HedraMuse', client_id: id });

    socket.on('message', (data: any) => {
      let msg: any;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      client.lastSeen = Date.now();
      this.onMessage(client, msg);
    });

    socket.on('close', () => {
      this.clients.delete(id);
      this.emit('disconnect', client);
    });

    socket.on('error', () => {});
    this.emit('connect', client);
  }

  private applySnapshot(client: MusePluginClient, snap?: Partial<MusePluginSnapshot>): boolean {
    if (!snap || typeof snap !== 'object') return false;
    let changed = false;
    if (snap.instanceId && String(snap.instanceId) !== client.instanceId) {
      client.instanceId = String(snap.instanceId);
      changed = true;
    }
    if (snap.url && String(snap.url) !== client.url) {
      client.url = String(snap.url);
      changed = true;
    }
    if (snap.title && String(snap.title) !== client.title) {
      client.title = String(snap.title);
      changed = true;
    }
    if (snap.detectedEmployee !== undefined) {
      const next = String(snap.detectedEmployee || '');
      if (next !== client.detectedEmployee) {
        client.detectedEmployee = next;
        changed = true;
      }
    }
    if (snap.assignedEmployeeName !== undefined) {
      const next = String(snap.assignedEmployeeName || '');
      if (next !== client.assignedEmployeeName) {
        client.assignedEmployeeName = next;
        changed = true;
      }
    }
    if (typeof snap.working === 'boolean' && snap.working !== client.working) {
      client.working = snap.working;
      changed = true;
    }
    if (typeof snap.typingBubble === 'boolean' && snap.typingBubble !== client.typingBubble) {
      client.typingBubble = snap.typingBubble;
      changed = true;
    }
    if (snap.approvalHint !== undefined) {
      const next = String(snap.approvalHint || '');
      if (next !== client.approvalHint) {
        client.approvalHint = next;
        changed = true;
      }
    }
    if (typeof snap.composerLocked === 'boolean' && snap.composerLocked !== Boolean(client.composerLocked)) {
      client.composerLocked = snap.composerLocked;
      changed = true;
    }
    if (typeof snap.hasRetryButton === 'boolean' && snap.hasRetryButton !== Boolean(client.hasRetryButton)) {
      client.hasRetryButton = snap.hasRetryButton;
      changed = true;
    }
    if (snap.retryHint !== undefined) {
      const next = String(snap.retryHint || '');
      if (next !== (client.retryHint || '')) {
        client.retryHint = next;
        changed = true;
      }
    }
    if (typeof snap.hasComposer === 'boolean' && snap.hasComposer !== client.hasComposer) {
      client.hasComposer = snap.hasComposer;
      changed = true;
    }
    if (typeof snap.loginRequired === 'boolean' && snap.loginRequired !== client.loginRequired) {
      client.loginRequired = snap.loginRequired;
      changed = true;
    }
    if (typeof snap.visible === 'boolean' && snap.visible !== client.visible) {
      client.visible = snap.visible;
      changed = true;
    }
    if (typeof snap.museStage === 'string' && snap.museStage !== client.museStage) {
      client.museStage = snap.museStage;
      changed = true;
    }
    if (typeof snap.museStatus === 'string' && snap.museStatus !== (client.museStatus || '')) {
      client.museStatus = snap.museStatus;
      changed = true;
    }
    if (snap.ffInstanceId && String(snap.ffInstanceId) !== (client.ffInstanceId || '')) {
      client.ffInstanceId = String(snap.ffInstanceId);
      changed = true;
    }
    if (snap.ffCookieStoreId && String(snap.ffCookieStoreId) !== (client.ffCookieStoreId || '')) {
      client.ffCookieStoreId = String(snap.ffCookieStoreId);
      changed = true;
    }
    if (snap.ffContainerName !== undefined && String(snap.ffContainerName || '') !== (client.ffContainerName || '')) {
      client.ffContainerName = String(snap.ffContainerName || '');
      changed = true;
    }
    if (typeof snap.ffTabId === 'number' && snap.ffTabId !== client.ffTabId) {
      client.ffTabId = snap.ffTabId;
      changed = true;
    }
    if (typeof snap.ffWindowId === 'number' && snap.ffWindowId !== client.ffWindowId) {
      client.ffWindowId = snap.ffWindowId;
      changed = true;
    }
    if (Array.isArray(snap.messages)) {
      const nextMsgs = snap.messages.map((m: any) => ({
        id: String(m?.id || ''),
        role: (m?.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
        text: String(m?.text || ''),
        links: Array.isArray(m?.links)
          ? m.links
              .map((lk: any) => ({ text: String(lk?.text || ''), url: String(lk?.url || '') }))
              .filter((lk: any) => lk.url)
          : [],
      }));
      let msgChanged = nextMsgs.length !== client.messages.length;
      if (!msgChanged) {
        for (let i = 0; i < nextMsgs.length; i++) {
          const a = nextMsgs[i];
          const b = client.messages[i];
          if (
            a.id !== b.id ||
            a.role !== b.role ||
            a.text !== b.text ||
            (a.links?.length || 0) !== (b.links?.length || 0)
          ) {
            msgChanged = true;
            break;
          }
        }
      }
      if (msgChanged) {
        client.messages = nextMsgs;
        changed = true;
      }
    }
    if (changed) {
      client.lastActiveAt = Date.now();
    }
    return changed;
  }

  private onMessage(client: MusePluginClient, msg: any) {
    const reqId = msg?.request_id;
    if (reqId && this.pending.has(reqId)) {
      const p = this.pending.get(reqId)!;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.resolve(msg);
      return;
    }

    const type = msg?.type || msg?.action;
    if (type === 'pong') return;
    if (type === 'ping') {
      this.sendRaw(client, { type: 'pong', server: 'HedraMuse' });
      return;
    }

    if (type === 'ff_controller_online' || type === 'ff_controller_state') {
      client.clientRole = 'firefox_controller';
      if (msg?.ffInstanceId) {
        client.ffInstanceId = String(msg.ffInstanceId);
      }
      client.lastActiveAt = Date.now();
      this.emit(type, client, msg?.data);
      return;
    }

    if (
      type === 'ff_request_totp' ||
      type === 'ff_resolve_container_account' ||
      type === 'flow_rpc_start' ||
      type === 'flow_rpc_done' ||
      type === 'flow_rpc_error' ||
      type === 'flow_download_done'
    ) {
      client.clientRole = 'firefox_controller';
      if (msg?.ffInstanceId) {
        client.ffInstanceId = String(msg.ffInstanceId);
      }
      client.lastActiveAt = Date.now();
      this.emit(type, client, msg);
      return;
    }

    if (type === 'muse_online' || type === 'muse_snapshot') {
      client.clientRole = 'muse_tab';
      let headerChanged = false;
      if (msg?.instance_id && String(msg.instance_id) !== client.instanceId) {
        client.instanceId = String(msg.instance_id);
        headerChanged = true;
      }
      if (msg?.url && String(msg.url) !== client.url) {
        client.url = String(msg.url);
        headerChanged = true;
      }
      if (msg?.title && String(msg.title) !== client.title) {
        client.title = String(msg.title);
        headerChanged = true;
      }
      const snapChanged = this.applySnapshot(client, msg?.data);
      if (type === 'muse_online' || headerChanged || snapChanged) {
        this.emit('update', client, type);
      }
    }
  }

  sendRaw(client: MusePluginClient, obj: any): boolean {
    try {
      if (client.socket.readyState === WS_OPEN) {
        client.socket.send(JSON.stringify(obj));
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  call(clientId: string, action: string, params: any = {}, timeoutMs = 20_000): Promise<any> {
    const client = this.clients.get(clientId);
    if (!client) return Promise.reject(new Error('该窗口的 Muse 插件尚未连接'));
    const requestId = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Muse 插件响应超时 (${action})`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      const ok = this.sendRaw(client, { action, request_id: requestId, params });
      if (!ok) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new Error('发送指令失败（插件连接已断开）'));
      }
    });
  }
}
