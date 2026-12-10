'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const appName = 'Xiaoxiao Agent';
const version = require('../package.json').version;
const dmgName = appName + '-' + version + '-arm64.dmg';

function selectSigner(list, fingerprint) {
  const matches = [...list.matchAll(/^\s*\d+\) ([\dA-F]{40}) "Developer ID Application: [^"\n]+ \(([A-Z0-9]{10})\)"\s*$/gmi)]
    .filter(match => !fingerprint || match[1].toUpperCase() === fingerprint.toUpperCase());
  if (!matches.length) throw Error('钥匙串中找不到可用的 Developer ID Application 签名身份。');
  if (matches.length > 1) throw Error('找到多个签名身份，请用 XIAOXIAO_SIGN_SHA1 指定证书指纹。');
  return { hash:matches[0][1], team:matches[0][2] };
}

function tool(file, args, capture = false) {
  return execFileSync(file, args, {cwd:root, encoding:'utf8', stdio:capture ? ['ignore','pipe','inherit'] : 'inherit'});
}

function preflight() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('请在 Apple Silicon Mac 上运行。');
  const signer = selectSigner(tool('/usr/bin/security', ['find-identity','-v','-p','codesigning'], true), process.env.XIAOXIAO_SIGN_SHA1);
  const profile = process.env.APPLE_KEYCHAIN_PROFILE?.trim();
  if (!profile) throw Error('请设置 APPLE_KEYCHAIN_PROFILE，指定已保存的 notarytool 钥匙串配置名称。');
  for (const name of ['notarytool','stapler']) tool('/usr/bin/xcrun', ['--find',name], true);
  return {signer, profile};
}

function verifySignature(file, team, app, run = tool) {
  if (typeof team !== 'string' || !/^[A-Z0-9]{10}$/.test(team)) throw Error('开发团队 ID 无效');
  const clauses = ['anchor apple generic', 'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
    'certificate leaf[subject.OU] = "' + team + '"'];
  if (app) clauses.push('identifier "com.xiaoxiao.agent"');
  if (app) run('/usr/bin/codesign', ['--verify', '--deep', '--strict', file]);
  run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + clauses.join(' and '), file]);
}

function certifyImage({dmg, app, team, profile}, run = tool) {
  verifySignature(app, team, true, run);
  verifySignature(dmg, team, false, run);
  const receipt = JSON.parse(run('/usr/bin/xcrun', ['notarytool','submit',dmg,'--keychain-profile',profile,
    ...(process.env.APPLE_KEYCHAIN ? ['--keychain',process.env.APPLE_KEYCHAIN] : []),
    '--wait','--output-format','json'], true));
  if (receipt.status !== 'Accepted') throw Error('Apple 公证状态为 ' + (receipt.status || '未知') + '。提交编号 ' + (receipt.id || '未知'));
  run('/usr/bin/xcrun', ['stapler','staple',dmg]);
  verifyContainer(dmg, team, run);
}

function verifyContainer(dmg, team, run = tool) {
  verifySignature(dmg, team, false, run);
  run('/usr/bin/xcrun', ['stapler','validate',dmg]);
  run('/usr/sbin/spctl', ['--assess','--type','open','--context','context:primary-signature',dmg]);
}

async function withMountedApp(dmg, inspect) {
  const mount = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-release-'));
  try {
    tool('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
    try {
      return await inspect(path.join(mount, appName + '.app'));
    } finally {
      tool('/usr/bin/hdiutil', ['detach', mount]);
    }
  } finally {
    // Never recursively remove a mounted filesystem after a detach failure.
    await fs.rmdir(mount);
  }
}

async function inspectDiskImage(dmg, team) {
  await withMountedApp(dmg, async app => {
    verifySignature(app, team, true);
    tool('/usr/sbin/spctl', ['--assess', '--type', 'execute', app]);
    const actualVersion = tool('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw',
      path.join(app, 'Contents/Info.plist')], true).trim();
    if (actualVersion !== version) throw Error('安装包版本与验收源码不一致');
    tool('/usr/bin/swift', [path.join(root,'scripts/check-mac-window.swift'), app]);
    const env = { ...process.env, XIAOXIAO_SMOKE_EXECUTABLE: path.join(app, 'Contents', 'MacOS', appName) };
    delete env.XIAOXIAO_SMOKE_QA_DIR;
    for (const suite of ['generation-smoke.cjs', 'proof-studio-smoke.cjs']) {
      execFileSync(process.execPath, [path.join(root, 'scripts', suite)], { cwd:root, env, stdio:'inherit' });
    }
  });
}

function releaseConfig(signer, out) {
  return {
    directories:{output:out}, forceCodeSigning:true,
    mac:{identity:signer.hash, type:'distribution', hardenedRuntime:true, notarize:false},
    dmg:{sign:true, artifactName:dmgName, writeUpdateInfo:false}
  };
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function withReceivedCopy(file, expectedHash, inspect) {
  if (expectedHash !== undefined && !/^[a-f0-9]{64}$/i.test(expectedHash)) throw Error('SHA-256 格式无效');
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-received-'));
  const copy = path.join(staging, 'candidate.dmg');
  try {
    await fs.copyFile(file, copy);
    const actualHash = await sha256(copy);
    if (expectedHash !== undefined && actualHash !== expectedHash.toLowerCase()) throw Error('收到的 DMG 与发布摘要不符');
    await inspect(copy);
    return actualHash;
  } finally {
    await fs.rm(staging, {recursive:true, force:true});
  }
}

async function verifyReceivedImage(file, team, expectedHash, run = tool, inspect = inspectDiskImage) {
  return withReceivedCopy(file, expectedHash, async copy => {
    verifyContainer(copy, team, run);
    await inspect(copy, team);
  });
}

async function main(args) {
  if (args[0] === '--verify-dmg' && [3,4].includes(args.length)) {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('请在 Apple Silicon Mac 上验收。');
    const hash = await verifyReceivedImage(args[1], args[2], args[3]);
    console.log('收到的分发包通过验收', version, 'SHA-256', hash);
    return;
  }
  if (args.length && !(args.length === 1 && args[0] === '--check')) throw Error('支持 --check 或 --verify-dmg <DMG> <团队 ID> [SHA-256]。');
  const {signer, profile} = preflight();
  if (args.length) return console.log('本机签名身份、公证工具和配置名称已就绪。实际凭据由 Apple 在提交时验证。');
  tool(process.execPath, [path.join(root,'scripts/build-renderer.cjs')]);
  const {build, Platform, Arch} = require('electron-builder');
  const dist = path.join(root,'dist');
  await fs.mkdir(dist, {recursive:true});
  const out = await fs.mkdtemp(path.join(dist,'.release-'));
  try {
    await build({projectDir:root, targets:Platform.MAC.createTarget('dmg',Arch.arm64), publish:'never', config:releaseConfig(signer,out)});
    certifyImage({app:path.join(out,'mac-arm64',appName + '.app'), dmg:path.join(out,dmgName), team:signer.team, profile});
    await inspectDiskImage(path.join(out, dmgName), signer.team);
    const dest = await fs.mkdtemp(path.join(dist,'release-' + version + '-'));
    const result = path.join(dest,dmgName);
    await fs.rename(path.join(out,dmgName),result);
    console.log('经验证的分发安装包 ' + result);
    console.log('版本', version, '团队', signer.team, 'SHA-256', await sha256(result));
  } finally {
    await fs.rm(out, {recursive:true, force:true});
  }
}

module.exports = {selectSigner, verifySignature, certifyImage, releaseConfig, verifyReceivedImage, withMountedApp, withReceivedCopy};
if (require.main === module) main(process.argv.slice(2)).catch(error => {console.error(error.message); process.exitCode = 1;});
