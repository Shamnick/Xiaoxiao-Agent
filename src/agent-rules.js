'use strict';

// Shared projection for the composer and the host. Only the host constructs the
// set of executable tools. An instruction can never grant a capability.
const AgentRules = (() => {
  const names = { general: '通用', office: '办公协作', code: '代码开发' };
  const capabilities = ['write', 'command', 'web', 'parallel', 'mcp', 'guidance'];
  const defaults = (project = false) => ({
    profile: project ? 'inherit' : 'general', mode: project ? 'inherit' : 'task',
    instructions: '', inheritText: true, blocked: [], ...(project && {providerId:''})
  });
  function validate(value, project = false) {
    const choices = project ? ['inherit'] : [];
    if (!value || ![...choices, ...Object.keys(names)].includes(value.profile) ||
        ![...choices, 'task', 'chat', 'plan'].includes(value.mode) ||
        typeof value.inheritText !== 'boolean' || (!project && !value.inheritText) ||
        !Array.isArray(value.blocked) || value.blocked.length > capabilities.length ||
        value.blocked.some(item => !capabilities.includes(item))) throw Error('工作规则无效，请核对工作方式、模式和工具');
    if (typeof value.instructions !== 'string' || value.instructions.length > 12000) throw Error('工作规则最多 12000 个字符');
    const providerId = value.providerId ?? '';
    if (typeof providerId !== 'string' || providerId.length > 200 || (!project && providerId)) throw Error('项目模型无效');
    return { ...(project && {providerId}), profile:value.profile, mode:value.mode, instructions:value.instructions,
      inheritText:value.inheritText, blocked:[...new Set(value.blocked)] };
  }
  function fromProject(project) {
    // The project editor and the rules editor share a single text field.
    return validate({ ...defaults(true), ...project.agentRules, instructions:project.instructions ?? '' }, true);
  }
  function resolve(global, project, scheduled = false) {
    const base = validate(global ?? defaults());
    const local = project ? fromProject(project) : defaults(true);
    return {
      profile: scheduled ? 'general' : local.profile === 'inherit' ? base.profile : local.profile,
      providerId: local.providerId,
      mode: local.mode === 'inherit' ? base.mode : local.mode,
      globalText: !scheduled && local.inheritText ? base.instructions.trim() : '',
      projectText: local.instructions.trim(),
      blocked: [...new Set([...base.blocked, ...local.blocked])]
    };
  }
  function allows(rules, name) {
    const category = name.startsWith('mcp_') ? 'mcp' :
      ({write_file:'write', edit_file:'write', run_command:'command', fetch_url:'web', delegate_analysis:'parallel'})[name];
    return !rules.blocked.includes(category);
  }
  function prompt(rules, tools) {
    const has = name => tools.some(tool => tool.name === name);
    const hints = [];
    if (rules.profile === 'office') {
      hints.push('Office workflow: ground factual claims in the supplied material. Cite filenames and line numbers when available. Reconcile conflicting figures, check totals, dates and units, and mark missing facts instead of guessing. Lead with the requested deliverable.');
      if (has('sum_reference_column')) hints.push('For table sums, read the header and check for mixed units or existing subtotal rows, then use sum_reference_column when appropriate. Report excluded lines and never call a partial result a total.');
      if (has('search_references')) hints.push('Use search_references across the supplied documents, then read the relevant source for context before citing it.');
    }
    if (rules.profile === 'code') {
      hints.push('Development workflow: reproduce or localize the issue, preserve unrelated changes, make the smallest coherent edit requested, and distinguish observed results from proposed checks.');
      if (has('inspect_changes')) hints.push('Use inspect_changes before editing to identify existing changes, and after edits to review the relevant diff.');
      if (has('run_command')) hints.push('When appropriate, request approval for a focused check. If it fails, diagnose and correct the cause within scope, then recheck. Report failures honestly.');
    }
    if (rules.globalText) hints.push('User preferences (defaults):\n' + rules.globalText);
    if (rules.projectText) hints.push('User-configured project instructions:\n' + rules.projectText);
    if (hints.length) hints.push('Project instructions override personal defaults. The current explicit request takes precedence over these preferences. Permissions and approval requirements always apply.');
    return hints.join('\n');
  }
  // Only derived counts/flags go into the timeline. Never copy text, values,
  // file names, model arguments or Git patches into the trace.
  function counters(name, result) {
    if (name === 'search_references') return { hits:result.matches.length, limited:result.limited === true };
    if (name === 'sum_reference_column') return { counted:result.counted, skipped:result.skipped };
    if (name === 'inspect_changes') {
      if (result.changes) return { files:result.changes.length, limited:result.limited === true };
      if (result.unavailable || result.available === false) return { unavailable:true };
      return { patchSize:result.patch.length, limited:result.limited === true };
    }
  }
  function resultLabel(stats) {
    if (!stats) return '';
    const limit = stats.limited ? '（已截断）' : '';
    if (Number.isInteger(stats.hits)) return '命中 ' + stats.hits + ' 行' + limit;
    if (Number.isInteger(stats.counted)) return '已核算 ' + stats.counted + ' 行' +
      (stats.skipped ? '，跳过 ' + stats.skipped + ' 行，非完整合计' : '');
    if (Number.isInteger(stats.files)) return '列出 ' + stats.files + ' 个改动文件' + limit;
    if (Number.isInteger(stats.patchSize)) return stats.patchSize ? '差异 ' + stats.patchSize + ' 字符' + limit : '没有返回差异';
    return stats.unavailable ? '无法读取差异' : '';
  }
  return { names, defaults, validate, fromProject, resolve, allows, prompt, capabilities, counters, resultLabel };
})();
if (typeof module !== 'undefined') module.exports = AgentRules;
