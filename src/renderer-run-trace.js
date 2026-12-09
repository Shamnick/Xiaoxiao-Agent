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
      note.textContent = '本机记录 · ' + trace.id + (trace.parent ? ' · 续自 ' + trace.parent : '');
      if (trace.count > trace.events.length) note.textContent += ' · 已省略 ' + (trace.count - trace.events.length) + ' 条较早事件';
      if (trace.status === 'interrupted') note.textContent += ' · 重启时发现中断，结束时间未知';
      const list = document.createElement('ol');
      for (const event of trace.events) {
        const item = document.createElement('li'), stamp = document.createElement('time');
        stamp.textContent = time.format(event.at);
        let label = labels[event.kind];
        if (event.kind === 'file') label = (artifacts?.[event.index]?.name || '交付文件') + ' · ' + event.bytes + ' B · ' + (event.verified ? '写后字节核对一致' : '已写入，内容待核对');
        if (['toolStart','toolEnd','toolSkip'].includes(event.kind)) label = (toolLabels[event.name] || event.name) + ' · ' + ({toolStart:'开始执行', toolEnd:toolOutcomes[event.outcome] || '已返回', toolSkip:'已跳过'}[event.kind]);
        item.append(stamp, document.createTextNode((label || '本机事件') + (event.ms == null ? '' : ' · ' + event.ms + ' ms')));
        list.append(item);
      }
      panel.append(note, list);
    };
    details.ontoggle = paint;
    paint();
  };
})();
