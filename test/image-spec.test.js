'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { imageSpec } = require('../src/image-spec');
const { generateAsset } = require('../src/generation');

test('model IDs select different 4K tiers and catalog overrides each parameter independently', () => {
  const pro = imageSpec('doubao-seedream-5-0-pro-260628');
  assert(pro.sizes.includes('2K') && !pro.sizes.includes('4K'));
  assert.deepEqual(pro.qualities, []);
  assert.equal(pro.customSize.maxPixels, 4624220);
  assert(imageSpec('doubao-seedream-5-0-260128').sizes.includes('4K'));
  assert.equal(imageSpec('doubao-seedream-5-0-260128').customSize.minPixels, 3686400);
  assert.deepEqual(imageSpec('doubao-seedream-4-5-251128').sizes, ['2K','4K']);
  assert.equal(imageSpec('doubao-seedream-4-5-260128').sizes.length, 0);
  assert.equal(imageSpec('doubao-seedream-4-0-260415').sizes.includes('4K'), true);
  assert.deepEqual(imageSpec('dola-seedream-5-5-261028').sizes, ['1K','1.5K','2K']);
  assert.equal(imageSpec('doubao-seedream-5-5-261028').customSize.maxPixels, 8294400);
  assert(imageSpec('gpt-image-2').sizes.includes('3840x2160'));
  assert.equal(imageSpec('gpt-image-2.5-sunburst').flexibleSize, true);
  assert.equal(imageSpec('gpt-image-2.5-sunburst-2026-09-08').qualities.includes('max'), true);
  assert.equal(imageSpec('gpt-image-2.6-flare').flexibleSize, true);
  assert.deepEqual(imageSpec('gpt-image-2.6-flare').complexities, ['low','medium','high']);
  assert.equal(imageSpec('gpt-image-2.5').flexibleSize, false);
  assert.equal(imageSpec('gpt-image-1').unavailable != null, true);
  const catalog = imageSpec('gpt-image-2', {capabilities:{image_generation:{parameters:{properties:{
    size:{enum:['1024x1024']}, quality:{enum:[]}, n:{enum:[1,3,10]}
  }}}}});
  assert.deepEqual(catalog.sizes, ['1024x1024']);
  assert.deepEqual(catalog.qualities, []);
  assert.deepEqual(catalog.counts, [1,3,10]);
  assert.equal(catalog.flexibleSize, false);
  assert.equal(catalog.sizeSource, '服务商目录声明');
  assert.deepEqual(imageSpec('my-gpt-image-2-alias').sizes, []);
  assert.equal(imageSpec('gpt-image-2.6-flare', {capabilities:{image:{complexities:[]}}}).supportsComplexity, false);
  assert.equal(imageSpec('custom', {capabilities:{image:{supports_custom_size:true}}}).customSize, null);
  assert.deepEqual(imageSpec('custom', {capabilities:{image:{supports_custom_size:true,custom_size_constraints:{
    min_pixels:100000,max_pixels:1000000,min_aspect:0.5,max_aspect:2,max_edge:2048,multiple_of:8
  }}}}).customSize, {minPixels:100000,maxPixels:1000000,minAspect:0.5,maxAspect:2,maxEdge:2048,multiple:8});
});

const provider = {kind:'ollama',baseUrl:'http://localhost/v1',model:'special'};
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=';
test('image job reports observed progress, exact received bytes, status and provider usage', async () => {
  const events = [], calls = [];
  let transferred = 0;
  const result = await generateAsset(provider, {kind:'image',prompt:'one'}, {pollDelayMs:1,onStatus:e=>events.push(e),
    request: async (url, init) => {
      calls.push(url);
      let payload;
      if (calls.length === 1) {
        assert.deepEqual(JSON.parse(init.body), {model:'special',prompt:'one'});
        payload = {status_url:'/v1/jobs/one', status:'queued'};
      } else if (calls.length === 2) payload = {status:'running', progress_percent:38};
      else payload = {data:[{b64_json:png}], usage:{total_tokens:17}};
      const raw = JSON.stringify(payload);
      transferred += Buffer.byteLength(raw);
      return new Response(raw,{headers:{'content-type':'application/json', 'content-length':String(Buffer.byteLength(raw))}});
    }});
  assert.deepEqual(calls, ['http://localhost/v1/images/generations','http://localhost/v1/jobs/one','http://localhost/v1/jobs/one']);
  assert.deepEqual(events.filter(e=>e.phase==='render').map(e=>e.percent), [null,38]);
  assert.equal(events.find(e=>e.phase==='submitHeaders').httpStatus,200);
  assert.equal(events.find(e=>e.phase==='submit').route, '/v1/images/generations');
  assert.equal(events.at(-1).bytes,transferred);
  assert.equal(result.totalTokens,17);
  assert.equal(result.data,png);
});

test('foreign status URL never receives the connection credential', async () => {
  let calls = 0;
  await assert.rejects(generateAsset(provider, {kind:'image',prompt:'one'}, {
    request:async()=>{ calls++; return Response.json({status_url:'https://other.invalid/task'}); }
  }), /当前 API 连接/);
  assert.equal(calls,1);
});

test('image request limits match the supported ten-image batch and records the requested count', async () => {
  const result = await generateAsset(provider, {kind:'image',prompt:'batch',count:10}, {
    request:async (_url, init) => {
      assert.equal(JSON.parse(init.body).n, 10);
      return Response.json({data:Array.from({length:10},()=>({b64_json:png}))});
    }
  });
  assert.equal(result.assets.length, 10);
});

test('custom dimensions and complexity reach the provider request and safe observation', async () => {
  let body, submitted;
  await generateAsset(provider, {kind:'image',prompt:'private prompt',size:'3072x2048',quality:'max',complexity:'high'}, {
    onStatus:event=>{ if (event.phase === 'submit') submitted = event; },
    request:async (_url, init) => {
      body = JSON.parse(init.body);
      return Response.json({data:[{b64_json:png}]});
    }
  });
  assert.deepEqual({size:body.size,quality:body.quality,complexity:body.complexity},
    {size:'3072x2048',quality:'max',complexity:'high'});
  assert.deepEqual(submitted.parameters,{size:'3072x2048',quality:'max',complexity:'high'});
  assert.equal(JSON.stringify(submitted).includes('private prompt'),false);
});

test('invalid image parameter types and oversized image batches are rejected before submission', async () => {
  let requests = 0;
  await assert.rejects(generateAsset(provider,{kind:'image',prompt:'x',size:{oops:true}},{request:async()=>{requests++;}}),/尺寸参数格式无效/);
  await assert.rejects(generateAsset(provider,{kind:'image',prompt:'x',count:11},{request:async()=>{requests++;}}),/最多生成 10 张/);
  assert.equal(requests,0);
});
