'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const Evidence = require('../src/model-capabilities');
const { imageDimensions } = require('../src/media-dimensions');

test('model evidence is isolated by connection, endpoint and operation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxiao-capabilities-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new Store(root);
  const first = { id:'connection-a', kind:'openai-compatible', baseUrl:'https://gateway-a.invalid/v1', model:'same-name' };
  const second = { ...first, id:'connection-b', baseUrl:'https://gateway-b.invalid/v1' };
  const event = { operation:'image.generate', route:'/v1/images/generations', requested:{size:'3840x2160', prompt:'never persist this'}, outcome:'observed',
    requestId:'6aee8494-4f33-4dc9-9210-283d2e7f73c4', output:{count:1,mimeType:'image/png',bytes:1200,width:640,height:480} };
  const saved = Evidence.record(store, first, event);
  assert.deepEqual(saved.requested, {size:'3840x2160'});
  assert.equal(JSON.stringify(store.read('evidence', [])).includes('never persist'), false);
  assert.equal(JSON.stringify(store.read('evidence', [])).includes('https://gateway-a.invalid'), false);
  assert.equal(Evidence.list(store, first, 'image.generate').length, 1);
  assert.equal(Evidence.list(store, second, 'image.generate').length, 0);
  assert.equal(Evidence.list(store, first, 'video.generate').length, 0);
  assert.equal(Evidence.list(store, {...first, baseUrl:'https://gateway-new.invalid/v1'}, 'image.generate').length, 0);
  assert.throws(() => Evidence.record(store, first, {...event, requestId:'not-a-request-id'}));
});

test('model evidence retains refusals and unknown submissions without claiming capability', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxiao-capabilities-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new Store(root);
  const connection = {id:'connection-a',kind:'ollama',baseUrl:'http://127.0.0.1:11434/v1',model:'fixture'};
  for (const [outcome, httpStatus] of [['submitted',undefined],['http_rejected',422],['transport_unknown',undefined]]) {
    Evidence.record(store, connection, {operation:'image.generate',route:'/v1/images/generations',requested:{quality:'high'},outcome,httpStatus});
  }
  assert.deepEqual(Evidence.list(store, connection, 'image.generate').map(row=>row.outcome), ['submitted','http_rejected','transport_unknown']);
  assert.equal(Evidence.list(store, connection, 'image.generate')[1].httpStatus, 422);
});

test('model evidence has bounded retention and rejects untrusted routes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxiao-capabilities-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new Store(root);
  const connection = {id:'connection-a',kind:'ollama',baseUrl:'http://127.0.0.1:11434/v1',model:'fixture'};
  for (let index=0; index<Evidence.PER_CONNECTION + 3; index++) {
    Evidence.record(store, connection, {operation:'audio.generate',route:'/v1/audio/speech',requested:{speed:index},outcome:'accepted',httpStatus:200});
  }
  assert.equal(Evidence.list(store, connection, 'audio.generate').length, Evidence.PER_CONNECTION);
  assert.throws(() => Evidence.record(store, connection, {operation:'image.generate',route:'/v1/image?token=secret',outcome:'accepted'}));
  assert.throws(() => Evidence.list(store, connection, 'shell.execute'));
});

test('PNG, JPEG and WebP headers report measured image dimensions', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=', 'base64');
  assert.deepEqual(imageDimensions(png, 'image/png'), {width:1,height:1});
  const largePng = Buffer.from(png);
  largePng.writeUInt32BE(100000, 16); largePng.writeUInt32BE(4096, 20);
  assert.deepEqual(imageDimensions(largePng, 'image/png'), {width:100000,height:4096});
  const jpeg = Buffer.from('ffd8ffc00011080028005003011100021100031100ffd9','hex');
  assert.deepEqual(imageDimensions(jpeg, 'image/jpeg'), {height:40,width:80});
  const webp = Buffer.alloc(30);
  webp.write('RIFF',0); webp.write('WEBP',8); webp.write('VP8X',12); webp.writeUIntLE(639,24,3); webp.writeUIntLE(359,27,3);
  assert.deepEqual(imageDimensions(webp, 'image/webp'), {width:640,height:360});
});

test('capability evidence retains valid 32-bit image dimensions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoxiao-capabilities-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const store = new Store(root);
  const connection = {id:'connection-a',kind:'ollama',baseUrl:'http://127.0.0.1:11434/v1',model:'fixture'};
  const row = Evidence.record(store, connection, {operation:'image.generate',route:'/v1/images/generations',outcome:'observed',
    output:{count:1,mimeType:'image/png',bytes:100,width:100000,height:4096}});
  assert.equal(row.output.width,100000);
  assert.equal(row.output.height,4096);
});
