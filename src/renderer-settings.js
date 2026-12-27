'use strict';

function createSettingsCenter() {
  const dialog = $('settingsDialog');
  const tabs = [...$('settingsNav').querySelectorAll('[role=tab]')].map(tab => tab.id.slice(0,-3));
  const dirty = page => $(page + 'Tab').hasAttribute('data-dirty');
  let page = 'general', saving = false;
  const rules = createRuleEditor({ select, confirmDiscard, busy:() => saving, dirty, mark, run });
  const mcp = createServerEditor({ mark, run, confirmDiscard });
  const connections = createProviderEditor({ mark, dirty, run, confirmDiscard, reloadModels, busy:() => saving });
  const budget = createBudgetEditor({ dirty, mark, run, confirmDiscard });
  const isRules = () => page === 'rules' || page === 'access';
  function mark(name, changed) {
    $(name + 'Tab').toggleAttribute('data-dirty', changed);
    if (name === 'rules') $('accessTab').toggleAttribute('data-dirty', changed);
    if (!saving && (name === page || (name === 'rules' && isRules()))) status(changed ? '有未保存的更改' : '');
  }
  function confirmDiscard(message, action = '放弃更改', title = '放弃未保存的更改？') {
    const confirm = $('settingsConfirm');
    $('settingsConfirmTitle').textContent = title;
    $('settingsConfirmText').textContent = message;
    $('settingsDiscard').textContent = action;
    confirm.showModal();
    return new Promise(resolve => {
      const finish = result => { confirm.close(); resolve(result); };
      $('settingsKeep').onclick = () => finish(false);
      $('settingsDiscard').onclick = () => finish(true);
      confirm.oncancel = event => { event.preventDefault(); finish(false); };
    });
  }
  function controls() {
    for (const id of ['providerFields', 'providerSubmit', 'addProvider', 'closeSettings', 'settingsQuery', 'saveDiagnostics']) $(id).disabled = saving;
    for (const id of ['ruleScope', 'rulesFields', 'accessFields', 'rulesSubmit']) $(id).disabled = saving || !rules.ready();
    $('mcpFields').disabled = $('mcpSubmit').disabled = saving || !mcp.ready();
    $('budgetFields').disabled = $('budgetSubmit').disabled = saving || !budget.ready();
    for (const btn of dialog.querySelectorAll('#providerList button, #settingsNav button, #settingsResults button')) btn.disabled = saving;
  }
  async function run(action) {
    if (saving) return;
    saving = true;
    controls();
    try { await action(); }
    catch (error) { status(errorMessage(error), true); }
    finally { saving = false; controls(); }
  }
  function select(id) {
    if (saving) return;
    page = id;
    for (const name of tabs) {
      const active = page === name;
      $(name + 'Panel').hidden = !active;
      const tab = $(name + 'Tab');
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if ($(name + 'Submit')) $(name + 'Submit').hidden = !active;
    }
    $('settingsPage').textContent = $(id + 'Tab').textContent.trim();
    $('scopePicker').hidden = $('rulesSubmit').hidden = !isRules();
    $('settingsBody').scrollTop = 0;
    status(dirty(id) ? '有未保存的更改' : '');
    if (!dialog.open) return;
    if (isRules() && !rules.ready()) status('无法读取工作规则。请关闭设置并重试。', true);
    if (id !== 'mcp') $('advancedMcp').open = false;
    if (id === 'provider') {
      const active = $('providerList').querySelector('.active');
      if (active) $('providerList').scrollLeft = Math.max(0, active.offsetLeft - $('providerList').offsetLeft - 4);
    }
    if (id === 'shortcuts') showShortcuts();
    if (id === 'mcp' && !mcp.ready()) return run(mcp.load);
    if (id === 'budget' && !dirty('budget')) return run(budget.load);
  }
  for (const [i, name] of tabs.entries()) {
    const tab = $(name + 'Tab');
    tab.onclick = () => select(name);
    tab.onkeydown = async event => {
      const j = { ArrowUp:i-1, ArrowDown:i+1, ArrowLeft:i-1, ArrowRight:i+1, Home:0, End:tabs.length-1 }[event.key];
      if (j === undefined) return;
      event.preventDefault();
      const next = tabs.at(j % tabs.length);
      await select(next);
      $(next + 'Tab').focus();
    };
  }
  const search = installSettingsSearch(dialog, select);
  async function reloadModels() {
    await refreshProviders();
    budget.reset();
    rules.models();
  }
  async function open(providerId, scopeId) {
    if (locked || dialog.open) return;
    search.clear();
    status('');
    dialog.showModal();
    await run(async () => {
      await reloadModels();
      connections.open(providerId);
      if (!rules.ready()) await rules.load();
      rules.open(scopeId);
      const info = await api.diagnostics.preview();
      $('settingsVersion').textContent = 'v' + info.version;
      $('aboutVersion').textContent = [info.version, {darwin:'macOS', win32:'Windows', linux:'Linux'}[info.platform] || info.platform, info.arch].join(' · ');
    });
    if (!dialog.open) return;
    if (!$('settingsStatus').textContent) await select(page);
    $(page + 'Tab').focus({preventScroll:true});
  }
  async function close() {
    if (saving) return;
    if (tabs.some(dirty) && !await confirmDiscard('关闭设置将丢弃尚未保存的更改。已保存的偏好不受影响。')) return;
    rules.clear();
    mcp.clear();
    connections.clear();
    $('localDiagnostics').open = false;
    for (const tab of tabs) mark(tab, false);
    dialog.close();
  }
  dialog.oncancel = event => { event.preventDefault(); if (!search.clear()) void close(); };
  $('closeSettings').onclick = close;
  for (const [id, target] of Object.entries({settings:'',settingsCompact:'',connectModel:'provider',openRules:'rules'})) {
    $(id).onclick = () => { select(target || (providers.length ? 'general' : 'provider')); void open(); };
  }
  $('localDiagnostics').ontoggle = async () => {
    if (!$('localDiagnostics').open) return;
    try { $('diagnosticsPreview').textContent = JSON.stringify(await api.diagnostics.preview(), null, 2); }
    catch (error) { status(errorMessage(error), true); }
  };
  $('saveDiagnostics').onclick = () => run(async () => {
    const result = await api.diagnostics.save();
    status(result?.verification === 'matched' ? '诊断文件已保存并核验' : result ? '诊断文件已保存' : '已取消保存');
  });
  return { select, open, rules, confirmDiscard };
}

// The index contains only static labels, never the values of forms, addresses,
// instructions or hidden credentials.
function installSettingsSearch(dialog, select) {
  const input = $('settingsQuery'), results = $('settingsResults');
  const entries = [
    ['general','窗口外观','主题 颜色 深色 浅色 theme dark light','#appearance input:checked'],
    ['general','对话背景','光纹 丝结 纯净','#conversationScene'],
    ['general','回复字体','衬线 系统 font','#readingFont'],
    ['general','文字大小','字号','#textSize'],
    ['general','默认模型','新会话 model','#defaultModel'],
    ['general','发送消息','输入 回车 enter','#sendKey'],
    ['general','朗读时插话','语音 打断 麦克风','#voiceInterruption'],
    ['shortcuts','快捷键','键盘 shortcut 按键'],
    ['rules','工作方式','通用 办公协作 代码开发 项目 全局 agent','#ruleProfiles [aria-pressed=true]'],
    ['rules','项目默认模型','模型 项目模型 model','#projectModel'],
    ['rules','新会话模式','任务 计划 对话 只读','#ruleMode'],
    ['rules','自定义指令','项目说明 提示词 全局指令 项目指令 prompt','#ruleInstructions'],
    ['access','读取目录约定','AGENTS.md CLAUDE.md','#cap-guidance'],
    ['access','读取公开网页','联网 网络 web https','#cap-web'],
    ['access','并行分析','子任务 多智能体','#cap-parallel'],
    ['access','修改工作区文件','写入 编辑','#cap-write'],
    ['access','运行终端命令','shell command','#cap-command'],
    ['access','连接 MCP 服务','外部工具','#cap-mcp'],
    ['access','全局基础步数','最大步数 限制 steps','#maxSteps'],
    ['provider','服务预设','自定义 接口 协议 openai anthropic deepseek ollama 通义 gemini','#providerPreset'],
    ['provider','模型 ID','模型列表 获取','#connectionModel'],
    ['provider','接口地址','地址 base url 网关','#connectionUrl'],
    ['provider','API Key','密钥 密码 token apikey','#providerKey'],
    ['provider','流式输出','stream','#connectionStream'],
    ['provider','测试文本对话','连接测试','#testProvider'],
    ['mcp','管理 MCP 服务','添加 配置 服务器 http stdio json','#addServer'],
    ['budget','每日预算','元 上限 限额 额度 费用 消费','#budgetLimit'],
    ['budget','单次费用上界','单价 计费 估算 生图 视频 语音','#budgetBound'],
    ['about','版本与本机数据','隐私 环境 版本号'],
    ['about','诊断文件','导出 日志','#localDiagnostics summary']
  ];
  $('findSettingsKey').textContent = mac ? '⌘F' : 'Ctrl F';
  function clear() {
    const active = Boolean(input.value);
    input.value = '';
    results.replaceChildren();
    results.hidden = true;
    $('settingsNav').hidden = false;
    return active;
  }
  input.oninput = () => {
    const query = input.value.toLowerCase().trim();
    if (!query) return clear();
    results.replaceChildren();
    results.hidden = false;
    $('settingsNav').hidden = true;
    for (const [page, label, words, selector] of entries) {
      if (selector === '#voiceInterruption' && $('voiceInterruptionSetting').hidden) continue;
      const title = $(page + 'Tab').textContent;
      const index = (title + ' ' + label + ' ' + words).toLowerCase();
      if (query.split(/\s+/).some(word => !index.includes(word))) continue;
      const button = document.createElement('button');
      const note = document.createElement('small');
      note.textContent = title;
      button.append(label, note);
      button.onclick = async () => {
        clear();
        await select(page);
        let target = selector && document.querySelector(selector);
        if (target?.closest('[hidden]')) {
          status(selector === '#projectModel' ? '请在右上角选择一个项目，再设置该项目的默认模型。' :
            '基础步数是全局设置，请在右上角选择「全局默认」。');
          target = $('ruleScope');
        }
        if (!target || target.matches(':disabled')) target = $(page + 'Tab');
        target.focus({ preventScroll:true });
        target.closest('label, .option-row')?.scrollIntoView({block:'nearest'});
        target.scrollIntoView({block:'nearest'});
      };
      results.append(button);
    }
    if (!results.childElementCount) {
      const tip = document.createElement('p');
      tip.textContent = '未找到设置，请换个关键词';
      results.append(tip);
    }
    results.scrollTop = 0;
  };
  dialog.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault(); input.focus(); input.select();
    } else if (event.key === 'Escape' && input.value) {
      event.preventDefault(); clear(); input.focus();
    } else if (event.key === 'Enter' && event.target === input) {
      event.preventDefault(); results.querySelector('button')?.click();
    } else if ((event.target === input || results.contains(event.target)) && ['ArrowDown','ArrowUp'].includes(event.key)) {
      event.preventDefault();
      const list = [input, ...results.querySelectorAll('button')];
      list.at((list.indexOf(event.target) + (event.key === 'ArrowUp' ? -1 : 1)) % list.length).focus();
    }
  });
  return { clear };
}

function showShortcuts() {
  const mod = mac ? '⌘' : 'Ctrl';
  const panel = $('shortcutsPanel');
  panel.replaceChildren();
  for (const [title, rows] of [
    ['对话与设置', [['新建会话',mod,'N'],['搜索会话',mod,'K'],['切换模型',mod,'Shift','M'],
      ['发送消息',...(prefs.sendKey === 'modifier' ? [mod] : []),'Enter'],['换行','Shift','Enter'],
      ['打开设置',mod,','],['在设置中搜索',mod,'F']]],
    ['项目与代码', [['打开文件夹',mod,'O'],['快速打开文件',mod,'P'],['搜索项目内容',mod,'Shift','F'],
      ['保存打开的文件',mod,'S'],['显示或隐藏终端','Ctrl','`']]]
  ]) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    panel.append(heading);
    for (const [label, ...keys] of rows) {
      const line = document.createElement('div'), combo = document.createElement('span');
      line.className = 'shortcut-line';
      for (const key of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = key;
        combo.append(kbd);
      }
      line.append(label, combo);
      panel.append(line);
    }
  }
}

function createProviderEditor({ run, dirty, mark, confirmDiscard, reloadModels, busy }) {
  const form = $('providerForm');
  const field = key => form.elements.namedItem(key);
  let editing, baseline;
  const presets = {
    openai:['OpenAI','openai-compatible','https://api.openai.com/v1'],
    anthropic:['Anthropic','anthropic','https://api.anthropic.com/v1'],
    deepseek:['DeepSeek','openai-compatible','https://api.deepseek.com/v1'],
    gemini:['Gemini','openai-compatible','https://generativelanguage.googleapis.com/v1beta/openai'],
    qwen:['通义千问','openai-compatible','https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ollama:['Ollama','ollama','http://127.0.0.1:11434/v1']
  };
  function draft() {
    const value = { id:editing };
    for (const key of ['name','kind','model','baseUrl','apiKey','stream','clearKey']) {
      const input = field(key);
      value[key] = input.type === 'checkbox' ? input.checked : input.value.trim();
    }
    return value;
  }
  function renderList() {
    const list = $('providerList');
    list.replaceChildren();
    for (const provider of providers.filter(row => !row.connectionId)) {
      const button = document.createElement('button');
      button.className = 'provider-choice' + (editing === provider.id ? ' active' : '');
      button.setAttribute('aria-pressed', String(editing === provider.id));
      const model = document.createElement('small');
      model.textContent = provider.model;
      button.append(provider.name, model);
      button.title = provider.name + ' · ' + provider.model;
      button.onclick = () => { if (editing !== provider.id) void switchTo(provider); };
      list.append(button);
    }
    const active = list.querySelector('.active');
    if (active) list.scrollLeft = Math.max(0, active.offsetLeft - list.offsetLeft - 4);
  }
  function edit(provider, selected) {
    editing = provider?.id || null;
    form.reset();
    $('availableModels').replaceChildren();
    if (provider) {
      for (const key of ['name','kind','baseUrl','model']) field(key).value = provider[key] ?? '';
      $('providerPreset').value = Object.keys(presets).find(key => presets[key][1] === provider.kind && presets[key][2] === provider.baseUrl) || '';
    }
    field('stream').checked = provider?.stream !== false;
    const aliases = providers.filter(row => provider && row.connectionId === provider.id);
    $('connectionModels').hidden = !aliases.length;
    $('connectionModels').textContent = (selected?.connectionId ? '当前模型：' + selected.model + '。' : '') +
      '共用此连接的其他模型：' + aliases.map(row => row.model).join('、');
    $('providerFormTitle').textContent = provider ? '连接详情' : '添加模型连接';
    $('keyStatus').textContent = provider?.hasKey ? '密钥已加密保存，留空可保留。' : '密钥保存在本机。无需密钥的服务可留空。';
    $('providerKey').placeholder = provider?.hasKey ? '已保存，输入新密钥可替换' : '输入服务商提供的密钥';
    $('clearKeyRow').hidden = !provider?.hasKey;
    $('deleteProvider').hidden = !editing;
    baseline = JSON.stringify(draft());
    mark('provider', false);
    renderList();
  }
  async function switchTo(provider) {
    if (busy() || (dirty('provider') && !await confirmDiscard('此连接的修改尚未保存。'))) return;
    edit(provider);
    if (!provider) $('connectionName').focus();
    else $('providerList').querySelector('.active')?.focus({preventScroll:true});
  }
  function open(id) {
    const active = providers.find(row => row.id === id) || selectedProvider();
    edit(providers.find(row => row.id === (active?.connectionId || active?.id)) || providers[0], active);
  }
  function changed() { mark('provider', JSON.stringify(draft()) !== baseline); }
  form.oninput = changed;
  $('providerPreset').onchange = () => {
    const preset = presets[$('providerPreset').value];
    if (!preset) return;
    if (field('kind').value !== preset[1] || field('baseUrl').value !== preset[2]) {
      field('apiKey').value = '';
      $('availableModels').replaceChildren();
    }
    [field('name').value, field('kind').value, field('baseUrl').value] = preset;
    changed();
    status('已填充服务地址，请核对模型 ID 和密钥。');
  };
  for (const key of ['baseUrl','kind']) field(key).addEventListener('input', () => {
    $('providerPreset').value = '';
    $('availableModels').replaceChildren();
    if (field('apiKey').value) {
      field('apiKey').value = '';
      status('地址或协议已改变，请为新地址重新输入密钥。');
    }
  });
  $('addProvider').onclick = () => switchTo();
  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      const data = draft();
      if (data.clearKey && data.apiKey) throw Error('请取消清除密钥，或留空新的 API Key。');
      if (dirty('budget')) throw Error('请先保存用量与预算的更改。');
      status('正在保存…');
      const id = await api.providers.save(data);
      await reloadModels();
      edit(providers.find(row => row.id === id));
      status('模型配置已保存。');
    });
  };
  $('testProvider').onclick = () => run(async () => {
    status('正在用当前表单测试文本对话…');
    status(plain(await api.providers.test(draft())));
  });
  $('fetchModels').onclick = async () => {
    await run(async () => {
      status('正在读取当前连接的模型目录…');
      const models = await api.providers.models(draft());
      $('availableModels').replaceChildren(...models.map(name => new Option(name,name)));
      status('已获取 ' + models.length + ' 个模型，可在模型 ID 中输入或选择。');
    });
    if ($('availableModels').childElementCount) field('model').focus();
  };
  $('deleteProvider').onclick = async () => {
    if (!editing || busy()) return;
    if (dirty('budget')) return status('请先保存用量与预算的更改。', true);
    const affected = new Set(providers.filter(row => (row.connectionId || row.id) === editing).map(row => row.id));
    const count = projects.filter(row => affected.has(row.agentRules?.providerId)).length;
    const message = '将移除此连接及其关联模型，原有会话会保留。' + (count ? count + ' 个项目需要重新选择默认模型。' : '');
    if (!await confirmDiscard(message, '删除连接', '删除「' + providers.find(row => row.id === editing).name + '」？')) return;
    await run(async () => {
      await api.providers.delete(editing);
      await reloadModels();
      edit(providers[0]);
      status('已删除连接。');
    });
  };
  return { open, clear() { form.reset(); $('availableModels').replaceChildren(); } };
}

function createBudgetEditor({ mark, dirty, run, confirmDiscard }) {
  const selection = () => ({id:$('budgetModel').value,operation:$('budgetOperation').value});
  let ready = false, loaded;
  function reset() {
    const previous = $('budgetModel').value;
    $('budgetModel').replaceChildren(...providers.map(row => new Option(row.name + ' · ' + row.model,row.id)));
    if (providers.some(row => row.id === previous)) $('budgetModel').value = previous;
    if (!dirty('budget')) ready = false;
    for (const id of ['budgetModel','budgetOperation','budgetEstimate','budgetBound']) $(id).disabled = !providers.length;
  }
  async function load() {
    ready = false;
    const next = selection();
    const info = await api.budget.get(next);
    $('budgetLimit').value = info.limit == null ? '' : info.limit / 100;
    $('budgetEstimate').value = info.estimate == null ? '' : info.estimate / 100;
    $('budgetBound').value = info.bound == null ? '' : info.bound / 100;
    $('budgetUsage').textContent = info.day + ' · 已预留 ¥' + (info.reserved/100).toFixed(2) + ' · ' + info.count + ' 次预算内提交 · ' +
      (info.samples ? '参考估算 ¥' + (info.estimated/100).toFixed(2) + '（覆盖 ' + info.samples + ' 次）' : '暂无费用估算');
    loaded = next;
    ready = true;
    mark('budget', false);
  }
  $('budgetFields').oninput = event => { if (event.target.tagName === 'INPUT') mark('budget', true); };
  for (const id of ['budgetModel','budgetOperation']) $(id).onchange = async () => {
    if (dirty('budget') && !await confirmDiscard('当前模型和操作的预算更改尚未保存。')) {
      $('budgetModel').value = loaded.id;
      $('budgetOperation').value = loaded.operation;
      return;
    }
    await run(load);
  };
  $('budgetForm').onsubmit = event => {
    event.preventDefault();
    if (!ready) return;
    const cents = id => $(id).value === '' ? null : Math.round(Number($(id).value) * 100);
    const input = {...selection(),limit:cents('budgetLimit'),bound:cents('budgetBound'),estimate:cents('budgetEstimate')};
    run(async () => {
      await api.budget.save(input);
      await load();
      status('本地预算已保存。');
    });
  };
  return { load, reset, ready:() => ready };
}
