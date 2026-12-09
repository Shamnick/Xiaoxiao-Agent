'use strict';
// Optional design experiment. Install the pinned dependencies in a temporary
// directory and pass its node_modules via NODE_PATH (see the capability plan).
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {StateGraph, Annotation, START, END, Command, interrupt}=require('@langchain/langgraph');
const {SqliteSaver}=require('@langchain/langgraph-checkpoint-sqlite');

async function worker(dir,phase,guard) {
  const receipt=path.join(dir,'accepted');
  const log=event=>fs.appendFileSync(path.join(dir,'effects'),event+'\n');
  const schema=Annotation.Root({poster:Annotation(),approved:Annotation(),job:Annotation(),video:Annotation(),voice:Annotation()});
  const graph=new StateGraph(schema)
    .addNode('review',()=>({approved:interrupt('approve-video')}))
    .addNode('submit',()=>{
      if(guard && fs.existsSync(receipt)) return {job:fs.readFileSync(receipt,'utf8')};
      log('POST');
      if(guard) fs.writeFileSync(receipt,'original-job');
      if(phase==='crash') process.kill(process.pid,'SIGKILL');
      return {job:'original-job'};
    }).addNode('poll',state=>{assert.equal(state.job,'original-job');log('GET');return {video:true};})
    .addNode('narrate',state=>{assert.equal(state.video,true);log('VOICE');return {voice:true};})
    .addEdge(START,'review').addConditionalEdges('review',s=>s.approved?'submit':END,['submit',END])
    .addEdge('submit','poll').addEdge('poll','narrate').addEdge('narrate',END)
    .compile({checkpointer:SqliteSaver.fromConnString(path.join(dir,'state.db'))});
  const config={configurable:{thread_id:'creative'},durability:'sync'};
  if(phase==='start') return graph.invoke({poster:'accepted-png'},config);
  if(phase==='resume') return graph.invoke(null,config);
  return graph.invoke(new Command({resume:phase!=='decline'}),config);
}
function compare(guard,decline) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'xiaoxiao-graph-'));
  try {
    fs.writeFileSync(path.join(dir,'effects'),'');
    for(const phase of decline?['start','decline']:['start','crash','resume']) {
      const child=spawnSync(process.execPath,[__filename,dir,phase,guard?'journal':'bare'],{encoding:'utf8',timeout:20000});
      if(phase==='crash') assert.equal(child.signal,'SIGKILL',child.stderr);
      else assert.equal(child.status,0,child.stderr);
    }
    const events=fs.readFileSync(path.join(dir,'effects'),'utf8').trim().split('\n').filter(Boolean);
    assert.deepEqual(events,decline?[]:guard?['POST','GET','VOICE']:['POST','POST','GET','VOICE']);
    return events;
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
if(process.argv[2]) worker(process.argv[2],process.argv[3],process.argv[4]==='journal').catch(e=>{console.error(e);process.exitCode=1;});
else console.log({decline:compare(true,true),checkpointOnly:compare(false,false),checkpointWithReceipt:compare(true,false)});
