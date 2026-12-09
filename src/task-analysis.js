const MAX_PIECES = 3;
const MAX_GOAL_CHARS = 800;
const MAX_PIECE_CONTEXT_CHARS = 8000;
const MAX_TOTAL_CONTEXT_CHARS = 24000;
const DEFAULT_TIMEOUT = 45000;
const MAX_TIMEOUT = 120000;
const MAX_WORKER_OUTPUT_TOKENS = 1200;
const RESULT_LIMIT = 6500;

function parallelAnalysisTool({ signal, analyze, report, timeoutMs = DEFAULT_TIMEOUT, timeoutMsForPiece = () => timeoutMs }) {
  if (!signal || typeof analyze !== 'function' || typeof report !== 'function') throw Error('并行分析配置无效');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT) throw Error('子任务时限配置无效');
  if (typeof timeoutMsForPiece !== 'function') throw Error('子任务时限配置无效');
  let used = false;
  return {
    name: 'delegate_analysis',
    description: 'Analyze two or three independent parts of this task in parallel with the current model. Each analyst sees only its supplied goal and context, and has no tools or workspace access. Include relevant source excerpts. Use for substantial comparisons or reviews, then verify and integrate the results. Available once per request.',
    parameters: {
      type: 'object', required: ['pieces'], additionalProperties: false,
      properties: {
        pieces: {
          type: 'array', minItems: 2, maxItems: MAX_PIECES, uniqueItems: true,
          items: {
            type: 'object', additionalProperties: false, required: ['goal', 'context'],
            properties: {
              goal: { type: 'string', minLength: 1, maxLength: MAX_GOAL_CHARS },
              context: { type: 'string', minLength: 1, maxLength: MAX_PIECE_CONTEXT_CHARS }
            }
          }
        }
      }
    },
    async execute({ pieces }) {
      signal.throwIfAborted();
      if (used) return { error: '此轮已进行过并行分析，请整合现有结果后继续。' };
      if (!Array.isArray(pieces) || pieces.length < 2 || pieces.length > MAX_PIECES) throw Error('并行分析需要 2 至 3 个独立子任务');
      if (pieces.some(piece => !piece.goal.trim() || !piece.context.trim())) throw Error('请为每项分析提供目标与资料');
      if (pieces.reduce((total, piece) => total + piece.goal.length + piece.context.length, 0) > MAX_TOTAL_CONTEXT_CHARS) {
        throw Error('并行分析的资料总量超过 24,000 个字符，请缩小每项提供的内容。');
      }
      const workerTimeouts = pieces.map((piece, index) => timeoutMsForPiece(piece, index));
      if (workerTimeouts.some(value => !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT)) throw Error('子任务时限配置无效');
      used = true;
      const results = pieces.map(({ goal, context }, index) => ({ index: index + 1, goal, state: 'pending',
        budget: { inputChars: goal.length + context.length, outputTokens: MAX_WORKER_OUTPUT_TOKENS, timeoutMs: workerTimeouts[index] } }));
      const publish = () => {
        const finished = results.filter(result => ['completed', 'failed', 'timed_out', 'canceled'].includes(result.state)).length;
        report({
          total: pieces.length, finished,
          failed: results.filter(result => result.state === 'failed').length,
          timedOut: results.filter(result => result.state === 'timed_out').length,
          canceled: results.filter(result => result.state === 'canceled').length,
          inputLimitChars: MAX_TOTAL_CONTEXT_CHARS, outputLimitTokens: MAX_WORKER_OUTPUT_TOKENS,
          results: results.map(result => ({ ...result }))
        });
      };
      const workers = pieces.map(async (piece, index) => {
        const workerTimeoutMs = workerTimeouts[index];
        const controller = new AbortController();
        const workerSignal = AbortSignal.any([signal, controller.signal]);
        let timedOut = false;
        let resolveAbort;
        const aborted = new Promise(resolve => { resolveAbort = resolve; });
        const onAbort = () => resolveAbort({
          ...results[index],
          state: timedOut && !signal.aborted ? 'timed_out' : 'canceled',
          error: timedOut && !signal.aborted ? '分析请求超时' : '父任务已取消'
        });
        workerSignal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new DOMException('Analysis timed out', 'TimeoutError'));
        }, workerTimeoutMs);
        results[index] = { ...results[index], state: 'running' };
        let request;
        try { request = analyze({ goal: piece.goal, context: piece.context }, workerSignal); }
        catch (error) { request = Promise.reject(error); }
        const work = Promise.resolve(request)
          .then(value => {
            workerSignal.throwIfAborted();
            const text = typeof value === 'string' ? value.trim() : '';
            if (!text) return { ...results[index], state: 'failed', error: '模型未返回可用分析' };
            return { ...results[index], state: 'completed', text: text.slice(0, RESULT_LIMIT), truncated: text.length > RESULT_LIMIT };
          })
          .catch(error => ({
            ...results[index],
            state: signal.aborted ? 'canceled' : timedOut || error?.name === 'TimeoutError' ? 'timed_out' : 'failed',
            error: signal.aborted ? '父任务已取消' : timedOut || error?.name === 'TimeoutError' ? '分析请求超时' : '模型未返回可用分析'
          }));
        try {
          const result = await Promise.race([work, aborted]);
          results[index] = result;
          publish();
          return result;
        } finally {
          clearTimeout(timer);
          workerSignal.removeEventListener('abort', onAbort);
        }
      });
      publish();
      const settled = await Promise.all(workers);
      signal.throwIfAborted();
      return { results: settled };
    }
  };
}

module.exports = { MAX_PIECES, MAX_GOAL_CHARS, MAX_PIECE_CONTEXT_CHARS, MAX_TOTAL_CONTEXT_CHARS,
  DEFAULT_TIMEOUT, MAX_TIMEOUT, MAX_WORKER_OUTPUT_TOKENS, RESULT_LIMIT, parallelAnalysisTool };
