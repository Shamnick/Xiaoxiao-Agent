'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function aggregate(reports) {
  const groups = new Map();
  for (const report of reports) {
    if (report.schema !== 1 || !['fixture','live'].includes(report.mode)) continue;
    for (const sample of report.cases) {
      // A blocked preflight or failed launcher did not exercise a real model.
      const counted = Number.isSafeInteger(sample.requests) && sample.requests >= 0;
      if (report.mode === 'live' && !(Number.isSafeInteger(report.requests) && report.requests > 0 &&
          counted && sample.requests > 0 && sample.requests <= report.requests)) continue;
      const identity = {mode:report.mode,protocol:report.protocol,model:report.model,modelVersion:report.modelVersion ?? null,
        appVersion:report.version,build:report.build,suite:report.suite,scenario:sample.name};
      const key = JSON.stringify(identity);
      const row = groups.get(key) || {...identity,samples:0,passed:0,recoveries:0,recovered:0,
        duplicateWrites:0,writeSamples:0,firstBodySamples:0,firstBodyMsTotal:0,transportRequests:0,requestSamples:0,
        reportedTokens:0,totalTokenReports:0,completeTokenReports:0};
      groups.set(key,row);
      row.samples++;
      if (counted) { row.requestSamples++; row.transportRequests += sample.requests; }
      if (sample.passed) row.passed++;
      if (sample.name === 'recover') { row.recoveries++; if (sample.passed) row.recovered++; }
      if (Number.isSafeInteger(sample.installedFiles)) {
        row.writeSamples++;
        row.duplicateWrites += Math.max(0,sample.installedFiles - (sample.name === 'cancel' ? 0 : 1));
      }
      const terminal = sample.run ?? sample.diagnostics;
      // In the recover case the latency clock starts with the resume request.
      const sameClock = sample.name !== 'recover' || sample.run || terminal?.restarted;
      if (sameClock && Number.isFinite(terminal?.firstTextMs) && terminal.firstTextMs >= 0) {
        row.firstBodySamples++;
        row.firstBodyMsTotal += terminal.firstTextMs;
      }
      // Recovery metrics start over at relaunch. If collection failed before
      // relaunch, both snapshots may describe the same requests.
      const phases = [sample.beforeRestart];
      if (!sample.beforeRestart || terminal?.restarted || sample.run) phases.push(terminal);
      for (const phase of phases) {
        const usage = phase?.usage;
        if (Number.isSafeInteger(usage?.totalTokens) && usage.totalTokens >= 0 &&
            Number.isSafeInteger(usage.totalReports) && usage.totalReports > 0 && usage.totalReports <= phase.calls &&
            Number.isSafeInteger(usage.completeReports) && usage.completeReports >= 0 && usage.completeReports <= usage.totalReports) {
          row.reportedTokens += usage.totalTokens;
          row.totalTokenReports += usage.totalReports;
          row.completeTokenReports += usage.completeReports;
        }
      }
    }
  }
  return [...groups.values()].map(({firstBodyMsTotal,...g}) => ({...g,
    successRate:g.passed/g.samples, recoveryRate:g.recoveries ? g.recovered/g.recoveries : null,
    transportRequests:g.requestSamples === g.samples ? g.transportRequests : null,
    reportedTokens:g.totalTokenReports ? g.reportedTokens : null,
    duplicateWrites:g.writeSamples ? g.duplicateWrites : null,
    meanFirstBodyMs:g.firstBodySamples ? firstBodyMsTotal/g.firstBodySamples : null}));
}

async function main() {
  const root = path.join(__dirname,'../artifacts/phase-two');
  const reports = [];
  for (const mode of ['fixture','live']) {
    const runs = await fs.readdir(path.join(root,mode),{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for (const dir of runs.filter(d=>d.isDirectory() && d.name.startsWith('run-'))) {
      const file=path.join(root,mode,dir.name,'report.json');
      try { reports.push(JSON.parse(await fs.readFile(file,'utf8'))); }
      catch(e) { if(e.code!=='ENOENT') throw e; }
    }
  }
  console.log(JSON.stringify(aggregate(reports),null,2));
}
module.exports = {aggregate};
if (require.main===module) main().catch(e=>{console.error(e);process.exitCode=1;});
