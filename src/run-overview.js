'use strict';

const RunOverview = (() => {
  function formatElapsed(startedAt, now = Date.now()) {
    const start = Number(startedAt);
    if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(now)) return '—';
    const seconds = Math.max(0, Math.floor((now - start) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    const remainder = seconds % 60;
    const pair = value => String(value).padStart(2, '0');
    return hours ? `${hours}:${pair(minutes)}:${pair(remainder)}` : `${pair(minutes)}:${pair(remainder)}`;
  }

  function activity(run, labels = {}, statusHeadline = '') {
    if (!run) return '';
    if (run.stopping) return '正在停止任务';
    if (run.interaction?.review) return '文件改动等待审阅';
    if (run.interaction?.kind === 'approval') return '等待你确认一项操作';
    if (run.interaction?.kind === 'question') return '等待你的回答';

    const active = (Array.isArray(run.tools) ? run.tools : []).findLast(tool => !tool.finished);
    if (active) {
      const name = labels[active.name] || active.name || '执行工具';
      return [name, active.workspaceFile].filter(Boolean).join(' · ');
    }
    if (run.status && run.status !== statusHeadline && !['正在准备', '正在运行'].includes(run.status)) return run.status;
    return run.text ? '正在生成回复' : '正在理解并执行任务';
  }

  function steering(update) {
    if (!update) return '';
    const state = update.delivery === 'accepted' ? '服务已响应'
      : update.delivery === 'requested' ? '服务处理中'
        : update.sent ? '已进入模型请求' : '已排队';
    return `最新${update.immediate ? '改向' : '补充要求'} · ${state}`;
  }

  return { formatElapsed, activity, steering };
})();

if (typeof module !== 'undefined') module.exports = RunOverview;
