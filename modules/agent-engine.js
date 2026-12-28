/* 本地 Agent 权限入口：不解析模型文本，不接管模型请求。 */
(function () {
  'use strict';

  var host = window.MyChat;
  var desktopOrigin = 'http://127.0.0.1:19527';
  var endpoint = 'http://127.0.0.1:19528/tool/execute';
  var modes = ['Normal', 'Ask', 'Code'];
  var modeLabels = { Normal: '普通', Ask: '只读', Code: '代码' };
  var tools = Object.freeze({ list_files: 'dirPath', read_file: 'filePath', search_files: 'query', write_file: 'filePath', delete_file: 'filePath' });
  var messages = Object.freeze({
    MODE_DISABLED: '普通模式禁用工具', UNKNOWN_TOOL: '不支持此工具', READ_ONLY: '只读模式禁止修改',
    INVALID_ARGS: '工具参数无效', WORKSPACE_NOT_READY: '工作区路径未就绪', DESKTOP_ONLY: '仅桌面端可连接代理',
    AUTH_REQUIRED: '缺少工作区凭据', DUPLICATE: '已提交相同操作', STEP_LIMIT: '已达子对话步数上限',
    BUSY: '工作区操作进行中', PENDING_CONFIRMATION: '待确认；代理仅只读',
    PROXY_REJECTED: '代理拒绝请求', PROXY_UNAVAILABLE: '无法连接只读代理', STALE_CONTEXT: '工具上下文已变更', OK: '操作成功'
  });
  var maxSteps = 12;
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
  var capsule, modeButton, menu, configuring;
  var icons = {
    Normal: 'M12 4v3M9 4h3M5 8h14v12H5zM2 12v4m20-4v4M9 13h.01M15 13h.01M9 17h6',
    Ask: 'M21 21l-5-5M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
    Code: 'M13 2L4 14h7l-1 8 10-12h-7l1-8z',
    menu: 'M5 12h.01M12 12h.01M19 12h.01',
    config: 'M3 7h7l2 2h9v11H3zM12 12v5m-2.5-2.5h5',
    reset: 'M3 12a9 9 0 1 1 3 7M3 5v7h7',
    log: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
    close: 'M6 6l12 12M18 6L6 18'
  };

  function owner() { return host.getActiveSubChatForAgent(); }
  function record(event, tool, code) {
    var config = settings.get(owner());
    var entry = Object.freeze({ time: new Date().toLocaleTimeString('zh-CN'), event: event, mode: mode,
      tool: tool || '', code: code || '', workspaceReady: !!(config && config.workspacePath) });
    logs.push(entry);
    if (logs.length > 100) logs.shift();
    if (event === '模式') console.info('[MyChat Agent]', entry);
  }
  function result(code, tool, status) {
    record('工具', tool, code);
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
    if (!config.auth) return result('AUTH_REQUIRED', tool);
    var run = runs.get(sub);
    if (!run) { run = new Set(); runs.set(sub, run); }
    if (run.has(operation.key)) return result('DUPLICATE', tool);
    if (run.size >= maxSteps) return result('STEP_LIMIT', tool);
    if (active) return result('BUSY', tool);
    run.add(operation.key);
    // 现有代理没有写协议：只报告待确认，不登记执行回调，不发请求。
    if (writes) return result('PENDING_CONFIRMATION', tool);

    var controller = new AbortController();
    var request = { owner: sub, config: config, mode: mode, controller: controller, invalidated: false };
    active = request;
    var cancel = function () { request.invalidated = true; controller.abort(); };
    if (context) context.signal.addEventListener('abort', cancel, { once: true });
    var timer = window.setTimeout(function () { controller.abort(); }, 8000);
    try {
      var response = await window.fetch(endpoint, {
        method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.auth, 'X-Workspace-Auth': config.auth },
        body: JSON.stringify({ toolName: tool, args: operation.args, workspacePath: config.workspacePath })
      });
      if (!response.ok) {
        checkActiveContext();
        return result(request.invalidated ? 'STALE_CONTEXT' : 'PROXY_REJECTED', tool, response.status);
      }
      var data = await response.json();
      checkActiveContext();
      if (request.invalidated) return result('STALE_CONTEXT', tool);
      record('工具', tool, 'OK');
      return { ok: true, data: data };
    } catch (_) {
      return result(request.invalidated ? 'STALE_CONTEXT' : 'PROXY_UNAVAILABLE', tool);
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
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + icons[name] + '"></path></svg>';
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
  async function configure(reset) {
    var sub = owner();
    if (configuring) return;
    if (!sub) return host.showToast('未加载子对话');
    if (reset) {
      settings.delete(sub);
      checkActiveContext();
      record('重置');
      host.showToast('已重置工作区');
      return;
    }
    if (window.location.origin !== desktopOrigin) return host.showToast(messages.DESKTOP_ONLY);
    configuring = true;
    try {
      var config = settings.get(sub);
      var raw = await window.showAppPrompt('输入代理授权目录', config ? config.workspacePath : '', { title: '工作区路径' });
      if (raw === null || owner() !== sub) return;
      var workspacePath = raw.trim();
      if (workspacePath.length > 2048 || !/^(?:[a-z]:[\\/][^\\/]|\/[^/])/i.test(workspacePath) || /[\x00-\x1f]/.test(workspacePath)) {
        return host.showToast('请输入绝对目录');
      }
      var auth = await window.showAppPrompt('输入代理启动凭据', '', { title: '工作区凭据', inputType: 'password' });
      if (auth === null || owner() !== sub) return;
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(auth)) return host.showToast('凭据格式无效');
      settings.set(sub, { workspacePath: workspacePath, auth: auth });
      checkActiveContext();
      record('配置');
      host.showToast('配置已载入');
    } finally { configuring = false; }
  }
  function openMenu() {
    if (!menu) {
      menu = document.createElement('dialog');
      menu.className = 'app-dialog-overlay';
      menu.hidden = true;
      menu.setAttribute('aria-labelledby', 'agent-options-title');
      var card = document.createElement('div');
      card.className = 'app-dialog-card modal-card';
      var title = document.createElement('h2');
      title.id = 'agent-options-title'; title.textContent = 'Agent 设置';
      var status = document.createElement('p');
      status.id = 'agent-options-status';
      var actions = document.createElement('div');
      actions.className = 'app-dialog-actions';
      [['config', '配置工作区', function () { return configure(false); }],
       ['reset', '重置路径', async function () {
         var sub = owner();
         if (sub && await window.showAppConfirm('清除路径和凭据？', { title: '重置路径' }) && owner() === sub) await configure(true);
       }],
       ['log', '运行日志', function () {
         var lines = logs.slice(-20).reverse().map(function (entry) {
           return [entry.time, entry.event, entry.mode, entry.tool, messages[entry.code]].filter(Boolean).join(' · ');
         });
         return window.showAppAlert(lines.join('\n') || '暂无日志', { title: '运行日志' });
       }], ['close', '关闭']].forEach(function (item) {
        var node = button(item[0], item[1], 'app-dialog-button');
        node.addEventListener('click', function () { menu.close(); if (item[2]) item[2](); });
        actions.appendChild(node);
      });
      card.append(title, status, actions);
      menu.appendChild(card);
      document.body.appendChild(menu);
      menu.addEventListener('close', function () { if (!menu.open) menu.hidden = true; });
      menu.addEventListener('click', function (event) { if (event.target === menu) menu.close(); });
    }
    if (menu.open) return;
    menu.querySelector('#agent-options-status').textContent = settings.has(owner()) ? '工作区已配置' : '工作区未配置';
    menu.hidden = false;
    menu.showModal();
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
    var more = button('menu', 'Agent 设置');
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
    maxSteps: maxSteps, getMode: function () { return mode; }, getLogs: function () { return logs.slice(); } });
  window.addEventListener('mychat-context-changed', checkActiveContext);
  window.addEventListener('mychat-session-selected', checkActiveContext);
  // 自动重试先挂载输入上方轨道；若脚本被延后加载则再尝试一次。
  mount();
  if (!capsule) window.addEventListener('DOMContentLoaded', mount, { once: true });
}());
