'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { withMountedApp, withReceivedCopy, verifyReceivedImage } = require('./release-mac.cjs');
const { run: checkMigration } = require('./upgrade-recovery-smoke.cjs');
const currentVersion = require('../package.json').version;
const appName = 'Xiaoxiao Agent';

function checkVersions(previous, current) {
  const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  assert.equal(current, currentVersion, '新版 DMG 必须与验收源码版本一致');
  assert(releaseVersion.test(previous) && releaseVersion.test(current), '需要两个稳定发行版本');
  const oldParts = previous.split('.').map(BigInt);
  const newParts = current.split('.').map(BigInt);
  const i = oldParts.findIndex((part, index) => part !== newParts[index]);
  assert(i !== -1 && oldParts[i] < newParts[i], '旧版 DMG 必须早于新版');
}

async function run(args) {
  const [mode, ...inputs] = args;
  const formal = mode === '--team';
  const team = formal ? inputs.shift() : undefined;
  if (!(mode === '--local' || (formal && /^[A-Z0-9]{10}$/.test(team || ''))) ||
      ![2, 4].includes(inputs.length)) {
    throw Error('用法：node scripts/received-upgrade-smoke.cjs (--local | --team TEAM) OLD.dmg NEW.dmg [OLD_SHA256 NEW_SHA256]');
  }
  assert(process.platform === 'darwin' && process.arch === 'arm64', '需要 Apple Silicon Mac');
  const [oldImage, newImage, oldDigest, newDigest] = inputs;
  const authorization = formal ? ['--team', team] : ['--local'];
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'xiaoxiao-dmg-upgrade-'));

  function install(source, directory) {
    const result = execFileSync('python3', [path.join(__dirname, 'install-mac.py'), ...authorization,
      '--directory', directory, '--json', source], {encoding:'utf8', stdio:['ignore','pipe','inherit']});
    return JSON.parse(result);
  }

  async function extract(file, digest, name) {
    const directory = path.join(root, name);
    await fs.mkdir(directory);
    let version;
    const copyBundle = copy => withMountedApp(copy, bundle => {
      const receipt = install(bundle, directory);
      assert.equal(receipt.backup, null);
      version = receipt.version;
    });
    const sha256 = formal
      ? await verifyReceivedImage(file, team, digest, undefined, copyBundle)
      : await withReceivedCopy(file, digest, copyBundle);
    return {bundle:path.join(directory, appName + '.app'), version, sha256};
  }

  try {
    const old = await extract(oldImage, oldDigest, 'previous');
    const next = await extract(newImage, newDigest, 'current');
    checkVersions(old.version, next.version);
    const directory = path.join(root, 'Applications');
    await fs.mkdir(directory);
    const installed = path.join(directory, appName + '.app');
    const executable = path.join(installed, 'Contents', 'MacOS', appName);
    const backups = new Map();
    const changes = [];
    let active;
    const migration = await checkMigration(old.bundle, next.bundle, async bundle => {
      if (bundle !== active) {
        const source = backups.get(bundle) || bundle;
        const receipt = install(source, directory);
        assert.equal(receipt.version, bundle === old.bundle ? old.version : next.version);
        if (active) {
          assert(receipt.backup && path.dirname(path.dirname(receipt.backup)) === directory);
          backups.set(active, receipt.backup);
        } else {
          assert.equal(receipt.backup, null);
        }
        changes.push({version:receipt.version, source:source === bundle ? 'image' : 'installer-backup'});
        active = bundle;
      }
      return executable;
    });
    assert.equal(migration.from, old.version);
    assert.equal(migration.to, next.version);
    assert.deepEqual(changes, [
      {version:old.version, source:'image'}, {version:next.version, source:'image'},
      {version:old.version, source:'installer-backup'}, {version:next.version, source:'installer-backup'}
    ]);
    execFileSync('/usr/bin/swift', [path.join(__dirname, 'check-mac-window.swift'), installed], {stdio:'inherit'});
    execFileSync('python3', [path.join(__dirname, 'install-recovery-smoke.py'), old.bundle, next.bundle,
      ...(formal ? authorization : [])], {stdio:'inherit'});
    const report = {mode:formal ? 'developer-id' : 'local-trial', team,
      previous:{version:old.version, sha256:old.sha256}, current:{version:next.version, sha256:next.sha256},
      changes, interruptedBeforeAndAfterSwap:true, visibleWindow:true, migration};
    if (process.env.XIAOXIAO_SMOKE_QA_DIR) {
      await fs.writeFile(path.join(process.env.XIAOXIAO_SMOKE_QA_DIR, 'received-upgrade.json'), JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await fs.rm(root, {recursive:true, force:true});
  }
}

if (require.main === module) run(process.argv.slice(2)).catch(error => {console.error(error.message); process.exitCode = 1;});
