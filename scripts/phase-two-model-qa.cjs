'use strict';

// Exercise the installed app through ordinary chat. Without --live this script
// uses a loopback fixture and never reads the user's provider configuration.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright');
const { Store } = require('../src/store');

const model = 'gpt-6.2-astra';
const root = path.resolve(__dirname, '..');
const allScenarios = ['normal', 'redirect', 'cancel', 'recover'];
const brief = '秋季工作坊将在一楼展厅举行，日期周四，预算 500 元。请用这些材料制作一页 PDF，请用简体中文并保存为 workshop.pdf。';
const revision = '改到周五，删去预算和金额，保留活动名和地点。只交付修改后的 PDF。';
const live = process.argv.slice(2).includes('--live');
const sourceBuild = process.argv.slice(2).includes('--source');
function selectedScenarios(args) {
  let selected;
  for (const arg of args) {
    if (arg === '--live' || arg === '--source') continue;
    const name = arg.startsWith('--case=') && arg.slice(7);
    if (selected || !allScenarios.includes(name)) throw Error('使用 --case=normal、redirect、cancel 或 recover 选择一个场景。默认运行全部。');
    selected = name;
  }
  return selected ? [selected] : allScenarios;
}
const defaultLiveBudgetFen = 2000;
const requestBodyByteLimit = 8192;
const completionTokenLimit = 768;
function budgetFen(value, max) {
  const fen = Number(value);
  if (!Number.isSafeInteger(fen) || fen < 1 || fen > max) {
    throw Error('请填写有效的真测费用预留，单位为人民币分。');
  }
  return fen;
}

async function fixture() {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    assert.equal(body.max_completion_tokens, completionTokenLimit);
    const last = body.messages.at(-1);
    const revised = body.messages.some(m => m.content === revision);
    const content = revised ? '# 秋季工作坊\n\n一楼展厅，周五。' : '# 秋季工作坊\n\n一楼展厅，周四。预算 500 元。';
    const saved = last.role === 'tool' && JSON.parse(last.content);
    const event = saved || last.content.startsWith('Continue the interrupted task')
      ? {delta:{content:saved?.canceled ? '已取消保存。' : '可以打开文件了。'},finish_reason:'stop'}
      : {delta:{tool_calls:[{index:0,id:'make-pdf',function:{name:'save_artifact',arguments:JSON.stringify({filename:'workshop.pdf',content,finalDelivery:true})}}]},finish_reason:'tool_calls'};
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: ' + JSON.stringify({choices:[event]}) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {baseUrl:'http://127.0.0.1:' + server.address().port, close(){server.closeAllConnections();server.close();}};
}

function inspectPdf(file, revised) {
  const script = "ObjC.import('PDFKit'); function run(a){const d=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0]));return JSON.stringify({pages:Number(d.pageCount),text:ObjC.unwrap(d.string)});}";
  const data = JSON.parse(execFileSync('/usr/bin/osascript',['-l','JavaScript','-e',script,file],{encoding:'utf8'}));
  assert.equal(data.pages,1);
  const compact = data.text.normalize('NFKC').replace(/\s/g,'');
  for (const term of ['秋季工作坊','一楼展厅']) assert(compact.includes(term), 'PDF 缺少'+term);
  assert((revised ? /周五|星期五/ : /周四|星期四/).test(compact),'日期不符');
  if (revised) assert(!/周四|星期四|预算|500|五百/.test(compact),'PDF 仍保留旧信息');
  else assert(/500|五百/.test(compact),'PDF 缺少金额');
  return {pages:data.pages,contentChecked:true};
}

async function inspectFailedOutput(file, revised, inspect = inspectPdf) {
  let stat;
  try { stat = await fs.lstat(file); }
  catch (error) { return {exists:error.code === 'ENOENT' ? false : null}; }
  if (!stat.isFile()) return {exists:true, contentChecked:false};
  try { return {exists:true, ...inspect(file, revised)}; }
  catch { return {exists:true, contentChecked:false}; }
}

// This function runs only inside the isolated Electron test process. Production
// credentials stay in Electron. The report contains timings/counts only.
async function instrument({app, dialog, shell}, opts) {
  const io = process.getBuiltinModule('node:fs');
  const { baseUrl, name, output, live, ledger, restarted, costBoundFen, cumulative,
    liveBudgetFen, requestBodyByteLimit, completionTokenLimit, data } = opts;
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const rename = io.promises.rename.bind(io.promises);
  io.promises.rename = async (from,to) => {
    await rename(from,to);
    if (to === output) io.appendFileSync(output+'.writes','1\n');
  };
  let calls=0, firstRequestAt=null, firstResponseAt=null, saveCount=0, opened=false;
  const responses = [];
  globalThis.qaStats=()=>({calls,saveCount,opened,restarted,firstRequestAt,httpHeadersMs:firstResponseAt && firstResponseAt-firstRequestAt,
    responseStatuses:responses.map(response=>response.status)});
  if (name === 'recover' && !restarted) {
    // Test process only: stop at the atomic conversation checkpoint, not a
    // second provider response. The parent can inspect disk while JS is stopped.
    const renameSync = io.renameSync.bind(io);
    io.renameSync = (from, to) => {
      renameSync(from, to);
      if (to !== data+'/conversations.json') return;
      const run = JSON.parse(io.readFileSync(to,'utf8'))[0]?.pendingRun;
      if (!run?.artifacts?.some(row=>row.path===output) ||
          !run.tools.some(row=>row.name==='save_artifact' && row.finished && row.outcome==='verified')) return;
      io.writeFileSync(data+'/crash-boundary.tmp',JSON.stringify(globalThis.qaStats()),{mode:0o600});
      renameSync(data+'/crash-boundary.tmp',data+'/crash-boundary.json');
      process.kill(process.pid,'SIGSTOP');
    };
  }
  globalThis.fetch=async(url,init={})=>{
    if (String(url)!==baseUrl+'/chat/completions' || init.method!=='POST') throw Error('非验收端点');
    const body=JSON.parse(init.body);
    if(body.model!=='gpt-6.2-astra' || !body.stream || body.tools?.some(t=>t.function.name!=='save_artifact')) throw Error('验收范围不匹配');
    if(init.signal?.aborted) throw init.signal.reason;
    const entries=io.readFileSync(ledger,'utf8').trim().split('\n').filter(Boolean);
    if(entries.length>=12 || calls>=4) throw Error('达到验收请求数上限');
    delete body.max_tokens;
    body.max_completion_tokens=completionTokenLimit;
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized) > requestBodyByteLimit) throw Error('验收请求正文超过 8192 字节');
    if (live) {
      const prior = JSON.parse(io.readFileSync(cumulative,'utf8'));
      // A reservation is never released for cancellations, transport errors or
      // crashes. Repeated invocations share the same phase-two budget ledger.
      if (prior.mode !== 'rate' || !Number.isSafeInteger(prior.fen) ||
          prior.fen < 0 || prior.fen + costBoundFen > liveBudgetFen) throw Error('费用预留达到本轮总预算或核算方式已更改');
      io.writeFileSync(cumulative+'.tmp',JSON.stringify({...prior,fen:prior.fen+costBoundFen}),{mode:0o600});
      io.renameSync(cumulative+'.tmp',cumulative);
    }
    const start=Date.now();
    // Record attempts before dispatch, including canceled and interrupted calls.
    io.appendFileSync(ledger,JSON.stringify({scenario:name,at:start,restarted})+'\n');
    calls++;
    firstRequestAt ??= start;
    const response=await nativeFetch(url,{...init,body:serialized,redirect:'error'});
    firstResponseAt ??= Date.now();
    responses.push({status:response.status});
    // Synchronize the UI action at a real HTTP response. Do not synthesize or
    // alter model content. Cancellation of the app fetch cancels the old stream.
    const pause=name==='redirect' && !restarted && calls===1;
    if(pause && response.ok) {
      globalThis.qaAtBoundary=true;
      await new Promise((resolve,reject)=>{
        const abort=()=>reject(init.signal.reason);
        if(init.signal.aborted) abort();
        else init.signal.addEventListener('abort',abort,{once:true});
      });
    }
    return response;
  };
  dialog.showSaveDialog=async()=>{
    saveCount++;
    if(name==='cancel' || restarted || saveCount>1) return {canceled:true};
    return {canceled:false,filePath:output};
  };
  shell.openPath=async file=>{if(file!==output) throw Error('打开了其他文件'); opened=true;return '';};
  return app.getVersion();
}

async function readAttempts(ledger) {
  const contents = await fs.readFile(ledger, 'utf8');
  return contents.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function main() {
  const scenarioNames = selectedScenarios(process.argv.slice(2));
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-phase2-'));
  const reportRoot=path.join(root,'artifacts','phase-two',live?'live':'fixture');
  await fs.mkdir(reportRoot,{recursive:true});
  const reportDir=await fs.mkdtemp(path.join(reportRoot,'run-'));
  const ledger=path.join(reportDir,'requests.jsonl');
  await fs.writeFile(ledger,'',{mode:0o600,flag:'wx'});
  const report={schema:1,suite:'workshop-pdf-v1',protocol:'openai-compatible',modelVersion:live?null:'fixture-v1',model,mode:live?'live':'fixture',build:sourceBuild?'source':'packaged',cases:[],requests:0};
  const cumulative = path.join(reportRoot, 'budget.json');
  const lock = path.join(reportRoot, '.running');
  let local, app, budgetLock;
  async function saveReport() {
    const attempts = await readAttempts(ledger);
    for (const sample of report.cases) {
      sample.requests = attempts.filter(entry => entry.scenario === sample.name).length;
      const bytes = await fs.readFile(path.join(reportDir,sample.name,'workshop.pdf.writes'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e;});
      sample.installedFiles = bytes.split('\n').filter(Boolean).length;
    }
    report.requests=attempts.length;
    report.summary = require('./evaluation-report.cjs').aggregate([report]);
    new Store(reportDir).write('report', report);
  }
  try {
    const liveBudgetFen = live ? budgetFen(process.env.XIAOXIAO_QA_TOTAL_FEN ?? defaultLiveBudgetFen, 100000000) : null;
    const costBoundFen = live ? budgetFen(process.env.XIAOXIAO_QA_MAX_FEN_PER_REQUEST, liveBudgetFen) : null;
    if (live) report.budget = {currency:'CNY',totalLimitFen:liveBudgetFen,perRequestReserveFen:costBoundFen};
    const scenarioTimeoutMs = live ? 180000 : 75000;
    let provider;
    if(live){
      budgetLock = await fs.open(lock,'wx',0o600);
      await budgetLock.writeFile(JSON.stringify({pid:process.pid, run:path.basename(reportDir)}));
      const source=path.join(os.homedir(),'Library/Application Support/Xiaoxiao Agent/providers.json');
      const row=JSON.parse(await fs.readFile(source,'utf8')).find(x=>x.name==='测试' && x.model===model && x.kind==='openai-compatible');
      const approvedOrigin = (process.env.XIAOXIAO_QA_APPROVED_ORIGIN ||
        await fs.readFile(path.join(root, 'artifacts/phase-two/approved-origin.txt'), 'utf8')).trim();
      const origin = new URL(approvedOrigin);
      if (origin.protocol !== 'https:' || origin.origin !== approvedOrigin || !row?.encrypted || !row.apiKey ||
          ![approvedOrigin, approvedOrigin + '/v1'].includes(row.baseUrl.replace(/\/+$/, ''))) throw Error('测试连接与已授权网关不匹配');
      try {
        await fs.writeFile(cumulative,JSON.stringify({mode:'rate',fen:0}),{flag:'wx',mode:0o600});
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const prior = JSON.parse(await fs.readFile(cumulative,'utf8'));
      if (prior.mode !== 'rate') throw Error('旧预算记录使用配额核算，请先对账并核实剩余人民币预算。');
      provider={id:'qa',model,kind:row.kind,name:row.name,baseUrl:row.baseUrl.replace(/\/+$/,''),stream:true,encrypted:true,apiKey:row.apiKey};
    }else{
      local=await fixture();
      provider={id:'qa',model,kind:'openai-compatible',name:'本地夹具',baseUrl:local.baseUrl,stream:true};
    }
    const executablePath=sourceBuild ? undefined : process.env.XIAOXIAO_SMOKE_EXECUTABLE || '/Applications/Xiaoxiao Agent.app/Contents/MacOS/Xiaoxiao Agent';
    for (const name of scenarioNames) {
      const result={name,passed:false};
      report.cases.push(result);
      const data=path.join(dir,name), files=path.join(reportDir,name), output=path.join(files,'workshop.pdf');
      const store=new Store(data);
      store.write('providers',[provider]);
      await fs.mkdir(files);
      let page, restartedApp=false;
      const collect = async (pausedStats) => {
        const {firstRequestAt,...stats}=pausedStats ?? await app.evaluate(()=>globalThis.qaStats());
        const firstTextAt = pausedStats ? null : await page.evaluate(()=>window.qaFirstTextAt);
        const conversation = store.read('conversations', [])[0];
        const metrics = (conversation?.pendingRun || conversation?.messages.at(-1))?.metrics;
        // A recovery starts a new run. Keep its usage separate from beforeRestart.
        const usage = metrics ? {
          inputTokens: metrics.inputReports > 0 ? metrics.input : null,
          outputTokens: metrics.outputReports > 0 ? metrics.output : null,
          totalTokens: metrics.reports > 0 ? metrics.tokens : null,
          inputReports: metrics.inputReports, outputReports: metrics.outputReports,
          totalReports: metrics.reports, completeReports: metrics.fullReports
        } : null;
        return {...stats,usage,firstTextMs:firstTextAt && firstRequestAt ? firstTextAt-firstRequestAt : null};
      };
      const launch=async restarted=>{
        restartedApp=restarted;
        const env={...process.env,XIAOXIAO_SMOKE_DIR:data};
        delete env.ELECTRON_RUN_AS_NODE;
        app=await electron.launch({executablePath,args:sourceBuild?['.']:[],cwd:root,timeout:20000,env});
        page=await app.firstWindow();
        page.setDefaultTimeout(60000);
        await page.evaluate(()=>{
          window.qaFirstTextAt=null;
          window.qaEventCounts={};
          window.qaWaitingForKey=false;
          window.nova.chat.onEvent(event=>{
            if (event.type === 'status') window.qaWaitingForKey = event.text === '正在读取系统保存的模型密钥';
            if (event.type === 'finished') window.qaWaitingForKey = false;
            window.qaEventCounts[event.type]=(window.qaEventCounts[event.type]||0)+1;
            if(event.type==='text' && event.text?.trim()) window.qaFirstTextAt ??= Date.now();
          });
        });
        report.version=await app.evaluate(instrument,{data,baseUrl:provider.baseUrl,output,name,live,ledger,restarted,costBoundFen,cumulative,liveBudgetFen,requestBodyByteLimit,completionTokenLimit});
      };
      // A synchronous native dialog can block Electron's main thread. Enforce
      // the outer deadline from Node, which owns only this isolated instance.
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        app?.process().kill('SIGKILL');
      }, scenarioTimeoutMs * (name === 'recover' ? 2 : 1) + 30000);
      try {
        await launch(false);
        await page.locator('#presenceKnot').click();
        await page.locator('#prompt').fill(brief);
        await page.locator('#prompt').press('Enter');
        if (['redirect','recover'].includes(name)){
          // Check for a completed/failed run instead of waiting out the deadline
          // if a provider never calls save_artifact.
          const deadline=Date.now()+scenarioTimeoutMs;
          while(!(name==='recover' ? store.read('crash-boundary',null) : await app.evaluate(()=>Boolean(globalThis.qaAtBoundary)))){
            const conversation = store.read('conversations',[])[0];
            const last = conversation?.messages.at(-1);
            if (!conversation?.pendingRun && last?.failed) throw Error('任务在预期步骤前失败：' + String(last.error || '未知错误').slice(0,120));
            if (Date.now()>deadline || (last?.role==='assistant' && !conversation.pendingRun)) throw Error('模型未到达预期的改向或恢复步骤');
            await new Promise(resolve=>setTimeout(resolve,100));
          }
        }
        let originalBytes, originalStat;
        if (name==='redirect') {
          await page.locator('#prompt').fill(revision);
          await page.locator('#steerNow').click();
        }
        if(name==='recover'){
          originalBytes=await fs.readFile(output); originalStat=await fs.stat(output);
          inspectPdf(output,false);
          result.beforeRestart=await collect(store.read('crash-boundary',null));
          result.crashBoundary='persisted-verified-tool-receipt';
          assert.equal(result.beforeRestart.saveCount,1);
          const child=app.process(), exited=once(child,'exit');
          assert(child.kill('SIGKILL')); const [,signal]=await exited; assert.equal(signal,'SIGKILL'); app=null;
          await launch(true);
          await require('./enter-workspace.cjs')(page);
          await page.locator('#history .session-link').click();
          const interrupted=store.read('conversations',[])[0].messages.at(-1);
          assert(interrupted.failed && interrupted.recovery?.artifacts?.some(row=>row.path===output));
          await page.locator('#resumeTask').click();
        }
        await page.waitForFunction(()=>document.querySelector('#chat .assistant') && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled,null,{timeout:scenarioTimeoutMs});
        const conversation=store.read('conversations',[])[0], last=conversation.messages.at(-1);
        assert.equal(last.role,'assistant');
        if(last.failed)throw Error('服务或任务执行失败：'+String(last.error||'未知错误').slice(0,120));
        if(name==='cancel'){
          assert.match(last.content,/取消|未保存|没有保存/);
          assert.deepEqual(last.artifacts || [],[]);
          assert.deepEqual(await fs.readdir(files),[]);
        }else{
          assert.deepEqual((await fs.readdir(files)).filter(file=>file!=='workshop.pdf.writes'),['workshop.pdf']);
          Object.assign(result,inspectPdf(output,name==='redirect'));
          await page.locator('#chat .assistant').last().getByRole('button',{name:'打开 · workshop.pdf',exact:true}).click();
          if(name==='recover'){
            assert.deepEqual(await fs.readFile(output),originalBytes);
            const stat=await fs.stat(output);
            assert.equal(stat.ino,originalStat.ino);assert.equal(stat.mtimeMs,originalStat.mtimeMs);
          }
        }
        result.run=await collect();
        assert.equal(result.run.saveCount,name==='recover'?0:1);
        assert.equal(result.run.opened,name!=='cancel');
        result.passed=true;
      } catch (error) {
        if (app && name==='recover' && !restartedApp && store.read('crash-boundary',null)) {
          const child=app.process();
          if (child.exitCode === null && child.signalCode === null) {
            const exited=once(child,'exit');
            child.kill('SIGKILL');
            await exited;
          }
          app=null;
        }
        result.error = timedOut ? '隔离实例超过场景时限' : String(error.message).split('\n')[0].slice(0,240);
        result.outputAfterFailure = await inspectFailedOutput(output, name === 'redirect');
        if (app) {
          try {
            result.diagnostics = await Promise.race([
              collect().then(async stats=>({...stats,...await page.evaluate(()=>({eventCounts:window.qaEventCounts, waitingForKey:window.qaWaitingForKey}))})),
              new Promise(resolve=>setTimeout(()=>resolve(null),2000))
            ]);
          } catch {}
          const latest = store.read('conversations',[])[0];
          result.taskState = latest?.pendingRun ? 'pending' : latest?.messages?.at(-1)?.failed ? 'failed' :
            latest?.messages?.at(-1)?.role === 'assistant' ? 'replied' : 'incomplete';
        }
        const entries = await readAttempts(ledger);
        // A locked credential store or an unavailable launcher blocks the whole
        // suite. Do not open another authorization prompt for every scenario.
        if (!entries.some(entry => entry.scenario === name)) throw Error(result.error);
      } finally {
        try { await app?.close(); }
        catch (error) { if (!timedOut) throw error; }
        finally { clearTimeout(timeout); app=null; }
      }
      await saveReport();
    }
    if (report.cases.some(sample => !sample.passed)) throw Error('已完成各场景，失败详情见 report.json');
  }catch(error){
    report.error=String(error.message).split('\n')[0].slice(0,240);
    throw error;
  }finally{
    try {
      await saveReport();
      console.log(reportDir, report.cases.filter(x=>x.passed).length+'/'+scenarioNames.length,'cases;',report.requests,'transport requests;',report.mode);
    } finally {
      try { await app?.close(); }
      finally {
        local?.close();
        try { await fs.rm(dir,{recursive:true,force:true}); }
        finally { if (budgetLock) { await budgetLock.close(); await fs.unlink(lock); } }
      }
    }
  }
}
module.exports = {budgetFen, selectedScenarios, inspectFailedOutput};
if (require.main === module) main().catch(error=>{console.error(String(error.message).split('\n')[0]);process.exitCode=1;});
