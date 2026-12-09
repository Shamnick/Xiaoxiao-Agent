'use strict';

const creationMetrics = (() => {
  const labels = {
    prepare:'准备请求', submit:'等待服务响应', headers:'已收到响应头', receive:'接收服务响应',
    asset:'接收生成文件', render:'服务端生成', pollReceive:'读取任务状态', query:'查询任务状态', resume:'连接原任务', cancel:'请求取消原任务',
    download:'下载生成文件', synthesize:'本机合成语音'
  };
  function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return null;
    if (ms < 10000) return (ms / 1000).toFixed(1) + ' 秒';
    const secs = Math.floor(ms / 1000);
    return secs < 60 ? secs + ' 秒' : Math.floor(secs / 60) + ' 分 ' + secs % 60 + ' 秒';
  }
  function bytes(n) {
    if (!Number.isFinite(n) || n < 0) return null;
    if (n < 1024) return n + ' B';
    return n < 1048576 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';
  }
  function requestSummary(m) {
    if (!m.parameters) return null;
    const {size, quality, n, seconds, response_format, speed} = m.parameters;
    return [size, quality && '质量 ' + quality, n != null && n + ' 张', seconds != null && seconds + ' 秒',
      response_format && String(response_format).toUpperCase(), speed != null && speed + '×'].filter(Boolean).join(' · ') || null;
  }
  function create(item) {
    const card = document.createElement('section');
    card.className = 'creation-telemetry';
    card.setAttribute('aria-label', '本轮运行数据');
    card.innerHTML = '<header><strong class="telemetry-phase"></strong><span class="telemetry-time" aria-label="本轮耗时"></span></header><progress></progress><details><summary>运行详情</summary><p class="telemetry-source"></p><dl></dl></details>';
    card.querySelector('.telemetry-source').textContent = item.metrics.local ? 'Mac 系统语音 · 本机合成，无需网络。' :
      '耗时与读取字节由本机测量；服务端进度仅在接口明确返回时显示。';
    return card;
  }
  function update(item, elapsed) {
    const card = document.getElementById('creation-' + item.id)?.querySelector('.creation-telemetry');
    if (!card) return;
    const m = item.metrics || {};
    const live = item.state === 'running';
    const transfer = live && ['receive','asset','pollReceive'].includes(m.phase) && Number.isFinite(m.partTotal) && m.partTotal > 0 && Number.isFinite(m.partBytes) && m.partBytes <= m.partTotal;
    const serverPercent = live && m.phase === 'render' && Number.isFinite(m.percent) && m.percent >= 0 && m.percent <= 100;
    const heading = card.querySelector('strong');
    const outcome = m.operation === 'resume' ? {done:item.kind === 'image' ? '已取回原图片' : '已取回原视频',failed:'查询原任务失败',stopped:'已停止查询'} :
      m.operation === 'cancel' ? {stopped:item.receipt === 'canceled' ? '服务端已确认取消' : '取消尚未确认',failed:'取消请求失败'} :
      {done:'生成完成', failed:'生成失败', stopped:'已停止'};
    const status = live ? labels[m.phase] || '处理中' :
      outcome[item.state] || '运行记录';
    const title = serverPercent ? `${status} · ${m.percent}%` : transfer ? `${status} · ${Math.floor(m.partBytes / m.partTotal * 100)}%` : status;
    if (heading.textContent !== title) heading.textContent = title;
    const time = card.querySelector('.telemetry-time');
    const timeText = duration(live ? elapsed : m.elapsed);
    if (time.textContent !== (timeText || '')) time.textContent = timeText || '';
    const progress = card.querySelector('progress');
    progress.hidden = !live;
    progress.setAttribute('aria-label', serverPercent ? '服务商报告的生成进度' : transfer ? '本机测量的响应传输进度' : m.local ? '本机正在处理' : '等待任务状态更新');
    if (serverPercent) { progress.max = 100; progress.value = m.percent; }
    else if (transfer) { progress.max = m.partTotal; progress.value = m.partBytes; }
    else progress.removeAttribute('value');

    const started = Number.isFinite(m.startedAt) ? new Date(m.startedAt).toLocaleTimeString('zh-CN', {hour12:false}) : null;
    const values = [
      ['执行方式', m.local ? '本机语音' : ({generate:'生成',resume:item.kind === 'image' ? '查询原图片' : '查询原视频',cancel:'取消原视频'})[m.operation]],
      ['启动至首个响应头', duration(m.headersMs)],
      ['最近 HTTP 状态', m.httpStatus],
      ['累计读取响应体', bytes(m.received)],
      ['服务商进度', serverPercent ? `${m.percent}%` : null],
      ['服务端 tokens', Number.isSafeInteger(m.tokens) ? m.tokens : null],
      ['状态查询', Number.isSafeInteger(m.attempt) && m.attempt > 0 ? `${m.attempt} 次` : null],
      ['开始时间 · 本机', started],
      ['模型', m.local ? null : item.modelLabel],
      [m.local ? '合成参数' : '请求参数', requestSummary(m)],
      ['排队用时 · 本机', duration(m.queuedMs)],
      ['输出文件', Number.isSafeInteger(m.outputs) ? `${m.outputs} 个 · ${bytes(m.outputBytes) || '大小未知'}` : null],
      ['媒体实测', Array.isArray(m.assetEvidence) && m.assetEvidence.length ? m.assetEvidence.map((evidence, index) => {
        if (!evidence) return `第 ${index + 1} 项待解码`;
        const proof = evidence.inspection || {};
        if (proof.kind === 'image_decode') return `图片 ${index + 1} · ${proof.status === 'decoded' ? `浏览器解码通过 ${proof.width} × ${proof.height} px` : proof.status === 'failed' ? '浏览器解码失败' : '解码结果未知'}`;
        if (proof.kind === 'audio_duration') return `音频 ${index + 1} · ${proof.status === 'measured' ? `时长 ${proof.durationSeconds.toFixed(3)} 秒` : proof.status === 'failed' ? '媒体解码失败' : '时长未知'}`;
        return `视频 ${index + 1} · ${proof.status === 'measured' ? `时长 ${duration(proof.durationSeconds * 1000)}` : proof.status === 'failed' ? '媒体解码失败' : '时长未知'}`;
      }).join('；') : item.state === 'done' ? '作品尚未进入预览解码' : null]
    ];
    const dl = card.querySelector('dl');
    for (const [i, [label, value]] of values.entries()) {
      let cell = dl.querySelector('[data-metric="' + i + '"]');
      if (value == null) { cell?.remove(); continue; }
      if (!cell) {
        cell = document.createElement('div');
        cell.dataset.metric = i;
        const dt = document.createElement('dt');
        dt.textContent = label;
        cell.append(dt, document.createElement('dd'));
        const after = [...dl.children].find(row => Number(row.dataset.metric) > i);
        dl.insertBefore(cell, after || null);
      }
      const dd = cell.lastChild;
      if (dd.textContent !== String(value)) dd.textContent = value;
    }
  }
  return {create, update};
})();
