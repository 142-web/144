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
  var readTools = Object.freeze(['list_files', 'read_file', 'search_files']);
  var writeTools = Object.freeze(['write_file', 'replace_in_file']);
  var commandTools = Object.freeze(['run_command']);
  var allTools = Object.freeze(readTools.concat(writeTools, commandTools));
  var toolLabels = Object.freeze({
    list_files: '列出目录',
    read_file: '读取文件',
    search_files: '搜索文本',
    write_file: '写入文件',
    replace_in_file: '局部替换',
    run_command: '执行命令',
    delegate_subtask: '派发子任务'
  });
  var tools = Object.freeze({
    list_files: 'dirPath',
    read_file: 'filePath',
    search_files: 'query',
    write_file: 'path',
    replace_in_file: 'path',
    run_command: 'command'
  });
  var defaultPermissions = Object.freeze({
    subtaskEnabled: false,
    autoApproveRead: false,
    autoApproveWrite: false,
    autoApproveCommand: false,
    autoApproveSubtask: false
  });
  var permissionDefs = Object.freeze([
    { key: 'subtaskEnabled', label: '启用后台子任务' },
    { key: 'autoApproveRead', label: '自动允许读取文件' },
    { key: 'autoApproveWrite', label: '自动允许写入/修改文件' },
    { key: 'autoApproveCommand', label: '自动允许执行命令' },
    { key: 'autoApproveSubtask', label: '自动允许派发子任务' }
  ]);
  var messages = Object.freeze({
    MODE_DISABLED: '普通模式禁用工具', UNKNOWN_TOOL: '不支持此工具', READ_ONLY: '只读模式禁止修改',
    INVALID_ARGS: '工具参数无效', WORKSPACE_NOT_READY: '工作区路径未就绪', DESKTOP_ONLY: '仅桌面端可连接代理',
    AUTH_REQUIRED: '请从托盘重启桌面端', DUPLICATE: '已提交相同操作', STEP_LIMIT: '已达子对话步数上限',
    BUSY: '工作区操作进行中', PROXY_REJECTED: '代理拒绝请求', PROXY_UNAVAILABLE: '无法连接本地代理',
    STALE_CONTEXT: '工具上下文已变更', REJECTED: '用户拒绝了本次操作', OK: '操作成功'
  });
  var defaultConfig = Object.freeze({
    askPrompt: '只读侦察：检查相关代码与文档，给出证据、风险和建议，不修改文件。',
    codePrompt: '编码施工：先定位相关代码，再说明最小变更和验证方式。仅使用已授权工具，不声称完成未执行的修改。',
    maxSteps: 12, maxConsecutiveErrors: 3, maxReadLines: 250, preventDuplicates: true,
    subtaskProviderId: '', subtaskModel: ''
  });
  function boundedInt(value, min, max, fallback) {
    return Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
  }
  function mountPath(value) {
    return typeof value === 'string' && value.length <= 2048 && /^[a-z]:\\[^\\]/i.test(value) && !/[\x00-\x1f]/.test(value);
  }
  function normalizePermissions(value) {
    var src = value && typeof value === 'object' ? value : {};
    return {
      subtaskEnabled: src.subtaskEnabled === true,
      autoApproveRead: src.autoApproveRead === true,
      autoApproveWrite: src.autoApproveWrite === true,
      autoApproveCommand: src.autoApproveCommand === true,
      autoApproveSubtask: src.autoApproveSubtask === true
    };
  }
  function normalizeConfig(value) {
    var data = value && typeof value === 'object' ? value : {};
    var mounts = [];
    if (Array.isArray(data.mounts)) data.mounts.slice(0, maxMounts).forEach(function (item) {
      if (!item || !mountPath(item.path) || mounts.some(function (saved) { return saved.path === item.path; })) return;
      mounts.push({ path: item.path, name: item.path.split('\\').pop(), enabled: item.enabled === true });
    });
    var subtaskProviderId = typeof data.subtaskProviderId === 'string' ? data.subtaskProviderId.trim() : '';
    var subtaskModel = typeof data.subtaskModel === 'string' ? data.subtaskModel.trim() : '';
    if (!subtaskProviderId || !subtaskModel) {
      subtaskProviderId = '';
      subtaskModel = '';
    }
    return {
      mounts: mounts,
      askPrompt: typeof data.askPrompt === 'string' ? data.askPrompt : defaultConfig.askPrompt,
      codePrompt: typeof data.codePrompt === 'string' ? data.codePrompt : defaultConfig.codePrompt,
      maxSteps: boundedInt(data.maxSteps, 1, 50, defaultConfig.maxSteps),
      maxConsecutiveErrors: boundedInt(data.maxConsecutiveErrors, 1, 10, defaultConfig.maxConsecutiveErrors),
      maxReadLines: boundedInt(data.maxReadLines, 0, Number.MAX_SAFE_INTEGER, defaultConfig.maxReadLines),
      preventDuplicates: data.preventDuplicates !== false,
      subtaskProviderId: subtaskProviderId,
      subtaskModel: subtaskModel
    };
  }
  var runtime = normalizeConfig(host.loadAgentConfig());
  function getRuntimeConfig() { return normalizeConfig(runtime); }
  function normalizeModeName(value) {
    var key = String(value || '').toLowerCase();
    return key === 'ask' ? 'Ask' : key === 'code' ? 'Code' : '';
  }
  function effectiveModeFor(context) {
    if (!context) return normalizeModeName(mode);
    if (context.isSubtask === true) {
      var main = normalizeModeName(context.mainMode);
      if (main === 'Ask') return 'Ask';
      if (main === 'Code') return normalizeModeName(context.mode) === 'Code' ? 'Code' : 'Ask';
      return '';
    }
    return normalizeModeName(context.mode);
  }
  function contextStillValid(context) {
    if (!context) return true;
    if (context.signal && context.signal.aborted) return false;
    if (owner() !== context.owner) return false;
    if (context.isSubtask === true) {
      var mainMode = normalizeModeName(context.mainMode);
      if (!mainMode || mode !== mainMode) return false;
      return effectiveModeFor(context) !== '';
    }
    return mode === normalizeModeName(context.mode);
  }
  async function buildModeSystemInjection(context) {
    var requestMode = effectiveModeFor(context);
    if (requestMode !== 'Ask' && requestMode !== 'Code') return '';
    var config = context ? context.runtime : getRuntimeConfig();
    var base = (requestMode === 'Ask' ? config.askPrompt : config.codePrompt).trim();
    if (!bridgeToken || window.location.origin !== desktopOrigin) return base;
    var signal = AbortSignal.timeout(8000);
    if (context) signal = AbortSignal.any([context.signal, signal]);
    var parts = base ? [base] : [];
    var skipped = false;
    for (var item of config.mounts) {
      if (signal.aborted || (context && !contextStillValid(context))) break;
      if (!item.enabled) continue;
      try {
        var response = await bridgePost('/file/read-mounted', { path: item.path }, signal);
        if (!response.ok) { skipped = true; continue; }
        var data = await response.json();
        if (typeof data.content !== 'string') { skipped = true; continue; }
        if (data.content.trim()) parts.push('【挂载规则：' + item.name + '】\n' + data.content);
      } catch (_) { skipped = true; }
    }
    if (skipped && (!context || contextStillValid(context))) {
      host.showToast('部分规则未载入');
    }
    return parts.join('\n\n');
  }
  function getToolsSchema(targetMode, permissions, options) {
    var key = String(targetMode === undefined ? mode : targetMode || '').toLowerCase();
    if (key !== 'ask' && key !== 'code') return [];
    var perms = normalizePermissions(permissions);
    var isSubtask = !!(options && options.isSubtask === true);
    function definition(name, description, properties, required) {
      return { type: 'function', function: { name: name, description: description, parameters: {
        type: 'object', properties: properties, required: required || [], additionalProperties: false
      } } };
    }
    var schemas = [
      definition('list_files', '列出授权工作区中指定目录的直接子项。', {
        dirPath: { type: 'string', description: '相对工作区的目录路径，省略时列出根目录。', default: '.', maxLength: 2048 }
      }, []),
      definition('read_file', '读取授权工作区内的 UTF-8 文本文件。', {
        filePath: { type: 'string', description: '相对工作区的文件路径，例如 src/main.js。', minLength: 1, maxLength: 2048 }
      }, ['filePath']),
      definition('search_files', '在授权工作区内搜索文本，按区分大小写的字面关键词匹配。', {
        query: { type: 'string', description: '非空单行关键词，不是正则表达式。', minLength: 1, maxLength: 256 }
      }, ['query'])
    ];
    if (key === 'code') {
      schemas.push(
        definition('write_file', '向授权工作区内的指定相对路径写入 UTF-8 文本文件（不存在则创建，存在则覆盖）。', {
          path: { type: 'string', description: '相对工作区的文件路径，例如 src/new.js。', minLength: 1, maxLength: 2048 },
          content: { type: 'string', description: '要写入的完整文本内容。' }
        }, ['path', 'content']),
        definition('replace_in_file', '在授权工作区内的指定文本文件中执行字面字符串替换。', {
          path: { type: 'string', description: '相对工作区的文件路径。', minLength: 1, maxLength: 2048 },
          search: { type: 'string', description: '要查找的非空原文片段。', minLength: 1 },
          replace: { type: 'string', description: '用于替换的新文本。' },
          replaceAll: { type: 'boolean', description: '是否替换全部匹配项，默认仅替换首处。', default: false }
        }, ['path', 'search', 'replace']),
        definition('run_command', '在授权工作区根目录执行命令行指令并返回退出码及输出。', {
          command: { type: 'string', description: '要执行的命令字符串。', minLength: 1, maxLength: 4000 },
          timeoutMs: { type: 'integer', description: '超时时间（毫秒），范围 1000-120000，默认 30000。', minimum: 1000, maximum: 120000 }
        }, ['command'])
      );
    }
    if (!isSubtask && perms.subtaskEnabled === true) {
      schemas.push(definition('delegate_subtask',
        key === 'ask' ? '派发后台子任务执行独立目标。主对话为只读模式时子任务固定为 ask 只读模式，禁止升级为 code。'
          : '派发后台子任务执行独立目标，可指定 ask 只读或 code 代码模式。', {
          goal: { type: 'string', description: '明确的子任务目标与期望输出格式。', minLength: 1, maxLength: 4000 },
          mode: { type: 'string', enum: ['ask', 'code'], description: key === 'ask' ? '子任务运行模式；主对话为只读时强制 ask。' : '子任务运行模式，默认 ask。', default: 'ask' },
          context: { type: 'string', description: '传给子任务的必要背景信息摘要。' }
        }, ['goal']));
    }
    return schemas;
  }
  function needsApproval(toolName, permissions) {
    var perms = normalizePermissions(permissions);
    if (readTools.includes(toolName)) return !perms.autoApproveRead;
    if (writeTools.includes(toolName)) return !perms.autoApproveWrite;
    if (commandTools.includes(toolName)) return !perms.autoApproveCommand;
    if (toolName === 'delegate_subtask') return !perms.autoApproveSubtask;
    return true;
  }
  function getActionMeta(toolName, args) {
    var data = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    var label = toolLabels[toolName] || String(toolName || '未知操作');
    var summary = '';
    var detail = '';
    if (toolName === 'list_files') {
      summary = typeof data.dirPath === 'string' && data.dirPath.trim() ? data.dirPath : '.';
    } else if (toolName === 'read_file') {
      summary = typeof data.filePath === 'string' ? data.filePath : '';
    } else if (toolName === 'search_files') {
      summary = typeof data.query === 'string' ? data.query : '';
    } else if (toolName === 'write_file') {
      summary = typeof data.path === 'string' ? data.path : '';
      detail = typeof data.content === 'string' ? data.content : '';
    } else if (toolName === 'replace_in_file') {
      summary = typeof data.path === 'string' ? data.path : '';
      detail = '查找：\n' + (typeof data.search === 'string' ? data.search : '') +
        '\n\n替换为：\n' + (typeof data.replace === 'string' ? data.replace : '') +
        (data.replaceAll ? '\n\n（替换全部匹配）' : '');
    } else if (toolName === 'run_command') {
      summary = typeof data.command === 'string' ? data.command : '';
      if (Number.isSafeInteger(data.timeoutMs)) detail = '超时：' + data.timeoutMs + ' ms';
    } else if (toolName === 'delegate_subtask') {
      var requested = String(data.mode || 'ask').toLowerCase() === 'code' ? 'code' : 'ask';
      var targetMode = normalizeModeName(mode) === 'Ask' ? 'ask' : requested;
      var goal = typeof data.goal === 'string' ? data.goal : '';
      var background = typeof data.context === 'string' ? data.context : '';
      summary = '模式：' + targetMode + ' · ' + (goal.length > 120 ? goal.slice(0, 120) + '…' : goal);
      detail = '子任务模式：' + targetMode + '\n子任务目标：\n' + goal + (background ? '\n\n背景信息：\n' + background : '');
    } else {
      try { detail = JSON.stringify(data, null, 2); } catch (_) { detail = ''; }
    }
    return { tool: toolName, label: label, summary: summary, detail: detail };
  }
  function getArchivedSubtaskIds(sub) {
    if (!sub || !Array.isArray(sub.agentSubtasks)) return [];
    return Array.from(new Set(sub.agentSubtasks.filter(function (id) {
      return typeof id === 'string' && id && id !== sub.id;
    })));
  }

  function archiveSubtask(parent, archive) {
    if (!parent || parent !== owner() || !archive || archive.parentSubChatId !== parent.id ||
        typeof archive.id !== 'string' || !archive.id || archive.id === parent.id) return false;
    var previous = parent.agentSubtasks;
    var ids = getArchivedSubtaskIds(parent);
    if (ids.includes(archive.id)) return false;
    parent.agentSubtasks = ids.concat(archive.id);
    if (host.persistAgentSubChat(parent, archive)) return true;
    if (previous === undefined) delete parent.agentSubtasks;
    else parent.agentSubtasks = previous;
    return false;
  }

  var mode = 'Normal';
  var runs = new WeakMap();
  var logs = [];
  var active = null;
  var capsule, modeButton, menu, menuOwner, configuring;
  // 权限与工作区直接落在 subChat 字段，随会话一起持久化；本模块不再使用内存缓存。
  function getPermissions(sub) {
    var target = sub === undefined ? owner() : sub;
    if (!target || typeof target !== 'object') return normalizePermissions(defaultPermissions);
    return normalizePermissions(target.agentPermissions);
  }
  function setPermission(sub, key, value) {
    if (!sub || typeof sub !== 'object' || !Object.hasOwn(defaultPermissions, key)) return false;
    var current = getPermissions(sub);
    current[key] = value === true;
    sub.agentPermissions = current;
    return true;
  }
  function persistSubChat(sub) {
    if (typeof host.persistAgentSubChat === 'function') return host.persistAgentSubChat(sub) !== false;
    if (typeof host.saveCurrentSession === 'function') return host.saveCurrentSession() !== false;
    return false;
  }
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
    var entry = Object.freeze({ time: new Date().toLocaleTimeString('zh-CN'), event: event, mode: mode,
      tool: tool || '', code: code || '', workspaceReady: !!(sub && typeof sub.workspacePath === 'string' && sub.workspacePath) });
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
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    var fields = Object.keys(args);
    if (tool === 'list_files') {
      if (fields.some(function (f) { return f !== 'dirPath'; })) return null;
      var dir = Object.hasOwn(args, 'dirPath') ? args.dirPath : '.';
      dir = relativePath(dir, true);
      if (dir === null) return null;
      return { args: { dirPath: dir }, key: tool + '\0' + dir };
    }
    if (tool === 'read_file') {
      if (fields.some(function (f) { return f !== 'filePath'; }) || !Object.hasOwn(args, 'filePath')) return null;
      var file = relativePath(args.filePath, false);
      if (file === null) return null;
      return { args: { filePath: file }, key: tool + '\0' + file };
    }
    if (tool === 'search_files') {
      if (fields.some(function (f) { return f !== 'query'; }) || !Object.hasOwn(args, 'query')) return null;
      var query = args.query;
      if (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\0\r\n]/.test(query)) return null;
      return { args: { query: query }, key: tool + '\0' + query };
    }
    if (tool === 'write_file') {
      if (fields.some(function (f) { return f !== 'path' && f !== 'content'; })) return null;
      if (!Object.hasOwn(args, 'path') || !Object.hasOwn(args, 'content')) return null;
      var writePath = relativePath(args.path, false);
      if (writePath === null || typeof args.content !== 'string') return null;
      var writeArgs = { path: writePath, content: args.content };
      return { args: writeArgs, key: tool + '\0' + JSON.stringify(writeArgs) };
    }
    if (tool === 'replace_in_file') {
      if (fields.some(function (f) { return f !== 'path' && f !== 'search' && f !== 'replace' && f !== 'replaceAll'; })) return null;
      if (!Object.hasOwn(args, 'path') || !Object.hasOwn(args, 'search') || !Object.hasOwn(args, 'replace')) return null;
      var replacePath = relativePath(args.path, false);
      if (replacePath === null || typeof args.search !== 'string' || !args.search.length || typeof args.replace !== 'string') return null;
      if (Object.hasOwn(args, 'replaceAll') && typeof args.replaceAll !== 'boolean') return null;
      var replaceArgs = { path: replacePath, search: args.search, replace: args.replace };
      if (args.replaceAll === true) replaceArgs.replaceAll = true;
      return { args: replaceArgs, key: tool + '\0' + JSON.stringify(replaceArgs) };
    }
    if (tool === 'run_command') {
      if (fields.some(function (f) { return f !== 'command' && f !== 'timeoutMs'; })) return null;
      if (!Object.hasOwn(args, 'command')) return null;
      var cmd = args.command;
      if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > 4000 || /\0/.test(cmd)) return null;
      var cmdArgs = { command: cmd };
      if (Object.hasOwn(args, 'timeoutMs')) {
        if (!Number.isSafeInteger(args.timeoutMs)) return null;
        cmdArgs.timeoutMs = Math.max(1000, Math.min(120000, args.timeoutMs));
      }
      return { args: cmdArgs, key: tool + '\0' + JSON.stringify(cmdArgs) };
    }
    return null;
  }
  function checkActiveContext() {
    if (active && (owner() !== active.owner ||
      (active.owner && (active.owner.workspacePath || '') !== active.workspacePath) ||
      mode !== active.mode)) {
      active.invalidated = true;
      active.controller.abort();
    }
  }
  async function executeTool(tool, args, context) {
    if (context && !contextStillValid(context)) {
      return result('STALE_CONTEXT', allTools.includes(tool) ? tool : '');
    }
    var effectiveMode = effectiveModeFor(context);
    var known = typeof tool === 'string' && Object.hasOwn(tools, tool);
    if (!known) tool = '';
    if (!effectiveMode) return result('MODE_DISABLED', tool);
    if (!known) return result('UNKNOWN_TOOL', tool);
    var mutates = writeTools.includes(tool) || commandTools.includes(tool);
    if (mutates && effectiveMode !== 'Code') return result('READ_ONLY', tool);
    var operation = validate(tool, args);
    if (!operation) return result('INVALID_ARGS', tool);
    var sub = owner();
    var workspacePath = sub && typeof sub.workspacePath === 'string' ? sub.workspacePath : '';
    if (!workspacePath || !mountPath(workspacePath)) return result('WORKSPACE_NOT_READY', tool);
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

    var fetchTimeout = tool === 'run_command'
      ? (operation.args.timeoutMs || 30000) + 10000
      : writeTools.includes(tool) ? 15000 : 8000;
    var controller = new AbortController();
    var request = { owner: sub, workspacePath: workspacePath, mode: mode, controller: controller, invalidated: false };
    active = request;
    var cancel = function () { request.invalidated = true; controller.abort(); };
    if (context) context.signal.addEventListener('abort', cancel, { once: true });
    var timer = window.setTimeout(function () { controller.abort(); }, fetchTimeout);
    try {
      var response = await bridgePost('/tool/execute', {
        toolName: tool, args: operation.args, workspacePath: workspacePath
      }, controller.signal);
      if (!response.ok) {
        var errDetail = '';
        try {
          var errPayload = await response.json();
          if (errPayload && typeof errPayload.error === 'string' && errPayload.error.trim()) {
            errDetail = errPayload.error.trim();
          }
        } catch (_) {}
        checkActiveContext();
        var rejected = result(request.invalidated ? 'STALE_CONTEXT' : 'PROXY_REJECTED', tool, response.status, sub);
        if (!request.invalidated && errDetail) rejected.message = errDetail;
        return rejected;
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
    return allTools.includes(tool) ? executeTool(tool, args, context) : result('UNKNOWN_TOOL', '');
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
    var sub = menuOwner;
    menu.querySelector('#agent-workspace-path').value = sub && typeof sub.workspacePath === 'string' ? sub.workspacePath : '';
  }
  function syncSubChatPermissions() {
    var container = menu && menu.querySelector('#agent-subchat-permissions');
    if (!container) return;
    var sub = menuOwner;
    var perms = getPermissions(sub);
    container.querySelectorAll('input[data-perm-key]').forEach(function (input) {
      input.checked = perms[input.dataset.permKey] === true;
      input.disabled = !sub;
    });
  }
  function renderSubtaskModelSelect() {
    var select = menu && menu.querySelector('#agent-subtask-model');
    if (!select) return;
    select.replaceChildren();
    var defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '跟随当前主对话模型';
    select.appendChild(defOpt);
    var savedPid = runtime.subtaskProviderId;
    var savedMid = runtime.subtaskModel;
    var targetVal = savedPid && savedMid ? JSON.stringify([savedPid, savedMid]) : '';
    var found = false;
    var providers = typeof host.getProviders === 'function' ? host.getProviders() : [];
    (Array.isArray(providers) ? providers : []).forEach(function (provider) {
      if (!provider || !provider.id || !Array.isArray(provider.models) || !provider.models.length) return;
      var group = document.createElement('optgroup');
      group.label = provider.name || provider.id;
      provider.models.forEach(function (model) {
        if (!model || !model.id) return;
        var opt = document.createElement('option');
        var val = JSON.stringify([provider.id, model.id]);
        opt.value = val;
        opt.textContent = model.alias ? model.alias + ' (' + model.id + ')' : model.id;
        if (val === targetVal) found = true;
        group.appendChild(opt);
      });
      if (group.childElementCount) select.appendChild(group);
    });
    if (targetVal && !found) {
      var missing = document.createElement('option');
      missing.value = targetVal;
      missing.textContent = savedMid + '（当前不可用）';
      select.appendChild(missing);
    }
    select.value = targetVal;
  }
  function saveSubtaskModel(select) {
    var next = getRuntimeConfig();
    var raw = select.value;
    if (!raw) {
      next.subtaskProviderId = '';
      next.subtaskModel = '';
    } else {
      try {
        var pair = JSON.parse(raw);
        next.subtaskProviderId = Array.isArray(pair) && typeof pair[0] === 'string' ? pair[0] : '';
        next.subtaskModel = Array.isArray(pair) && typeof pair[1] === 'string' ? pair[1] : '';
      } catch (_) {
        next.subtaskProviderId = '';
        next.subtaskModel = '';
      }
    }
    next = normalizeConfig(next);
    if (host.saveAgentConfig(next)) runtime = next;
    else host.showToast('设置保存失败');
    renderSubtaskModelSelect();
  }
  async function selectPath(folder, trigger) {
    var sub = menuOwner;
    if (configuring || (folder && !sub) || sub !== owner()) return;
    if (window.location.origin !== desktopOrigin) return host.showToast(messages.DESKTOP_ONLY);
    if (!bridgeToken) return host.showToast(messages.AUTH_REQUIRED);
    var before = sub && typeof sub.workspacePath === 'string' ? sub.workspacePath : '';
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
        var current = sub && typeof sub.workspacePath === 'string' ? sub.workspacePath : '';
        if (current !== before) return;
        sub.workspacePath = data.path;
        if (!persistSubChat(sub)) host.showToast('设置保存失败');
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
        '<div class="agent-section-head"><span>当前对话权限与自动放行</span><span class="agent-perm-hint">仅对当前子对话生效，新对话默认全关</span></div>' +
        '<div id="agent-subchat-permissions" class="agent-perm-list">' +
        permissionDefs.map(function (item) {
          return '<div class="agent-console-row"><span>' + item.label + '</span>' +
            '<label class="ui-switch ui-switch-sm"><input type="checkbox" aria-label="' + item.label + '" data-perm-key="' + item.key + '"><span class="ui-switch-track"></span></label></div>';
        }).join('') + '</div>' +
        '<div>运行日志</div><pre id="agent-options-logs"></pre></section>' +
        '<section id="agent-panel-1" role="tabpanel" aria-labelledby="agent-tab-1" hidden>' +
        '<label>Ask 模式提示词<textarea rows="4" data-agent-field="askPrompt"></textarea></label>' +
        '<label>Code 模式提示词<textarea rows="4" data-agent-field="codePrompt"></textarea></label>' +
        '<div class="agent-console-row" id="agent-mount-actions"><span>挂载规则</span></div><div id="agent-mount-list"></div></section>' +
        '<section id="agent-panel-2" role="tabpanel" aria-labelledby="agent-tab-2" hidden>' +
        '<label class="agent-console-row">单轮工具步数<input type="number" min="1" max="50" step="1" data-agent-field="maxSteps"></label>' +
        '<label class="agent-console-row">连续报错阈值<input type="number" min="1" max="10" step="1" data-agent-field="maxConsecutiveErrors"></label>' +
        '<label class="agent-console-row">读取行数（0 不限）<input type="number" min="0" step="1" data-agent-field="maxReadLines"></label>' +
        '<div class="agent-console-row">禁止重复调用<label class="ui-switch ui-switch-sm"><input type="checkbox" aria-label="禁止重复调用" data-agent-field="preventDuplicates"><span class="ui-switch-track"></span></label></div>' +
        '<label class="agent-subtask-model-field" for="agent-subtask-model">子任务专用渠道与模型<select id="agent-subtask-model" aria-label="子任务专用渠道与模型"></select></label></section></div>';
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
        delete sub.workspacePath;
        if (!persistSubChat(sub)) host.showToast('设置保存失败');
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
      menu.querySelectorAll('input[data-perm-key]').forEach(function (input) {
        input.onchange = function () {
          if (!menuOwner || menuOwner !== owner()) { syncSubChatPermissions(); return; }
          setPermission(menuOwner, input.dataset.permKey, input.checked);
          if (!persistSubChat(menuOwner)) host.showToast('设置保存失败');
          syncSubChatPermissions();
        };
      });
      var subtaskSelect = menu.querySelector('#agent-subtask-model');
      if (subtaskSelect) {
        subtaskSelect.onchange = function () { saveSubtaskModel(subtaskSelect); };
      }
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
    syncSubChatPermissions();
    renderMounts();
    renderSubtaskModelSelect();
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
  window.MyChatAgent = Object.freeze({
    executeTool: executeTool,
    execute: execute,
    getToolsSchema: getToolsSchema,
    needsApproval: needsApproval,
    getPermissions: getPermissions,
    getActionMeta: getActionMeta,
    getArchivedSubtaskIds: getArchivedSubtaskIds,
    archiveSubtask: archiveSubtask,
    get maxSteps() { return runtime.maxSteps; },
    getRuntimeConfig: getRuntimeConfig,
    buildModeSystemInjection: buildModeSystemInjection,
    getMode: function () { return mode; },
    getLogs: function () { return logs.slice(); }
  });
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
