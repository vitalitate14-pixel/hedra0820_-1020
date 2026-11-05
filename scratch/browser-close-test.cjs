const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const path = require('node:path');
const scope = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync('packages/main/src/helpers/browserWindowScope.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { module: scope, exports: scope.exports });
let calls = 0; const killed = []; const managed = [];
const stamp = 'Sat Oct  3 22:00:00 2026';
const rows = [
  { pid: 100, command: 'Chrome --user-data-dir=/hedra/Profiles/account --profile-directory=Default' },
  { pid: 200, command: 'Chrome --user-data-dir=/system/Chrome --profile-directory=Default' },
  { pid: 300, command: 'Chrome --user-data-dir=/hedra/Profiles-old/account' },
  { pid: 400, command: 'Chrome --user-data-dir=/hedra/Profiles/other' },
];
const mockRun = async () => ({ stdout: rows.map(row => `${row.pid} ${calls > 0 && row.pid === 400 ? 'Sun Oct  4 22:00:00 2026' : stamp} ${row.command}`).join('\n') });
const moduleObj = { exports: {} };
const mockedRequire = name => {
  if (name === 'electron') return { app: {} };
  if (name === 'node:fs') return { realpathSync: value => value };
  if (name === 'node:path') return path;
  if (name === 'node:child_process') return { execFile: () => {} };
  if (name === 'node:util') return { promisify: () => mockRun };
  if (name === './browserWindowNative') return {};
  if (name === './browserWindowScope') return scope.exports;
  if (name === './bookmarksTemplate') return { getProfilesRoot: () => '/hedra/Profiles' };
  if (name === './chromeOperator') return { closeChromeProcess: async pid => killed.push(pid) };
  if (name === '../modules/taskManager') return { taskManager: { closeBrowsersByPids: async pids => { managed.push(...pids); calls++; } } };
  throw Error(name);
};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('packages/main/src/helpers/browserWindowOwnership.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, { module: moduleObj, exports: moduleObj.exports, require: mockedRequire, process: { kill: pid => killed.push(pid) }, console });
(async () => {
  await moduleObj.exports.closeDedicatedHedraBrowsers([100, 200, 300, 400]);
  assert.deepEqual(managed, [100, 400]);
  assert.deepEqual(killed, [100]);
  console.log('PASS: main close logic reused; unrelated/shared Chrome excluded; profile prefix collision excluded; reused PID never killed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
