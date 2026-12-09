'use strict';
const { _electron:electron }=require('playwright');
const {Store}=require('../src/store');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const enter=require('./enter-workspace.cjs');
(async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-diagnostics-'));
  let app;
  try {
    new Store(dir).write('providers',[{id:'marker',kind:'ollama',model:'private-model',baseUrl:'http://127.0.0.1:1/v1',name:'private-connection'}]);
    const executablePath=process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app=await electron.launch({executablePath,args:executablePath?[]:['.'],env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const page=await app.firstWindow();
    await enter(page);
    await page.locator('#settings:visible,#settingsCompact:visible').first().click();
    await page.locator('#generalTab').click();
    await page.locator('#localDiagnostics summary').click();
    const button=page.locator('#saveDiagnostics');
    const target=path.join(dir,'export.json');
    await app.evaluate(({dialog})=>{dialog.showSaveDialog=async()=>({canceled:true});});
    await button.click();
    await page.getByText('已取消保存',{exact:true}).waitFor();
    await assert.rejects(fs.access(target),{code:'ENOENT'});
    await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},target);
    await button.click();
    await page.getByText('诊断文件已保存并核验',{exact:true}).waitFor();
    const bytes=await fs.readFile(target,'utf8');
    assert.equal(bytes,await page.locator('#diagnosticsPreview').textContent());
    assert.deepEqual(Object.keys(JSON.parse(bytes)).sort(),['application','arch','chromium','electron','node','packaged','platform','version']);
    console.log('PASS: local diagnostic preview, cancel and exact verified export of allowlisted runtime fields.');
  } finally {await app?.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
