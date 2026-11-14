import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanMediaCatalog } from '../packages/main/src/flowPool/mediaCatalog';
import { extractSpokenScriptFromPrompt, moveToOutput, outputPathFor } from '../packages/main/src/flowPool/assets';
import type { FlowRow } from '../packages/main/src/flowPool/types';

const root = mkdtempSync(join(tmpdir(), 'hedra-media-'));
try {
  assert.equal(extractSpokenScriptFromPrompt('人物用英语祷告，文案：please do not skip this video.\n\n真实摄影机拍摄，保持自然口型。'), 'please do not skip this video.');
  assert.equal(extractSpokenScriptFromPrompt('文案：first line\nsecond line\n\n镜头向右移动。'), 'first line\nsecond line');
  assert.equal(extractSpokenScriptFromPrompt('台词内容：「hello world」\n镜头：向右移动'), 'hello world');
  assert.equal(extractSpokenScriptFromPrompt('旁白：hello world\n镜头：向右移动'), 'hello world');
  assert.equal(extractSpokenScriptFromPrompt('人物保持自然口型，镜头环绕移动。'), '');
  const row = { id: 'a', groupName: '套z001-闭眼-片段1', imageName: '', prompt: '', status: 'pending', attempts: 0 } as FlowRow;
  const other = { ...row, id: 'b', groupName: '套z002-闭眼-片段1' };
  const files = [join(root, '昨天', '批1', `${row.groupName}.mp4`), join(root, '今天', '深', '更深', `${row.groupName} (2).mp4`)];
  for (const path of [...files, join(root, '不合格淘汰', `${row.groupName}.mp4`), join(root, '_旧视频回收站', `${row.groupName} (3).mp4`), join(root, '别的任务', `${other.groupName}.mp4`)]) {
    mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'video');
  }
  const reviewDir = join(root, '昨天', '审核批次_旧');
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, 'review.json'), JSON.stringify({ statuses: { [files[0]]: 'pass', [join(root, '原位置', `${row.groupName} (2).mp4`)]: 'usable' } }));
  const result = scanMediaCatalog([root, join(root, '今天')], [row]);
  assert.equal(result.videos.length, 2, '跨日期、深层扫描全部版本，重复根不重复计数，排除淘汰和其他任务');
  assert.equal(result.statuses[files[0]], 'pass');
  assert.equal(result.statuses[files[1]], 'usable', '移动过且名称唯一的版本继承历史审核');
  const dst = outputPathFor(root, row.groupName);
  mkdirSync(join(dst, '..'), { recursive: true }); writeFileSync(dst, 'direct-download');
  assert.equal(moveToOutput(dst, root, row.groupName), dst);
  assert.ok(existsSync(dst), '直接下载到最终位置时，不会把自身淘汰');
  const vkTarget = join(root, 'VK推送批次', '20-50', '套z001', '已选素材', `${row.groupName} (2).mp4`);
  mkdirSync(join(vkTarget, '..'), { recursive: true }); writeFileSync(vkTarget, 'old');
  const fresh = join(root, 'fresh.mp4'); writeFileSync(fresh, 'new');
  assert.equal(moveToOutput(fresh, root, row.groupName, 'replace', vkTarget), vkTarget, '重跑替换 VK 当前准确位置，保留版本文件名与已选素材层级');
  assert.ok(existsSync(join(root, '不合格淘汰', `${row.groupName} (2).mp4`)), '旧版本保留在任务批次淘汰目录');
  console.log('统一成片目录测试通过：跨批次、所有版本、审核迁移、淘汰隔离、直接下载。');
} finally { rmSync(root, { recursive: true, force: true }); }
