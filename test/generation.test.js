'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { config } = require('../src/providers');
const { generateAsset, resumeImage } = require('../src/generation');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=';
const webp = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
const provider = config({ kind: 'openai-compatible', name: 'local', model: 'media-model', baseUrl: 'http://127.0.0.1:3456/v1' });

test('generates an image from a standard JSON response', async () => {
  let requestUrl;
  const result = await generateAsset(provider, { kind: 'image', prompt: 'a red kite', endpoint: '/images/generations' }, {
    request: async (url, options) => {
      requestUrl = url;
      assert.equal(options.method, 'POST');
      assert.equal(JSON.parse(options.body).model, 'media-model');
      return Response.json({ data: [{ b64_json: png }] });
    }
  });
  assert.equal(requestUrl, 'http://127.0.0.1:3456/v1/images/generations');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.data, png);
});

test('resumes a persisted image status route without another submission', async () => {
  const calls = [];
  const result = await resumeImage(provider, '/v1/jobs/saved', {
    request:async (url, init) => { assert.equal(init.method || 'GET', 'GET'); calls.push(url); return Response.json({status:'completed',data:[{b64_json:png}]}); }
  });
  assert.deepEqual(calls, ['http://127.0.0.1:3456/v1/jobs/saved']);
  assert.equal(result.data, png);
  await assert.rejects(resumeImage(provider, 'https://other.invalid/job', {request:async () => assert.fail('foreign request')}), /当前 API 连接/);
  await assert.rejects(resumeImage(provider, '/outside/jobs/saved', {request:async () => assert.fail('credentialed route')}), /当前 API 连接/);
});

test('advanced options cannot reroute a media request to another model', async () => {
  for (const kind of ['image', 'video', 'audio']) {
    await assert.rejects(generateAsset(provider, {kind, prompt:'test', options:{model:'different'}},
      {request:assert.fail}), /移除 model/);
  }
});

test('image complexity cannot conflict with the selected model control', async () => {
  let requests = 0;
  await assert.rejects(generateAsset(provider, {kind:'image',prompt:'test',complexity:'high',options:{complexity:'low'}}, {
    request:async()=>{ requests++; return Response.json({data:[{b64_json:png}]}); }
  }), /重复的 size、quality、complexity 或 n/);
  assert.equal(requests,0);
});

test('passes image count and creative options through and retains all returned images', async () => {
  const requested = [];
  const result = await generateAsset(provider, {
    kind: 'image', prompt: 'a quiet glass garden', count: 2, style: 'cinematic', negativePrompt: 'text, watermark'
  }, {
    request: async (_url, options) => {
      requested.push(JSON.parse(options.body));
      return Response.json({ data: [
        { b64_json: png },
        { b64_json: webp }
      ] });
    }
  });
  assert.equal(requested[0].n, 2);
  assert.doesNotMatch(requested[0].prompt, /电影感构图/);
  assert.match(requested[0].prompt, /text, watermark/);
  assert.equal(requested[0].style, undefined);
  assert.deepEqual(result.assets.map(asset => asset.data), [png, webp]);
  assert.equal(result.assets[1].filename, 'xiaoxiao-image.webp');
});

test('passes speech speed to the speech generation request', async () => {
  let body;
  await generateAsset(provider, { kind: 'audio', prompt: 'Hello', speed: 1.25 }, {
    request: async (_url, options) => {
      body = JSON.parse(options.body);
      return new Response(Buffer.from('audio'), { headers: { 'content-type': 'audio/mpeg' } });
    }
  });
  assert.equal(body.speed, 1.25);
});

test('reads binary speech responses and polls video jobs', async () => {
  let calls = 0;
  const audioEvents = [];
  const audio = await generateAsset(provider, { kind: 'audio', prompt: 'hello', format: 'mp3' }, {
    onStatus:event=>audioEvents.push(event),
    request: async () => new Response(Buffer.from('audio'), { headers: { 'content-type': 'audio/mpeg' } })
  });
  assert.equal(audio.mimeType, 'audio/mpeg');
  assert(audioEvents.some(event=>event.phase==='submitHeaders' && event.httpStatus===200));
  assert(audioEvents.some(event=>event.phase==='asset' && event.bytes===5 && event.partBytes===5 && event.partTotal===null));
  const videoEvents = [];
  const video = await generateAsset(provider, { kind: 'video', prompt: 'a slow wave', pollEndpoint: '/videos/{id}' }, {
    pollDelayMs: 0,
    onStatus:event=>videoEvents.push(event),
    request: async (url, options) => {
      calls++;
      if (calls === 1) {
        assert.equal(options.method, 'POST');
        return Response.json({ id: 'job-1', status: 'queued' });
      }
      if (calls === 2 || calls === 3) {
        assert.equal(url, 'http://127.0.0.1:3456/v1/videos/job-1');
        assert.equal(options.headers.authorization, undefined);
        if (calls === 2) return Response.json({ status: 'running', progress_percent:42 });
        return Response.json({ status: 'completed' });
      }
      assert.equal(url, 'http://127.0.0.1:3456/v1/videos/job-1/content');
      return new Response(Buffer.from('mp4'), {headers:{'content-type':'video/mp4'}});
    }
  });
  assert.equal(video.mimeType, 'video/mp4');
  assert.equal(Buffer.from(video.data, 'base64').toString(), 'mp4');
  assert(videoEvents.some(event=>event.phase==='submitHeaders' && event.httpStatus===200));
  assert(videoEvents.some(event=>event.phase==='render' && event.percent===42));
  const jsonBytes = [{id:'job-1',status:'queued'},{status:'running',progress_percent:42},{status:'completed'}]
    .reduce((sum, body) => sum + Buffer.byteLength(JSON.stringify(body)), 0);
  assert.equal(videoEvents.at(-1).phase, 'asset');
  assert.equal(videoEvents.at(-1).partBytes, 3);
  assert.equal(videoEvents.at(-1).bytes, jsonBytes + 3);
  assert.equal(videoEvents.at(-1).partTotal, null);
});

test('a failed video poll reports the real HTTP status without inventing a render percentage', async () => {
  const events = [];
  const replies = [Response.json({id:'job-2'}),Response.json({status:'running',progress:0.42}),new Response(null,{status:503})];
  await assert.rejects(generateAsset(provider,{kind:'video',prompt:'clip'},{
    onStatus:event=>events.push(event), pollDelayMs:0, request:async()=>replies.shift()
  }), /HTTP 503/);
  assert.equal(events.find(e=>e.phase==='render').percent,null);
  assert.equal(events.at(-1).httpStatus,503);
  assert.deepEqual(events.filter(e=>e.attempt).map(e=>e.attempt),[1,2]);
});

test('request metrics use the submitted advanced parameters, never the prompt or arbitrary options', async () => {
  const events = [];
  await generateAsset(provider,{kind:'video',prompt:'clip',duration:5,options:{seconds:9,size:'720x1280',extra:'private'}},{
    onStatus:event=>events.push(event),request:async()=>new Response('video',{headers:{'content-type':'video/mp4'}})
  });
  assert.deepEqual(events.find(e=>e.phase==='submit').parameters,{size:'720x1280',seconds:9});
});

test('interrupted response still reports the bytes read before the stream failed', async () => {
  const events = [];
  let sent = false;
  const stream = new ReadableStream({pull(c) {
    if (sent) return c.error(Error('connection lost'));
    sent = true;
    c.enqueue(new Uint8Array(7));
  }});
  await assert.rejects(generateAsset(provider, {kind:'audio',prompt:'hello'}, {
    onStatus:e=>events.push(e), request:async()=>new Response(stream,{headers:{'content-type':'audio/mpeg'}})
  }), /connection lost/);
  assert.equal(events.at(-1).bytes,7);
  assert.equal(events.at(-1).partTotal,null);
});

test('rejects invalid relative generation paths', async () => {
  await assert.rejects(generateAsset(provider, { kind: 'image', prompt: 'x', endpoint: 'https://evil.invalid' }), /接口路径无效/);
});

test('persists a video receipt before fetching an inline download URL', async () => {
  const calls = [];
  await assert.rejects(generateAsset(provider, { kind: 'video', prompt: 'clip' }, {
    onVideoId: async id => { await Promise.resolve(); calls.push(id); },
    request: async (url, options) => {
      calls.push(options.method || 'GET');
      if (options.method === 'POST') return Response.json({ id: '', task_id: 'job-2', video_url: provider.baseUrl + '/clip' });
      return new Response(null, { status: 204 });
    }
  }), /结果为空/);
  assert.deepEqual(calls, ['POST', 'job-2', 'GET']);
});

test('keeps direct video delivery usable when an unrelated response ID cannot be polled', async () => {
  let recorded = false;
  const result = await generateAsset(provider, {kind:'video', prompt:'clip'}, {
    onVideoId: () => { recorded = true; },
    request: async () => Response.json({id:'group/invalid', video_base64:'AQ=='})
  });
  assert.equal(recorded, false);
  assert.equal(result.data, 'AQ==');
});

test('rejects empty binary media returned directly at submission', async () => {
  for (const kind of ['image', 'video', 'audio']) {
    await assert.rejects(generateAsset(provider, {kind, prompt:'sample'}, {
      request: async () => new Response(null, {status:204})
    }), /结果为空/);
  }
});

test('reference edits guard the selected destination, MIME and reserved fields before submission', async () => {
  const input = { kind:'image', prompt:'red', reference:{mimeType:'image/png',data:png},
    destination:{baseUrl:provider.baseUrl,model:provider.model} };
  let calls = 0;
  const request = async () => { calls++; return Response.json({}); };
  for (const [change, message] of [
    [{destination:{...input.destination, model:'changed'}}, /发送目标/],
    [{destination:{...input.destination, baseUrl:'https://other.invalid'}}, /发送目标/],
    [{reference:{...input.reference, mimeType:'image/jpeg'}}, /原图/],
    [{options:{image:'other'}}, /所选原图/], [{options:{model:'other'}}, /移除 model/],
    [{editEndpoint:'https://other.invalid/'}, /接口路径/]
  ]) await assert.rejects(generateAsset(provider,{...input,...change},{request}), message);
  assert.equal(calls,0);
});


test('an HTTP 200 error document cannot be delivered as an image', async () => {
  const input = {kind:'image',prompt:'test'};
  await assert.rejects(generateAsset(provider,input,{request:async () => new Response('<html>Error</html>')}), /没有返回.*图片/);
  await assert.rejects(generateAsset(provider,input,{request:async () => Response.json({data:[{b64_json:'ZXJyb3I='}]})}), /没有返回.*图片/);
});

test('gateways returning image JSON as text, HTML, or a chat envelope are distinguished', async () => {
  const image = { kind: 'image', prompt: '牛' };
  const result = await generateAsset(provider, image, {
    request: async () => new Response(JSON.stringify({ data: [{ b64_json: png }] }))
  });
  assert.equal(result.data, png);
  for (const [response, error] of [
    [new Response('<html>portal</html>', {headers:{'content-type':'text/html'}}), /网页.*Base URL/],
    [Response.json({choices:[{message:{content:'hello'}}]}), /对话响应/],
    [Response.json({error:{message:'sensitive response'}}, {status:400}), /HTTP 400.*模型 ID/]
  ]) {
    let attempts = 0;
    await assert.rejects(generateAsset(provider, image, {request:async () => { attempts++; return response; }}), error);
    assert.equal(attempts, 1);
  }
});
