'use strict';

// Build the list only when opened; old conversations have no trace to render.
const renderRunTrace = (() => {
  const states = {running:'进行中', replied:'已回复', stopped:'已停止', timeout:'超时', failed:'未完成', interrupted:'已中断'};
  const labels = {
    start:'本机开始执行', request:'发起模型请求', workerRequest:'子任务发起模型请求',
    body:'收到首段正文', workerBody:'子任务收到首段正文', approval:'等待操作审批',
    allowed:'已允许本次操作', denied:'已拒绝本次操作', question:'等待澄清', answered:'已收到回答',
    queued:'补充要求已排队', requested:'补充要求进入请求', accepted:'含补充要求的请求收到成功响应',
    replied:'模型回复结束', stopped:'用户停止任务', timeout:'本机等待超时', failed:'执行未完成'
  };
  const time = new Intl.DateTimeFormat('zh-CN', {hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const proofText = proof => {
    if (!proof || proof.version !== 1) return '';
    const parts = [];
    if (proof.existence?.status === 'present') parts.push('文件存在');
    if (proof.existence?.status === 'missing') parts.push('文件缺失');
    if (proof.content?.status === 'matched') parts.push('SHA-256 回读一致');
    if (proof.content?.status === 'mismatch') parts.push('字节不匹配');
    if (proof.content?.status === 'unknown') parts.push('内容待核对');
    if (proof.behavior?.status === 'passed') parts.push('进程退出码 ' + proof.behavior.exitCode);
    if (proof.behavior?.status === 'failed') parts.push(proof.behavior.exitCode != null ? '进程退出码 ' + proof.behavior.exitCode : '进程信号 ' + (proof.behavior.signal || '未知'));
    if (proof.inspection?.kind === 'pdf_text') parts.push('PDF 正文未核验（无解码器）');
    if (proof.inspection?.kind === 'image_decode') parts.push(proof.inspection.status === 'decoded' ? '图像浏览器解码通过' : '图像解码未通过');
    if (proof.inspection?.kind === 'audio_duration') parts.push(proof.inspection.status === 'measured' ? '音频时长 ' + proof.inspection.durationSeconds + ' 秒' : '音频时长未核验');
    if (proof.inspection?.kind === 'video_duration') parts.push(proof.inspection.status === 'measured' ? '视频时长 ' + proof.inspection.durationSeconds + ' 秒' : '视频时长未核验');
    return parts.join(' · ');
  };
  return function render(article, trace, artifacts) {
    if (!article || !trace) return;
    let details = article.querySelector('.run-trace');
    if (!details) {
      details = document.createElement('details');
      details.className = 'run-trace';
      details.append(document.createElement('summary'), document.createElement('div'));
      article.append(details);
    }
    details.firstChild.textContent = '运行记录 · ' + (states[trace.status] || '状态未知');
    const paint = () => {
      const panel = details.lastChild;
      panel.replaceChildren();
      if (!details.open) return;
      const note = document.createElement('p');
      note.className = 'run-identifier';
      note.textContent = '本机记录 · ' + trace.id + (trace.parent ? ' · 续自 ' + trace.parent : '');
      if (trace.count > trace.events.length) note.textContent += ' · 已省略 ' + (trace.count - trace.events.length) + ' 条较早事件';
      if (trace.status === 'interrupted') note.textContent += ' · 重启时发现中断，结束时间未知';
      const list = document.createElement('ol');
      for (const event of trace.events) {
        const item = document.createElement('li'), stamp = document.createElement('time');
        stamp.textContent = time.format(event.at);
        let label = labels[event.kind];
        if (event.kind === 'file') label = [artifacts?.[event.index]?.name || '交付文件', event.bytes + ' B', proofText(event.evidence) || (event.verified ? '写后字节核对一致' : '已保存，内容待核对')].join(' · ');
        if (['toolStart','toolEnd','toolSkip'].includes(event.kind)) label = (toolLabels[event.name] || event.name) + ' · ' + ({toolStart:'开始执行', toolEnd:toolOutcomes[event.outcome] || AgentRules.resultLabel(event.stats) || '已返回', toolSkip:'已跳过'}[event.kind]);
        const proof = ['toolStart','toolEnd','toolSkip'].includes(event.kind) ? proofText(event.evidence) : '';
        const duration = Number.isSafeInteger(event.durationMs) ? RunOverview.formatDuration(event.durationMs) : '';
        item.append(stamp, document.createTextNode((label || '本机事件') + (proof ? ' · ' + proof : '') + (duration ? ' · 执行 ' + duration : '') + (event.ms == null ? '' : ' · 首段正文 ' + event.ms + ' ms')));
        list.append(item);
      }
      if (trace.rules) {
        const { profile, personal, project, session, offered } = trace.rules;
        const summary = document.createElement('p');
        summary.className = 'run-configuration';
        const sources = [personal && '全局', project && '项目', session && '会话'].filter(Boolean);
        summary.textContent = [AgentRules.names[profile], sources.length && sources.join('、') + '指令',
          '本轮提供 ' + offered + ' 个工具'].filter(Boolean).join(' · ');
        panel.append(summary);
      }
      panel.append(list, note);
    };
    details.ontoggle = paint;
    paint();
  };
})();
