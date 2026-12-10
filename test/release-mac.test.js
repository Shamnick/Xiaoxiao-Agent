'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectSigner, certifyImage, releaseConfig } = require('../scripts/release-mac.cjs');

const hash = 'A'.repeat(40);
const otherHash = 'B'.repeat(40);
const team = '123456ABCD';
const developer = '  1) ' + hash + ' "Developer ID Application: Studio (' + team + ')"';
const other = developer.replace(hash, otherHash);
const inputs = {app:'Xiaoxiao Agent.app', dmg:'image.dmg', team, profile:'fixture-profile'};

test('the distribution path pins a valid Developer ID identity and rejects ambiguous signers', () => {
  const development = developer.replace('Developer ID Application', 'Apple Development');
  assert.throws(() => selectSigner(development), /找不到/);
  assert.throws(() => selectSigner(developer + '\n' + other), /多个/);
  assert.throws(() => selectSigner(developer, otherHash), /找不到/);
  const signer = selectSigner([development, developer, other].join('\n'), otherHash.toLowerCase());
  assert.deepEqual(signer, {hash:otherHash, team});
  const config = releaseConfig(signer, 'stage');
  assert.equal(config.mac.identity, otherHash);
  assert.equal(config.forceCodeSigning, true);
  assert.equal(config.mac.hardenedRuntime, true);
  assert.equal(config.dmg.sign, true);
  assert.equal(config.dmg.writeUpdateInfo, false);
});

test('certification checks both signatures and the actual submitted disk image', () => {
  const calls = [];
  certifyImage(inputs, (file,args) => {
    calls.push([file,...args]);
    if (args[0] === 'notarytool') return '{"status":"Accepted","id":"fixture"}';
  });
  const submit = calls.findIndex(call => call.includes('submit'));
  const signatures = calls.slice(0,submit);
  assert(signatures.some(call => call.includes('--deep') && call.at(-1) === inputs.app));
  for (const file of [inputs.app,inputs.dmg]) {
    assert(signatures.some(call => call.at(-1) === file && call.some(arg => arg.startsWith('-R=') && arg.includes(team))));
  }
  assert(calls[submit].includes(inputs.dmg));
  assert(calls[submit].includes(inputs.profile));
  assert.deepEqual(calls.slice(submit + 1).map(call => [call[1],call.at(-1)]), [
    ['stapler',inputs.dmg],['--verify',inputs.dmg],['stapler',inputs.dmg],['--assess',inputs.dmg]
  ]);
  assert.equal(calls[submit + 1][2],'staple');
  assert.equal(calls[submit + 3][2],'validate');
});

test('invalid signatures, failed submissions, or missing tickets stop the release', () => {
  for (const step of ['--verify','submit','staple','validate','--assess']) {
    let last;
    assert.throws(() => certifyImage(inputs, (_,args) => {
      last = args;
      if (args.includes(step)) {
        if (step === 'submit') return '{"status":"Invalid","id":"example"}';
        throw Error(step);
      }
      if (args.includes('submit')) return '{"status":"Accepted"}';
    }));
    assert(last.includes(step));
  }
});

test('recipient checks the pinned final image before mounting and never needs signing credentials', async t => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const {createHash} = require('node:crypto');
  const {verifyReceivedImage} = require('../scripts/release-mac.cjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-receiver-test-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,'received.dmg');
  await fs.writeFile(file,'stapled image fixture');
  const digest = createHash('sha256').update(await fs.readFile(file)).digest('hex');
  const commands = [];
  const invoke = (command,args) => commands.push([command,...args]);
  const inspect = async (copy,actualTeam) => {
    assert.notEqual(copy,file);
    assert.equal(actualTeam,team);
    assert.deepEqual(await fs.readFile(copy),await fs.readFile(file));
    commands.push(['inspect',copy]);
  };
  await assert.rejects(verifyReceivedImage(file,team,'0'.repeat(64),invoke,inspect),/摘要不符/);
  assert.equal(commands.length,0);
  await assert.rejects(verifyReceivedImage(file,team,digest,(_cmd,args)=>{
    if (args.includes('validate')) throw Error('missing ticket');
  },inspect),/missing ticket/);
  assert.equal(commands.length,0);
  assert.equal(await verifyReceivedImage(file,team,digest,invoke,inspect),digest);
  assert.deepEqual(commands.map(c=>c[0]),['/usr/bin/codesign','/usr/bin/xcrun','/usr/sbin/spctl','inspect']);
  assert(commands[0].some(arg=>arg.includes(team)));
  const staged = commands.at(-1)[1];
  assert(commands.every(c=>c.at(-1)===staged));
  await assert.rejects(fs.stat(staged),{code:'ENOENT'});
  commands.length = 0;
  assert.equal(await verifyReceivedImage(file,team,undefined,invoke,inspect),digest);
  assert.deepEqual(commands.map(c=>c[0]),['/usr/bin/codesign','/usr/bin/xcrun','/usr/sbin/spctl','inspect']);
});
