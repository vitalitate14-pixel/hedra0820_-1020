import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { db } from '@main/db/DBServer';
import { getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { renderLog } from '@main/helpers/LogsHelper';
import { enableExtensionsDeveloperMode } from '@main/helpers/openChromeInternalPage';
import { attachOrLaunchMuseBrowserSession } from './LoginWithMuse';

export interface EnableDevModeSummary {
  total: number;
  enabled: number;
  alreadyEnabled: number;
  failed: number;
  errors: Array<{ email: string; error: string }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isProfileDevModeAlreadyOn(email: string): boolean {
  try {
    const root = getStableProfilePath(email);
    if (!root) return false;
    for (const file of ['Secure Preferences', 'Preferences']) {
      const p = join(root, 'Default', file);
      if (!existsSync(p)) continue;
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed?.extensions?.ui?.developer_mode === true) {
        return true;
      }
    }
  } catch {
    // ignore parse error and fall through to browser check
  }
  return false;
}

function cdpOpenTab(port: number, url: string): Promise<{ id: string; webSocketDebuggerUrl: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'PUT',
        path: `/json/new?${encodeURIComponent(url)}`,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            const target = JSON.parse(body);
            if (res.statusCode !== 200 || !target?.webSocketDebuggerUrl) {
              reject(new Error('未能打开 chrome://extensions/ 调试页'));
              return;
            }
            resolve({ id: String(target.id || ''), webSocketDebuggerUrl: String(target.webSocketDebuggerUrl) });
          } catch (e) {
            reject(e);
          }
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(6000, () => req.destroy(new Error('打开扩展管理页超时')));
    req.on('error', reject);
    req.end();
  });
}

function cdpCloseTab(port: number, targetId: string): Promise<void> {
  if (!targetId) return Promise.resolve();
  return new Promise((resolve) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path: `/json/close/${encodeURIComponent(targetId)}`,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.setTimeout(3000, () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => resolve());
    req.end();
  });
}

async function enableSingleAccountDevMode(accountId: number, email: string): Promise<'already' | 'enabled'> {
  if (isProfileDevModeAlreadyOn(email)) {
    return 'already';
  }

  const session = await attachOrLaunchMuseBrowserSession(email, { skipExtensions: true });
  let extTargetId = '';
  try {
    const target = await cdpOpenTab(session.port, 'chrome://extensions/');
    extTargetId = target.id;
    await enableExtensionsDeveloperMode(target.webSocketDebuggerUrl);
    // 等待 Chrome 把 Secure Preferences 落盘
    await sleep(900);
    await cdpCloseTab(session.port, extTargetId);
    await db.Account.updateAccount(accountId, { logs: '已开启 Chrome 扩展开发者模式' }).catch(() => {});
    return 'enabled';
  } finally {
    if (session.reusedExistingBrowser) {
      await session.detachSession().catch(() => {});
    } else {
      await session.closeBrowser().catch(() => {});
    }
  }
}

/**
 * 批量为指定账号的 Chrome 环境开启「扩展程序开发者模式 (chrome://extensions #devMode)」。
 * - 已开启的环境直接读 Secure Preferences 秒跳过，不启动浏览器；
 * - 未开启的环境按并发上限逐批启动/复用 Chrome，打开 chrome://extensions 切开开关并优雅关窗落盘。
 */
export async function enableChromeDevModeForAccounts(
  ids: number[],
  opts?: { concurrency?: number },
): Promise<EnableDevModeSummary> {
  const uniqueIds = Array.from(new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  const accounts = uniqueIds.length ? await db.Account.getAccountsByIds(uniqueIds) : [];
  const summary: EnableDevModeSummary = {
    total: accounts.length,
    enabled: 0,
    alreadyEnabled: 0,
    failed: 0,
    errors: [],
  };
  if (accounts.length === 0) return summary;

  const concurrency = Math.max(1, Math.min(10, Number(opts?.concurrency) || 5));
  renderLog(`[DevMode] 开始批量开启扩展开发者模式：共 ${accounts.length} 个账号（并发 ${concurrency}）`, 'info');

  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= accounts.length) return;
      const acc = accounts[idx];
      try {
        const res = await enableSingleAccountDevMode(acc.id, acc.email);
        if (res === 'already') {
          summary.alreadyEnabled += 1;
        } else {
          summary.enabled += 1;
          renderLog(`[DevMode] ${acc.email} 已开启扩展开发者模式`, 'success');
        }
      } catch (err: any) {
        summary.failed += 1;
        const msg = String(err?.message || err || '未知错误');
        summary.errors.push({ email: acc.email, error: msg });
        renderLog(`[DevMode] ${acc.email} 开启失败：${msg}`, 'error');
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, () => worker()));
  renderLog(
    `[DevMode] 批量开启完成：新开启 ${summary.enabled}，原本已开启跳过 ${summary.alreadyEnabled}，失败 ${summary.failed}`,
    summary.failed === 0 ? 'success' : 'warn',
  );
  return summary;
}
