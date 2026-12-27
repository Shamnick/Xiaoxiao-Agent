'use strict';

// Scope is pinned when the sheet opens. Browsing another project's settings
// must not navigate the conversation or change where the next message goes.
function createRuleEditor({ select, confirmDiscard, busy, dirty, mark, run }) {
  let base = AgentRules.defaults(), steps = 12, ready = false;
  let scope = '', draft, initial, profile;
  const projectFor = id => projects.find(row => row.id === id);
  const activeProject = () => projectFor(current ? current.projectId : selectedProjectId);
  const effective = () => AgentRules.resolve(base, activeProject(), Boolean(current?.scheduleId));
  const caps = [...document.querySelectorAll('#accessFields [data-capability]')];
  const names = { inherit:'沿用全局', ...AgentRules.names };
  const modes = { task:'任务', plan:'计划 · 只读', chat:'对话' };
  const hints = {
    general:'按任务选择工具。适合日常问答、研究和跨领域协作。',
    office:'检索项目资料和附件，按列核算 CSV、TSV 表格，标明引用出处。',
    code:'先检查 Git 改动，再定位和修改代码。执行验证前会请求授权。'
  };
  const examples = {
    general:'例如：用中文回答，先给出结论，再解释取舍。',
    office:'例如：周报按进展、风险、下一步组织。金额用人民币，缺失数据标为待确认。',
    code:'例如：遵循仓库现有风格，不引入新依赖。提交前运行相关测试。'
  };
  const choices = [
    ['general', 'file', '阅读资料', '请阅读我附加的文本，提炼核心观点、关键细节和待确认的问题。', 'folder', '探索项目', '请先查看工作目录，介绍项目结构，并告诉我你能协助完成哪些任务。'],
    ['office', 'file', '整理简报', '请根据项目资料和附件整理一页简报，注明关键结论的来源、未决问题和下一步行动。', 'check', '核对数据', '请交叉核对项目资料和附件中的日期、金额、单位与合计，按文件和行号列出差异。不要猜测缺失值。'],
    ['code', 'code', '定位问题', '请定位下面的问题，先提供复现依据和最小修复方案，不要修改文件。问题是：', 'git', '审阅改动', '请审阅工作区和暂存区的 Git 差异。优先列出会影响行为的问题，给出文件、行号和建议验证步骤，不修改文件。']
  ];
  const shortcuts = [...document.querySelectorAll('.suggestions [data-prompt]:not([data-mode])')];
  function refresh() {
    const rules = effective();
    const label = AgentRules.names[rules.profile];
    const configured = rules.profile !== 'general' || rules.globalText || rules.projectText || rules.blocked.length;
    $('ruleBadge').textContent = configured ? label : '工作规则';
    const title = [activeProject()?.name || '全局', label, rules.blocked.length ? '限制 ' + rules.blocked.length + ' 类工具' : '',
      currentRun() ? '更改从下一轮生效' : ''].filter(Boolean).join(' · ');
    $('openRules').title = title;
    $('openRules').setAttribute('aria-label', '工作规则 · ' + title);
    $('openRules').toggleAttribute('data-configured', Boolean(configured));
    if ($('ruleBadge').dataset.profile === rules.profile) return;
    $('ruleBadge').dataset.profile = rules.profile;
    const row = choices.find(item => item[0] === rules.profile);
    for (const [i, button] of shortcuts.entries()) {
      const [icon, name, prompt] = row.slice(1 + 3 * i);
      button.replaceChildren(workspaceIcon(icon), ' ' + name);
      button.dataset.prompt = prompt;
    }
  }
  function applyMode() {
    const mode = effective().mode;
    $('agent').checked = mode !== 'chat';
    planning = mode === 'plan';
  }
  async function load() {
    const result = await api.agentRules.get();
    base = result.rules;
    steps = result.maxSteps;
    ready = true;
  }
  function read() {
    const blocked = caps.filter(box => box.disabled ? draft.blocked.includes(box.dataset.capability) : !box.checked);
    return { ...(scope && {providerId:$('projectModel').value}), profile, mode:$('ruleMode').value, inheritText:!scope || $('ruleInherit').checked,
      instructions:$('ruleInstructions').value, blocked:blocked.map(box => box.dataset.capability) };
  }
  const snapshot = () => JSON.stringify([read(), $('maxSteps').value]);
  function preview() {
    const value = read();
    const rules = scope ? AgentRules.resolve(base, { agentRules:value, instructions:value.instructions }) : AgentRules.resolve(value);
    for (const button of $('ruleProfiles').children) button.setAttribute('aria-pressed', String(button.dataset.profile === profile));
    $('profileHint').textContent = (profile === 'inherit' ? AgentRules.names[rules.profile] + ' · ' : '') + hints[rules.profile];
    $('ruleInstructions').placeholder = examples[rules.profile];
    $('ruleCount').textContent = value.instructions.length.toLocaleString('zh-CN') + ' / 12,000';
    const parts = [rules.globalText && '全局指令\n' + rules.globalText, rules.projectText && '项目指令\n' + rules.projectText].filter(Boolean);
    $('effectiveRules').textContent = parts.join('\n\n') || '没有自定义指令';
    $('accessSummary').textContent = rules.blocked.length ?
      '已关闭：' + caps.filter(box => rules.blocked.includes(box.dataset.capability)).map(box => box.parentNode.firstChild.firstChild.textContent).join('、') :
      '未额外限制工具，写入和执行仍需确认';
    mark('rules', snapshot() !== initial);
  }
  function models(id = $('projectModel').value, input = $('projectModel')) {
    input.replaceChildren(new Option('沿用全局', ''), ...providers.map(row => new Option(row.name + ' · ' + row.model, row.id)));
    if (id && !providers.some(row => row.id === id)) input.append(new Option('已删除 · 请选择', id));
    input.value = id;
    input.title = (input.selectedOptions[0]?.text || '') + '（仅新会话）';
  }
  $('projectModel').onchange = () => { $('projectModel').title = $('projectModel').selectedOptions[0].text + '（仅新会话）'; };
  function edit(id) {
    scope = id;
    const row = projectFor(id);
    draft = row ? AgentRules.fromProject(row) : base;
    profile = draft.profile;
    $('ruleScope').value = scope;
    $('ruleScope').title = row?.name || '全局默认';
    $('ruleProfiles').replaceChildren();
    for (const [key, icon] of Object.entries({ inherit:'link', general:'blocks', office:'file', code:'code' })) {
      if (!row && key === 'inherit') continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.profile = key;
      button.append(workspaceIcon(icon), names[key]);
      button.onclick = () => { profile = key; preview(); };
      $('ruleProfiles').append(button);
    }
    $('ruleMode').replaceChildren(...Object.entries(modes).map(([key, name]) => new Option(name, key)));
    if (row) $('ruleMode').prepend(new Option('沿用全局 · ' + modes[base.mode], 'inherit'));
    $('ruleMode').value = draft.mode;
    $('projectModelRow').hidden = !row;
    models(draft.providerId || '');
    $('ruleInheritRow').hidden = !row;
    $('ruleInherit').checked = draft.inheritText;
    $('ruleLabel').textContent = row ? '项目指令' : '全局指令';
    $('ruleInstructions').value = draft.instructions;
    $('ruleUsage').textContent = row ? '随本项目请求发送给模型。请勿填写密钥。' :
      '随普通会话发送给模型。项目可以不沿用，定时任务不会发送。请勿填写密钥。';
    $('rulesPreview').open = false;
    $('stepRow').hidden = Boolean(row);
    $('maxSteps').value = steps;
    $('scopeNotice').textContent = row ? '只限制本项目。全局已关闭的工具不能在项目内开启。' :
      '全局关闭的工具对所有项目生效。开启后，项目仍可进一步限制。';
    if (row) {
      const notice = $('scopeNotice').textContent;
      api.policy.status(id).then(policy => {
        if (scope === id && policy.managed) $('scopeNotice').textContent = notice + ' 受管项目还须遵守组织白名单。';
      }).catch(() => { if (scope === id) $('scopeNotice').textContent = notice + ' 无法读取组织策略。'; });
    }
    for (const box of caps) {
      const key = box.dataset.capability;
      box.disabled = Boolean(row && base.blocked.includes(key));
      box.toggleAttribute('data-locked', box.disabled);
      const hint = box.parentNode.querySelector('small');
      hint.dataset.original ??= hint.textContent;
      hint.textContent = (box.disabled ? '全局已关闭 · ' : '') + hint.dataset.original;
      box.checked = !box.disabled && !draft.blocked.includes(key);
    }
    initial = snapshot();
    preview();
  }
  function open(id) {
    $('ruleScope').replaceChildren(new Option('全局默认', ''), ...projects.map(row => new Option('项目 · ' + row.name, row.id)));
    if (ready) edit(projectFor(id)?.id || activeProject()?.id || '');
  }
  $('ruleScope').onchange = async () => {
    const next = $('ruleScope').value;
    $('ruleScope').value = scope;
    if (busy() || next === scope || (dirty('rules') && !await confirmDiscard('当前范围的工作规则与工具权限尚未保存。'))) return;
    edit(next);
    $('settingsBody').scrollTop = 0;
    status('');
  };
  $('rulesFields').oninput = $('accessFields').oninput = preview;
  $('goToAccess').onclick = () => { select('access'); $('accessTab').focus(); };
  $('rulesForm').onsubmit = event => {
    event.preventDefault();
    if (!ready || !draft || busy()) return;
    if (!scope && !$('maxSteps').validity.valid) {
      select('access');
      $('maxSteps').reportValidity();
      return;
    }
    const rules = read();
    run(async () => {
      const previous = effective();
      const result = await api.agentRules.save({ projectId:scope, rules, maxSteps:Number($('maxSteps').value) });
      if (scope) updateProject(result);
      else { base = result.rules; steps = result.maxSteps; }
      edit(scope);
      if (!current && !$('prompt').value && !attachments.length && !missingReferences.length &&
          !skillIds.length && !systemEdits.has(viewKey())) {
        if (previous.mode !== effective().mode) { applyMode(); updateMode(); }
        if (previous.providerId !== effective().providerId) $('modelSelect').value = newChatModel();
        update();
      }
      refresh();
      status((scope ? result.name : '全局') + ' · 已保存，下次请求生效');
    });
  };
  function clear() {
    scope = '';
    draft = initial = null;
    $('ruleInstructions').value = '';
    $('effectiveRules').textContent = '';
    $('rulesPreview').open = false;
  }
  function setupProject(row) {
    const config = row ? AgentRules.fromProject(row) : AgentRules.defaults(true);
    $('projectProfile').replaceChildren(...Object.entries(names).map(([key, name]) =>
      new Option(key === 'inherit' ? name + ' · ' + names[base.profile] : name, key)));
    $('projectProfile').value = config.profile;
    models(config.providerId, $('projectDefaultModel'));
  }
  return { open, refresh, applyMode, load, models, clear, setupProject, ready:() => ready && Boolean(draft) };
}
