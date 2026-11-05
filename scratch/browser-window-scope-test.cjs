const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const source = fs.readFileSync('packages/main/src/helpers/browserWindowScope.ts', 'utf8');
const moduleObj = { exports: {} };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: moduleObj.exports, module: moduleObj, Map, Set });
const { parseBrowserProcesses, browserProfilePath, filterOwnedBrowserWindows } = moduleObj.exports;
const stamp = 'Sat Oct  3 22:00:00 2026';
const rows = [{ id: '100:1', pid: 100, name: 'Chrome' }, { id: '200:2', pid: 200, name: 'Chrome' }, { id: '200:3', pid: 200, name: 'Chrome' }, { id: '300:4', pid: 300, name: 'Safari' }];
const processes = [100, 200, 300].map(pid => ({ pid, started: stamp, command: 'Chrome' }));
const own = [{ id: '200:2', pid: 200, started: stamp, label: 'Hedra 系统配置' }];
const scoped = filterOwnedBrowserWindows(rows, new Map([[100, 'Hedra 账号']]), own, processes);
assert.equal(scoped.map(row => row.id).join(','), '100:1,200:2', 'Foreign browser and foreign window sharing same PID must be excluded');
assert.equal(scoped[0].name, 'Hedra 账号');
assert.equal(scoped[1].name, 'Hedra 系统配置');
assert.equal(filterOwnedBrowserWindows(rows, new Map(), own, processes.map(process => ({ ...process, started: 'different process instance' }))).length, 0, 'Stale/reused PID must not authorize unrelated windows');
assert.equal(filterOwnedBrowserWindows(rows, new Map(), [{ ...own[0], pid: 999 }], [{ pid: 999, started: stamp, command: 'Chrome' }]).length, 0, 'Window ID and process PID must both match');
assert.equal(filterOwnedBrowserWindows(rows, new Map(), [], processes).length, 0, 'No Hedra ownership means no browser windows');
assert.equal(browserProfilePath('Google Chrome --user-data-dir=/Volumes/user data/Profiles/a --profile-directory=Default https://example.com'), '/Volumes/user data/Profiles/a');
assert.equal(browserProfilePath('Google Chrome --user-data-dir="/Volumes/user data/Profiles/a" --profile-directory=Default'), '/Volumes/user data/Profiles/a');
assert.equal(browserProfilePath('Google Chrome Helper --type=renderer --user-data-dir=/Volumes/user data/Profiles/a'), undefined);
const parsed = parseBrowserProcesses(` 100 ${stamp} /Applications/Google Chrome --user-data-dir=/tmp/hedra --profile-directory=Default\n`);
assert.equal(parsed.length, 1);
assert.equal(parsed[0].pid, 100);
assert.equal(parsed[0].started, stamp);
assert.equal(browserProfilePath(parsed[0].command), '/tmp/hedra');
console.log('PASS: only Hedra windows, excludes other windows in same Chrome process, excludes foreign Safari/Chrome, rejects stale/reused PID, no-owner empty state, profile path parsing, process timestamps.');
const collapsed = moduleObj.exports.collapseDedicatedBrowserWindows([
  { id: '100:1', pid: 100, name: 'Hedra', title: 'DevTools - page' },
  { id: '100:2', pid: 100, name: 'Hedra', title: 'Account page' },
  { id: '200:3', pid: 200, name: 'Shared window A' },
  { id: '200:4', pid: 200, name: 'Shared window B' },
], new Map([[100, 'Hedra']]));
assert.equal(collapsed.length, 3);
assert.equal(collapsed.find(row => row.pid === 100).id, '100:0');
assert.equal(collapsed.find(row => row.pid === 100).title, 'Account page');
assert.equal(collapsed.find(row => row.pid === 100).dedicatedProcess, true);
assert.equal(collapsed.filter(row => row.pid === 200).length, 2);
console.log('PASS: one icon per dedicated account process; DevTools suppressed; shared Chrome keeps separate windows; stable process icon ID.');
const focusRows = [{ id: '100:1', pid: 100, name: 'A', title: 'Account' }, { id: '200:2', pid: 200, name: 'B', title: 'Account' }];
const dedicated = new Map([[100, 'A'], [200, 'B']]);
assert.equal(moduleObj.exports.collapseDedicatedBrowserWindows(focusRows, dedicated, 200).find(row => row.active).id, '200:0');
assert.equal(moduleObj.exports.collapseDedicatedBrowserWindows(focusRows, dedicated, 999).some(row => row.active), false);
console.log('PASS: external focus follows exact Hedra process; unrelated foreground app does not activate a Hedra icon.');
