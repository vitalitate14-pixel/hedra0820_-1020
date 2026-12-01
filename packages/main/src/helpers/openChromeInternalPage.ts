import { request } from 'node:http';
import { execFile } from 'node:child_process';
import { runBrowserWindowNative } from './browserWindowNative';
import WebSocket from 'ws';

export class ChromeExtensionActionError extends Error {}

export const enableExtensionsDeveloperModeExpression = `(async () => {
  const deadline = Date.now() + 10000;
  let clicked = false;
  while (Date.now() < deadline) {
    const manager = document.querySelector('extensions-manager');
    const toolbar = manager?.shadowRoot?.querySelector('extensions-toolbar');
    const toggle = toolbar?.shadowRoot?.querySelector('#devMode');
    if (toggle) {
      if (toggle.checked === true) return true;
      if (!clicked && !toggle.disabled) { toggle.click(); clicked = true; }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('未能开启扩展程序开发者模式');
})()`;

export function enableExtensionsDeveloperMode(webSocketDebuggerUrl: string): Promise<void> {
  return evaluateExtensionAction(webSocketDebuggerUrl, enableExtensionsDeveloperModeExpression);
}

function evaluateExtensionAction(webSocketDebuggerUrl: string, expression: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => finish(new Error('开启扩展开发者模式超时')), 12000);
    let finished = false;
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error); else resolve();
    }
    socket.on('error', error => finish(error));
    socket.on('close', () => { if (!finished) finish(new Error('Chrome 页面连接已断开')); });
    socket.on('open', () => socket.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    })));
    socket.on('message', data => {
      try {
        const response = JSON.parse(data.toString());
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails || response.result?.result?.value !== true) {
          finish(new Error('未能开启扩展程序开发者模式，请检查是否被浏览器策略禁用'));
        } else finish();
      } catch (error) { finish(error as Error); }
    });
  });
}

export const clickLoadUnpackedExpression = `(async () => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const toolbar = document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar');
    const button = toolbar?.shadowRoot?.querySelector('#loadUnpacked');
    if (button && !button.disabled && button.offsetParent !== null) {
      button.click();
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('加载未打包的扩展按钮不可用');
})()`;

let extensionDialogQueue: Promise<void> = Promise.resolve();

function enqueueExtensionDialog<T>(task: () => Promise<T>): Promise<T> {
  const run = extensionDialogQueue.then(task, task);
  extensionDialogQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function confirmCurrentExtensionDirectory(pid: number): Promise<void> {
  const script = `tell application "System Events"
    set targetProc to missing value
    repeat with p in (every process whose unix id is ${pid})
      set targetProc to p
    end repeat
    if targetProc is not missing value then
      try
        set frontmost of targetProc to true
      end try
    end if
    delay 0.25

    set foundPanel to false
    repeat 80 times
      if targetProc is not missing value then
        try
          set frontmost of targetProc to true
        end try
        try
          tell targetProc
            if (count of windows) > 0 then
              if (count of sheets of front window) > 0 then
                set foundPanel to true
                exit repeat
              end if
            end if
          end tell
        end try
      end if
      try
        repeat with proc in (every process whose name contains "openAndSavePanelService")
          if (count of windows of proc) > 0 then
            set foundPanel to true
            exit repeat
          end if
        end repeat
        if foundPanel then exit repeat
      end try
      delay 0.15
    end repeat

    if not foundPanel then error "未检测到扩展目录选择弹窗"
    delay 0.25

    -- 优先点击弹窗内的确认按钮（选择/Select/Open），若受 macOS 沙盒面板限制未暴露按钮则直接按 Return 确认默认目录
    set clickedButton to false
    if targetProc is not missing value then
      try
        tell targetProc
          if (count of windows) > 0 and (count of sheets of front window) > 0 then
            set s to sheet 1 of front window
            try
              repeat with b in (every button of s)
                set bTitle to ""
                try
                  set bTitle to (name of b as text)
                end try
                if bTitle is "" then
                  try
                    set bTitle to (value of attribute "AXTitle" of b as text)
                  end try
                end if
                if bTitle is in {"选择", "選擇", "Select", "Choose", "打开", "Open"} and enabled of b is true then
                  perform action "AXPress" of b
                  set clickedButton to true
                  exit repeat
                end if
              end repeat
            end try
          end if
        end tell
      end try
    end if

    if not clickedButton then
      if targetProc is not missing value then
        try
          set frontmost of targetProc to true
        end try
      end if
      delay 0.1
      key code 36
    end if

    -- 等待弹窗关闭，避免批量打开时抢占下一个窗口的焦点
    repeat 25 times
      set stillOpen to false
      if targetProc is not missing value then
        try
          tell targetProc
            if (count of windows) > 0 and (count of sheets of front window) > 0 then
              set stillOpen to true
            end if
          end tell
        end try
      end if
      if not stillOpen then exit repeat
      delay 0.15
    end repeat
    delay 0.2
    return "selected"
  end tell`;
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 30000 }, (error, stdout) => {
      if (error) reject(new Error(`无法点击目录选择按钮，请检查 Mac 辅助功能权限：${error.message}`));
      else if (stdout.trim() !== 'selected') reject(new Error('目录选择未完成'));
      else resolve();
    });
  });
}

export function openChromeInternalPage(port: number, url: string, chromePid?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method: 'PUT',
      path: `/json/new?${encodeURIComponent(url)}`,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', async () => {
        try {
          const target = JSON.parse(body);
          if (res.statusCode !== 200 || target.url !== url) throw new Error('Chrome 未打开指定内部页面');
          if (/^chrome:\/\/extensions\/?(?:[?#].*)?$/.test(url)) {
            try {
              if (!target.webSocketDebuggerUrl) throw new Error('扩展管理页调试连接不可用');
              await enableExtensionsDeveloperMode(target.webSocketDebuggerUrl);
              if ((process.platform === 'darwin' || process.platform === 'win32') && chromePid) {
                await enqueueExtensionDialog(async () => {
                  await evaluateExtensionAction(target.webSocketDebuggerUrl, clickLoadUnpackedExpression);
                  if (process.platform === 'darwin') {
                    await confirmCurrentExtensionDirectory(chromePid);
                  } else {
                    const res = await runBrowserWindowNative(['confirm-folder-dialog', String(chromePid), '', '1']);
                    if (res?.error) throw new Error(res.error);
                  }
                });
              }
            } catch (error) {
              throw new ChromeExtensionActionError(error instanceof Error ? error.message : String(error));
            }
          }
          resolve();
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.setTimeout(1000, () => req.destroy(new Error('Chrome 调试端口未就绪')));
    req.on('error', reject);
    req.end();
  });
}
