'use strict';

// The advanced editor is the only draft. List actions preserve all fields,
// including credentials which must never be interpolated into the list.
function createServerEditor({ mark, run, confirmDiscard }) {
  const editor = $('mcpServers'), modal = $('serverDialog'), form = $('serverForm');
  let ready = false;
  function parse() {
    let servers;
    try { servers = JSON.parse(editor.value); }
    catch { throw Error('JSON 格式有误，请检查引号、逗号和括号。'); }
    if (!Array.isArray(servers) || servers.length > 20) throw Error('请填写最多 20 项的 MCP 服务数组。');
    for (const [index, row] of servers.entries()) {
      const invalid = message => { throw Error('服务 ' + (index+1) + '：' + message); };
      if (!row || typeof row.name !== 'string' || !row.name.trim()) invalid('请提供 name');
      if (row.enabled !== undefined && typeof row.enabled !== 'boolean') invalid('enabled 必须为 true 或 false');
      if (row.transport === 'stdio') {
        if (typeof row.command !== 'string' || !row.command.trim()) invalid('stdio 需要 command');
        if (row.args !== undefined && (!Array.isArray(row.args) || row.args.some(v => typeof v !== 'string'))) invalid('args 必须为字符串数组');
      } else if (row.transport === 'http') {
        let url;
        try { url = new URL(row.url); } catch { invalid('请提供有效的 HTTP URL'); }
        if (!['http:','https:'].includes(url.protocol)) invalid('URL 必须使用 http 或 https');
      } else invalid('transport 必须是 stdio 或 http');
      for (const key of ['env','headers']) if (row[key] !== undefined && (!row[key] || typeof row[key] !== 'object' ||
          Array.isArray(row[key]) || Object.values(row[key]).some(v => typeof v !== 'string'))) invalid(key + ' 必须为字符串键值对象');
    }
    return servers;
  }
  function paint() {
    const list = $('serverList');
    list.replaceChildren();
    let rows;
    try { rows = parse(); }
    catch (error) {
      list.textContent = '请在高级配置中修正错误';
      $('addServer').disabled = true;
      status(error.message, true);
      return;
    }
    $('addServer').disabled = rows.length >= 20;
    if (!rows.length) {
      const empty = document.createElement('p');
      empty.className = 'settings-note';
      empty.textContent = '尚未添加服务。可连接远程工具，或配置本机启动命令。';
      list.append(empty);
    }
    for (const [index, row] of rows.entries()) {
      const item = document.createElement('div'), name = document.createElement('span'), info = document.createElement('small');
      item.className = 'server-row';
      info.textContent = row.transport === 'stdio' ? '本机进程 · stdio' : '远程服务 · HTTP';
      name.append(row.name, info);
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.role = 'switch';
      toggle.checked = row.enabled === true;
      toggle.setAttribute('aria-label', '启用 ' + row.name);
      toggle.onchange = () => { row.enabled = toggle.checked; replace(rows); list.children[index].querySelector('input').focus(); };
      const remove = document.createElement('button');
      remove.className = 'icon-button danger';
      remove.type = 'button';
      remove.title = '移除 ' + row.name;
      remove.setAttribute('aria-label', remove.title);
      remove.append(workspaceIcon('close'));
      remove.onclick = async () => {
        if (!await confirmDiscard('点击「保存服务」后才会移除这项配置。', '移除', '移除 ' + row.name + '？')) return;
        rows.splice(index, 1);
        replace(rows);
      };
      item.append(workspaceIcon('plug'), name, toggle, remove);
      list.append(item);
    }
  }
  function replace(rows, changed = true) {
    editor.value = JSON.stringify(rows, null, 2);
    mark('mcp', changed);
    paint();
  }
  editor.oninput = () => { mark('mcp', true); paint(); };
  function transport() {
    const http = $('serverType').value === 'http';
    $('serverHttp').hidden = !http;
    $('serverLocal').hidden = http;
    $('serverUrl').disabled = !http;
    $('serverCommand').required = !http;
    $('serverUrl').required = http;
  }
  $('addServer').onclick = () => {
    form.reset();
    $('serverStatus').textContent = '新服务默认停用。密钥请在高级配置中使用 headers 或 env。';
    $('serverStatus').classList.remove('error');
    transport();
    modal.showModal();
    $('serverName').focus();
  };
  $('serverType').onchange = transport;
  $('cancelServer').onclick = () => modal.close();
  modal.onclose = () => { if (!modal.open) form.reset(); };
  form.onsubmit = event => {
    event.preventDefault();
    try {
      const rows = parse();
      const server = { name:$('serverName').value.trim(), transport:$('serverType').value, enabled:false };
      if (!server.name || rows.some(row => row.name === server.name)) throw Error('请填写未使用的服务名称。');
      if (server.transport === 'http') {
        const url = new URL($('serverUrl').value);
        if (url.username || url.password || (url.protocol !== 'https:' &&
            !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw Error('请使用不含凭据的 HTTPS 地址。本机可用 HTTP。');
        server.url = url.href;
      } else {
        server.command = $('serverCommand').value.trim();
        if (!server.command) throw Error('请填写启动命令。');
        server.args = $('serverArgs').value.split('\n').filter(line => line.trim());
      }
      replace([...rows, server]);
      modal.close();
      status('已加入列表，保存后生效。');
    } catch (error) { $('serverStatus').textContent = error.message; $('serverStatus').classList.add('error'); }
  };
  $('mcpForm').onsubmit = event => {
    event.preventDefault();
    if (!ready) return;
    run(async () => {
      const saved = await api.settings.save({mcpServers:parse()});
      replace(saved.mcpServers, false);
      status('已保存服务 · 已启用 ' + saved.mcpServers.filter(row => row.enabled).length + ' 项');
    });
  };
  async function load() {
    const settings = await api.settings.get();
    replace(settings.mcpServers, false);
    ready = true;
  }
  function clear() {
    ready = false;
    editor.value = '';
    $('serverList').replaceChildren();
    $('advancedMcp').open = false;
  }
  return { clear, load, ready:() => ready };
}
