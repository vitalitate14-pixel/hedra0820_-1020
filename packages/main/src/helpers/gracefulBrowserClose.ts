export interface BrowserCloseActions {
  requestClose: () => Promise<unknown>;
  isAlive: () => boolean;
  terminate: (signal: 'SIGTERM' | 'SIGKILL') => void;
}

async function waitForExit(isAlive: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
  }
  return !isAlive();
}

export async function closeBrowserGracefully(
  actions: BrowserCloseActions,
  timeoutMs = 3_000,
  terminateTimeoutMs = 1_000,
): Promise<void> {
  if (!actions.isAlive()) return;
  // 关闭请求可能因 Chrome 退出而断开连接，也可能挂起；等待进程退出作为最终依据。
  void Promise.resolve().then(actions.requestClose).catch(() => {});
  if (await waitForExit(actions.isAlive, timeoutMs)) return;

  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!actions.isAlive()) return;
    try { actions.terminate(signal); } catch (error: any) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (await waitForExit(actions.isAlive, terminateTimeoutMs)) return;
  }
  throw new Error('浏览器关闭超时，请检查仍未关闭的窗口');
}
