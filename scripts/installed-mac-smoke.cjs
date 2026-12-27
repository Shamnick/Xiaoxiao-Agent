'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function main() {
  if (process.platform !== 'darwin') throw Error('请在安装了 Xiaoxiao Agent 的 Mac 上运行。');
  const bundle = '/Applications/Xiaoxiao Agent.app';
  const executable = path.join(bundle, 'Contents/MacOS/Xiaoxiao Agent');
  fs.accessSync(executable, fs.constants.X_OK);
  const version = execFileSync('/usr/libexec/PlistBuddy',
    ['-c', 'Print :CFBundleShortVersionString', path.join(bundle, 'Contents/Info.plist')], {encoding:'utf8'}).trim();
  const expectedVersion = require('../package.json').version;
  if (version !== expectedVersion) throw Error(`安装版版本 ${version} 与源码版本 ${expectedVersion} 不一致。`);
  console.log('正在验收安装版 ' + version + ' · ' + bundle);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxiao-installed-check-'));
  try {
    // Own the temporary profile even if the desktop test runner exits during launch.
    const env = {...process.env, TMPDIR:tmp, XIAOXIAO_SMOKE_EXECUTABLE:executable};
    delete env.XIAOXIAO_SMOKE_QA_DIR;
    execFileSync('/usr/bin/swift', [path.join(__dirname, 'check-mac-window.swift'), bundle], {env, stdio:'inherit'});
    for (const suite of ['context-smoke.cjs', 'task-analysis-smoke.cjs', 'proof-studio-smoke.cjs', 'chat-delivery-smoke.cjs', 'chat-key-access-smoke.cjs', 'creative-workflow-smoke.cjs', 'settings-smoke.cjs', 'budget-smoke.cjs', 'project-policy-smoke.cjs', 'diagnostics-smoke.cjs']) {
      execFileSync(process.execPath, [path.join(__dirname, suite)], {env, stdio:'inherit'});
    }
  } finally {
    fs.rmSync(tmp, {recursive:true, force:true});
  }
  console.log('安装版通过系统启动、改稿、音频导出与对话文件交付验收。');
}

try { main(); } catch (error) {
  console.error('安装版验收失败。' + error.message);
  process.exitCode = 1;
}
