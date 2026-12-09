'use strict';

let generationKind = 'image';
let generationRequestId = '';
let generationHistory = [];
const generationQueue = [];
let runningCreation = null;
const activeThreads = { image: crypto.randomUUID(), video: crypto.randomUUID(), audio: crypto.randomUUID() };
const creationDrafts = new Map();
const draftPrefix = 'xiaoxiao-creation-draft:';
const unsavedAssets = new Map();
const capabilityCache = new Map();
const creationThread = row => row.threadId || row.id;
const activeThread = () => activeThreads[generationKind];
const currentTurns = () => generationHistory.filter(row => row.kind === generationKind && creationThread(row) === activeThread()).reverse();
const isCompleted = row => !row.state || row.state === 'done';

const generationTabs = {
  image: ['generationTabImage', 'generationPanelImage'],
  video: ['generationTabVideo', 'generationPanelVideo'],
  audio: ['generationTabAudio', 'generationPanelAudio']
};
const generationLabels = { image: '生图', video: '生视频', audio: '语音' };
const generationPromptLabels = { image: '画面描述', video: '视频描述', audio: '朗读文本' };
const generationPlaceholders = {
  image: '描述想生成的画面、构图、光线与细节…',
  video: '描述主体动作、镜头运动、场景变化和节奏…',
  audio: '输入想听到的文字…'
};
const generationStorageKey = 'xiaoxiao-generation-history-v1';
const localVoiceId = 'macos-system-speech';
function isLocalVoice(kind, providerId) {
  return api.platform === 'darwin' && kind === 'audio' && providerId === localVoiceId;
}
const generationPresets = {
  image: [],
  video: [
    ['电影镜头', '电影感短片，主体动作自然连贯，镜头缓慢推进，光线有层次，结尾留白'],
    ['产品展示', '产品展示短片，环绕镜头，细节特写，材质反光真实，节奏克制而高级'],
    ['自然风光', '自然风光短片，云雾和水面缓慢流动，镜头平稳，保留真实环境光变化'],
    ['社交竖屏', '竖屏短片，开场主体明确，动作节奏鲜明，镜头稳定，画面简洁易读']
  ],
  audio: [
    ['温柔旁白', '你好，欢迎来到这里。接下来的时间，我们一起开启一段新的探索。'],
    ['明快讲解', '先从最简单的一步开始。跟着节奏，很快就能掌握关键方法。'],
    ['沉浸叙事', '午后的风穿过窗边，带来一阵安静的香气。她合上书，决定去看看远方。'],
    ['产品播报', '为你的日常带来更简单、自然的体验。轻轻一步，开始发现新的可能。']
  ]
};

// Store media separately so opening the history rail reads only the metadata.
const creationDatabase = new Promise((resolve, reject) => {
  const request = indexedDB.open('xiaoxiao-creations', 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('records', { keyPath: 'id' });
    request.result.createObjectStore('media');
  };
  request.onerror = () => reject(request.error);
  request.onsuccess = () => resolve(request.result);
});

async function archiveOperation(mode, operation) {
  const db = await creationDatabase;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['records', 'media'], mode);
    const result = operation(tx.objectStore('records'), tx.objectStore('media'));
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = () => reject(tx.error || Error('创作记录写入失败'));
  });
}

const previewedRoutes = new Set();
function mediaRoute(kind, fields, editing) {
  const read = key => fields['generation' + generationCapitalized(kind) + key];
  const row = providers.find(option => option.id === read('Model'));
  if (!row || read('Options')?.trim()) return null;
  return JSON.stringify([kind, row.id, row.kind, row.baseUrl, row.model, Boolean(editing),
    editing ? read('EditEndpoint') || '/images/edits' : read('Endpoint'),
    read('PollEndpoint') || '', read('ContentEndpoint') || '']);
}
function updateMediaEvidence() {
  const kind = generationKind;
  const fields = captureFields();
  const modelId = generationModelId();
  const local = isLocalVoice(kind, generationModelId());
  const route = mediaRoute(kind, fields, creationDrafts.get(activeThread())?.reference);
  const note = $('generationEvidence');
  note.textContent = !generationModelId() ? '请选择已保存的模型，或从服务商目录添加。' : local ? 'Mac 系统语音 · 本机处理' :
    previewedRoutes.has(route) ? '此模型与接口在本机有可预览的作品' : '此模型与接口的预览能力未验证';
  if (!modelId || local) return;
  const operation = kind + '.generate';
  const key = JSON.stringify([modelId, providers.find(row => row.id === modelId)?.baseUrl, operation]);
  const append = rows => {
    if (generationKind !== kind || generationModelId() !== modelId) return;
    const latest = rows.at(-1);
    if (!latest) return;
    const time = new Date(latest.at).toLocaleString('zh-CN', {hour12:false});
    const params = Object.entries(latest.requested || {}).map(([name,value]) => name + ' ' + value).join(' · ');
    const output = latest.output?.width && latest.output?.height ? '实收 ' + latest.output.width + ' × ' + latest.output.height
      : latest.output?.mimeType ? '实收 ' + latest.output.mimeType : '';
    const detail = latest.outcome === 'observed' ? ['本连接实测', params, output].filter(Boolean).join(' · ')
      : latest.outcome === 'http_rejected' ? '本连接收到 HTTP ' + latest.httpStatus + ' 拒绝，未推断具体原因'
      : latest.outcome === 'transport_unknown' ? '提交后无响应，结果未知'
      : latest.outcome === 'accepted' ? '服务接受请求，尚无可核实输出' : '提交记录等待响应';
    note.textContent += ' · ' + detail + ' · ' + time;
  };
  let cached = capabilityCache.get(key);
  if (cached?.rows && cached.expires > Date.now()) { append(cached.rows); return; }
  if (cached?.promise && cached.expires > Date.now()) return;
  cached = {expires:Date.now() + 3000};
  cached.promise = api.providers.capabilityEvidence({id:modelId, operation}).catch(() => []).then(rows => {
    cached.rows = rows;
    append(rows);
    return rows;
  });
  capabilityCache.set(key,cached);
}
async function recordMediaPreview(id) {
  const item = generationHistory.find(row => row.id === id);
  if (!item?.route || previewedRoutes.has(item.route)) return;
  previewedRoutes.add(item.route);
  item.previewed = true;
  updateMediaEvidence();
  try { await archiveOperation('readwrite', records => records.put(item)); }
  catch { /* The preview remains observable in this window. */ }
}

let historyLoaded = false;
(async () => {
  const previous = localStorage.getItem(generationStorageKey);
  if (previous) {
    const rows = JSON.parse(previous);
    await archiveOperation('readwrite', (records, media) => {
      for (const { result, ...row } of rows) {
        records.put(row);
        if (result) media.put(result.assets || [result], row.id);
      }
    });
    localStorage.removeItem(generationStorageKey);
  }
  generationHistory = await archiveOperation('readonly', records => records.getAll());
  generationHistory.sort((a, b) => b.createdAt - a.createdAt);
  for (const row of generationHistory) if (isCompleted(row) && row.previewed && row.route) previewedRoutes.add(row.route);
  const receipts = await api.generation.receipts();
  const delivered = generationHistory.filter(row => row.state === 'done' && receipts[row.id]);
  if (delivered.length) await api.generation.forget(delivered.map(row => row.id));
  for (const row of generationHistory) {
    if (row.state !== 'done' && receipts[row.id]) {
      if (row.receipt === receipts[row.id] && ['stopped','failed'].includes(row.state)) continue;
      row.receipt = receipts[row.id];
      row.state = row.receipt === 'failed' ? 'failed' : 'stopped';
      row.status = mediaRecoveryText(row);
      await archiveOperation('readwrite', records => records.put(row));
    } else if (['running', 'queued'].includes(row.state)) {
      if (['image','video'].includes(row.kind) && row.state === 'running' && !row.tracksSubmission) row.receipt = 'unknown';
      row.status = row.receipt ? mediaRecoveryText(row) : row.state === 'queued' || row.tracksSubmission
        ? '任务尚未提交，可重新生成。' : '上次生成已中断，可以重新生成。';
      row.state = 'stopped';
      await archiveOperation('readwrite', records => records.put(row));
    }
  }
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(draftPrefix)) continue;
    try {
      const draft = JSON.parse(localStorage.getItem(key));
      if (Object.hasOwn(generationTabs, draft.kind) && typeof draft.text === 'string') creationDrafts.set(key.slice(draftPrefix.length), draft);
    } catch { /* Ignore individual unreadable drafts. */ }
  }
  await pruneImportedReferences();
  renderGenerationHistory();
})().catch(error => { $('generationStatus').textContent = errorMessage(error); }).finally(() => {
  historyLoaded = true;
  updateGenerationComposer();
});

function panelFields(kind = generationKind) {
  return [...$(generationTabs[kind][1]).querySelectorAll('input, select, textarea')];
}

function routeField(field) { return field.id.endsWith('Endpoint'); }

function routePreferenceKey(kind) {
  const row = providers.find(p => p.id === generationModelId(kind));
  return row && 'xiaoxiao-studio-routes:' + JSON.stringify([kind, row.id, row.baseUrl, row.model]);
}

function applyStudioRoutes(kind) {
  const key = routePreferenceKey(kind);
  if (!key) return;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    for (const field of panelFields(kind).filter(routeField)) {
      if (typeof saved?.[field.id] === 'string') field.value = saved[field.id];
    }
  } catch { /* A damaged preference should not block the studio. */ }
}

function rememberStudioRoutes(kind) {
  const key = routePreferenceKey(kind);
  if (key) {
    const values = panelFields(kind).filter(routeField).map(field => [field.id, field.value]);
    localStorage.setItem(key, JSON.stringify(Object.fromEntries(values)));
  }
}

function restoreFields(row) {
  const modelField = 'generation' + generationCapitalized(row.kind) + 'Model';
  const sameModel = generationModelId(row.kind) === row.fields?.[modelField];
  for (const field of panelFields(row.kind)) {
    if (field.id.endsWith('Model')) continue; // The studio owns its model across threads.
    if (!sameModel && (routeField(field) || field.id.endsWith('Options'))) {
      field.value = field.defaultValue;
      continue;
    }
    const value = row.fields?.[field.id];
    if (value !== undefined) field.value = value;
  }
  applyStudioRoutes(row.kind);
  if (row.kind === 'image') syncImageSettings(sameModel ? row.fields : {});
}

function saveCreationDraft() {
  const id = activeThread();
  const draft = creationDrafts.get(id) || { kind: generationKind };
  const text = generationPromptElement().value;
  if (text.trim() && draft.text !== text) draft.updatedAt = Date.now();
  draft.text = text;
  draft.fields = captureFields();
  creationDrafts.set(id, draft);
  try {
    if (draft.text.trim() || draft.editing || draft.reference || draft.creative) localStorage.setItem(draftPrefix + id, JSON.stringify(draft));
    else localStorage.removeItem(draftPrefix + id);
  } catch (error) { $('generationStatus').textContent = '草稿暂时只能在本窗口找回 · ' + errorMessage(error); }
}

function generationCapitalized(kind = generationKind) {
  return kind[0].toUpperCase() + kind.slice(1);
}

function generationPromptElement() {
  return document.querySelector('#generationImagePrompt, #generationVideoPrompt, #generationAudioPrompt');
}

function generationModelId(kind = generationKind) {
  return $(`generation${generationCapitalized(kind)}Model`).value;
}

function generationHistoryIcon(kind) {
  return kind === 'image' ? 'image' : kind === 'video' ? 'film' : 'audio';
}

function formatGenerationDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '刚刚';
  const now = new Date();
  if (now.toDateString() === date.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function renderConversationCreations() {
  const owner = current && 'conversation:' + current.id;
  const rows = owner ? generationHistory.filter(item => item.creative?.scope === owner) : [];
  const list = $('conversationCreationList');
  const revision = JSON.stringify(rows.map(item => [item.id,item.state]));
  if (list.dataset.revision === revision) return;
  list.dataset.revision = revision;
  const states = {queued:'等待中',running:'进行中',done:'已完成',failed:'失败',stopped:'已停止'};
  list.replaceChildren(...rows.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet';
    button.dataset.requestId = item.id;
    button.textContent = (item.kind === 'video' ? '视频' : '旁白') + ' · ' + (states[item.state] || '待核对') + ' · ' + item.prompt.slice(0,36);
    button.title = '打开原任务 ' + item.id;
    button.onclick = () => {
      $('openGenerationStudio').click();
      setGenerationTab(item.kind,creationThread(item));
      const turn = $('creation-' + item.id);
      if (turn) {turn.tabIndex = -1; turn.focus(); turn.scrollIntoView({block:'nearest'});}
    };
    return button;
  }));
  $('conversationCreations').hidden = !rows.length;
  syncTaskPane();
}
window.addEventListener('xiaoxiao:view-changed', renderConversationCreations);
function renderGenerationHistory() {
  renderConversationCreations();
  const list = $('generationHistory');
  list.replaceChildren();
  const groups = new Map();
  for (const item of generationHistory) {
    const key = creationThread(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const [id, draft] of creationDrafts) {
    if ((draft.text.trim() || draft.editing || draft.reference) && !groups.has(id)) groups.set(id, []);
  }
  if (!groups.size) {
    const empty = document.createElement('p');
    empty.className = 'generation-history-empty';
    empty.textContent = '还没有创作记录';
    list.append(empty);
    return;
  }
  const latest = ([id, items]) => Math.max(creationDrafts.get(id)?.updatedAt || 0, items[0]?.createdAt || 0);
  for (const [id, items] of [...groups].sort((a, b) => latest(b) - latest(a))) {
    const draft = creationDrafts.get(id);
    const kind = items[0]?.kind || draft.kind;
    const name = items.at(-1)?.prompt || draft.text || draft.reference?.label || '未命名草稿';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'generation-history-item';
    button.dataset.thread = id;
    button.dataset.rounds = items.length;
    button.title = name;
    const icon = workspaceIcon(generationHistoryIcon(kind));
    const body = document.createElement('span');
    body.className = 'generation-history-copy';
    const title = document.createElement('strong');
    title.textContent = name;
    const meta = document.createElement('small');
    const summary = draft?.text.trim() || draft?.editing || draft?.reference ? '草稿' : items.length + ' 轮';
    meta.textContent = [generationLabels[kind], summary, formatGenerationDate(latest([id, items]))].join(' · ');
    body.append(title, meta);
    button.append(icon, body);
    button.setAttribute('aria-current', String(activeThread() === id));
    button.onclick = () => { setGenerationTab(kind, id); generationPromptElement().focus(); };
    list.append(button);
  }
}

function updateDraftEntry() {
  const draft = creationDrafts.get(activeThread());
  const button = $('generationHistory').querySelector('[aria-current="true"]');
  if (!button || button.dataset.thread !== activeThread() || !draft.text.trim()) {
    renderGenerationHistory();
    return;
  }
  if (button.dataset.rounds === '0') {
    button.querySelector('strong').textContent = button.title = draft.text;
  }
  button.querySelector('small').textContent = [generationLabels[generationKind], '草稿', formatGenerationDate(draft.updatedAt)].join(' · ');
  if (button.previousElementSibling) $('generationHistory').prepend(button);
}

let referenceSelection = 0;
let importingReference = null;
function setGenerationTab(kind, threadId = activeThreads[kind]) {
  if (generationPromptElement() && generationPromptElement().dataset.ready) saveCreationDraft();
  ++referenceSelection;
  generationKind = kind;
  activeThreads[kind] = threadId;
  const turns = currentTurns();
  const draft = creationDrafts.get(threadId);
  const fields = draft?.fields || turns.at(-1)?.fields;
  resetParameterFields(kind);
  if (fields) restoreFields({ kind, fields });
  else {
    applyStudioRoutes(kind);
    if (kind === 'image') syncImageSettings({});
  }
  for (const [name, [tab, panel]] of Object.entries(generationTabs)) {
    $(tab).setAttribute('aria-selected', String(name === kind));
    $(tab).tabIndex = name === kind ? 0 : -1;
    $(panel).hidden = name !== kind;
  }
  const prompt = generationPromptElement();
  if (prompt && prompt.id !== `generation${generationCapitalized(kind)}Prompt`) {
    prompt.id = `generation${generationCapitalized(kind)}Prompt`;
  }
  $('generationPromptFieldLabel').htmlFor = prompt.id;
  prompt.dataset.ready = 'true';
  prompt.value = draft?.text || '';
  $('generationPromptLabel').textContent = generationPromptLabels[kind];
  $('generationPromptCount').textContent = `${prompt?.value.length || 0} / 8,000`;
  $('generationTypeLabel').textContent = generationLabels[kind];
  void refreshCreativeWorkflow();
  $('generationStatus').textContent = runningCreation?.item.threadId === threadId ? runningCreation.status || '正在生成…' : '';
  prompt.placeholder = generationPlaceholders[kind];
  $('generationPreset').hidden = kind === 'image';
  $('generationFocus').setAttribute('aria-label', `专注${generationLabels[kind]}画布`);
  $('generationPromptEnhance').hidden = kind !== 'video';
  updateGenerationComposer();
  renderGenerationResult();
  renderGenerationPresets();
  renderGenerationHistory();
}

// A link is created only by adopting a poster or selecting a specific finished video.
let creativeView = null;
let creativeRevision = 0;
let videoReview = null;
const creativeDialog = $('creativeVideoConfirm');
function creativeLink() {
  return creationDrafts.get(activeThread())?.creative || currentTurns().at(-1)?.creative || null;
}
function creativeOwner() {
  return current?.id ? 'conversation:' + current.id : selectedProjectId ? 'project:' + selectedProjectId : 'home';
}
function renderCreativeWorkflow() {
  const link = creativeLink();
  const visible = link && link.scope === creativeOwner();
  $('creativeWorkflowCard').hidden = !visible;
  if (!visible) return;
  const workflow = creativeView?.workflow;
  const ready = workflow && link.workflowId === workflow.id && link.posterHash === workflow.poster.sha256;
  const video = workflow?.video.latest;
  const videoReady = ready && workflow.narration.ready;
  $('creativeWorkflowTitle').textContent = workflow?.poster.title || '读取海报…';
  $('creativeWorkflowMeta').textContent = workflow ? '海报 v' + workflow.poster.number + ' · ' + workflow.poster.width + ' × ' + workflow.poster.height : '';
  const labels = {completed:'已收到视频',accepted:'已收到响应',submitting:'正在提交',failed:'请求失败',unknown:'提交结果未知',canceled:'已取消'};
  const status = !workflow ? '正在读取已采纳版本' : !ready ? '海报版本已更新，请从新预览继续' :
    video && workflow.video.current ? labels[video.state] : '已采纳海报，等待确认视频';
  $('creativeWorkflowStatus').textContent = status + (workflow?.narration.current ? ' · 旁白已收到' : '');
  $('creativeWorkflowVoice').hidden = generationKind !== 'video';
  $('creativeWorkflowVoice').disabled = !videoReady;
  $('creativeWorkflowVoice').textContent = '制作旁白';
  $('creativeWorkflowPoster').disabled = !ready;
  const image = $('creativeWorkflowArt');
  if (ready && creativeView.source) {
    if (image.getAttribute('src') !== creativeView.source) image.src = creativeView.source;
    image.hidden = false;
  } else { image.hidden = true; image.removeAttribute('src'); }
}
async function refreshCreativeWorkflow() {
  const token = ++creativeRevision;
  creativeView = null;
  renderCreativeWorkflow();
  const link = creativeLink();
  if (!link || link.scope !== creativeOwner()) return;
  try {
    const rows = await api.proof.creativeList({scopeKey:link.scope, brief:link.brief});
    const workflow = rows.find(row => row.id === link.workflowId);
    if (!workflow) throw Error('找不到这份已采纳海报');
    const source = await api.proof.creativePoster({workflowId:workflow.id,scopeKey:link.scope,posterHash:workflow.poster.sha256});
    if (token !== creativeRevision) return;
    creativeView = {workflow,source};
    renderCreativeWorkflow();
  } catch (error) {
    if (token === creativeRevision) $('creativeWorkflowStatus').textContent = errorMessage(error);
  }
}
function openCreativeDraft(kind, link, prompt) {
  setGenerationTab(kind,crypto.randomUUID());
  generationPromptElement().value = prompt;
  creationDrafts.set(activeThread(), {kind,creative:link});
  saveCreationDraft();
  updateGenerationComposer();
  renderGenerationHistory();
  void refreshCreativeWorkflow();
  generationPromptElement().focus();
}
window.xiaoxiaoCreativeWorkflow = {activate(workflow) {
  if (presence.isHome()) presence.showWorkspace();
  $('openGenerationStudio').click();
  openCreativeDraft('video', {workflowId:workflow.id,scope:workflow.scope,brief:workflow.brief,posterHash:workflow.poster.sha256,stage:'video'},
    workflow.poster.title + '\n' + workflow.poster.body);
}};
window.addEventListener('xiaoxiao:view-changed', () => { if (creativeLink()) void refreshCreativeWorkflow(); });
function reviewCreativeVideo(prompt, fields, parentId) {
  const link = creativeLink();
  const model = providers.find(row => row.id === fields.generationVideoModel);
  if (!link || !model || !prompt.trim() || creativeDialog.open) return false;
  if (creativeOwner() !== link.scope || creativeView?.workflow.poster.sha256 !== link.posterHash) {
    $('generationStatus').textContent = '请核对海报来源后重新提交';
    return false;
  }
  const workflow = creativeView.workflow;
  const send = {...link,confirmed:true,baseUrl:model.baseUrl,model:model.model,endpoint:fields.generationVideoEndpoint || '/videos',
    referenceField:fields.generationVideoReferenceField || 'input_reference'};
  videoReview = {thread:activeThread(),prompt,fields,parentId,send};
  $('creativeVideoConfirmSummary').textContent = [workflow.poster.title + ' · v' + workflow.poster.number,
    new URL(model.baseUrl).host + ' · ' + model.model + ' · ' + send.endpoint,
    fields.generationVideoDuration + ' 秒 · ' + fields.generationVideoAspect, prompt].join('\n');
  $('creativeVideoConfirmCheck').checked = false;
  $('submitCreativeVideo').disabled = true;
  $('creativeVideoConfirmStatus').textContent = '';
  creativeDialog.showModal();
  $('cancelCreativeVideo').focus();
  return false;
}
$('creativeVideoConfirmCheck').onchange = () => { $('submitCreativeVideo').disabled = !$('creativeVideoConfirmCheck').checked; };
$('cancelCreativeVideo').onclick = () => creativeDialog.close();
creativeDialog.addEventListener('close', () => {videoReview = null; generationPromptElement().focus();});
$('creativeVideoConfirmForm').onsubmit = event => {
  event.preventDefault();
  if (!videoReview || !$('creativeVideoConfirmCheck').checked) return;
  const {thread,prompt,fields,parentId,send} = videoReview;
  if (thread !== activeThread() || send.scope !== creativeOwner() || send.posterHash !== creativeLink()?.posterHash) {
    $('creativeVideoConfirmStatus').textContent = '海报或项目已改变，请重新打开确认窗口。'; return;
  }
  if (enqueueCreation(prompt,fields,parentId,null,null,null,send)) {
    creativeDialog.close(); generationPromptElement().value = ''; saveCreationDraft(); updateGenerationComposer();
  }
};
$('creativeWorkflowVoice').onclick = () => {
  const flow = creativeView?.workflow;
  if (!flow?.narration.ready) return;
  const {scope,brief,workflowId,posterHash} = creativeLink();
  openCreativeDraft('audio',{scope,brief,workflowId,posterHash,stage:'voiceover',videoRequestId:flow.video.latest.requestId},flow.poster.voice);
};
$('creativeWorkflowPoster').onclick = async () => {
  if (!creativeView) return;
  try {
    const {source,workflow} = creativeView;
    const saved = await api.generation.save({data:source.split(',')[1],mimeType:'image/png',filename:workflow.brief+'-v'+workflow.poster.number+'.png',kind:'image'});
    $('creativeWorkflowStatus').textContent = saved?.verification === 'matched' ? '海报已保存并通过回读核验' : saved ? '海报已保存，内容待核验' : '已取消保存';
  } catch(error) { $('creativeWorkflowStatus').textContent = errorMessage(error); }
};

function renderGenerationPresets() {
  const menu = $('generationPresetMenu');
  menu.replaceChildren();
  for (const [name, text] of generationPresets[generationKind]) {
    const button = document.createElement('button');
    button.type = 'button';
    const title = document.createElement('strong');
    title.textContent = name;
    const description = document.createElement('small');
    description.textContent = text;
    button.append(title, description);
    button.onclick = () => {
      const prompt = generationPromptElement();
      prompt.value = (prompt.value.trim() ? `${prompt.value.trim()}\n\n${text}` : text).slice(0, 8000);
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      menu.hidePopover();
      prompt.focus();
    };
    menu.append(button);
  }
}

// Names are a discovery aid, never evidence that a route works.
const studioModelNames = {
  image: /gpt-image|dall-e|seedream|imagen|flux|image-preview/i,
  video: /sora|veo|kling|seedance|wan[-_.]?(?:2|video)|hailuo/i,
  audio: /(?:^|[-_/.])tts(?:[-_/.]|$)|kokoro|cosyvoice|speech[-_.]?0[12]/i
};
function syncImageSettings(fields) {
  if (generationKind === 'image' && !$('generationStudio').hidden) {
    void imageSettings.sync(providers.find(row => row.id === generationModelId('image')), fields);
  }
}

function fillGenerationModels(rows) {
  for (const kind of Object.keys(generationTabs)) {
    const select = $('generation' + generationCapitalized(kind) + 'Model');
    const previousModel = select.value;
    const pin = localStorage.getItem('xiaoxiao-studio-model-' + kind);
    const local = isLocalVoice(kind, localVoiceId);
    const suggested = rows.find(row => studioModelNames[kind].test(row.model));
    const preferred = pin || suggested?.id || (local ? localVoiceId : '');
    const available = rows.some(row => row.id === preferred) || (local && preferred === localVoiceId);
    const placeholder = new Option(pin && !available ? '原模型已移除，请重新选择' : '请选择' + generationLabels[kind] + '模型', '');
    placeholder.disabled = true;
    select.replaceChildren(placeholder, ...rows.map(row => new Option(row.name + ' · ' + row.model, row.id)));
    if (local) select.append(new Option('Mac 系统语音 · 本机', localVoiceId));
    select.value = available ? preferred : '';
    if (select.value !== previousModel) resetRouteFields(kind);
  }
  syncImageSettings();
}

function renderGenerationResult() {
  const output = $('generationOutput');
  const turns = currentTurns();
  const latest = turns.at(-1);
  const completed = turns.findLast(isCompleted);
  const same = output.dataset.thread === activeThread();
  const follow = !same || output.scrollHeight - output.clientHeight - output.scrollTop < 90;
  output.dataset.thread = activeThread();
  $('generationStageTitle').textContent = turns[0]?.prompt || { image: '图像工作室', video: '视频工作室', audio: '语音工作室' }[generationKind];
  $('generationStageMeta').textContent = latest ? [generationLabels[generationKind], latest.modelLabel, formatGenerationDate(latest.createdAt)].filter(Boolean).join(' · ') : '';
  $('generationDuplicate').hidden = !latest;
  $('generationDuplicate').disabled = !latest;
  $('saveGeneration').hidden = !completed;
  $('saveGeneration').disabled = !completed;
  $('generationResultInfo').textContent = latest ? `共 ${turns.length} 轮` : '';
  output.classList.toggle('creation-thread', Boolean(latest));
  if (!same || !latest) {
    previewObserver.disconnect();
    output.replaceChildren();
  }
  if (!latest) {
    const empty = document.createElement('div');
    empty.className = 'generation-empty';
    const orbit = document.createElement('span');
    orbit.className = 'generation-empty-orbit';
    orbit.append(workspaceIcon(generationHistoryIcon(generationKind)));
    const title = document.createElement('strong');
    title.textContent = { image: '想画一幅什么画面？', video: '镜头从哪里开始？', audio: '想让这段文字如何发声？' }[generationKind];
    const hint = document.createElement('span');
    const reference = generationKind === 'image' && creationDrafts.get(activeThread())?.reference;
    hint.textContent = { image: '写下你希望生成的画面，尺寸和质量会按当前模型能力提供。', video: '描述第一个镜头、主体动作和场景变化。', audio: '输入台词，选好音色后即可试听。' }[generationKind];
    if (reference) {
      empty.classList.add('has-reference');
      const image = document.createElement('img');
      image.alt = '本轮参考图 · ' + reference.label;
      title.textContent = reference.label;
      hint.textContent = '写下需要修改和保留的部分。';
      empty.append(image, title, hint);
      void Promise.resolve(readAssets(reference.id)).then(items => {
        if (!empty.isConnected) return;
        const asset = items?.[reference.index];
        if (!asset?.data) throw Error('找不到参考图，请重新选择。');
        image.src = 'data:' + asset.mimeType + ';base64,' + asset.data;
      }).catch(error => { if (empty.isConnected) hint.textContent = errorMessage(error); });
    } else empty.append(orbit, title, hint);
    output.append(empty);
    return;
  }
  output.querySelector('.generation-empty')?.remove();
  for (const item of turns) {
    let article = document.getElementById('creation-' + item.id);
    if (!article) {
      article = document.createElement('article');
      article.id = 'creation-' + item.id;
      article.className = 'creation-turn';
      output.append(article);
    }
    if (article.dataset.state === (item.state || 'done')) continue;
    article.dataset.state = item.state || 'done';
    article.setAttribute('aria-busy', String(item.state === 'running'));
    const prompt = document.createElement('p');
    prompt.className = 'creation-question';
    prompt.textContent = item.prompt;
    if (item.excerptLabel || item.reference || item.creative) {
      const label = document.createElement('small');
      label.className = 'creation-excerpt-label';
      label.textContent = item.creative ? (item.kind === 'video' ? '海报 → 视频' : '视频 → 旁白') + ' · ' + item.creative.posterHash.slice(0,12) : item.reference ? '参考图 · ' + item.reference.label : item.excerptLabel;
      prompt.prepend(label);
    }
    const preview = document.createElement('div');
    preview.className = 'creation-preview';
    const buttons = document.createElement('div');
    buttons.className = 'creation-actions';
    const previousDetails = article.querySelector('.creation-telemetry details');
    const keepDetailsOpen = previousDetails?.open;
    const restoreDetailsFocus = previousDetails?.contains(document.activeElement);
    article.replaceChildren(prompt, preview, buttons);
    if (isCompleted(item)) {
      preview.textContent = '正在载入作品…';
      previewObserver.observe(preview);
      preview.dataset.id = item.id;
      buttons.append(messageButton('download', '导出这轮作品', () => exportCreation(item)));
    } else if (item.kind === 'image' && item.state === 'failed') {
      const heading = document.createElement('strong');
      heading.textContent = '本轮未取得图片';
      const detail = document.createElement('p');
      detail.textContent = item.status || '请核对生图模型与接口。';
      const repair = document.createElement('button');
      repair.type = 'button';
      repair.textContent = '调整模型与参数';
      repair.onclick = () => {
        editCreation(item);
        if (!$('creationInspector').checkVisibility()) $('openCreationSettings').click();
        $('generationImageModel').focus();
      };
      preview.classList.add('image-issue');
      preview.append(heading, detail, repair);
    } else {
      preview.textContent = item.status || (item.state === 'running' ? '正在生成…' : '等待生成…');
    }
    if (item.metrics) {
      if (item.state === 'running') preview.hidden = true;
      const card = creationMetrics.create(item);
      article.insertBefore(card, buttons);
      card.querySelector('details').open = Boolean(keepDetailsOpen);
      if (restoreDetailsFocus) card.querySelector('summary').focus({preventScroll:true});
      creationMetrics.update(item, runningCreation?.item === item ? performance.now() - runningCreation.startTick : 0);
    }
    if (!['queued', 'running'].includes(item.state)) {
      if (item.receipt === 'accepted') {
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.textContent = item.kind === 'image' ? '继续查询原图片' : '继续查询原视频';
        resume.onclick = () => resumeRemoteCreation(item);
        buttons.append(resume);
        if (item.kind === 'video' && item.fields?.generationVideoCancelEndpoint) {
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = '取消服务端任务';
          cancel.onclick = () => resumeRemoteCreation(item, true);
          buttons.append(cancel);
        }
      }
      buttons.append(messageButton('refresh', '用当前模型与参数重新生成这一轮', () => repeatCreation(item)),
        messageButton('edit', '编辑这轮提示词', () => editCreation(item)));
    }
  }
  if (follow) output.scrollTop = output.scrollHeight;
}

function creationImageIndices(assets) {
  return (assets || []).flatMap((asset, index) => asset?.mimeType?.startsWith('image/') && asset.data ? [index] : []);
}

function readAssets(id) {
  return unsavedAssets.get(id) || archiveOperation('readonly', (_, media) => media.get(id));
}

async function recordAssetInspection(id, index, kind, result) {
  const item = generationHistory.find(row => row.id === id);
  if (!item) return;
  item.metrics ||= {};
  const evidence = item.metrics.assetEvidence ||= [];
  evidence[index] = XiaoxiaoDeliveryEvidence.mediaEvidence(kind, result);
  await archiveOperation('readwrite', records => records.put(item)).catch(() => {});
  creationMetrics.update(item, runningCreation?.item === item ? performance.now() - runningCreation.startTick : 0);
}

const previewObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const preview = entry.target;
    previewObserver.unobserve(preview);
    void loadPreview(preview);
  }
}, { root: $('generationOutput'), rootMargin: '300px' });

async function loadPreview(preview) {
  try {
    const assets = await readAssets(preview.dataset.id);
    if (!preview.isConnected) return;
    if (!assets?.length) { preview.textContent = '此历史记录仅保存了提示词。'; return; }
    preview.replaceChildren();
    preview.classList.toggle('creation-grid', assets.length > 1);
    renderAssets(preview, assets, generationHistory.find(row => row.id === preview.dataset.id)?.metrics?.parameters?.size);
  } catch (error) { preview.textContent = errorMessage(error); }
}

function renderAssets(output, assets, requestedSize) {
  const pixels = typeof requestedSize === 'string' && /^(\d+)[x×](\d+)$/i.exec(requestedSize);
  for (const [index, asset] of assets.entries()) {
    const source = `data:${asset.mimeType};base64,${asset.data}`;
    let element;
    if (asset.mimeType.startsWith('image/')) {
      element = document.createElement('img');
      element.className = 'generation-result';
      element.alt = `生成的图片 ${index + 1}`;
      element.onload = () => {
        if (!element.naturalWidth) return;
        caption.textContent = element.naturalWidth + ' × ' + element.naturalHeight + ' · ' + asset.mimeType.split('/')[1].toUpperCase();
        if (pixels && (Number(pixels[1]) !== element.naturalWidth || Number(pixels[2]) !== element.naturalHeight)) {
          mismatch.textContent = '尺寸不符 · 请求 ' + pixels[1] + ' × ' + pixels[2] + '，实收 ' + element.naturalWidth + ' × ' + element.naturalHeight;
          mismatch.hidden = false;
        }
        void recordMediaPreview(output.dataset.id);
        void element.decode().then(() => recordAssetInspection(output.dataset.id, index, 'image', { status: 'decoded', width: element.naturalWidth, height: element.naturalHeight }))
          .catch(() => recordAssetInspection(output.dataset.id, index, 'image', { status: 'failed' }));
      };
      element.onerror = () => { void recordAssetInspection(output.dataset.id, index, 'image', { status: 'failed' }); };
      element.src = source;
      const thumbnail = document.createElement('button');
      thumbnail.type = 'button';
      thumbnail.className = 'creation-thumbnail';
      thumbnail.dataset.assetIndex = index;
      thumbnail.setAttribute('aria-label', `查看第 ${index + 1} 张大图`);
      thumbnail.title = '查看大图';
      const caption = document.createElement('span');
      caption.className = 'creation-image-caption';
      const mismatch = document.createElement('small');
      mismatch.className = 'creation-size-issue';
      mismatch.hidden = true;
      mismatch.id = 'size-' + output.dataset.id + '-' + index;
      thumbnail.setAttribute('aria-describedby', mismatch.id);
      thumbnail.append(element, caption, mismatch);
      thumbnail.onclick = () => openCreationGallery(output, thumbnail);
      output.append(thumbnail);
      continue;
    } else if (asset.mimeType.startsWith('video/')) {
      element = document.createElement('video');
      element.className = 'generation-result generation-result-video';
      element.controls = true;
      element.preload = 'metadata';
    } else {
      element = document.createElement('audio');
      element.className = 'generation-result-audio';
      element.controls = true;
      element.preload = 'metadata';
    }
    element.onloadedmetadata = () => {
      const durationSeconds = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : null;
      if (durationSeconds) {
        void recordMediaPreview(output.dataset.id);
        void recordAssetInspection(output.dataset.id, index, asset.mimeType.startsWith('audio/') ? 'audio' : 'video', { status: 'measured', durationSeconds });
      } else void recordAssetInspection(output.dataset.id, index, asset.mimeType.startsWith('audio/') ? 'audio' : 'video', { status: 'unknown' });
    };
    element.onerror = () => { void recordAssetInspection(output.dataset.id, index, asset.mimeType.startsWith('audio/') ? 'audio' : 'video', { status: 'failed' }); };
    element.src = source;
    output.append(element);
  }
}

function pruneImportedReferences() {
  return archiveOperation('readwrite', (_, media) => {
    const cursor = media.openKeyCursor(IDBKeyRange.bound('import-', 'import-\uffff'));
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      const id = entry.key;
      const inUse = generationHistory.some(row => row.reference?.id === id) ||
        [...creationDrafts.values()].some(draft => draft.reference?.id === id || draft.previous?.reference?.id === id);
      if (!inUse) media.delete(id);
      entry.continue();
    };
  });
}

function selectCreationReference(reference) {
  ++referenceSelection;
  saveCreationDraft();
  const draft = creationDrafts.get(activeThread());
  const retired = draft.reference?.id;
  draft.reference = reference;
  if (retired?.startsWith('import-') && retired !== reference?.id &&
      !generationHistory.some(row => row.reference?.id === retired) &&
      ![...creationDrafts.values()].some(row => row.reference?.id === retired || row.previous?.reference?.id === retired)) {
    void archiveOperation('readwrite', (_, media) => media.delete(retired)).catch(error => {
      $('generationStatus').textContent = errorMessage(error);
    });
  }
  draft.updatedAt = Date.now();
  saveCreationDraft();
  renderGenerationHistory();
  renderGenerationResult();
  updateGenerationComposer();
  generationPromptElement().focus();
}

$('removeGenerationReference').onclick = () => selectCreationReference(null);
$('importGenerationReference').onclick = () => $('generationReferenceFile').click();
$('generationReferenceFile').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const selection = ++referenceSelection;
  importingReference = selection;
  updateGenerationComposer();
  try {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 16 * 1024 * 1024) {
      throw Error('请选择 16 MiB 以内的 PNG、JPEG 或 WebP 原图');
    }
    const bitmap = await createImageBitmap(file);
    bitmap.close();
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    if (selection !== referenceSelection) return;
    const id = 'import-' + crypto.randomUUID();
    await archiveOperation('readwrite', (_, media) => media.put([{ mimeType: file.type, data: dataUrl.split(',')[1] }], id));
    if (selection !== referenceSelection) {
      await archiveOperation('readwrite', (_, media) => media.delete(id));
      return;
    }
    selectCreationReference({ id, index: 0, label: file.name });
  } catch (error) {
    if (selection === referenceSelection) $('generationStatus').textContent = '导入参考图失败 · ' + errorMessage(error);
  } finally {
    if (importingReference === selection) importingReference = null;
    updateGenerationComposer();
  }
};

function updateGenerationComposer() {
  const prompt = generationPromptElement();
  const hasModel = Boolean(generationModelId());
  const reference = generationKind === 'image' && creationDrafts.get(activeThread())?.reference;
  $('importGenerationReference').hidden = generationKind !== 'image';
  $('importGenerationReference').disabled = !historyLoaded;
  $('generationReferenceBar').hidden = $('generationEditRoute').hidden = !reference;
  $('generationImageEndpoint').closest('label').hidden = Boolean(reference);
  if (reference) {
    const destination = providers.find(row => row.id === generationModelId());
    $('generationReferenceLabel').textContent = reference.label + ' · ' + (destination
      ? '原图及修改要求将发往 ' + new URL(destination.baseUrl).host + ' / ' + destination.model : '请选择编辑模型');
  }
  const local = isLocalVoice(generationKind,generationModelId());
  if (generationKind === 'audio') {
    $('localVoiceLabel').hidden = $('localVoiceFormat').hidden = !local;
    for (const id of ['generationAudioVoice','generationAudioFormat','generationAudioEndpoint','generationAudioOptions']) {
      $(id).closest('label, details').hidden = local;
    }
  }
  $('runGeneration').disabled = importingReference === referenceSelection || !historyLoaded || !hasModel ||
    (generationKind === 'image' && (imageSettings.pending() || !imageSettings.validCustom())) || !prompt.value.trim();
  if (local && prompt.value.length > 3000) $('runGeneration').disabled = true;
  updateSpeechExcerpt();
  updateMediaEvidence();
  $('runGeneration').lastChild.textContent = generationRequestId ? ' 加入队列' : ' 开始生成';
  if (generationKind === 'audio') $('runGeneration').lastChild.textContent = generationRequestId ? ' 全文加入队列' : ' 生成全文';
  $('cancelGeneration').hidden = !runningCreation || creationThread(runningCreation.item) !== activeThread();
  const editing = creationDrafts.get(activeThread())?.editing;
  $('cancelCreationEdit').hidden = !editing;
  if (editing) $('runGeneration').lastChild.textContent = ' 生成新版本';
  if (reference) $('runGeneration').lastChild.textContent = generationRequestId ? ' 改图加入队列' : ' 提交改图';
  const follow = generationKind !== 'audio' && currentTurns().length;
  prompt.placeholder = follow ? '继续描述要调整的地方…' : generationPlaceholders[generationKind];
  $('generationPromptLabel').textContent = editing ? '编辑这轮提示词' : follow ? '继续创作 · 沿用本会话的文字描述' : generationPromptLabels[generationKind];
  if (reference) {
    prompt.placeholder = '描述需要修改和保留的部分…';
    $('generationPromptLabel').textContent = '参考图编辑';
  }
  $('runGeneration').title = hasModel ? '开始生成 · ⌘ / Ctrl + Enter' : '请在生成设置中选择' + generationLabels[generationKind] + '模型';
  if (prompt) $('generationPromptCount').textContent = local && prompt.value.length > 3000
    ? `${prompt.value.length} 字符 · 请选择 3,000 字符以内的片段`
    : `${prompt.value.length} / ${local ? '3,000' : '8,000'}`;
}

// Textarea offsets use UTF-16 and its value normalizes line endings to LF.
function speechExcerpt(field) {
  const { value, selectionStart: start, selectionEnd: end } = field;
  if (start !== end) return { label: '选区', text: value.slice(start, end).trim() };
  const before = value.slice(0, start);
  const lineStart = before.lastIndexOf('\n') + 1;
  const newline = value.indexOf('\n', start);
  const number = value.slice(0, lineStart).split('\n').filter(line => line.trim()).length + 1;
  return { label: `第 ${number} 段`, text: value.slice(lineStart, newline < 0 ? value.length : newline).trim() };
}

function updateSpeechExcerpt() {
  const button = $('generateSpeechExcerpt');
  button.hidden = generationKind !== 'audio';
  if (button.hidden) return;
  const excerpt = speechExcerpt(generationPromptElement());
  const model = generationModelId();
  const limit = isLocalVoice('audio', model) ? 3000 : 8000;
  button.disabled = !historyLoaded || !model || !excerpt.text || excerpt.text.length > limit;
  $('speechExcerptLabel').textContent = excerpt.label === '选区' ? '生成选区' : '生成' + excerpt.label;
  button.title = excerpt.text.length > limit ? `每次最多 ${limit} 个字符，请缩小选区` : '仅合成光标所在段落或选中的文字，保留全文草稿';
}

generationPromptElement().addEventListener('selectionchange', updateSpeechExcerpt);
$('generateSpeechExcerpt').onclick = () => {
  if (generationKind !== 'audio') return;
  const field = generationPromptElement();
  const {label, text} = speechExcerpt(field);
  const parentId = creationDrafts.get(activeThread())?.editing?.id || currentTurns().at(-1)?.id;
  if (enqueueCreation(text, captureFields(), parentId || null, label)) {
    saveCreationDraft();
    field.focus();
  }
};

async function refreshGenerationModels() {
  try {
    providers = await api.providers.list();
    fillGenerationModels(providers);
    updateGenerationComposer();
  } catch (error) {
    $('generationStatus').textContent = error.message;
  }
}

function generationInput(kind, fields, prompt) {
  const value = key => fields['generation' + generationCapitalized(kind) + key] || '';
  const input = {
    kind,
    providerId: value('Model'),
    endpoint: value('Endpoint'),
    prompt
  };
  if (kind === 'image') {
    input.size = value('Size') === 'custom' ? value('CustomSize').trim() : value('Size');
    if (value('Size') === 'custom' && !imageSettings.validCustom()) throw Error('请填写有效的自定义像素尺寸。');
    input.quality = value('Quality');
    input.complexity = value('Complexity');
    input.count = Number(value('Count')) || 1;
    input.negativePrompt = value('Negative').trim();
    input.options = parseGenerationOptions(value('Options'));
  }
  if (kind === 'video') {
    input.duration = value('Duration');
    input.aspectRatio = value('Aspect');
    input.motion = value('Motion');
    input.audio = value('Audio');
    input.negativePrompt = value('Negative').trim();
    input.pollEndpoint = value('PollEndpoint');
    input.contentEndpoint = value('ContentEndpoint');
    input.cancelEndpoint = value('CancelEndpoint');
    input.options = parseGenerationOptions(value('Options'));
  }
  if (kind === 'audio') {
    if (isLocalVoice(kind,input.providerId)) {
      return {kind,providerId:input.providerId,prompt,voice:value('LocalVoice') || 'default',speed:Number(value('Speed')) || 1};
    }
    input.voice = value('Voice');
    input.format = value('Format');
    input.speed = Number(value('Speed')) || 1;
    input.options = parseGenerationOptions(value('Options'));
  }
  return input;
}

function parseGenerationOptions(text) {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('高级参数必须是 JSON 对象');
    return value;
  } catch (error) {
    throw Error(`高级参数格式错误：${error.message}`);
  }
}

function resetRouteFields(kind) {
  for (const field of panelFields(kind)) {
    if (routeField(field) || field.id.endsWith('Options')) field.value = field.defaultValue;
  }
  applyStudioRoutes(kind);
}

function resetParameterFields(kind) {
  for (const field of panelFields(kind)) {
    if (field.id.endsWith('Model')) continue;
    if (field.tagName === 'SELECT') field.value = ([...field.options].find(option => option.defaultSelected) || field.options[0]).value;
    else field.value = field.defaultValue;
  }
}

function resetGenerationSettings() {
  resetParameterFields(generationKind);
  rememberStudioRoutes(generationKind);
  saveCreationDraft();
  updateGenerationComposer();
  $('generationStatus').textContent = '已恢复默认生成设置。';
}

function enhanceGenerationPrompt() {
  if (generationKind !== 'video') return;
  const prompt = generationPromptElement();
  const suffix = '动作连贯，镜头运动平稳，主体前后一致，节奏自然，画面稳定。';
  const text = prompt.value.trim();
  if (!text) prompt.value = '电影感短片，主体自然运动，镜头缓慢推进，光线有层次，动作连贯，画面稳定，结尾留出呼吸感';
  else if (!text.includes(suffix)) prompt.value = (text + '\n\n' + suffix).slice(0, 8000);
  prompt.dispatchEvent(new Event('input', { bubbles: true }));
  prompt.focus();
}

function newGeneration() {
  setGenerationTab(generationKind, crypto.randomUUID());
  generationPromptElement().focus();
}

function renderCreationQueue() {
  const list = $('generationQueue');
  list.replaceChildren();
  for (const job of [runningCreation, ...generationQueue].filter(Boolean)) {
    const row = document.createElement('div');
    row.className = 'generation-queued';
    const title = document.createElement('span');
    const phase = job === runningCreation ? (job.input.cancelRemote ? '请求取消' : job.input.resume ? '查询原任务' : '生成中') : '等待中';
    title.textContent = phase + ' · ' + (job.input.prompt || job.item.prompt);
    title.title = title.textContent;
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.onclick = () => {
      if (job === runningCreation) void cancelCreation(job);
      else {
        generationQueue.splice(generationQueue.indexOf(job), 1);
        void finishCreation(job.item, 'stopped', '已取消，可重新生成。');
      }
      renderCreationQueue();
    };
    row.append(title, cancel);
    list.append(row);
  }
  updateGenerationComposer();
}

api.generation.onEvent(event => {
  if (!runningCreation || runningCreation.cancelled || event.requestId !== generationRequestId) return;
  const { item } = runningCreation;
  if (item.metrics) {
    const m = item.metrics;
    m.phase = event.phase;
    m.percent = event.percent ?? null;
    if (event.parameters) m.parameters = event.parameters;
    if (Number.isSafeInteger(event.attempt)) m.attempt = event.attempt;
    if (event.httpStatus != null) {
      m.httpStatus = event.httpStatus;
      if (m.headersMs == null) m.headersMs = Math.round(performance.now() - runningCreation.startTick);
    }
    if (event.bytes != null) { m.received = event.bytes; m.partBytes = event.partBytes; m.partTotal = event.partTotal; }
    creationMetrics.update(item, performance.now() - runningCreation.startTick);
  }
  item.status = runningCreation.status = event.text;
  if (creationThread(item) === activeThread()) {
    $('generationStatus').textContent = event.text;
    const preview = document.getElementById('creation-' + item.id)?.querySelector('.creation-preview');
    if (preview && !item.metrics && item.state === 'running') preview.textContent = event.text;
  }
});

$('openGenerationStudio').onclick = () => {
  presence.cancelSpeech();
  $('generationStudio').hidden = false;
  void refreshGenerationModels();
  generationPromptElement().focus();
};
$('manageGenerationModels').onclick = () => { setTab('provider'); void openSettings(generationModelId()); };
$('settingsDialog').addEventListener('close', () => {
  if (!$('generationStudio').hidden) void refreshGenerationModels();
});
$('closeGenerationStudio').onclick = () => {
  $('generationStudio').hidden = true;
  $('generationOutput').querySelectorAll('video, audio').forEach(media => media.pause());
  $('openGenerationStudio').focus();
};
$('generationNew').onclick = newGeneration;
$('resetGenerationSettings').onclick = resetGenerationSettings;
$('generationPromptEnhance').onclick = enhanceGenerationPrompt;
$('generationFocus').onclick = () => {
  const focused = $('generationStudio').classList.toggle('generation-focus');
  $('generationFocus').setAttribute('aria-pressed', String(focused));
};
const inspectorDock = $('creationInspector').parentElement;
const settingsSheet = $('creationSettingsDialog');
$('openCreationSettings').onclick = () => {
  settingsSheet.prepend($('creationInspector'));
  settingsSheet.showModal();
  $(`generation${generationCapitalized()}Model`).focus();
};
settingsSheet.addEventListener('close', () => {
  inspectorDock.append($('creationInspector'));
  if ($('openCreationSettings').checkVisibility()) $('openCreationSettings').focus();
  else generationPromptElement().focus();
});
const compactCreation = matchMedia('(max-width: 1120px)');
compactCreation.addEventListener('change', () => {
  if (settingsSheet.open && !compactCreation.matches && !$('generationStudio').classList.contains('generation-focus')) settingsSheet.close();
});
$('clearGenerationHistory').onclick = async () => {
  if (runningCreation || generationQueue.length) { $('generationStatus').textContent = '请等待创作队列结束后再清空历史。'; return; }
  if (!generationHistory.length && ![...creationDrafts.values()].some(draft => draft.text || draft.editing || draft.reference)) return;
  if (!window.confirm('清空本机的创作记录、草稿和预览文件？')) return;
  try {
    ++referenceSelection;
    await archiveOperation('readwrite', (records, media) => { records.clear(); media.clear(); });
    await api.generation.forget(generationHistory.filter(item => ['image','video'].includes(item.kind)).map(item => item.id));
    generationHistory = [];
    for (const id of creationDrafts.keys()) localStorage.removeItem(draftPrefix + id);
    creationDrafts.clear();
    unsavedAssets.clear();
    previewedRoutes.clear();
    for (const kind of Object.keys(generationTabs)) activeThreads[kind] = crypto.randomUUID();
    generationPromptElement().value = '';
    updateGenerationComposer();
    renderGenerationHistory();
    renderGenerationResult();
  } catch (error) { $('generationStatus').textContent = errorMessage(error); }
};
for (const [kind, [tab]] of Object.entries(generationTabs)) {
  $(tab).onclick = () => setGenerationTab(kind);
  $(tab).onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const kinds = Object.keys(generationTabs);
    const currentIndex = kinds.indexOf(kind);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? kinds.length - 1
      : (currentIndex + (event.key === 'ArrowRight' ? 1 : kinds.length - 1)) % kinds.length;
    const nextKind = kinds[index];
    setGenerationTab(nextKind);
    $(generationTabs[nextKind][0]).focus();
  };
}
function captureFields() {
  return Object.fromEntries(panelFields().map(field => [field.id, field.value]));
}

function editCreation(item) {
  saveCreationDraft();
  const draft = creationDrafts.get(activeThread());
  if (!draft.editing) draft.previous = { text: draft.text, fields: draft.fields, reference: draft.reference };
  draft.reference = item.reference;
  draft.editing = { id: item.id, parentId: item.parentId };
  restoreFields(item);
  generationPromptElement().value = item.prompt;
  saveCreationDraft();
  updateGenerationComposer();
  generationPromptElement().focus();
}

function endCreationEdit() {
  const draft = creationDrafts.get(activeThread());
  if (!draft?.editing) return;
  restoreFields({ kind: generationKind, fields: draft.previous.fields });
  generationPromptElement().value = draft.previous.text;
  draft.reference = draft.previous.reference;
  delete draft.editing;
  delete draft.previous;
  saveCreationDraft();
  updateGenerationComposer();
}
$('cancelCreationEdit').onclick = endCreationEdit;

function enqueueCreation(prompt, fields, parentId, excerptLabel, reference, priorDestination, creative) {
  let input;
  try { input = generationInput(generationKind, fields, prompt.trim()); }
  catch (error) { $('generationStatus').textContent = errorMessage(error); return false; }
  if (!historyLoaded || importingReference === referenceSelection) return false;
  if (generationKind === 'image' && imageSettings.pending()) { $('generationStatus').textContent = '正在读取模型规格，请稍候。'; return false; }
  if (!isLocalVoice(input.kind,input.providerId) && !providers.some(provider => provider.id === input.providerId)) {
    $('generationStatus').textContent = '请选择可用的生成模型。';
    return false;
  }
  if (!input.prompt) return false;
  if (excerptLabel && input.kind === 'audio' && input.options) delete input.options.input;
  if (isLocalVoice(input.kind, input.providerId) && input.prompt.length > 3000) {
    $('generationStatus').textContent = '本机语音每次最多 3,000 个字符，请选中较短的段落。';
    return false;
  }
  let destination;
  if (reference) {
    const row = providers.find(candidate => candidate.id === input.providerId);
    destination = { baseUrl: row.baseUrl, model: row.model };
    if (priorDestination && (destination.baseUrl !== priorDestination.baseUrl || destination.model !== priorDestination.model)) {
      $('generationStatus').textContent = '原连接已更改，请编辑这轮提示词并核对参考图发送目标。';
      return false;
    }
    input.editEndpoint = fields.generationImageEditEndpoint;
    input.destination = destination;
  }
  const link = creativeLink();
  if (link && !creative) {
    if (generationKind === 'video') return reviewCreativeVideo(input.prompt,fields,parentId);
    if (link.scope !== creativeOwner() || !creativeView?.workflow.narration.ready) {
      $('generationStatus').textContent = '请重新核对旁白来源与视频节点'; return false;
    }
    creative = link;
  }
  if (creative) input.creative = creative;
  const originScope = currentTurns().at(-1)?.originScope || {projectId:current?.projectId || selectedProjectId || ''};
  const item = { id: crypto.randomUUID(), threadId: activeThread(), originScope, parentId, kind: input.kind, ...(input.creative && {creative:{...input.creative}}),
    modelLabel: providers.find(p => p.id === input.providerId)?.model, prompt: input.prompt, fields, route: mediaRoute(input.kind, fields, reference), ...(reference && {reference, destination}), ...(excerptLabel && {excerptLabel}), ...(['image','video'].includes(input.kind) && { tracksSubmission: true }), state: 'queued',
    createdAt: Math.max(Date.now(), (generationHistory[0]?.createdAt || 0) + 1) };
  input.projectId = current?.projectId || selectedProjectId || '';
  generationHistory.unshift(item);
  const recorded = archiveOperation('readwrite', records => records.put({ ...item, state: 'queued' }))
    .then(() => null, error => error);
  generationQueue.push({ input, item, recorded, queuedTick:performance.now() });

  renderGenerationHistory();
  renderGenerationResult();
  $('generationOutput').scrollTop = $('generationOutput').scrollHeight;
  renderCreationQueue();
  void processCreationQueue();
  return true;
}

function mediaRecoveryText(item) {
  if (item.receipt === 'failed') return '服务端报告原图像任务失败或已取消。';
  if (item.receipt === 'canceled') return '服务已确认取消视频任务。';
  if (item.receipt === 'accepted') return item.kind === 'image' ? '已保留原图任务，可继续查询，不会重新提交。' : '已保留远程任务号，可继续查询原视频。';
  return '提交结果未知，服务可能已计费。请先核对服务商记录，再决定是否重试。';
}
function resumeRemoteCreation(item, cancelRemote = false) {
  if (item.receipt !== 'accepted' || runningCreation || generationQueue.length) {
    $('generationStatus').textContent = '请在当前队列结束后查询原任务。';
    return;
  }
  if (cancelRemote && !window.confirm('向原服务发送取消请求？已发生的费用以服务商记录为准。')) return;
  const modelKey = item.kind === 'image' ? 'generationImageModel' : 'generationVideoModel';
  generationQueue.push({ queuedTick:performance.now(), input: { kind: item.kind, providerId: item.fields[modelKey],
    projectId:current?.projectId || selectedProjectId || '', resume: !cancelRemote, cancelRemote, ...(item.creative && {creative:item.creative}) }, item });
  void processCreationQueue();
}
function repeatCreation(item) {
  if (item.receipt && !window.confirm('重新生成会提交一个全新任务，原任务可能已计费。请确认已核对服务商记录。继续吗？')) return;
  enqueueCreation(item.prompt, captureFields(), item.parentId || null, item.excerptLabel, item.reference, item.destination);
}

$('generationComposer').onsubmit = event => {
  event.preventDefault();
  const draft = creationDrafts.get(activeThread());
  const latest = currentTurns().at(-1);
  const parentId = draft?.editing ? draft.editing.parentId : latest?.id;
  if (enqueueCreation(generationPromptElement().value, captureFields(), parentId || null, null, draft?.reference)) {
    ++referenceSelection;
    if (draft?.editing) endCreationEdit();
    else {
      generationPromptElement().value = '';
      if (draft) delete draft.reference;
      saveCreationDraft();
      updateGenerationComposer();
    }
    renderGenerationHistory();
    generationPromptElement().focus();
  }
};

// Follow the selected version's successful ancestors, including jobs that finished while queued.
function contextualPrompt(item) {
  if (item.kind === 'audio' || !item.parentId) return item.prompt;
  const rows = new Map(generationHistory.filter(row => creationThread(row) === item.threadId).map(row => [row.id, row]));
  const suffix = '\n\n本轮要求（优先）：\n' + item.prompt;
  const prefix = '此前的创作描述：\n';
  let available = 8000 - prefix.length - suffix.length;
  const history = [];
  for (let parent = rows.get(item.parentId); parent && available > 0; parent = rows.get(parent.parentId)) {
    rows.delete(parent.id);
    if (!isCompleted(parent)) continue;
    const text = parent.prompt.slice(0, available);
    history.unshift(text);
    available -= text.length + 2;
  }
  return history.length ? prefix + history.join('\n\n') + suffix : item.prompt;
}

async function finishCreation(item, state, status, result) {
  const assets = result && (result.assets || [result]);
  const completed = { ...item, state, status };
  if (item.metrics) {
    completed.metrics = {...item.metrics};
    const job = runningCreation;
    if (job?.item === item) completed.metrics.elapsed = Math.round(performance.now() - job.startTick);
    if (assets) {
      completed.metrics.outputs = assets.length;
      completed.metrics.outputBytes = assets.reduce((sum, a) => sum + Math.floor(a.data.length * 3 / 4) - (a.data.match(/=+$/)?.[0].length || 0), 0);
      if (Number.isSafeInteger(result.totalTokens)) completed.metrics.tokens = result.totalTokens;
    }
  }
  if (item.kind === 'image' && assets) completed.imageIndices = creationImageIndices(assets);
  try {
    await archiveOperation('readwrite', (records, media) => {
      records.put(completed);
      if (assets) media.put(assets, item.id);
    });
  } catch (error) {
    if (assets) unsavedAssets.set(item.id, assets);
    completed.status += ' 历史保存失败：' + errorMessage(error);
  }
  Object.assign(item, completed);
  renderConversationCreations();
  capabilityCache.clear();
  if (item.kind === 'image' && !$('generationStudio').hidden) {
    const row = providers.find(provider => provider.id === generationModelId('image'));
    if (row) void imageSettings.sync(row, captureFields(), true);
  } else if (generationKind === item.kind) updateMediaEvidence();
  if (activeThread() === creationThread(item)) {
    $('generationStatus').textContent = item.kind === 'image' && state === 'failed' ? '' : item.status;
    renderGenerationResult();
  }
  if (item.creative && creativeLink()?.workflowId === item.creative.workflowId) void refreshCreativeWorkflow();
}

async function processCreationQueue() {
  if (runningCreation || !generationQueue.length) return;
  const job = runningCreation = generationQueue.shift();
  const { input, item } = job;
  generationRequestId = item.id;
  item.state = 'running';
  job.startTick = performance.now();
  const operation = input.resume ? 'resume' : input.cancelRemote ? 'cancel' : 'generate';
  item.metrics = { startedAt:Date.now(), operation, phase:input.resume ? 'resume' : input.cancelRemote ? 'cancel' : 'prepare',
    queuedMs:Math.round(job.startTick - job.queuedTick) };
  if (isLocalVoice(input.kind,input.providerId)) {
    item.metrics.local = true;
    item.metrics.parameters = {response_format:'WAV', speed:input.speed};
  }
  job.clock = setInterval(() => {
    if (item.state === 'running' && activeThread() === creationThread(item) && !$('generationStudio').hidden) {
      creationMetrics.update(item, performance.now() - job.startTick);
    }
  }, 250);
  item.status = job.status = input.cancelRemote ? '正在请求服务端取消…' : input.resume ? '正在连接原任务…' : '准备生成…';
  if (activeThread() === item.threadId) {
    $('generationStatus').textContent = item.status;
    renderGenerationResult();
  }
  renderCreationQueue();
  try {
    const recordingError = await job.recorded;
    if (recordingError) throw recordingError;
    await archiveOperation('readwrite', records => records.put(item));
    if (job.cancelled) throw Error('已停止本机等待');
    if (item.reference && !input.resume) {
      input.reference = (await readAssets(item.reference.id))?.[item.reference.index];
      if (!input.reference?.data) throw Error('参考图已丢失，请重新选择原图。');
      if (job.cancelled) throw Error('已停止本机等待');
    }
    const result = await api.generation.run({ ...input, originScope:item.originScope, prompt: item.reference || item.creative ? item.prompt : contextualPrompt(item), requestId: item.id });
    if (input.cancelRemote) {
      if (result.canceled) item.receipt = 'canceled';
      await finishCreation(item, 'stopped', result.canceled ? mediaRecoveryText(item) :
        '已发送取消请求，服务尚未确认。可继续查询原视频。');
      return;
    }
    if (job.cancelled) throw Error('已停止本机等待');
    delete item.receipt;
    await finishCreation(item, 'done', item.kind === 'image' ? '图片已收到，可查看原图或导出。' : '生成完成，可以播放或保存文件。', result);
    if (['image','video'].includes(item.kind) && !unsavedAssets.has(item.id)) await api.generation.forget([item.id]).catch(() => {});
  } catch (error) {
    let note = job.cancelled ? '已停止本机等待。' : errorMessage(error);
    if (['image','video'].includes(item.kind)) {
      const receipt = (await api.generation.receipts().catch(() => ({})))[item.id];
      if (receipt) { item.receipt = receipt; note += ' ' + mediaRecoveryText(item); }
    }
    await finishCreation(item, job.cancelled || item.receipt === 'canceled' ? 'stopped' : 'failed', note);
  } finally {
    clearInterval(job.clock);
    runningCreation = null;
    generationRequestId = '';
    renderCreationQueue();
    void processCreationQueue();
  }
}

async function cancelCreation(job) {
  if (!job || job.cancelled) return;
  job.cancelled = true;
  try { await api.generation.cancel(job.item.id); }
  catch (error) { $('generationStatus').textContent = errorMessage(error); }
}
$('cancelGeneration').onclick = () => cancelCreation(runningCreation);

async function exportCreation(item) {
  if (!item) return;
  try {
    const assets = await readAssets(item.id);
    if (!assets?.length) throw Error('此记录没有可导出的作品。');
    if (assets.length > 1) {
      const receipt = await api.generation.saveAll({ kind: item.kind, assets });
      if (receipt?.directory) {
        const matched = receipt.files?.length === assets.length && receipt.files.every(file => file.evidence?.content?.status === 'matched');
        $('generationStatus').textContent = `已导出 ${assets.length} 个文件 · ${matched ? '逐个回读核对一致' : '部分内容待核对'} · ${receipt.directory}`;
      }
    } else {
      const receipt = await api.generation.save({ ...assets[0], kind: item.kind });
      if (receipt?.saved) $('generationStatus').textContent = receipt.evidence?.content?.status === 'matched'
        ? `作品已保存 · SHA-256 回读核对一致${receipt.evidence.inspection?.kind === 'pdf_text' ? ' · PDF 正文未核验' : ''}`
        : '作品已保存，内容待核对。';
    }
  } catch (error) { $('generationStatus').textContent = errorMessage(error); }
}
$('saveGeneration').onclick = () => exportCreation(currentTurns().findLast(isCompleted));

$('generationDuplicate').onclick = () => {
  const item = currentTurns().at(-1);
  if (!item) return;
  newGeneration();
  restoreFields(item);
  generationPromptElement().value = item.prompt;
  saveCreationDraft();
  updateGenerationComposer();
  generationPromptElement().focus();
};

document.addEventListener('input', event => {
  if (event.target === generationPromptElement()) {
    saveCreationDraft();
    updateDraftEntry();
    updateGenerationComposer();
  } else if ($('creationInspector').contains(event.target)) {
    if (event.target.id === 'generation' + generationCapitalized() + 'Model' && event.target.value) {
      localStorage.setItem('xiaoxiao-studio-model-' + generationKind, event.target.value);
      resetRouteFields(generationKind);
      if (generationKind === 'image') syncImageSettings();
    } else if (routeField(event.target)) {
      rememberStudioRoutes(generationKind);
    }
    saveCreationDraft();
    updateGenerationComposer();
  }
});
document.addEventListener('keydown', event => {
  if ($('generationStudio').hidden || document.querySelector('dialog[open], :popover-open') || event.isComposing) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
    event.preventDefault();
    newGeneration();
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    $('generationComposer').requestSubmit();
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    if (creationDrafts.get(activeThread())?.editing) endCreationEdit();
    else if (!$('cancelGeneration').hidden) $('cancelGeneration').click();
    else $('closeGenerationStudio').click();
  }
});

$('generationKeyHint').textContent = mac ? '⌘ ↵' : 'Ctrl ↵';
setGenerationTab('image');
