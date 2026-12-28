/* 本地 Agent 权限入口：不解析模型文本，不接管模型请求。 */
(function () {
  'use strict';

  var host = window.MyChat;
  var desktopOrigin = 'http://127.0.0.1:19527';
  var bridgeOrigin = 'http://127.0.0.1:19528';
  var maxMounts = 12;
  var bridgeToken = (function () {
    var hash = new URLSearchParams(window.location.hash.slice(1));
    if (!hash.has('bridge_token')) return '';
    var tokens = hash.getAll('bridge_token');
    hash.delete('bridge_token');
    try {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + (hash.size ? '#' + hash : ''));
    } catch (_) { return ''; }
    return window.location.origin === desktopOrigin && tokens.length === 1 && /^[A-Za-z0-9_-]{32,128}$/.test(tokens[0]) ? tokens[0] : '';
  }());
  function bridgePost(route, body, signal) {
    return window.fetch(bridgeOrigin + route, {
      method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bridgeToken },
      body: JSON.stringify(body)
    });
  }
  var modes = ['Normal', 'Ask', 'Code'];
  var modeLabels = { Normal: '普通', Ask: '只读', Code: '代码' };
  var tools = Object.freeze({ list_files: 'dirPath', read_file: 'filePath', search_files: 'query', write_file: 'filePath', delete_file: 'filePath' });
  var messages = Object.freeze({
    MODE_DISABLED: '普通模式禁用工具', UNKNOWN_TOOL: '不支持此工具', READ_ONLY: '只读模式禁止修改',
    INVALID_ARGS: '工具参数无效', WORKSPACE_NOT_READY: '工作区路径未就绪', DESKTOP_ONLY: '仅桌面端可连接代理',
    AUTH_REQUIRED: '请从托盘重启桌面端', DUPLICATE: '已提交相同操作', STEP_LIMIT: '已达子对话步数上限',
    BUSY: '工作区操作进行中', PENDING_CONFIRMATION: '待确认；代理仅只读',
    PROXY_REJECTED: '代理拒绝请求', PROXY_UNAVAILABLE: '无法连接只读代理', STALE_CONTEXT: '工具上下文已变更', OK: '操作成功'
  });
  var defaultConfig = Object.freeze({
    askPrompt: '只读侦察：检查相关代码与文档，给出证据、风险和建议，不修改文件。',
    codePrompt: '编码施工：先定位相关代码，再说明最小变更和验证方式。仅使用已授权工具，不声称完成未执行的修改。',
    maxSteps: 12, maxConsecutiveErrors: 3, maxReadLines: 250, preventDuplicates: true
  });
  function boundedInt(value, min, max, fallback) {
    return Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
  }
  function mountPath(value) {
    return typeof value === 'string' && value.length <= 2048 && /^[a-z]:\\[^\\]/i.test(value) && !/[\x00-\x1f]/.test(value);
  }
  function normalizeConfig(value) {
    var data = value && typeof value === 'object' ? value : {};
    var mounts = [];
    if (Array.isArray(data.mounts)) data.mounts.slice(0, maxMounts).forEach(function (item) {
      if (!item || !mountPath(item.path) || mounts.some(function (saved) { return saved.path === item.path; })) return;
      mounts.push({ path: item.path, name: item.path.split('\\').pop(), enabled: item.enabled === true });
    });
    return {
      mounts: mounts,
      askPrompt: typeof data.askPrompt === 'string' ? data.askPrompt : defaultConfig.askPrompt,
      codePrompt: typeof data.codePrompt === 'string' ? data.codePrompt : defaultConfig.codePrompt,
      maxSteps: boundedInt(data.maxSteps, 1, 50, defaultConfig.maxSteps),
      maxConsecutiveErrors: boundedInt(data.maxConsecutiveErrors, 1, 10, defaultConfig.maxConsecutiveErrors),
      maxReadLines: boundedInt(data.maxReadLines, 0, Number.MAX_SAFE_INTEGER, defaultConfig.maxReadLines),
      preventDuplicates: data.preventDuplicates !== false
    };
  }
  var runtime = normalizeConfig(host.loadAgentConfig());
  function getRuntimeConfig() { return normalizeConfig(runtime); }
  async function buildModeSystemInjection(context) {
    var requestMode = context ? context.mode : mode;
    if (requestMode !== 'Ask' && requestMode !== 'Code') return '';
    var config = context ? context.runtime : getRuntimeConfig();
    var base = (requestMode === 'Ask' ? config.askPrompt : config.codePrompt).trim();
    if (!bridgeToken || window.location.origin !== desktopOrigin) return base;
    var signal = AbortSignal.timeout(8000);
    if (context) signal = AbortSignal.any([context.signal, signal]);
    var parts = base ? [base] : [];
    var skipped = false;
    for (var item of config.mounts) {
      if (signal.aborted || (context && (owner() !== context.owner || mode !== requestMode))) break;
      if (!item.enabled) continue;
      try {
        var response = await bridgePost('/file/read-mounted', { path: item.path }, signal);
        if (!response.ok) { skipped = true; continue; }
        var data = await response.json();
        if (typeof data.content !== 'string') { skipped = true; continue; }
        if (data.content.trim()) parts.push('【挂载规则：' + item.name + '】\n' + data.content);
      } catch (_) { skipped = true; }
    }
    if (skipped && (!context || (!context.signal.aborted && owner() === context.owner && mode === requestMode))) {
      host.showToast('部分规则未载入');
    }
    return parts.join('\n\n');
  }
  var readTools = Object.freeze(['list_files', 'read_file', 'search_files']);
  function getToolsSchema() {
    function definition(name, description, parameter, schema, required) {
      return { type: 'function', function: { name: name, description: description, parameters: {
        type: 'object', properties: { [parameter]: schema }, required: required ? [parameter] : [], additionalProperties: false
      } } };
    }
    return [
      definition('list_files', '列出授权工作区中指定目录的直接子项。', 'dirPath',
        { type: 'string', description: '相对工作区的目录路径，省略时列出根目录。', default: '.', maxLength: 2048 }, false),
      definition('read_file', '读取授权工作区内的 UTF-8 文本文件。', 'filePath',
        { type: 'string', description: '相对工作区的文件路径，例如 src/main.js。', minLength: 1, maxLength: 2048 }, true),
      definition('search_files', '在授权工作区内搜索文本，按区分大小写的字面关键词匹配。', 'query',
        { type: 'string', description: '非空单行关键词，不是正则表达式。', minLength: 1, maxLength: 256 }, true)
    ];
  }
  var mode = 'Normal';
  var settings = new WeakMap();
  var runs = new WeakMap();
  var logs = [];
  var active = null;
  var capsule, modeButton, menu, menuOwner, configuring;
  var icons = {
    Normal: 'M12 4v3M9 4h3M5 8h14v12H5zM2 12v4m20-4v4M9 13h.01M15 13h.01M9 17h6',
    Ask: 'M21 21l-5-5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
    Code: 'M13 2L4 14h7l-1 8 10-12h-7l1-8z',
    menu: 'M10 3h4l.6 2.5 2 .9 2.3-1.2 2.8 2.8-1.2 2.3.9 2 2.6.7v4l-2.6.6-.9 2 1.2 2.3-2.8 2.8-2.3-1.2-2 .9L14 27h-4l-.6-2.6-2-.9-2.3 1.2-2.8-2.8 1.2-2.3-.9-2L0 17v-4l2.6-.7.9-2-1.2-2.3 2.8-2.8 2.3 1.2 2-.9zM15 15a3 3 0 1 0-6 0 3 3 0 0 0 6 0z',
    add: 'M6 3h8l4 4v14H6zM14 3v5h4M9 14h6m-3-3v6',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7',
    config: 'M3 7h7l2 2h9v11H3zM12 12v5m-2.5-2.5h5',
    reset: 'M3 12a9 9 0 1 1 3 7M3 5v7h7',
    log: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
    close: 'M6 6l12 12M18 6L6 18'
  };

  function owner() { return host.getActiveSubChatForAgent(); }
  var logOwners = new WeakMap();
  function record(event, tool, code, sub) {
    sub = sub === undefined ? owner() : sub;
    var config = settings.get(sub);
    var entry = Object.freeze({ time: new Date().toLocaleTimeString('zh-CN'), event: event, mode: mode,
      tool: tool || '', code: code || '', workspaceReady: !!(config && config.workspacePath) });
    logs.push(entry);
    logOwners.set(entry, sub);
    if (logs.length > 100) logs.shift();
    if (menu && menu.open) renderLogs();
    if (event === '模式') console.info('[MyChat Agent]', entry);
  }
  function result(code, tool, status, sub) {
    record('工具', tool, code, sub);
    var response = { ok: false, code: code, message: messages[code] };
    if (status) response.status = status;
    if (code === 'PENDING_CONFIRMATION') response.pendingConfirmation = true;
    return response;
  }
  function relativePath(value, rootAllowed) {
    if (typeof value !== 'string' || value.length > 2048 || (value !== '' && !value.trim()) || /^[\\/]|:|[\x00-\x1f]/.test(value)) return null;
    var parts = value.split(/[\\/]/).filter(function (part) { return part && part !== '.'; });
    if (parts.some(function (part) { return part === '..'; }) || (!rootAllowed && !parts.length)) return null;
    return parts.join('/');
  }
  function validate(tool, args) {
    var key = tools[tool];
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    if (Object.keys(args).some(function (field) { return field !== key && !(tool === 'write_file' && field === 'content'); })) return null;
    var hasValue = Object.hasOwn(args, key);
    if (!hasValue && tool !== 'list_files') return null;
    var value = hasValue ? args[key] : '.';
    if (key === 'query') {
      if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\0\r\n]/.test(value)) return null;
    } else {
      value = relativePath(value, tool === 'list_files');
      if (value === null) return null;
    }
    if (tool === 'write_file' && (!Object.hasOwn(args, 'content') || typeof args.content !== 'string' || !args.content.trim())) return null;
    return { args: { [key]: value }, key: tool + '\0' + value };
  }
  function checkActiveContext() {
    if (active && (owner() !== active.owner || settings.get(active.owner) !== active.config || mode !== active.mode)) {
      active.invalidated = true;
      active.controller.abort();
    }
  }
  async function executeTool(tool, args, context) {
    if (context && (context.signal.aborted || owner() !== context.owner || mode !== context.mode)) {
      return result('STALE_CONTEXT', readTools.includes(tool) ? tool : '');
    }
    var known = typeof tool === 'string' && Object.hasOwn(tools, tool);
    if (!known) tool = '';
    if (mode === 'Normal') return result('MODE_DISABLED', tool);
    if (!known) return result('UNKNOWN_TOOL', tool);
    var writes = tool === 'write_file' || tool === 'delete_file';
    if (writes && mode !== 'Code') return result('READ_ONLY', tool);
    var operation = validate(tool, args);
    if (!operation) return result('INVALID_ARGS', tool);
    var sub = owner();
    var config = sub && settings.get(sub);
    if (!config || !config.workspacePath) return result('WORKSPACE_NOT_READY', tool);
    if (window.location.origin !== desktopOrigin) return result('DESKTOP_ONLY', tool);
    if (!bridgeToken) return result('AUTH_REQUIRED', tool);
    var configForRun = context && context.runtime || runtime;
    var runKey = context || sub;
    var run = runs.get(runKey);
    if (!run) { run = { count: 0, seen: new Set() }; runs.set(runKey, run); }
    if (configForRun.preventDuplicates && run.seen.has(operation.key)) return result('DUPLICATE', tool);
    if (run.count >= configForRun.maxSteps) return result('STEP_LIMIT', tool);
    if (active) return result('BUSY', tool);
    run.count++;
    run.seen.add(operation.key);
    if (tool === 'read_file') operation.args.maxLines = configForRun.maxReadLines;
    // 现有代理没有写协议：只报告待确认，不登记执行回调，不发请求。
    if (writes) return result('PENDING_CONFIRMATION', tool);

    var controller = new AbortController();
    var request = { owner: sub, config: config, mode: mode, controller: controller, invalidated: false };
    active = request;
    var cancel = function () { request.invalidated = true; controller.abort(); };
    if (context) context.signal.addEventListener('abort', cancel, { once: true });
    var timer = window.setTimeout(function () { controller.abort(); }, 8000);
    try {
      var response = await bridgePost('/tool/execute', {
        toolName: tool, args: operation.args, workspacePath: config.workspacePath
      }, controller.signal);
      if (!response.ok) {
        checkActiveContext();
        return result(request.invalidated ? 'STALE_CONTEXT' : 'PROXY_REJECTED', tool, response.status, sub);
      }
      var data = await response.json();
      checkActiveContext();
      if (request.invalidated) return result('STALE_CONTEXT', tool, 0, sub);
      record('工具', tool, 'OK', sub);
      return { ok: true, data: data };
    } catch (_) {
      return result(request.invalidated ? 'STALE_CONTEXT' : 'PROXY_UNAVAILABLE', tool, 0, sub);
    } finally {
      window.clearTimeout(timer);
      if (context) context.signal.removeEventListener('abort', cancel);
      active = null;
    }
  }

  function execute(tool, args, context) {
    // 模型只可请求读工具；统一交给现有权限入口，不接触写删协议。
    return readTools.includes(tool) ? executeTool(tool, args, context) : result('UNKNOWN_TOOL', '');
  }

  function svg(name) {
    return '<svg width="16" height="16" viewBox="' + (name === 'menu' ? '-2 1 28 28' : '0 0 24 24') + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + icons[name] + '"></path></svg>';
  }
  function button(name, label, className) {
    var node = document.createElement('button');
    node.type = 'button';
    node.className = className || '';
    node.title = label;
    node.setAttribute('aria-label', label);
    node.innerHTML = svg(name);
    return node;
  }
  function renderMode() {
    capsule.dataset.mode = mode;
    var label = 'Agent：' + modeLabels[mode];
    modeButton.title = label;
    modeButton.setAttribute('aria-label', label);
    modeButton.innerHTML = svg(mode) + '<span>' + modeLabels[mode] + '</span>';
  }
  function renderLogs() {
    var lines = logs.filter(function (entry) { return logOwners.get(entry) === menuOwner; })
      .slice(-20).reverse().map(function (entry) {
        return [entry.time, entry.event, entry.mode, entry.tool, messages[entry.code]].filter(Boolean).join(' · ');
      });
    menu.querySelector('#agent-options-logs').textContent = lines.join('\n') || '暂无日志';
  }
  function syncWorkspace() {
    var config = settings.get(menuOwner);
    menu.querySelector('#agent-workspace-path').value = config ? config.workspacePath : '';
  }
  async function selectPath(folder, trigger) {
    var sub = menuOwner;
    if (configuring || (folder && !sub) || sub !== owner()) return;
    if (window.location.origin !== desktopOrigin) return host.showToast(messages.DESKTOP_ONLY);
    if (!bridgeToken) return host.showToast(messages.AUTH_REQUIRED);
    var before = settings.get(sub);
    var controller = new AbortController();
    var cancel = function () { controller.abort(); };
    var timer = window.setTimeout(cancel, 125000);
    menu.addEventListener('close', cancel, { once: true });
    configuring = controller;
    trigger.disabled = true;
    try {
      var response = await bridgePost(folder ? '/dialog/select-folder' : '/dialog/select-file', {}, controller.signal);
      if (!response.ok) {
        if (!controller.signal.aborted && menu.open) host.showToast(response.status === 401 ? messages.AUTH_REQUIRED : '无法授权所选路径');
        return;
      }
      var data = await response.json();
      if (controller.signal.aborted || !menu.open || menuOwner !== sub || owner() !== sub || data.canceled) return;
      if (!mountPath(data.path)) return host.showToast('选择结果无效');
      if (folder) {
        if (settings.get(sub) !== before) return;
        settings.set(sub, { workspacePath: data.path });
        runs.delete(sub);
        checkActiveContext();
        syncWorkspace();
        record('配置');
      } else {
        var next = getRuntimeConfig();
        if (next.mounts.some(function (item) { return item.path === data.path; })) return host.showToast('文件已重新授权');
        if (next.mounts.length >= maxMounts) return host.showToast('挂载数量已达上限');
        next.mounts.push({ path: data.path, enabled: false });
        saveMounts(next);
      }
    } catch (_) {
      if (!controller.signal.aborted && menu.open) host.showToast(messages.PROXY_UNAVAILABLE);
    } finally {
      configuring = null;
      menu.removeEventListener('close', cancel);
      window.clearTimeout(timer);
      trigger.disabled = false;
    }
  }
  function saveMounts(next) {
    next = normalizeConfig(next);
    if (host.saveAgentConfig(next)) runtime = next;
    else host.showToast('设置保存失败');
    renderMounts();
  }
  function renderMounts() {
    var list = menu.querySelector('#agent-mount-list');
    list.replaceChildren();
    runtime.mounts.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'agent-console-row';
      var name = document.createElement('span');
      name.className = 'agent-mount-name';
      name.textContent = item.name;
      name.title = item.path;
      var toggle = document.createElement('label');
      toggle.className = 'ui-switch ui-switch-sm';
      toggle.title = '启用后随请求发送给模型';
      toggle.innerHTML = '<input type="checkbox"><span class="ui-switch-track"></span>';
      var input = toggle.firstElementChild;
      input.checked = item.enabled;
      input.setAttribute('aria-label', '启用 ' + item.name);
      input.onchange = function () {
        var next = getRuntimeConfig();
        var mounted = next.mounts.find(function (entry) { return entry.path === item.path; });
        if (mounted) { mounted.enabled = input.checked; saveMounts(next); }
      };
      var remove = button('trash', '移除 ' + item.name, 'agent-console-icon');
      remove.onclick = function () {
        var next = getRuntimeConfig();
        next.mounts = next.mounts.filter(function (entry) { return entry.path !== item.path; });
        saveMounts(next);
      };
      row.append(name, toggle, remove);
      list.appendChild(row);
    });
  }
  function saveField(input, key) {
    var next = getRuntimeConfig();
    next[key] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value;
    next = normalizeConfig(next);
    if (host.saveAgentConfig(next)) runtime = next;
    else host.showToast('设置保存失败');
    if (input.type === 'checkbox') input.checked = runtime[key];
    else input.value = runtime[key];
  }
  function selectTab(index, focus) {
    var tabs = menu.querySelectorAll('[role="tab"]');
    tabs.forEach(function (tab, i) {
      tab.setAttribute('aria-selected', String(index === i));
      tab.tabIndex = index === i ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = index !== i;
    });
    if (focus) tabs[index].focus();
  }
  async function updateProxyStatus() {
    var status = menu.querySelector('#agent-options-status');
    if (window.location.origin !== desktopOrigin) { status.textContent = '仅桌面端连接代理'; return; }
    status.textContent = '正在检查代理';
    var controller = new AbortController();
    var cancel = function () { controller.abort(); };
    var timer = window.setTimeout(cancel, 2500);
    menu.addEventListener('close', cancel, { once: true });
    try {
      var response = await window.fetch('http://127.0.0.1:19528/health', {
        mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal
      });
      if (!response.ok || (await response.json()).status !== 'ok') throw new Error();
      if (!controller.signal.aborted && menu.open) status.textContent = bridgeToken ? '本地代理在线' : messages.AUTH_REQUIRED;
    } catch (_) {
      if (menu.open && status.textContent === '正在检查代理') status.textContent = '本地代理离线';
    } finally {
      window.clearTimeout(timer);
      menu.removeEventListener('close', cancel);
    }
  }
  function openMenu() {
    if (!menu) {
      menu = document.createElement('dialog');
      menu.className = 'modal modal-overlay agent-console';
      menu.setAttribute('aria-labelledby', 'agent-options-title');
      menu.innerHTML = '<div class="modal-card agent-console-card">' +
        '<header><h2 class="modal-title" id="agent-options-title">Agent 控制台</h2></header>' +
        '<div id="agent-options-status" role="status"></div>' +
        '<div class="agent-tabs" role="tablist" aria-label="控制台分类">' +
        ['工作区与日志', '提示词与技能', '运行规则'].map(function (label, i) {
          return '<button type="button" role="tab" id="agent-tab-' + i + '" aria-controls="agent-panel-' + i + '">' + label + '</button>';
        }).join('') + '</div>' +
        '<section id="agent-panel-0" role="tabpanel" aria-labelledby="agent-tab-0"><label for="agent-workspace-path">工作区路径</label>' +
        '<div class="agent-console-row" id="agent-workspace-actions"><input id="agent-workspace-path" type="text" readonly placeholder="未选择"></div>' +
        '<div>运行日志</div><pre id="agent-options-logs"></pre></section>' +
        '<section id="agent-panel-1" role="tabpanel" aria-labelledby="agent-tab-1" hidden>' +
        '<label>Ask 模式提示词<textarea rows="4" data-agent-field="askPrompt"></textarea></label>' +
        '<label>Code 模式提示词<textarea rows="4" data-agent-field="codePrompt"></textarea></label>' +
        '<div class="agent-console-row" id="agent-mount-actions"><span>挂载规则</span></div><div id="agent-mount-list"></div></section>' +
        '<section id="agent-panel-2" role="tabpanel" aria-labelledby="agent-tab-2" hidden>' +
        '<label class="agent-console-row">单轮工具步数<input type="number" min="1" max="50" step="1" data-agent-field="maxSteps"></label>' +
        '<label class="agent-console-row">连续报错阈值<input type="number" min="1" max="10" step="1" data-agent-field="maxConsecutiveErrors"></label>' +
        '<label class="agent-console-row">读取行数（0 不限）<input type="number" min="0" step="1" data-agent-field="maxReadLines"></label>' +
        '<div class="agent-console-row">禁止重复调用<label class="ui-switch ui-switch-sm"><input type="checkbox" aria-label="禁止重复调用" data-agent-field="preventDuplicates"><span class="ui-switch-track"></span></label></div></section></div>';
      var close = button('close', '关闭', 'agent-console-icon');
      close.onclick = function () { menu.close(); };
      menu.querySelector('header').appendChild(close);
      var apply = button('config', '选择文件夹', 'agent-console-icon');
      apply.onclick = function () { void selectPath(true, apply); };
      var add = button('add', '添加文件', 'agent-console-icon');
      add.onclick = function () { void selectPath(false, add); };
      menu.querySelector('#agent-mount-actions').appendChild(add);
      var reset = button('reset', '重置路径', 'agent-console-icon');
      reset.onclick = async function () {
        var sub = menuOwner;
        if (!sub || !await window.showAppConfirm('清除当前工作区？', { title: '重置路径' }) || !menu.open || menuOwner !== sub || owner() !== sub) return;
        settings.delete(sub);
        runs.delete(sub);
        if (configuring) configuring.abort();
        checkActiveContext();
        syncWorkspace();
        record('重置');
      };
      menu.querySelector('#agent-workspace-actions').append(apply, reset);
      menu.querySelectorAll('[data-agent-field]').forEach(function (input) {
        input.onchange = function () { saveField(input, input.dataset.agentField); };
      });
      menu.querySelectorAll('[role="tab"]').forEach(function (tab, i) {
        tab.onclick = function () { selectTab(i, false); };
        tab.onkeydown = function (event) {
          var next = { ArrowLeft: (i + 2) % 3, ArrowRight: (i + 1) % 3, Home: 0, End: 2 }[event.key];
          if (next !== undefined) { event.preventDefault(); selectTab(next, true); }
        };
      });
      document.body.appendChild(menu);
      menu.addEventListener('close', function () { if (!menu.open) menu.classList.remove('show'); });
      menu.addEventListener('click', function (event) { if (event.target === menu) menu.close(); });
    }
    if (menu.open) return;
    menuOwner = owner();
    syncWorkspace();
    renderMounts();
    renderLogs();
    menu.querySelectorAll('[data-agent-field]').forEach(function (input) {
      if (input.type === 'checkbox') input.checked = runtime[input.dataset.agentField];
      else input.value = runtime[input.dataset.agentField];
    });
    selectTab(0, false);
    menu.classList.add('show');
    menu.showModal();
    updateProxyStatus();
  }

  function mount() {
    if (capsule) return;
    // 宿主异步加载存储；先让它识别已挂载的重试轨道，再插入胶囊。
    var track = document.querySelector('[data-toolbar-track="aboveInput"]');
    if (!track && document.querySelector('.auto-retry-toolbar')) {
      host.initToolbarSorting();
      track = document.querySelector('[data-toolbar-track="aboveInput"]');
    }
    if (!track) return;
    capsule = document.createElement('div');
    capsule.className = 'agent-mode-capsule';
    capsule.dataset.toolbarItem = 'agent-mode';
    modeButton = button('Normal', 'Agent：普通', 'agent-mode-switch');
    modeButton.id = 'agent-mode-toggle';
    var more = button('menu', 'Agent 控制台');
    modeButton.addEventListener('click', function () {
      mode = modes[(modes.indexOf(mode) + 1) % modes.length];
      checkActiveContext();
      renderMode();
      record('模式');
    });
    more.addEventListener('click', openMenu);
    capsule.addEventListener('contextmenu', function (event) {
      if (event.pointerType === 'touch') return;
      event.preventDefault();
      event.stopPropagation();
      openMenu();
    });
    capsule.append(modeButton, more);
    renderMode();
    track.appendChild(capsule);
    host.initToolbarSorting();
  }
  window.MyChatAgent = Object.freeze({ executeTool: executeTool, execute: execute, getToolsSchema: getToolsSchema,
    get maxSteps() { return runtime.maxSteps; }, getRuntimeConfig: getRuntimeConfig, buildModeSystemInjection: buildModeSystemInjection,
    getMode: function () { return mode; }, getLogs: function () { return logs.slice(); } });
  function onContextChanged() {
    checkActiveContext();
    if (menu && menu.open && menuOwner !== owner()) {
      if (configuring) configuring.abort();
      menu.close();
    }
  }
  window.addEventListener('mychat-context-changed', onContextChanged);
  window.addEventListener('mychat-session-selected', onContextChanged);
  // 自动重试先挂载输入上方轨道；若脚本被延后加载则再尝试一次。
  mount();
  if (!capsule) window.addEventListener('DOMContentLoaded', mount, { once: true });
}());
