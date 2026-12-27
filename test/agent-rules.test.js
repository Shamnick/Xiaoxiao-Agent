'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const rules = require('../src/agent-rules');
const { referenceSearch, changesTool } = require('../src/profile-tools');
const { referenceTotals } = require('../src/reference-totals');

test('legacy project instructions and personal defaults have separate precedence and never change one another', () => {
  const base = {...rules.defaults(), profile:'code', instructions:'personal', mode:'plan', blocked:['web','command']};
  const legacy = {instructions:'original project'};
  assert.deepEqual(rules.resolve(base,legacy), {
    profile:'code', mode:'plan', globalText:'personal', projectText:legacy.instructions, providerId:'', blocked:['web','command']
  });
  const other = {instructions:'other', agentRules:{profile:'office',mode:'task',providerId:'second',instructions:'stale',inheritText:false,blocked:['write','web']}};
  const merged = rules.resolve(base,other);
  assert.deepEqual(merged, { profile:'office', mode:'task',providerId:'second', globalText:'',projectText:'other',blocked:['web','command','write'] });
  assert.equal(rules.resolve(base,legacy).globalText,'personal');
  assert.deepEqual(base.blocked,['web','command']);
  assert.equal(rules.prompt(rules.resolve(),[]),'');
  assert.equal(rules.resolve().mode,'task');
});

test('personal and project restrictions are additive, including when project text is not inherited', () => {
  const merged = rules.resolve({...rules.defaults(),blocked:['mcp','command','parallel']},
    {agentRules:{inheritText:false,blocked:['write','web','guidance']}});
  for (const name of ['mcp_remote','run_command','write_file','edit_file','fetch_url','delegate_analysis']) assert(!rules.allows(merged,name));
  for (const name of ['read_file','list_files','save_artifact','ask_user']) assert(rules.allows(merged,name));
  assert(merged.blocked.includes('guidance'));
});

test('scheduled work never receives personal instructions, profile tools or prompts', () => {
  const base = {...rules.defaults(), profile:'office',instructions:'private preference',blocked:['web']};
  const scheduled = rules.resolve(base,{instructions:'project only',agentRules:{profile:'code'}},true);
  assert.equal(scheduled.profile,'general');
  assert.equal(scheduled.globalText,'');
  const system = rules.prompt(scheduled,[]);
  assert.match(system,/project only/);
  assert.doesNotMatch(system,/private preference|Office workflow|Development workflow/);
  assert(!rules.allows(scheduled,'fetch_url'));
});

test('reject malformed rules rather than guessing a permissive fallback', () => {
  for (const change of [{mode:'inherit'},{profile:'inherit'},{inheritText:false},{blocked:['everything']},
    {blocked:'web'},{profile:'constructor'},{instructions:'a'.repeat(12001)},{providerId:'project-only'}]) {
    assert.throws(() => rules.validate({...rules.defaults(), ...change}));
  }
  assert.throws(() => rules.fromProject({agentRules:{mode:'invalid'}}));
  assert.equal(rules.validate({...rules.defaults(),enabled:true}).enabled,undefined);
});

test('workflow hints only mention the special tools offered for this invocation', () => {
  const code = rules.resolve({...rules.defaults(),profile:'code'});
  const office = rules.resolve({...rules.defaults(),profile:'office'});
  assert.doesNotMatch(rules.prompt(code,[]),/inspect_changes|focused check/);
  assert.match(rules.prompt(code,[{name:'inspect_changes'}]),/inspect_changes/);
  assert.doesNotMatch(rules.prompt(office,[]),/search_references|sum_reference_column/);
  assert.match(rules.prompt(office,[{name:'sum_reference_column'}]),/sum_reference_column/);
});

test('snapshot search preserves source identity and physical line numbers, limits excerpts and honors cancellation', () => {
  const local = {id:'ref-1',name:'same.txt',text:'before\r\nFee [x] 7.00\rafter'};
  const attachment = {name:'same.txt',text:'ignored\n\nfee [X] 8.00'};
  const tool = referenceSearch([local],[{name:'irrelevant',text:'none'},attachment]);
  assert.deepEqual(tool.execute({query:'  fee [x]  '}), { limited:false, matches:[
    {name:'same.txt',id:'ref-1',tool:'read_project_source',line:2,excerpt:'Fee [x] 7.00'},
    {name:'same.txt',index:2,tool:'read_selected_document',line:3,excerpt:'fee [X] 8.00'}
  ]});
  assert.equal(referenceSearch([],[]),null);
  assert.throws(() => tool.execute({query:'one\ntwo'}));
  const many = referenceSearch([],[{name:'one',text:('x'.repeat(300) + '\n').repeat(25)}]).execute({query:'x'});
  assert.equal(many.matches.length,24);
  assert(many.limited && many.matches.every(m => m.excerpt.length === 260));
  assert.throws(() => referenceSearch([local],[],AbortSignal.abort()).execute({query:'x'}),/abort/i);
});

test('exact decimal totals from CSV and TSV, including quoted separators and duplicate filenames', () => {
  const csv = {name:'成本.csv',text:'\uFEFF地区,金额\r\n"甲,乙",0.1\r\n"甲,乙",0.2\n丙,-0.05\n丙,0.00000001'};
  const tsv = {name:'清单.TSV',text:'地区\t金额\n丙\t123456789123456789.12000000\n'};
  const sum = referenceTotals([csv],[{...csv,text:'金额\n12'},tsv]);
  const a = sum.execute({file:'project:1',column:'金额',groupBy:'地区'});
  assert.equal(a.total,'0.25000001');
  assert(a.complete);
  assert.deepEqual(a.groups,[{label:'甲,乙',count:2,subtotal:'0.3'},{label:'丙',count:2,subtotal:'-0.04999999'}]);
  assert.equal(sum.execute({file:'attachment:1',column:'金额'}).total,'12');
  assert.equal(sum.execute({file:'attachment:2',column:'金额'}).total,'123456789123456789.12');
  assert.equal(referenceTotals([],[{name:'notes.md',text:'1'}]),null);
});

test('invalid numbers, formulas and missing fields cannot silently turn into a total', () => {
  const sum = text => referenceTotals([],[{name:'x.csv',text}]).execute({file:'attachment:1',column:'金额'});
  const partial = sum('名称,金额\n"多行\n项目",0.1\n税费,=10+20\n不详,\n行数有误,10,30\n越界,0.000000001');
  assert(!partial.complete);
  assert.deepEqual(partial.issues.map(row => row.line),[4,5,6,7]);
  assert.equal(partial.subtotal,'0.1');
  assert.equal(partial.total,undefined);
  assert.throws(() => sum('金额,金额\n1,2'),/不唯一/);
  assert.throws(() => sum('金额\n"1'),/未闭合/);
  assert.throws(() => sum('金额\n"1"2'),/引号/);
  assert.equal(sum('金额\n未知').subtotal,null);
});

test('Git review is read-only, scoped to the selected folder and ignores private or traversing paths', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'xx-profile-')));
  t.after(() => fs.rm(root,{force:true,recursive:true}));
  const git = (...args) => execFileSync('git',['-C',root,...args],{encoding:'utf8'});
  const sub = path.join(root,'part');
  await fs.mkdir(sub);
  git('init','-q');
  await fs.writeFile(path.join(root,'outside.txt'),'external');
  await fs.writeFile(path.join(sub,'.ENV.local'),'credential');
  await fs.writeFile(path.join(sub,'config.pem'),'private');
  await fs.writeFile(path.join(sub,'code.js'),'stage\n');
  git('add','part/code.js');
  await fs.writeFile(path.join(sub,'code.js'),'worktree\n');
  await fs.writeFile(path.join(sub,'long.txt'),'x'.repeat(16000));
  const before = git('status','--porcelain');
  const tool = changesTool(sub);
  assert.deepEqual((await tool.execute({})).changes.map(row => row.path).sort(),['code.js','long.txt']);
  const staged = await tool.execute({path:'code.js',kind:'staged'});
  assert.match(staged.patch,/\+stage/);
  assert.doesNotMatch(staged.patch,/worktree/);
  const working = await tool.execute({path:'code.js'});
  assert.match(working.patch,/\+worktree/);
  assert.equal((await tool.execute({path:'long.txt'})).limited,true);
  for (const value of ['.','../outside.txt','/outside.txt','.git/config','config.pem','.ENV.local','dir\\bad','nested/.env']) {
    await assert.rejects(tool.execute({path:value}));
  }
  await assert.rejects(changesTool(sub,AbortSignal.abort()).execute({}),/abort/i);
  assert.equal(git('status','--porcelain'),before);
});

test('tool counters retain evidence of incomplete results without copying amounts, search terms or patches', () => {
  const trace = require('../src/run-trace');
  const t = trace.createTrace();
  const stats = rules.counters('sum_reference_column', {counted:3, skipped:1, subtotal:'confidential'});
  trace.tool(t,{phase:'end', name:'sum_reference_column',stats:{...stats,other:'sensitive',hits:'untrusted'}});
  assert.deepEqual(t.events.at(-1).stats,{counted:3,skipped:1});
  assert.match(rules.resultLabel(stats),/非完整合计/);
  assert.deepEqual(rules.counters('inspect_changes',{patch:'contents'}),{patchSize:8,limited:false});
  assert.deepEqual(rules.counters('search_references',{matches:['private'],limited:true}),{hits:1,limited:true});
  assert.equal(rules.counters('mcp_unknown',{matches:['private']}),undefined);
});
