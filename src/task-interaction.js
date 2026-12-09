const { randomUUID } = require('node:crypto');
const { APPROVAL_TIMEOUT_MS } = require('./approval-policy');

function waitForUser(run, prompt, publish, { timeoutMs = APPROVAL_TIMEOUT_MS } = {}) {
  run.signal.throwIfAborted();
  if (run.response) throw Error('此任务已有待处理的请求');
  const approval = prompt.kind === 'approval';
  if (approval && (!Number.isFinite(timeoutMs) || timeoutMs < 1)) throw Error('确认期限无效');
  const expiresAt = approval ? Date.now() + timeoutMs : undefined;
  const interaction = {
    ...prompt, id: randomUUID(),
    ...(approval && {
      expiresAt,
      ...(prompt.approval && { approval: { ...prompt.approval, expiresAt } })
    })
  };
  return new Promise((resolve, reject) => {
    let expiryTimer;
    let settled = false;
    function finish() {
      if (settled) return false;
      settled = true;
      clearTimeout(expiryTimer);
      run.signal.removeEventListener('abort', abort);
      if (run.interaction === interaction) {
        run.interaction = null;
        if (run.response === respond) run.response = null;
        publish({ type: 'interaction', interaction: null });
      }
      return true;
    }
    function abort() {
      if (!finish()) return;
      reject(run.signal.reason);
    }
    function respond(value) {
      if (settled || run.interaction !== interaction || run.response !== respond) {
        run.signal.throwIfAborted();
        throw Error('这项请求已经结束');
      }
      run.signal.throwIfAborted();
      if (approval && Date.now() >= interaction.expiresAt) {
        const error = Object.assign(new Error('操作确认已过期，待执行操作已取消。'), { code: 'APPROVAL_EXPIRED' });
        if (run.controller && !run.controller.signal.aborted) run.controller.abort(error);
        throw error;
      }
      let result;
      if (interaction.kind === 'approval') {
        if (typeof value !== 'boolean') throw Error('请选择允许或拒绝');
        result = value;
      } else {
        if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw Error('请填写 1 至 4000 个字符的回答');
        result = value.trim();
      }
      if (!finish()) throw Error('这项请求已经结束');
      resolve(result);
    }
    run.response = respond;
    run.interaction = interaction;
    run.signal.addEventListener('abort', abort, { once: true });
    publish({ type: 'interaction', interaction });
    if (approval) {
      expiryTimer = setTimeout(() => {
        const error = Object.assign(new Error('操作确认已过期，待执行操作已取消。'), { code: 'APPROVAL_EXPIRED' });
        if (run.controller && !run.controller.signal.aborted) run.controller.abort(error);
        else {
          if (finish()) reject(error);
        }
      }, timeoutMs);
      expiryTimer.unref?.();
    }
  });
}

function questionTool({ ask, record }) {
  return {
    name: 'ask_user',
    description: 'Pause this task to ask the user one essential clarification. Use before taking actions that depend on an uncertain requirement. Provide short suggested answers if useful. Actual file, command, and connector permissions are handled separately by the app.',
    parameters: {
      type: 'object', required: ['question'], additionalProperties: false,
      properties: {
        question: { type: 'string', minLength: 1, maxLength: 800 },
        options: { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 120 } }
      }
    },
    async execute({ question, options = [] }) {
      const title = question.trim();
      if (!title) throw Error('问题不能为空');
      const answer = await ask({ kind: 'question', title, options: [...new Set(options.map(s => s.trim()).filter(Boolean))] });
      record({ question: title, answer });
      return { answer };
    }
  };
}

module.exports = { waitForUser, questionTool };
