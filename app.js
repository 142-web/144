/* ===================================================================
   MyChat 核心逻辑（纯原生 JavaScript，无需构建工具，浏览器直接运行）
   第 5 步范围：多渠道多模型管理 / 自动拉取模型 / 连通性检测 /
                智能跟随滚动 / 消息删除二次确认 / 底部快捷模型切换
   =================================================================== */
(function () {
  'use strict';

  // === [ANCHOR: STATE_STORAGE] 全局状态与本地存储键名定义 ===
  /* ================= 常量与状态 ================= */

  // 本地存储键名（API Key 只保存在本机，绝不出现在源码里）
  var CONFIG_KEY = 'mychat_config';          // 旧版单 API 配置 + 云同步配置
  var SYNC_CONFIG_KEY = 'mychat_sync_config'; // 本机云连接配置
  var TOOLBAR_ORDER_KEY = 'mychat_toolbar_order';
  var TOOLBAR_COMPACT_KEY = 'mychat_toolbar_compact';
  var DESKTOP_SIDEBAR_KEY = 'mychat_desktop_sidebar_collapsed';
  var PLUGINS_CONFIG_KEY = 'mychat_plugins_config'; // 本机插件显示偏好，不参与云同步或备份
  var PW_EXIT_DRAFT_KEY = 'mychat_pw_exit_draft'; // 工作台退出草稿，仅本机临时恢复，不同步或备份
  var PW_DIFF_VIEW_MODE_KEY = 'mychat_pw_diff_view_mode'; // 本机对比视图，不同步或备份
  var toolbarOrder = {}, toolbarCompact = {}, isDraggingToolbar = false;
  var settingsDraft = { sync: null, chatFontSizeDesktop: 15, chatFontSizeMobile: 14 };
  var toolbarDefaults = {
    topBar: ['title', 'preset', 'search', 'theme', 'sync', 'settings'],
    aboveInput: ['retry', 'image-gen', 'batch-msg', 'agent-mode'],
    belowInput: ['quick-reply', 'session-params', 'token-stat', 'model-select']
  };
  var S3_CONFIG_FIELDS = ['s3Endpoint', 's3Bucket', 's3AccessKey', 's3SecretKey'];
  var PROVIDERS_KEY = 'mychat_providers';    // 多渠道数组（新版）
  var ACTIVE_TARGET_KEY = 'mychat_active_target'; // 当前选中的 { providerId, modelId }
  var SESSIONS_KEY = 'mychat_sessions';      // 全部会话（数组）
  var STATE_STORAGE = { conferences: 'mychat_conferences', globalNotes: 'mychat_global_notes', agentConfig: 'mychat_agent_config', pinnedMessageIds: 'mychat_pinned_message_ids',
    workflows: 'mychat_workflows_v1', workflowGlobalMounts: 'mychat_workflows_global_mounts',
    promptSelfIter: { config: 'mychat_prompt_self_iter_config', logs: 'mychat_prompt_self_iter_logs', drafts: 'mychat_prompt_self_iter_drafts' } }; // 迭代数据仅本机
  var CURRENT_ID_KEY = 'mychat_current_id';  // 当前选中会话的 id
  var LAST_MODIFIED_KEY = 'mychat_last_modified'; // 全局最后修改时间戳（毫秒）
  var LAST_SYNCED_CLOUD_STAMP_KEY = 'mychat_last_synced_cloud_stamp'; // 本设备云端一致性基准，不云同步
  var LAST_BACKUP_MAINT_AT_KEY = 'mychat_last_backup_maint_at'; // 本设备快照维护冷却，不云同步
  var CLOUD_HISTORY_CONFIG_KEY = 'mychat_cloud_history_config';
  var S3_MANIFEST_KEY = 'mychat_s3_manifest'; // 本设备已提交指纹账本，不云同步或恢复
  var THEME_KEY = 'mychat_theme';            // 主题偏好：light | dark
  var VIEW_KEY = 'mychat_view';              // 视图偏好：bubble | wide
  var CHAT_PARAMS_KEY = 'mychat_chat_params';        // 对话参数（云端同步预留槽位）
  var PROMPT_PRESETS_KEY = 'mychat_prompt_presets';  // 模块化系统提示词预设（云端同步预留槽位）
  var REGEX_RULES_KEY = 'mychat_regex_rules';        // 正则脚本与输入 / 输出预处理规则库（云端同步预留槽位）
  var WORLDBOOKS_KEY = 'mychat_worldbooks';          // 全局世界书库（数组，已接入云同步）
  var VOCAB_RULES_KEY = 'mychat_vocab_rules';
  var QUICK_REPLIES_KEY = 'mychat_quick_replies';
  var GLOBAL_TAVERN_VARS_KEY = 'mychat_global_tavern_vars';
  var AUTO_RETRY_KEY = 'mychat_auto_retry';
  var IMAGE_GEN_CONFIG_KEY = 'mychat_image_gen_config';
  var CLOUD_MIRROR_KEY = 'mychat_cloud_raw_mirror'; // 云端未知顶层字段底板，仅本地保存
  var TOKEN_CALIBRATION_KEY = 'mychat_token_calibration'; // 设备本地模型估算系数，不云同步
  var STORAGE_TIMESTAMP_SUFFIX = '__ts'; // 大键写入时间，仅本地诊断
  var tokenCalibration = {};
  var pendingIdbWrites = 0;
  var CLOUD_SCHEMA_VERSION = 3;
  var IDB_DATABASE = 'mychat_idb_store';
  var IDB_TABLE = 'kv';
  var IDB_MARKER = '__IDB_BACKED__';
  var storageCache = new Map();
  var idbDatabase = null;
  var idbOpening = null;

  // 正在用云端数据覆盖本地：期间禁止刷新时间戳 / 触发自动上传
  var applyingCloudData = false;

  // 初始化尚未完成：期间不因渠道 / 模型兜底写入而刷新时间戳
  var isBooting = true;
  var isStartupSyncSettled = false; // 首次云端对表结束前冻结时间戳与自动上传

  // 快捷选择器 option 值的分隔符（渠道 id 与模型 id 之间）
  var MODEL_SEP = '||';

  var DEFAULT_TITLE = '新对话';
  var SAVE_THROTTLE_MS = 300; // 流式输出时合并写入，避免每个字都读写一次存储

  // ===== 云同步常量 =====
  var SYNC_FILE_NAME = 'mychat_latest.json';     // Gist 中的核心同步文件
  var SYNC_GIST_DESC = 'MyChat_Cloud_Sync_Data'; // 用于自动查找已存在的同步 Gist
  var BACKUP_PREFIX = 'backup_';                 // 每日快照前缀 backup_YYYY-MM-DD.json
  var UPLOAD_DELAY_MS = 1000;                    // 静默上传延迟：1 秒

  // 各平台的 Gist API 基础路径
  var SYNC_API_BASE = {
    gitee: 'https://gitee.com/api/v5/gists',
    github: 'https://api.github.com/gists'
  };

  var DEFAULTS = {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  };

  // 云同步 + 旧版 API 配置（页面加载时从 localStorage 回填）
  var config = {
    // 旧版单 API 配置：仅用于首次迁移到多渠道结构
    baseUrl: DEFAULTS.baseUrl,
    apiKey: DEFAULTS.apiKey,
    model: DEFAULTS.model,
    // 云同步配置（同样只保存在本机 localStorage）
    syncPlatform: 'gitee',
    syncToken: '',
    gistId: '',
    s3Endpoint: '',
    s3Bucket: '',
    s3AccessKey: '',
    s3SecretKey: '',
    autoSync: false,
    cloudHistoryPauseCleanup: false,
    chatFontSizeDesktop: 15,
    chatFontSizeMobile: 14
  };

  // 多渠道列表：每项 { id, name, baseUrl, apiKey, models: [{ id, alias }] }
  var providers = [];

  // 当前选中的目标 { providerId, modelId }
  var activeTarget = { providerId: '', modelId: '' };

  // 设置弹窗中当前正在编辑的渠道 ID
  var editingProviderId = '';

  // 最近一次自动拉取到的模型 ID 列表（供拉取面板渲染）
  var fetchedModels = [];

  // 全部会话：每项形如 { id, title, updatedAt, messages }
  var sessions = [];
  var pinnedMessageIds = null;

  // 当前选中的会话 ID
  var currentId = null;

  // 主聊天任务仅驻留内存；准备、网络与收尾全程按会话 + 子对话独立占锁。
  var activeGenerationMap = new Map();
  // 仅供 Token 详情补充实发注入；按子对话对象隔离，不落盘。
  var sentContextInjections = new WeakMap();
  // 仅驻留内存，进入会话即清除，刷新不保留。
  var completedUnreadSessions = new Set();

  // 流式输出时的延迟保存计时器
  var saveTimer = null;
  var inputDraftTimer = null; // 输入草稿独立防抖，不干扰流式保存
  var inputDraftDirty = false;

  // 用户是否主动向上滚动查看上文（true 时流式输出不再自动跟随到底部）
  var userScrolledUp = false;

  // #0 系统提示词层的折叠状态（会话切换时重置为折叠）
  var systemFloorExpanded = false;

  // 系统提示词预设：全局大预设库内存镜像（具体实现见下方 PROMPT_PRESETS 锚点区块）
  // 每项形如 { id, name, modules: [{ id, name, content, enabled }] }
  var promptPresets = [];

  // 顶部 #0 下拉面板当前是否展开
  var topPresetOpen = false;

  // 内部对话（子对话 / 分支）管理弹窗是否展开
  var subchatModalOpen = false;

  // 左侧会话列表「收藏夹」分组是否折叠
  var pinnedCollapsed = false;

  // 当前正在编辑的小模块引用：{ presetId, moduleId }（moduleId 为 null 表示新建）
  var editingModuleRef = null;

  // 角色与对话设置弹窗当前编辑的会话 ID，以及头像草稿（仅点击保存才写回）
  var charModalSessionId = null;
  var charAvatarDraft = '';
  var userAvatarDraft = '';

  /* ================= DOM 元素引用 ================= */

  var els = {
    // 侧边栏相关
    sidebar: document.getElementById('sidebar'),
    sidebarMask: document.getElementById('sidebar-mask'),
    menuBtn: document.getElementById('btn-menu'),
    newChatBtn: document.getElementById('btn-new-chat'),
    sessionList: document.getElementById('session-list'),

    // 聊天区相关
    chatArea: document.getElementById('chat-area'),
    input: document.getElementById('input'),
    sendBtn: document.getElementById('btn-send'),

    // 底部快捷模型切换器（自定义面板：按钮 + 上弹列表）
    quickModelPicker: document.getElementById('quick-model-picker'),
    quickModelBtn: document.getElementById('quick-model-btn'),
    quickModelLabel: document.getElementById('quick-model-label'),
    quickModelPanel: document.getElementById('quick-model-panel'),

    // 当前对话参数（底部上弹面板，仅对本会话生效）
    quickParams: document.getElementById('quick-params'),
    quickParamsBtn: document.getElementById('quick-params-btn'),
    quickParamsLabel: document.getElementById('quick-params-label'),
    quickParamsDot: document.getElementById('quick-params-dot'),
    quickParamsPanel: document.getElementById('quick-params-panel'),
    qpResetBtn: document.getElementById('qp-reset-btn'),
    qpStream: document.getElementById('qp-stream'),
    qpRealTime: document.getElementById('qp-real-time'),
    qpAntiTruncate: document.getElementById('qp-anti-truncate'),
    qpContextLimit: document.getElementById('qp-context-limit'),
    qpDynamicContext: document.getElementById('qp-dynamic-context'),
    qpTemperature: document.getElementById('qp-temperature'),
    qpTopP: document.getElementById('qp-top-p'),
    qpMaxTokens: document.getElementById('qp-max-tokens'),

    // 设置弹窗：全局默认对话参数
    cfgStream: document.getElementById('cfg-stream'),
    cfgAntiTruncate: document.getElementById('cfg-anti-truncate'),
    cfgAntiTruncateRetries: document.getElementById('cfg-anti-truncate-retries'),
    cfgContextLimit: document.getElementById('cfg-context-limit'),
    cfgDynamicContext: document.getElementById('cfg-dynamic-context'),
    cfgTemperature: document.getElementById('cfg-temperature'),
    cfgTopP: document.getElementById('cfg-top-p'),
    cfgMaxTokens: document.getElementById('cfg-max-tokens'),
    resetChatParamsBtn: document.getElementById('btn-reset-chat-params'),

    // 设置弹窗相关
    settingsBtn: document.getElementById('btn-settings'),
    modal: document.getElementById('modal'),
    settingsNav: document.getElementById('settings-nav'),
    cfgBaseUrl: document.getElementById('cfg-baseurl'),
    cfgApiKey: document.getElementById('cfg-apikey'),
    cfgSyncPlatform: document.getElementById('sync-provider') || document.getElementById('cfg-sync-platform'),
    cfgSyncToken: document.getElementById('sync-token') || document.getElementById('cfg-sync-token'),
    cfgGistId: document.getElementById('cfg-gist-id'),
    saveBtn: document.getElementById('btn-save'),
    cancelBtn: document.getElementById('btn-cancel'),

    // 渠道与模型管理
    providerSelect: document.getElementById('cfg-provider-select'),
    providerName: document.getElementById('cfg-provider-name'),
    addProviderBtn: document.getElementById('btn-add-provider'),
    delProviderBtn: document.getElementById('btn-del-provider'),
    testConnBtn: document.getElementById('btn-test-conn'),
    connResult: document.getElementById('conn-result'),
    modelList: document.getElementById('model-list'),
    newModelId: document.getElementById('cfg-new-model-id'),
    addModelBtn: document.getElementById('btn-add-model'),
    fetchModelsBtn: document.getElementById('btn-fetch-models'),
    fetchPanel: document.getElementById('fetch-panel'),
    fetchSearch: document.getElementById('fetch-search'),
    fetchList: document.getElementById('fetch-list'),
    fetchCloseBtn: document.getElementById('btn-fetch-close'),

    // 顶部快捷切换按钮
    themeToggleBtn: document.getElementById('theme-toggle-btn'),
    chatSearchToggle: document.getElementById('search-toggle-btn'),
    chatSearchClose: document.getElementById('chat-search-close'),

    // 顶部右上角对话搜索（当前对话 / 所有对话，含 #0 系统提示词层）
    headerSearchWrap: document.getElementById('header-search-wrap'),
    chatSearchInput: document.getElementById('chat-search-input'),
    chatSearchClear: document.getElementById('chat-search-clear'),
    chatSearchScope: document.getElementById('search-scope-btn'),
    chatSearchNav: document.getElementById('chat-search-nav'),
    chatSearchCount: document.getElementById('chat-search-count'),
    chatSearchPrev: document.getElementById('chat-search-prev'),
    chatSearchNext: document.getElementById('chat-search-next'),
    chatSearchDropdown: document.getElementById('chat-search-dropdown'),

    // 顶部云同步状态按钮（图标固定，仅文字部分动态更新）
    syncStatusBtn: document.getElementById('sync-status-btn'),
    syncStatusText: document.getElementById('sync-status-text'),

    // 密码框显隐按钮（API Key / 云同步 Token）
    passwordToggles: document.querySelectorAll('.btn-toggle-pwd'),

    // 顶部 #0 一站式预设控制台（常驻入口 + 下拉面板）
    topPresetWrap: document.getElementById('top-preset-wrap'),
    topPresetTrigger: document.getElementById('top-preset-trigger'),
    topPresetLabel: document.getElementById('top-preset-label'),
    topPresetDropdown: document.getElementById('top-preset-dropdown'),
    topPresetSelect: document.getElementById('top-preset-select'),
    tpNewBtn: document.getElementById('tp-new-btn'),
    tpRenameBtn: document.getElementById('tp-rename-btn'),
    tpDeleteBtn: document.getElementById('tp-delete-btn'),
    tpModuleList: document.getElementById('top-preset-modules-list'),
    tpAddModuleBtn: document.getElementById('tp-add-module-btn'),
    tpPreviewBtn: document.getElementById('tp-preview-btn'),

    // #0 预设合并效果预览弹窗
    presetMergedModal: document.getElementById('preset-merged-preview-modal'),
    presetMergedTitle: document.getElementById('preset-merged-title'),
    presetMergedMeta: document.getElementById('preset-merged-meta'),
    presetMergedContent: document.getElementById('preset-merged-content'),
    presetMergedFoot: document.getElementById('preset-merged-foot'),
    presetMergedClose: document.getElementById('preset-merged-close'),
    presetMergedCopy: document.getElementById('preset-merged-copy'),
    presetMergedDone: document.getElementById('preset-merged-done'),

    // 输入区左侧自适应工具箱 + 内部对话管理弹窗
    inputToolboxBtn: document.getElementById('input-toolbox-btn'),
    inputToolboxPanel: document.getElementById('input-toolbox-panel'),
    subchatModal: document.getElementById('subchat-manager-modal'),
    subchatList: document.getElementById('subchat-list'),
    subchatNewBtn: document.getElementById('subchat-new-btn'),
    subchatClose: document.getElementById('subchat-close'),

    // 系统提示词预设：原独立弹窗与小模块编辑窗口（保留以供复用）
    presetBtn: document.getElementById('preset-btn'),
    presetModal: document.getElementById('preset-modal'),
    presetCloseBtn: document.getElementById('preset-close-btn'),
    presetSelect: document.getElementById('preset-select'),
    presetNewBtn: document.getElementById('preset-new-btn'),
    presetRenameBtn: document.getElementById('preset-rename-btn'),
    presetDeleteBtn: document.getElementById('preset-delete-btn'),
    presetAddModuleBtn: document.getElementById('preset-add-module-btn'),
    presetModuleList: document.getElementById('preset-module-list'),
    moduleEditModal: document.getElementById('module-edit-modal'),
    moduleEditClose: document.getElementById('module-edit-close'),
    moduleNameInput: document.getElementById('module-name-input'),
    moduleRoleSelect: document.getElementById('module-role-select'),
    modulePrefillOption: document.getElementById('module-prefill-option'),
    moduleKeepPrefillInput: document.getElementById('module-keep-prefill-input'),
    moduleContentInput: document.getElementById('module-content-input'),
    moduleSaveBtn: document.getElementById('module-save-btn'),
    moduleCancelBtn: document.getElementById('module-cancel-btn'),
    moduleDeleteBtn: document.getElementById('module-delete-btn'),

    // 左侧会话：导入角色卡按钮 + 世界书触发明细弹窗 + 角色与对话设置弹窗
    btnImportCharcard: document.getElementById('btn-import-charcard'),
    wbDetailModal: document.getElementById('wb-triggered-detail-modal'),
    wbDetailTitle: document.getElementById('wb-detail-title'),
    wbDetailSub: document.getElementById('wb-detail-sub'),
    wbDetailList: document.getElementById('wb-detail-list'),
    wbDetailFoot: document.getElementById('wb-detail-foot'),
    wbDetailClose: document.getElementById('wb-detail-close'),
    wbDetailDone: document.getElementById('wb-detail-done'),
    sessionCharModal: document.getElementById('session-char-modal'),
    sessionCharClose: document.getElementById('session-char-close'),
    sessionCharCancel: document.getElementById('session-char-cancel'),
    sessionCharSave: document.getElementById('session-char-save'),
    scCharAvatarPreview: document.getElementById('sc-char-avatar-preview'),
    scUserAvatarPreview: document.getElementById('sc-user-avatar-preview'),
    scCharAvatarFile: document.getElementById('sc-char-avatar-file'),
    scUserAvatarFile: document.getElementById('sc-user-avatar-file'),
    scCharAvatarClear: document.getElementById('sc-char-avatar-clear'),
    scUserAvatarClear: document.getElementById('sc-user-avatar-clear'),
    scCharAvatarUrl: document.getElementById('sc-char-avatar-url'),
    scUserAvatarUrl: document.getElementById('sc-user-avatar-url'),
    scCharNameInput: document.getElementById('sc-char-name-input'),
    scUserNameInput: document.getElementById('sc-user-name-input'),
    scTitleInput: document.getElementById('sc-title-input'),
    scFirstMessageInput: document.getElementById('sc-first-message-input'),
    scApplyFirstMessage: document.getElementById('sc-apply-first-message')
  };

  /* ================= 通用工具函数 ================= */

  /**
   * 安全地解析 JSON 字符串，失败时返回 null（避免抛异常打断流程）
   */
  function safeJsonParse(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      return null;
    }
  }

  /**
   * 读取 localStorage 中的值：优先按 JSON 解析，解析失败则原样返回字符串
   * 键不存在或为空时返回 null（供云端打包判断「本地是否存在」）
   */
  // IndexedDB 保存完整原串；大键在排队前同步安装索引并释放本地配额。
  function openLargeStorage() {
    if (idbOpening) return idbOpening;
    idbOpening = new Promise(function (resolve) {
      try {
        var request = window.indexedDB.open(IDB_DATABASE, 1);
        request.onupgradeneeded = function () {
          if (!request.result.objectStoreNames.contains(IDB_TABLE)) request.result.createObjectStore(IDB_TABLE);
        };
        request.onsuccess = function () {
          idbDatabase = request.result;
          idbDatabase.onversionchange = function () { idbDatabase.close(); idbDatabase = null; };
          resolve(idbDatabase);
        };
        request.onerror = request.onblocked = function () { resolve(null); };
      } catch (error) { resolve(null); }
    });
    return idbOpening;
  }

  function queueLargeStorageWrite(key, raw) {
    if (!idbDatabase) return false;
    var tx, settled = false;
    function finish(failed) {
      if (settled) return;
      settled = true;
      pendingIdbWrites--;
      if (failed) {
        console.error('大容量存储写入失败：', tx.error);
        showToast('大容量保存失败，请立即导出备份');
      }
    }
    try {
      tx = idbDatabase.transaction(IDB_TABLE, 'readwrite');
      pendingIdbWrites++;
      tx.oncomplete = function () { finish(false); };
      tx.onabort = tx.onerror = function () { finish(true); };
      tx.objectStore(IDB_TABLE).put(raw, key);
      return true;
    } catch (error) {
      if (tx) { try { tx.abort(); } catch (ignore) {} finish(true); }
      return false;
    }
  }

  function pickNewerSessionsRaw(idbRaw, lsRaw) {
    function measure(raw) {
      var list = safeJsonParse(raw);
      if (!Array.isArray(list)) return null;
      var count = 0, updatedAt = 0;
      list.forEach(function (session) {
        if (!session) return;
        var subs = Array.isArray(session.subChats) ? session.subChats : [];
        // 顶层消息可为活跃分支镜像；双源统一按全部实际分支计数。
        (subs.length ? subs : [session]).forEach(function (owner) {
          if (!owner) return;
          count += Array.isArray(owner.messages) ? owner.messages.length : 0;
          updatedAt = Math.max(updatedAt, Number(owner.updatedAt) || Date.parse(owner.updatedAt) || 0);
        });
        updatedAt = Math.max(updatedAt, Number(session.updatedAt) || Date.parse(session.updatedAt) || 0);
      });
      return { count: count, updatedAt: updatedAt };
    }
    var idb = measure(idbRaw), ls = measure(lsRaw);
    if (!idb) return lsRaw;
    if (!ls) return idbRaw;
    return ls.count > idb.count || (ls.count === idb.count && ls.updatedAt > idb.updatedAt) ? lsRaw : idbRaw;
  }

  async function preloadLargeStorage() {
    var db = await openLargeStorage();
    var keys = [SESSIONS_KEY, CONFIG_KEY, PROVIDERS_KEY, ACTIVE_TARGET_KEY, CURRENT_ID_KEY,
      LAST_MODIFIED_KEY, THEME_KEY, VIEW_KEY, CHAT_PARAMS_KEY, PROMPT_PRESETS_KEY, REGEX_RULES_KEY,
      WORLDBOOKS_KEY, VOCAB_RULES_KEY, QUICK_REPLIES_KEY, GLOBAL_TAVERN_VARS_KEY, AUTO_RETRY_KEY, CLOUD_MIRROR_KEY];
    await Promise.all(keys.map(async function (key) {
      var local, disk = null;
      try { local = localStorage.getItem(key); } catch (error) { local = null; }
      if (db) {
        try {
          disk = await new Promise(function (resolve, reject) {
            var tx = db.transaction(IDB_TABLE, 'readonly');
            var request = tx.objectStore(IDB_TABLE).get(key);
            request.onsuccess = function () { resolve(typeof request.result === 'string' ? request.result : null); };
            request.onerror = function () { reject(request.error); };
            tx.onabort = function () { reject(tx.error); };
          });
        } catch (error) {
          if (local === IDB_MARKER) throw new Error('大容量历史数据读取失败，已停止加载');
        }
      }
      if (local === IDB_MARKER && disk === null) throw new Error('大容量历史数据不可用，已停止加载以保护历史数据');
      var raw = local === IDB_MARKER ? disk : local;
      if (key === SESSIONS_KEY && disk !== null) raw = local && local !== IDB_MARKER ? pickNewerSessionsRaw(disk, local) : disk;
      if (raw !== null) storageCache.set(key, raw);
    }));
  }

  function readStorageRaw(key) {
    // 会话在启动选优后始终以缓存为准，其他小键仍读取模块的同步写入。
    if (key === SESSIONS_KEY && storageCache.has(key)) return storageCache.get(key);
    var raw = localStorage.getItem(key);
    return raw === IDB_MARKER ? (storageCache.get(key) || null) :
      (raw === null && key === CLOUD_MIRROR_KEY ? (storageCache.get(key) || null) : raw);
  }

  function readStorageValue(key) {
    var raw = null;
    try {
      raw = readStorageRaw(key);
    } catch (err) {
      return null;
    }
    if (raw === null || raw === '') return null;
    var parsed = safeJsonParse(raw);
    return parsed === null ? raw : parsed;
  }

  /**
   * 把任意数据写回 localStorage：对象 / 数组按 JSON 序列化，字符串原样写入
   * null / undefined 跳过；空字符串正常写入；返回明确的成功状态
   */
  function writeStorageValue(key, value) {
    if (value === null || value === undefined) return true;
    var raw = typeof value === 'string' ? value : JSON.stringify(value);
    var useIdb = idbDatabase && (key === SESSIONS_KEY || raw.length > 512 * 1024);
    if (useIdb) storageCache.set(key, raw);
    try {
      localStorage.setItem(key, useIdb ? IDB_MARKER : raw);
      if (useIdb) localStorage.setItem(key + STORAGE_TIMESTAMP_SUFFIX, String(Date.now()));
    } catch (err) {
      if (err.name !== 'QuotaExceededError' && err.code !== 22) {
        showToast('本地保存失败，请立即导出数据备份');
        return false;
      }
      try {
        var mirror = readStorageRaw(CLOUD_MIRROR_KEY);
        if (mirror !== null) storageCache.set(CLOUD_MIRROR_KEY, mirror);
        localStorage.removeItem(CLOUD_MIRROR_KEY);
        localStorage.setItem(key, useIdb ? IDB_MARKER : raw);
        if (useIdb) localStorage.setItem(key + STORAGE_TIMESTAMP_SUFFIX, String(Date.now()));
      } catch (retryError) {
        showToast('本地存储空间已满，请立即点击导出数据备份！');
        return false;
      }
    }
    storageCache.set(key, raw);
    if (useIdb && !queueLargeStorageWrite(key, raw)) {
      showToast('大容量保存失败，请立即导出备份');
      return false;
    }
    if (!useIdb) queueLargeStorageWrite(key, raw);
    return true;
  }

  // === [ANCHOR: PLUGIN_PIPELINE] 模块桥接与正则管道 ===
  /* ================= 模块桥接与正则管道（供 modules/*.js 扩展） ================= */
  /*
     设计目标：核心宿主引擎（app.js）保持稳定，后续正则引擎 / 预输入 Prefill /
     宏替换 / 世界书等独立扩展，统一放在 modules/*.js，通过 window.MyChat 注册，
     绝不直接修改本文件的核心链路。

     三个标准阀门（阶段）：
       beforeSend —— 组装好发往 API 的 messages 数组之后、正式发送请求之前
       onReceive  —— 流式 / 非流式回复结束、写入会话历史之前
       onRender   —— 把消息正文交给 Markdown 渲染之前（仅影响显示）
  */

  var REGEX_STAGES = ['beforeSend', 'onReceive', 'onRender'];

  // 钩子队列：外部模块通过 MyChat.registerHook(stage, fn) 注册处理器
  // beforeSendContext —— 上下文级阀门：payload 为 { apiMessages, session }，
  // 允许模块整体改写发往 API 的临时消息数组（世界书 #0 / @Depth 注入即走这里），
  // 并返回 { apiMessages, triggeredEntryNames } 供核心记录本轮命中词条。
  var pipelineHooks = { beforeSend: [], onReceive: [], onRender: [], beforeSendContext: [], replyPolicy: [] };

  /**
   * 按顺序执行某个阶段的全部处理器
   * 处理器签名：function (payload, context) => 新 payload | undefined
   * 返回 undefined 表示「不修改」；单个处理器异常只告警，绝不阻塞主流程
   */
  function runPipeline(stage, payload, context) {
    var list = pipelineHooks[stage];
    if (!list || list.length === 0) return payload;

    var value = payload;
    for (var i = 0; i < list.length; i++) {
      var fn = list[i];
      if (typeof fn !== 'function') continue;
      try {
        var next = fn(value, context || {});
        if (next !== undefined) value = next;
      } catch (err) {
        console.warn('[管道] ' + stage + ' 阶段处理器执行异常，已跳过：', err);
      }
    }
    return value;
  }

  /**
   * 注册管道钩子；stage 非法或 fn 不是函数时返回 false
   */
  function registerHook(stage, fn) {
    if (!Object.prototype.hasOwnProperty.call(pipelineHooks, stage)) {
      console.warn(
        '[管道] 未知阶段：' + stage + '（可选 beforeSend / onReceive / onRender / beforeSendContext）'
      );
      return false;
    }
    if (typeof fn !== 'function') {
      console.warn('[管道] 钩子必须是函数');
      return false;
    }
    pipelineHooks[stage].push(fn);
    return true;
  }

  /**
   * 规范化单条规则的作用阶段：
   * 新版优先读 stages 数组（可同时作用于多个阶段），
   * 旧版单 stage 字段自动包裹为只含一个阶段的数组，保证向下兼容。
   * @return {string[]} 去重后的合法阶段数组（至少含一个阶段）
   */
  function normalizeRuleStages(item) {
    var out = [];
    var push = function (stage) {
      if (REGEX_STAGES.indexOf(stage) !== -1 && out.indexOf(stage) === -1) out.push(stage);
    };
    if (Array.isArray(item.stages)) {
      item.stages.forEach(push);
    } else if (typeof item.stages === 'string') {
      push(item.stages);
    }
    // 旧数据 / 单阶段写法
    if (out.length === 0 && typeof item.stage === 'string') push(item.stage);
    if (out.length === 0) out.push('onRender');
    return out;
  }

  /**
   * 规范化正则规则数组：字段一律补全，非法阶段回落到 onRender
   * 单条结构 { id, name, pattern, flags, replacement, stages, targets, enabled }
   * stages 为阶段数组（beforeSend / onReceive / onRender 可多选），
   * 同时保留 stage 字段（取 stages[0]）兼容仍只读单阶段的旧代码。
   */
  function normalizeRegexRules(raw) {
    if (!Array.isArray(raw)) return [];
    var list = [];
    raw.forEach(function (item, idx) {
      if (!item || typeof item !== 'object') return;
      var stages = normalizeRuleStages(item);
      var targets = Array.isArray(item.targets)
        ? item.targets.filter(function (t) {
            return t === 'user' || t === 'assistant' || t === 'system';
          })
        : ['assistant'];
      list.push({
        id: typeof item.id === 'string' && item.id
          ? item.id
          : 'rule_' + Date.now() + '_' + idx,
        name: typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : '规则 ' + (idx + 1),
        pattern: typeof item.pattern === 'string' ? item.pattern : '',
        flags: typeof item.flags === 'string' ? item.flags : '',
        replacement: typeof item.replacement === 'string' ? item.replacement : '',
        stages: stages,
        // 兼容旧字段：单阶段读写（管理器 UI 用 stages，持久化两者并存）
        stage: stages[0],
        targets: targets.length > 0 ? targets : ['assistant'],
        enabled: item.enabled !== false
      });
    });
    return list;
  }

  /**
   * 只读浅拷贝：用于对外暴露状态摘要，避免外部模块反向污染核心数据
   */
  function safeClone(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (err) {
      return Array.isArray(value) ? [] : null;
    }
  }

  /**
   * 读取正则规则库（不存在时返回空数组）
   */
  function getRegexRules() {
    return normalizeRegexRules(readStorageValue(REGEX_RULES_KEY));
  }

  /**
   * 保存正则规则库：写库 + 刷新全局时间戳 + 触发云端静默上传
   */
  function saveRegexRules(rules) {
    var list = normalizeRegexRules(rules);
    writeStorageValue(REGEX_RULES_KEY, list);
    touchLastModified();
    if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    return list;
  }

  /**
   * 读取全局世界书库（mychat_worldbooks）：结构规范化由 modules/worldbook.js 负责，
   * 核心只做「读原始数组 / 写原始数组」，避免宿主耦合业务细节
   */
  function getWorldbooks() {
    var data = readStorageValue(WORLDBOOKS_KEY);
    return Array.isArray(data) ? data : [];
  }

  /**
   * 保存全局世界书库：写库 + 刷新全局时间戳 + 触发云端静默上传
   */
  function saveWorldbooks(list) {
    var data = Array.isArray(list) ? list : [];
    writeStorageValue(WORLDBOOKS_KEY, data);
    refreshMemoryContext();
    touchLastModified();
    if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    return data;
  }

  /**
   * 把当前会话启用的世界书 ID 列表写回会话对象并落盘
   * 会话级共享：本窗口内全部 subChats 共用同一份 worldbookIds
   */
  function setCurrentSessionWorldbookIds(ids) {
    var session = getCurrentSession();
    if (!session) return [];
    var list = [];
    if (Array.isArray(ids)) {
      ids.forEach(function (id) {
        if (typeof id === 'string' && id && list.indexOf(id) === -1) list.push(id);
      });
    }
    session.worldbookIds = list;
    session.updatedAt = Date.now();
    persistSessions();
    refreshMemoryContext();
    touchLastModified();
    if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    return list;
  }

  /**
   * 按「点号 / 斜杠」路径读取对象深层属性
   * 例如 '系统/日期'、'stat_data.系统.日期'、列表索引 '0'
   */
  function readMvuPath(root, pathText) {
    var path = String(pathText == null ? '' : pathText).trim();
    if (!path) return root;
    var parts = path.split(/[.\/]/);
    var cursor = root;
    for (var i = 0; i < parts.length; i++) {
      var key = parts[i];
      if (key === '') continue;
      if (cursor === null || cursor === undefined) return undefined;
      if (Array.isArray(cursor) && /^\d+$/.test(key)) {
        cursor = cursor[Number(key)];
      } else if (typeof cursor === 'object') {
        cursor = cursor[key];
      } else {
        return undefined;
      }
    }
    return cursor;
  }

  /**
   * 把 MVU 变量值序列化为「人类可读」的 YAML 风格文本
   * 标量直接输出，数组 / 对象按两空格缩进递归展开
   */
  function formatMvuValue(value, depth) {
    var level = typeof depth === 'number' ? depth : 0;
    var pad = new Array(level + 1).join('  ');

    if (value === null || value === undefined) return '';
    if (typeof value !== 'object') return String(value);

    if (Array.isArray(value)) {
      if (!value.length) return '[]';
      return value
        .map(function (item) {
          if (item && typeof item === 'object') {
            return pad + '- ' + formatMvuValue(item, level + 1).replace(/^\s+/, '');
          }
          return pad + '- ' + String(item);
        })
        .join('\n');
    }

    var keys = Object.keys(value);
    if (!keys.length) return '{}';
    return keys
      .map(function (key) {
        var item = value[key];
        if (item && typeof item === 'object') {
          return pad + key + ':\n' + formatMvuValue(item, level + 1);
        }
        return pad + key + ': ' + (item === null || item === undefined ? '' : String(item));
      })
      .join('\n');
  }

  /**
   * MVU 变量宏替换（酒馆 MagVarUpdate 兼容）
   * 支持 {{get_message_variable::stat_data}} 与 {{format_message_variable::stat_data.系统}}
   * 变量来源：modules/regex-engine.js 挂载的 MyChat.computeSessionMvuState(session)
   * 解析器缺失或取值失败时安全清空，绝不把原始宏写进气泡。
   */
  function replaceMvuMacros(text, session) {
    if (typeof text !== 'string' || !text) return text;
    if (!/\{\{\s*(?:format|get)_message_variable\s*::/i.test(text)) return text;

    var state = null;
    try {
      var api = window.MyChat;
      if (api && typeof api.computeSessionMvuState === 'function') {
        state = api.computeSessionMvuState(session || getCurrentSession());
      }
    } catch (err) {
      console.warn('[MyChat] MVU 变量状态计算失败：', err);
    }

    if (!state || typeof state !== 'object') {
      return text.replace(/\{\{\s*(?:format|get)_message_variable\s*::[^}]*\}\}/gi, '');
    }

    return text.replace(
      /\{\{\s*(format|get)_message_variable\s*::\s*([^}]*?)\s*\}\}/gi,
      function (whole, kind, pathText) {
        var value = readMvuPath(state, pathText);
        if (value === null || value === undefined) return '';
        if (typeof value === 'object') return formatMvuValue(value, 0);
        return String(value);
      }
    );
  }

  var WEEKDAY_CN = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  /**
   * 取当前现实时间的结构化快照（本地时区）
   * @return {{date:string, time:string, weekday:string, datetime:string, offset:string, ymdhm:string}}
   */
  function getRealTimeSnapshot() {
    var d = new Date();
    var pad = function (n) {
      return String(n).padStart(2, '0');
    };
    var y = d.getFullYear();
    var mo = pad(d.getMonth() + 1);
    var da = pad(d.getDate());
    var hh = pad(d.getHours());
    var mi = pad(d.getMinutes());
    // 时区偏移：getTimezoneOffset 返回「本地落后 UTC 的分钟数」，需取反
    var offMin = -d.getTimezoneOffset();
    var sign = offMin >= 0 ? '+' : '-';
    var absOff = Math.abs(offMin);
    var offset = 'UTC' + sign + pad(Math.floor(absOff / 60)) + ':' + pad(absOff % 60);
    var dateStr = y + '-' + mo + '-' + da;
    var timeStr = hh + ':' + mi;
    return {
      date: dateStr,
      time: timeStr,
      weekday: WEEKDAY_CN[d.getDay()],
      datetime: dateStr + ' ' + timeStr,
      offset: offset,
      ymdhm: dateStr + ' ' + timeStr
    };
  }

  /**
   * 构建静默现实时间背景板（<env_context>）
   * 仅在本次请求的临时快照中附带，绝不污染用户可见的 #0 预设输入框
   */
  function buildRealTimeEnvContext() {
    var t = getRealTimeSnapshot();
    return [
      '<env_context>',
      '[Current Real-World Local Time: ' + t.ymdhm + ' (' + t.weekday + ', ' + t.offset + ')]',
      'Directive: This is passive background metadata ONLY.',
      '1. Reference it ONLY when the user explicitly asks about real-world date/time/schedule or when real-world temporal context is directly required.',
      '2. If this conversation involves Role-Play, fiction, or a character card with its own in-story timeline/status bar (e.g., MVU stat_data), strictly obey the in-story timeline and NEVER let real-world time leak into the narrative.',
      '3. Do NOT proactively mention the time or remind the user to rest unless asked.',
      '</env_context>'
    ].join('\n');
  }

  /**
   * 全局宏变量替换（纯文本级，绝不解析 HTML）
   * 支持酒馆常用写法：{{char}} / <BOT> → 角色名，{{user}} / <USER> → 用户名
   * 大小写不敏感；session 为空或字段为空时回落到「AI」「用户」。
   * 另支持 MVU 变量宏：{{get_message_variable::路径}} / {{format_message_variable::路径}}
   * 以及现实时间宏：{{time}} / {{date}} / {{weekday}} / {{datetime}}
   *
   * @param {string} text 待替换文本（非字符串原样返回空串）
   * @param {object} [session] 会话对象，读取 charName / userName
   * @return {string}
   */
  function replaceMacros(text, session) {
    if (typeof text !== 'string' || !text) return '';
    var s = session && typeof session === 'object' ? session : null;
    if (window.MyChatTavernMacros) text = window.MyChatTavernMacros.expand(text, s);
    var charName = (s && typeof s.charName === 'string' && s.charName.trim()) || 'AI';
    var userName = (s && typeof s.userName === 'string' && s.userName.trim()) || '用户';

    // 先替换 {{char}} / {{user}}，再替换 <BOT> / <USER> 标签写法
    var out = text
      .replace(/\{\{\s*char\s*\}\}/gi, charName)
      .replace(/\{\{\s*user\s*\}\}/gi, userName)
      .replace(/<\s*BOT\s*>/gi, charName)
      .replace(/<\s*USER\s*>/gi, userName);

    // 现实时间宏：同一次替换内共用一份时间快照，避免跨越零点产生不一致
    if (/\{\{\s*(time|date|weekday|datetime)\s*\}\}/i.test(out)) {
      var snap = getRealTimeSnapshot();
      out = out
        .replace(/\{\{\s*datetime\s*\}\}/gi, snap.datetime)
        .replace(/\{\{\s*weekday\s*\}\}/gi, snap.weekday)
        .replace(/\{\{\s*date\s*\}\}/gi, snap.date)
        .replace(/\{\{\s*time\s*\}\}/gi, snap.time);
    }

    // 最后处理 MVU 变量宏（依赖正则引擎模块注册的计算器）
    return replaceMvuMacros(out, s);
  }

  /**
   * 全局桥接对象：modules/*.js 只允许通过它与核心通信
   */
  var MyChatBridge = {
    version: '1.2.0',
    registerHook: registerHook,
    runPipeline: runPipeline,
    // 宏变量替换（{{char}} / {{user}} / <BOT> / <USER>）
    replaceMacros: replaceMacros,
    getGlobalTavernVars: function () {
      var vars = readStorageValue(GLOBAL_TAVERN_VARS_KEY);
      return vars && typeof vars === 'object' && !Array.isArray(vars) ? vars : {};
    },
    saveGlobalTavernVars: function (vars) {
      localStorage.setItem(GLOBAL_TAVERN_VARS_KEY, JSON.stringify(vars));
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    },
    getRegexRules: getRegexRules,
    saveRegexRules: saveRegexRules,
    // 插件偏好仅在本机读写，不触碰云端时间戳。
    getPluginsConfig: function () {
      try { return JSON.parse(localStorage.getItem(PLUGINS_CONFIG_KEY) || '{}'); }
      catch (err) { return {}; }
    },
    savePluginsConfig: function (data) {
      try { localStorage.setItem(PLUGINS_CONFIG_KEY, JSON.stringify(data)); return true; }
      catch (err) { console.warn('插件配置保存失败：', err); return false; }
    },
    getPresetWorkbenchDiffViewMode: function () {
      try { return localStorage.getItem(PW_DIFF_VIEW_MODE_KEY) === 'split' ? 'split' : 'inline'; }
      catch (err) { return 'inline'; }
    },
    savePresetWorkbenchDiffViewMode: function (mode) {
      if (mode !== 'inline' && mode !== 'split') return false;
      try { localStorage.setItem(PW_DIFF_VIEW_MODE_KEY, mode); return true; }
      catch (err) { console.warn('对比视图保存失败：', err); return false; }
    },
    getPresetWorkbenchDraft: function () {
      try { return JSON.parse(localStorage.getItem(PW_EXIT_DRAFT_KEY) || 'null'); }
      catch (err) { return null; }
    },
    savePresetWorkbenchDraft: function (data) {
      try {
        if (data === null) localStorage.removeItem(PW_EXIT_DRAFT_KEY);
        else localStorage.setItem(PW_EXIT_DRAFT_KEY, JSON.stringify(data));
        return true;
      } catch (err) { console.warn('工作台草稿保存失败：', err); return false; }
    },
    // 独立轻量工具的数据读写：键名只由宿主统一管理
    getVocabRules: function () { return readStorageValue(VOCAB_RULES_KEY) || []; },
    saveVocabRules: function (list) {
      localStorage.setItem(VOCAB_RULES_KEY, JSON.stringify(list));
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    },
    getQuickReplies: function () { return readStorageValue(QUICK_REPLIES_KEY); },
    saveQuickReplies: function (data, options) {
      localStorage.setItem(QUICK_REPLIES_KEY, JSON.stringify(data));
      if (options && options.silent === true) return;
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    },
    getImageGenConfig: function () { return readStorageValue(IMAGE_GEN_CONFIG_KEY); },
    saveImageGenConfig: function (data, options) {
      requireStorageWrite(writeStorageValue(IMAGE_GEN_CONFIG_KEY, data));
      if (options && options.silent === true) return;
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    },
    completeText: async function (messages, options) {
      var opts = options || {}, target;
      if (opts.providerId || opts.model) {
        var provider = getProviderById(opts.providerId);
        if (!provider || !String(opts.model || '').trim()) throw new Error('请配置构图文字模型');
        target = {provider:provider, model:{id:String(opts.model).trim()}};
      } else target = resolveActiveTarget();
      if (!target) throw new Error('请先配置文字模型');
      var response = await (window.MyChatProviders ? window.MyChatProviders.fetch(target.provider, buildChatUrl(target.provider.baseUrl), {
        method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + target.provider.apiKey},
        signal:options && options.signal,
        body:JSON.stringify({model:target.model.id, messages:messages.map(function (m) { return {role:m.role, content:String(m.content || '')}; }), stream:false})
      }) : fetch(buildChatUrl(target.provider.baseUrl), {
        method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + target.provider.apiKey},
        signal:options && options.signal,
        body:JSON.stringify({model:target.model.id, messages:messages.map(function (m) { return {role:m.role, content:String(m.content || '')}; }), stream:false})
      }));
      if (!response.ok) throw new Error('文字请求失败（' + response.status + '）');
      var data = await response.json();
      var content = data.choices && data.choices[0] && data.choices[0].message.content;
      if (typeof content !== 'string' || !content.trim()) throw new Error('文字模型未返回描述');
      return splitLeadingThink(content).answer.trim();
    },
    beginImageReply: function (text) {
      var session = getCurrentSession() || createSession(true);
      var subId = getActiveSubChatId(session);
      if (isChannelGenerating(session.id, subId) || pendingReplyPolicies.has(generationKey(session.id, subId))) throw new Error('请等待当前回复');
      var messages = getSubChatMessages(session, subId);
      var msg = {role:'assistant', content:'', timestamp:Date.now()};
      messages.push({role:'user', content:text, timestamp:Date.now()}, msg);
      session.inputDraft = ''; els.input.value = ''; autoGrowInput();
      MyChatBridge.saveSession(session);
      forceScrollToBottom();
      return {session:session, messages:messages, msg:msg, index:messages.length - 1};
    },
    refreshMessage: function (session, msg) {
      if (getCurrentSession() !== session) return;
      var index = session.messages.indexOf(msg);
      if (index < 0) return;
      var row = els.chatArea.querySelector('.msg[data-msg-index="' + index + '"]');
      if (!row) { renderMessages(); return; }
      var bubble = row.querySelector('.bubble');
      if (msg.role === 'assistant') renderAssistantBubble(bubble, msg, false);
      else renderUserBubble(bubble, msg, session);
    },
    getAutoRetrySettings: function () { return readStorageValue(AUTO_RETRY_KEY); },
    saveAutoRetrySettings: function (data) {
      localStorage.setItem(AUTO_RETRY_KEY, JSON.stringify(data));
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    },
    stopAllGenerations: function () {
      activeGenerationMap.forEach(function (task) {
        if (task.controller) task.controller.abort();
      });
    },
    showToast: showToast,
    closeComposerPanels: function () {
      closeQuickModelPanel();
      closeQuickParamsPanel();
      closeInputToolbox();
    },
    // 世界书库读写（供 modules/worldbook.js 使用）
    getWorldbooks: getWorldbooks,
    saveWorldbooks: saveWorldbooks,
    // 当前会话启用的世界书 ID（会话级，所有子对话共享）
    getSessionWorldbookIds: function () {
      var session = getCurrentSession();
      return session && Array.isArray(session.worldbookIds) ? session.worldbookIds.slice() : [];
    },
    setSessionWorldbookIds: setCurrentSessionWorldbookIds,

    /* ---------- 三层正则：会话层 / 预设层读写（模块 UI 使用） ---------- */

    // 会话层正则（当前会话专属）
    getSessionRegexRules: function () {
      var session = getCurrentSession();
      return session && Array.isArray(session.regexRules)
        ? safeClone(session.regexRules)
        : [];
    },
    saveSessionRegexRules: function (rules) {
      var session = getCurrentSession();
      if (!session) return [];
      session.regexRules = normalizeRegexRules(rules);
      session.updatedAt = Date.now();
      persistSessions();
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
      return session.regexRules;
    },

    // 预设层正则（绑定在当前会话上的大预设专属）
    getPresetRegexRules: function () {
      var preset = getCurrentSessionPreset();
      return preset && Array.isArray(preset.regexRules) ? safeClone(preset.regexRules) : [];
    },
    savePresetRegexRules: function (rules) {
      var preset = getCurrentSessionPreset();
      if (!preset) return [];
      preset.regexRules = normalizeRegexRules(rules);
      persistPromptPresets();
      return preset.regexRules;
    },

    /* ---------- 预设库 / 会话操作（酒馆导入器等模块使用） ---------- */

    readPromptSelfIterStorage: function (field) {
      if (!Object.hasOwn(STATE_STORAGE.promptSelfIter, field)) return null;
      try { return JSON.parse(localStorage.getItem(STATE_STORAGE.promptSelfIter[field])); }
      catch (_) { return null; }
    },
    writePromptSelfIterStorage: function (field, value) {
      if (!Object.hasOwn(STATE_STORAGE.promptSelfIter, field)) return false;
      try { localStorage.setItem(STATE_STORAGE.promptSelfIter[field], JSON.stringify(value)); return true; }
      catch (_) { return false; }
    },
    getPromptPresets: function () {
      return safeClone(promptPresets);
    },
    // 直接提交整个预设库（导入酒馆预设后整表写回）
    savePromptPresets: function (list) {
      promptPresets = normalizePromptPresets(list);
      return persistPromptPresets();
    },
    // 工作台只经此桥提交；保存失败恢复旧内存，不伪报成功。
    applyPresetWorkbenchChanges: function (nextPresets, options) {
      if (!Array.isArray(nextPresets) || !nextPresets.length) return false;
      if (options?.bindOnlyUnassignedSession) {
        var bindSession = getSession(options.bindOnlyUnassignedSession);
        if (!bindSession || getPresetById(bindSession.presetId)) return false;
      }
      var previous = promptPresets, next = normalizePromptPresets(safeClone(nextPresets));
      if (!next.length) return false;
      var oldIds = new Set(previous.map(function (p) { return p.id; }));
      var nextIds = new Set(next.map(function (p) { return p.id; }));
      var bindings = options && options.sessionPresetBindings;
      var changed = [];
      sessions.forEach(function (s) {
        var id = s.presetId;
        if (bindings && Object.prototype.hasOwnProperty.call(bindings, s.id) &&
            (bindings[s.id] == null || nextIds.has(bindings[s.id]))) id = bindings[s.id];
        else if (oldIds.has(id) && !nextIds.has(id)) id = next[0].id;
        if (id !== s.presetId) { changed.push({ session: s, presetId: s.presetId }); s.presetId = id; }
      });
      var keys = changed.length ? [PROMPT_PRESETS_KEY, SESSIONS_KEY] : [PROMPT_PRESETS_KEY];
      var iterDrafts = options && options.promptIterationDrafts;
      if (Array.isArray(iterDrafts)) keys.push(STATE_STORAGE.promptSelfIter.drafts);
      var raw = keys.map(readStorageRaw);
      promptPresets = next;
      try {
        requireStorageWrite(writeStorageValue(PROMPT_PRESETS_KEY, next));
        if (changed.length) requireStorageWrite(writeStorageValue(SESSIONS_KEY, serializeSessions()));
        if (Array.isArray(iterDrafts)) requireStorageWrite(MyChatBridge.writePromptSelfIterStorage('drafts', iterDrafts));
      } catch (error) {
        promptPresets = previous;
        changed.forEach(function (entry) { entry.session.presetId = entry.presetId; });
        keys.forEach(function (key, index) {
          try {
            if (raw[index] == null) { localStorage.removeItem(key); storageCache.delete(key); }
            else { localStorage.setItem(key, raw[index]); storageCache.set(key, raw[index]); }
          } catch (rollbackError) { console.error('预设回滚失败：', rollbackError); }
        });
        return false;
      }
      touchLastModified();
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
      renderPresetSelect();
      renderTopPresetSelect();
      refreshPresetButtonState();
      refreshTopPresetUI();
      if (els.presetModal && els.presetModal.classList.contains('show')) renderPresetModules();
      if (topPresetOpen) renderTopPresetModules();
      if (els.presetMergedModal && els.presetMergedModal.classList.contains('show')) openMergedPreview();
      refreshMemoryContext();
      return true;
    },
    setCurrentPreset: function (presetId) {
      var session = getCurrentSession();
      if (!session || getActiveSubChat(session)?.parentSubChatId) return false;
      session.presetId = presetId && getPresetById(presetId) ? presetId : null;
      var openingApplied = applyPresetOpeningToSession(session, getPresetById(session.presetId));
      session.updatedAt = Date.now();
      persistSessions();
      touchLastModified();
      try {
        refreshTopPresetUI();
        refreshPresetButtonState();
        renderPresetSelect();
        renderTopPresetSelect();
        renderTopPresetModules();
        if (els.presetModal && els.presetModal.classList.contains('show')) renderPresetModules();
        refreshMemoryContext();
        if (openingApplied) renderMessages();
      } catch (err) {
        console.warn('[MyChat] 预设界面刷新失败：', err);
      }
      return true;
    },

    // 外部对话只新增：先构建全部新对象，再落盘；失败回滚，不接收外部配置或 ID。
    appendExternalChats: function (drafts) {
      if (activeGenerationMap.size > 0) throw new Error('生成中不可导入');
      if (!Array.isArray(drafts) || !drafts.length) throw new Error('未找到对话');
      var used = new Set();
      sessions.forEach(function (s) {
        used.add(s.id);
        (s.subChats || []).forEach(function (sub) { used.add(sub.id); });
      });
      promptPresets.forEach(function (p) {
        used.add(p.id);
        (p.modules || []).forEach(function (m) { used.add(m.id); });
      });
      function fresh(kind) {
        var id;
        do { id = kind === 'sub' ? genSubChatId() : kind + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 12); }
        while (used.has(id));
        used.add(id);
        return id;
      }
      function messages(list) {
        if (!Array.isArray(list)) throw new Error('消息格式错误');
        return normalizeMessageArray(list.map(function (m) {
          if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') throw new Error('消息格式错误');
          var out = { role: m.role, content: m.content };
          ['reasoning', 'nativeReasoning', 'tagReasoning'].forEach(function (key) {
            if (typeof m[key] === 'string') out[key] = m[key];
          });
          if (Number.isFinite(m.timestamp)) out.timestamp = m.timestamp;
          if (Array.isArray(m.swipes)) {
            out.swipes = m.swipes.map(function (b) {
              if (!b || typeof b.content !== 'string') throw new Error('分支格式错误');
              var branch = { content: b.content };
              ['reasoning', 'nativeReasoning', 'tagReasoning'].forEach(function (key) {
                if (typeof b[key] === 'string') branch[key] = b[key];
              });
              if (Number.isFinite(b.timestamp)) branch.timestamp = b.timestamp;
              return branch;
            });
            out.swipeIndex = m.swipeIndex;
          }
          return out;
        }));
      }
      var addedPresets = [];
      var added = drafts.map(function (d) {
        if (!d || typeof d.title !== 'string' || !Array.isArray(d.subChats) || !d.subChats.length) throw new Error('对话格式错误');
        var title = d.title.trim() || '导入对话';
        var presetId = null;
        if (typeof d.system === 'string' && d.system.trim()) {
          presetId = fresh('preset');
          addedPresets.push({ id: presetId, name: title + ' - 导入预设', regexRules: [], modules: [{ id: fresh('mod'), name: '系统提示', content: d.system, enabled: true, roleType: 'system', keepPrefillInReply: false }] });
        }
        var subs = d.subChats.map(function (sub) {
          return { id: fresh('sub'), title: typeof sub.title === 'string' ? sub.title : '主对话', updatedAt: Number.isFinite(sub.updatedAt) ? sub.updatedAt : Date.now(), messages: messages(sub.messages) };
        });
        return normalizeSession({ id: fresh('session'), title: title, presetId: presetId,
          updatedAt: Number.isFinite(d.updatedAt) ? d.updatedAt : Date.now(),
          params: cloneChatParams(globalChatParams), subChats: subs, activeSubChatId: subs[0].id, messages: subs[0].messages });
      });
      var nextSessions = sessions.concat(added);
      var nextPresets = promptPresets.concat(addedPresets);
      // 复用恢复快照与大容量存储通道，失败时补偿内存和存储。
      var snapshot = createStorageSnapshot();
      try {
        sessions = nextSessions;
        promptPresets = nextPresets;
        requireStorageWrite(writeStorageValue(PROMPT_PRESETS_KEY, promptPresets));
        requireStorageWrite(persistSessions());
        requireStorageWrite(writeStorageValue(LAST_MODIFIED_KEY, String(Date.now())));
      } catch (err) {
        restoreStorageSnapshot(snapshot);
        throw new Error('存储写入失败，导入已回滚：' + (err && err.message ? err.message : err));
      }
      try {
        renderSessionList();
        renderPresetSelect();
        renderTopPresetSelect();
        refreshPresetButtonState();
      } catch (err) { console.warn('[MyChat] 导入列表刷新失败', err); }
      if (!isBooting && !applyingCloudData) scheduleCloudUpload();
      return { sessions: added.length, presets: addedPresets.length, ids: added.map(function (s) { return s.id; }) };
    },

    createWorkflowAsk: function () { return askWorkflowModel.bind(null, resolveActiveTarget()); },
    getWorkflowData: function (field) {
      if (field !== 'workflows' && field !== 'workflowGlobalMounts') return [];
      var list = readStorageValue(STATE_STORAGE[field]);
      return Array.isArray(list) ? list : [];
    },
    saveWorkflowData: function (field, list) {
      if ((field !== 'workflows' && field !== 'workflowGlobalMounts') || !Array.isArray(list) || applyingCloudData) return false;
      if (!writeStorageValue(STATE_STORAGE[field], list)) return false;
      if (!isBooting && isStartupSyncSettled) { touchLastModified(); scheduleCloudUpload(); }
      return true;
    },
    getGlobalNotes: function () {
      var list = readStorageValue(STATE_STORAGE.globalNotes);
      return Array.isArray(list) ? list : [];
    },
    saveGlobalNotes: function (list) {
      if (!Array.isArray(list) || applyingCloudData || !writeStorageValue(STATE_STORAGE.globalNotes, list)) return false;
      if (!isBooting && isStartupSyncSettled) { touchLastModified(); scheduleCloudUpload(); }
      return true;
    },
    saveSubChatNotes: function (sub, list) {
      if (!sub || !sessions.some(function (session) { return session.subChats?.includes(sub); }) || !Array.isArray(list) || applyingCloudData) return false;
      var previous = sub.noteStore;
      sub.noteStore = { items: list };
      if (!writeStorageValue(SESSIONS_KEY, serializeSessions(true))) {
        if (previous === undefined) delete sub.noteStore;
        else sub.noteStore = previous;
        return false;
      }
      if (!isBooting && isStartupSyncSettled) { touchLastModified(); scheduleCloudUpload(); }
      return true;
    },
    // 会议模块只经桥接读写，不共享宿主私有状态。
    getConferences: function () {
      var list = readStorageValue(STATE_STORAGE.conferences);
      return Array.isArray(list) ? JSON.parse(JSON.stringify(list)) : [];
    },
    saveConferences: function (list) {
      if (!Array.isArray(list) || !writeStorageValue(STATE_STORAGE.conferences, list)) return false;
      if (!isBooting && !applyingCloudData && isStartupSyncSettled) {
        touchLastModified();
        scheduleCloudUpload();
      }
      return true;
    },
    createEmptySession: function (name) {
      var snapshot = createStorageSnapshot();
      try {
        var session = createSession(false);
        session.title = String(name || '').trim() || DEFAULT_TITLE;
        requireStorageWrite(MyChatBridge.saveSession(session, { background: true }));
        renderMessages();
        refreshQuickParamsPanel();
        refreshPresetButtonState();
        return session;
      } catch (err) {
        restoreStorageSnapshot(snapshot);
        renderSessionList();
        renderMessages();
        throw err;
      }
    },
    sendToSessionAndWait: async function (sessionId, userText, options = {}) {
      return runSessionAndWait(sessionId, userText, options, false);
    },
    retryLastInSessionAndWait: async function (sessionId, options = {}) {
      return runSessionAndWait(sessionId, null, options, true);
    },
    // 新建会话并返回会话对象（供角色卡导入器使用）
    createSession: function (switchView) {
      return createSession(switchView !== false);
    },
    // 切换当前会话
    selectSession: function (sessionId) {
      try {
        selectSession(sessionId);
        return true;
      } catch (err) {
        console.warn('[MyChat] 切换会话失败：', err);
        return false;
      }
    },
    // 获取指定会话（可直接修改字段后调用 saveSession）
    getSessionById: function (sessionId) {
      return getSession(sessionId);
    },
    // 落盘会话改动并刷新界面
    saveSession: function (session, options) {
      if (!session || getSession(session.id) !== session) return false;
      var background = options && options.background === true;
      var quiet = (options && options.silent === true) || isBooting || applyingCloudData || !isStartupSyncSettled;
      if (!quiet) session.updatedAt = Date.now();
      if (Array.isArray(session.subChats) && session.subChats.length) {
        syncActiveSubMessages(session, !background && !quiet);
      }
      if ((quiet ? persistSessions() : flushSave()) === false) return false;
      if (!quiet) {
        touchLastModified();
        scheduleCloudUpload();
      }
      try {
        renderSessionList();
        // 后台元数据落盘不重绘聊天，避免打断当前流式回复与输入。
        if (!background && isCurrentSession(session, getActiveSubChatId(session))) renderMessages();
      } catch (err) {
        console.warn('[MyChat] 会话界面刷新失败：', err);
      }
      return true;
    },
    getAgentPins: getAgentPins,
    removeAgentPins: removeAgentPins,
    jumpToAgentPin: jumpToAgentPin,
    // Agent 获取当前子对话身份；工作区与权限直接落在 subChat 字段并随会话持久化。
    getActiveSubChatForAgent: function () {
      var session = getCurrentSession();
      return session && Array.isArray(session.subChats) ? session.subChats.find(function (sub) {
        return sub.id === session.activeSubChatId;
      }) || null : null;
    },
    // 子任务存档只从宿主校验过的父子对话继承工作区与权限，不读取模型参数。
    persistAgentSubChat: function (sub, archive) {
      var session = getCurrentSession();
      if (!session || getSession(session.id) !== session) return false;
      if (Array.isArray(session.subChats) && session.subChats.length &&
          (!sub || session.subChats.indexOf(sub) === -1)) return false;
      if (archive) {
        var list = session.subChats;
        if (!Array.isArray(list) || !sub || session.activeSubChatId !== sub.id || archive.parentSubChatId !== sub.id ||
            !Array.isArray(sub.agentSubtasks) || !sub.agentSubtasks.includes(archive.id) ||
            list.some(function (item) { return item.id === archive.id; })) return false;
        var archivedSub = {
          id: archive.id, parentSubChatId: sub.id, title: archive.title, updatedAt: Date.now(),
          presetId: null, agentMode: archive.agentMode === 'Code' ? 'Code' : 'Ask',
          messages: normalizeMessageArray(archive.messages), memoryData: createEmptyMemoryData()
        };
        if (typeof sub.workspacePath === 'string') archivedSub.workspacePath = sub.workspacePath;
        if (sub.agentPermissions && typeof sub.agentPermissions === 'object') {
          archivedSub.agentPermissions = JSON.parse(JSON.stringify(sub.agentPermissions));
        }
        list.push(archivedSub);
        // 单键一起提交父子索引与存档，不写选中项，避免部分提交。
        if (!writeStorageValue(SESSIONS_KEY, serializeSessions())) {
          list.pop();
          return false;
        }
        touchLastModified();
        scheduleCloudUpload();
        return true;
      }
      syncActiveSubMessages(session, false);
      if (persistSessions() === false) return false;
      touchLastModified();
      scheduleCloudUpload();
      return true;
    },
    loadAgentConfig: function () {
      try { return JSON.parse(localStorage.getItem(STATE_STORAGE.agentConfig)); }
      catch (_) { return null; }
    },
    saveAgentConfig: function (config) {
      try {
        localStorage.setItem(STATE_STORAGE.agentConfig, JSON.stringify({
          askPrompt: config.askPrompt, codePrompt: config.codePrompt, maxSteps: config.maxSteps,
          maxConsecutiveErrors: config.maxConsecutiveErrors, maxReadLines: config.maxReadLines,
          preventDuplicates: config.preventDuplicates,
          subtaskProviderId: typeof config.subtaskProviderId === 'string' ? config.subtaskProviderId : '',
          subtaskModel: typeof config.subtaskModel === 'string' ? config.subtaskModel : '',
          // 只保存挂载与移除记录，不保存文件正文或会话授权。
          dismissedAutoRules: Array.isArray(config.dismissedAutoRules) ? config.dismissedAutoRules.filter(function (path) {
            return typeof path === 'string';
          }) : [],
          mounts: Array.isArray(config.mounts) ? config.mounts.slice(0, 12).filter(function (item) {
            return item && typeof item.path === 'string' && typeof item.name === 'string';
          }).map(function (item) {
            var mount = { path: item.path, name: item.name, enabled: item.enabled === true };
            if (item.autoRule === true) mount.autoRule = true;
            return mount;
          }) : []
        }));
        return true;
      } catch (_) { return false; }
    },
    initToolbarSorting: initToolbarSorting,
    // 全局轻提示（模块内统一使用）
    showToast: showToast,
    // 会议时间线复用宿主 Markdown 与离线降级，不复制解析器。
    renderMarkdown: renderMarkdown,

    /* ---------- 供 modules/memory-summary.js 使用的运行时接口 ---------- */

    // 当前会话的「活引用」（模块可改写 memoryMeta 后调用 saveCurrentSession 落盘）
    getCurrentSession: getCurrentSession,
    // 仅扩展显示窗口，不裁剪内存消息或请求上下文。
    ensureMessageRendered: ensureMessageRendered,
    // 仅返回 ID；模块通过既有 getSessionById / saveSession 迁移历史数据。
    getSessionIds: function () { return sessions.map(function (session) { return session.id; }); },
    // 当前会话 ID
    getCurrentSessionId: function () {
      return currentId;
    },
    // 当前会话的有效参数（含 realTime 开关）与全局默认参数
    getSessionParams: function (session, targetSubChat) {
      return getSessionParams(session || getCurrentSession(), targetSubChat);
    },
    getGlobalChatParams: getGlobalChatParams,
    previewMainChatPayload: function () {
      var debug = window.DebugInspector, session = getCurrentSession();
      if (!debug || !session) throw new Error('当前没有会话');
      var draft = MyChatBridge.getDraftText() || '请继续当前对话';
      var preview = MyChatBridge.buildRequestPreview(session, draft);
      var target = resolveActiveTarget(), params = getSessionParams(session);
      var wire = window.MyChatAttachments && target ? window.MyChatAttachments.toWire(preview.apiMessages, session.messages, target) : preview.apiMessages;
      var meta = debug.mainMeta(preview); meta.note = '只读快照；总结与检索未执行';
      var id = debug.start({category:'dry_run', status:'dry_run', title:'[干跑预演] 当前主对话拼装', sessionId:session.id,
        sessionTitle:session.title || '', subChatId:getActiveSubChatId(session), inspectorMeta:Object.assign(meta, preview.memoryV4 ? {memoryV4:preview.memoryV4} : {}),
        request:debug.request(target, wire, params.maxTokens, params.temperature)});
      debug.open(id); return id;
    },
    // 完整预览使用副本，不运行总结或检索，不修改持久化数据。
    buildRequestPreview: function (session, draft) {
      var original = session || getCurrentSession();
      if (!original) return {apiMessages:[], history:[], injectedEntries:[], presetModules:[], previewSourceMap:{}};
      var snapshot = Object.assign({}, original);
      var subId = snapshot.activeSubChatId || '';
      var sourceOwner = original.subChats && original.subChats.find(function (sub) { return sub.id === subId; });
      var owner = sourceOwner ? Object.assign({}, sourceOwner) : snapshot;
      snapshot.params = cloneChatParams(owner.params || original.params || getGlobalChatParams());
      owner.params = Object.assign({}, snapshot.params);
      snapshot.messages = (original.messages || []).slice();
      owner.messages = snapshot.messages;
      if (sourceOwner) snapshot.subChats = [owner];
      // 宏赋值仅修改预览字典，附件与记忆快照保持只读共享。
      snapshot.tavernVars = Object.assign({}, original.tavernVars || {});
      var sourceCount = snapshot.messages.length;
      if (String(draft || '').trim()) snapshot.messages.push({role:'user', content:String(draft).trim()});
      var cursor = owner.memoryData && owner.memoryData.summarizedFloorCursor || 0;
      if (owner && owner.memoryMeta && owner.memoryMeta.autoSummary === true) {
        var autoInterval = Math.max(1, Number(owner.memoryMeta.autoInterval) || 20);
        if (sourceCount - cursor >= autoInterval) {
          cursor = cursor + Math.floor((sourceCount - cursor) / autoInterval) * autoInterval;
        }
      }
      var macros = window.MyChatTavernMacros;
      function build() {
        var preset = getSubChatPreset(snapshot, owner);
        var prepared = macros ? macros.preparePreset(preset, snapshot) : preset;
        var triggerIndex = snapshot.messages.length > sourceCount ? sourceCount : null;
        // 仅预览创建旁路标记；完成所有插入后再按最终数组下标导出。
        var sources = new WeakMap();
        var result = assembleRequestContext(snapshot, snapshot.messages, snapshot.params, triggerIndex, cursor, prepared, [], '', subId, undefined, undefined, sources);
        result.previewSourceMap = {};
        result.apiMessages.forEach(function (message, index) {
          var source = sources.get(message);
          if (source) result.previewSourceMap[index] = source;
        });
        result.sentInjections = formatSentContextInjections(sentContextInjections.get(sourceOwner));
        result.history = result.history.filter(function (msg) { return msg.floor <= sourceCount; });
        result.cursor = cursor;
        result.presetModules = prepared && prepared.modules ? prepared.modules.filter(function (mod) { return mod.enabled === true && mod.content.trim(); }).map(function (mod) {
          return {name:mod.name, role:mod.roleType === 'prefill' ? 'assistant' : 'system', content:mod.content};
        }) : [];
        return result;
      }
      return macros && macros.withPreview ? macros.withPreview(build) : build();
    },
    // 供记忆检索与看板复用唯一的历史条数裁剪和思维链清理规则。
    buildDialogueContext: function (session) {
      var current = session || getCurrentSession();
      if (!current) return [];
      return buildApiMessages(current.messages, getSessionParams(current).contextLimit, null, current)
        .filter(function (msg) { return msg.role === 'user' || msg.role === 'assistant'; });
    },
    // 保存当前会话（落盘 + 重绘 + 云同步）
    saveCurrentSession: function () {
      var session = getCurrentSession();
      if (!session) return false;
      return MyChatBridge.saveSession(session);
    },
    // 渠道 / 模型列表与当前选中目标（供总结模型选择器使用）
    getProviders: function () {
      return safeClone(providers.filter(isProviderAvailable));
    },
    getActiveTarget: function () {
      return {
        providerId: activeTarget.providerId || '',
        modelId: activeTarget.modelId || ''
      };
    },
    // 解析指定渠道 / 模型的真实对象（含 apiKey / baseUrl），用于模块直发请求
    resolveTarget: function (providerId, modelId) {
      var pid = providerId || activeTarget.providerId;
      var mid = modelId || activeTarget.modelId;
      var provider = getProviderById(pid);
      if (!provider) return null;
      var model = findProviderModel(provider, mid);
      if (!model) return null;
      return { provider: provider, model: model };
    },
    // 聊天补全接口地址（模块发起总结 / 检索请求时复用同一套拼接规则）
    buildChatUrl: buildChatUrl,
    // #0 系统提示词（会话绑定预设拼接结果）
    buildSessionSystemPrompt: function (session) {
      return buildSessionSystemPrompt(session || getCurrentSession());
    },
    // Token 估算（与核心统计口径一致）
    estimateTokens: estimateTokens,
    estimateRawTokens: estimateRawTokens,
    estimateMessageTokens: estimateMessageTokens,
    getTokenCalibrationRatio: getTokenCalibrationRatio,
    // 输入框草稿纯文本（Token 实时估算使用）
    getDraftText: function () {
      var text = els.input ? String(els.input.value || '') : '';
      return window.MyChatAttachments ? window.MyChatAttachments.draftText(text) : text;
    },
    // 现实时间快照（供模块展示 / 宏替换）
    getRealTimeSnapshot: getRealTimeSnapshot,

    // 只读获取当前核心状态摘要
    getState: function () {
      var session = getCurrentSession();
      return {
        currentId: currentId,
        session: session ? safeClone(session) : null,
        sessionsCount: sessions.length,
        activeTarget: {
          providerId: activeTarget.providerId || '',
          modelId: activeTarget.modelId || ''
        },
        chatParams: cloneChatParams(globalChatParams),
        promptPresets: safeClone(promptPresets),
        regexRules: getRegexRules(),
        worldbooks: safeClone(getWorldbooks())
      };
    },
    // 安全重绘当前会话；生成中不替换气泡，避免流式输出失去挂载点。
    refreshChatUI: function () {
      if (activeGenerationMap.size > 0) return false;
      try {
        renderMessages({ refreshRows: true });
        return true;
      } catch (err) {
        console.warn('[MyChat] 消息列表重绘失败：', err);
        return false;
      }
    }
  };

  window.MyChat = MyChatBridge;

  /* ================= 消息统计信息工具 ================= */

  /**
   * 把当前时间格式化为 24 小时制补零字符串，例如 04:35
   */
  function formatClockTime() {
    var d = new Date();
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }

  /** 文本基础估算与真实输入用量校准；消息格式开销单独计入。 */
  function estimateRawTokens(text) {
    var str = String(text == null ? '' : text);
    var cjkCount = (str.match(/[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/g) || []).length;
    var remaining = str.replace(/[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/g, '');
    var wordTokens = 0;
    remaining = remaining.replace(/[a-zA-Z0-9_]+/g, function (word) {
      wordTokens += word.length <= 4 ? 1 : Math.ceil(word.length / 3.8);
      return '';
    });
    return cjkCount * 0.65 + wordTokens + remaining.length * 0.35;
  }

  function getTokenCalibrationRatio(modelId) {
    var saved = readStorageValue(TOKEN_CALIBRATION_KEY);
    tokenCalibration = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    var ratio = Number(tokenCalibration[modelId || activeTarget.modelId]);
    return isFinite(ratio) && ratio >= 0.45 && ratio <= 2.2 ? ratio : 1;
  }

  function estimateTokens(text, modelId) {
    return Math.round(estimateRawTokens(text) * getTokenCalibrationRatio(modelId));
  }

  function estimateMessageTokens(text, modelId) {
    return Math.round((estimateRawTokens(text) + 4) * getTokenCalibrationRatio(modelId));
  }

  function estimateRawPromptTokens(messages) {
    return messages.reduce(function (total, msg) {
      var content = Array.isArray(msg.content) ? msg.content.map(function (part) {
        return part.type === 'text' ? part.text || '' : '';
      }).join('\n') : msg.content;
      return total + estimateRawTokens(content) + 4;
    }, 0);
  }

  function calibratePromptTokens(modelId, actualPromptTokens, rawEstimatedPromptTokens) {
    if (!(actualPromptTokens > 0 && rawEstimatedPromptTokens > 50)) return;
    var observedRatio = actualPromptTokens / rawEstimatedPromptTokens;
    if (observedRatio < 0.45 || observedRatio > 2.2) return;
    getTokenCalibrationRatio(modelId);
    var oldRatio = Number(tokenCalibration[modelId]);
    var newRatio = isFinite(oldRatio) && oldRatio >= 0.45 && oldRatio <= 2.2 ? oldRatio * 0.3 + observedRatio * 0.7 : observedRatio;
    Object.defineProperty(tokenCalibration, modelId, {value:newRatio, enumerable:true, configurable:true, writable:true});
    writeStorageValue(TOKEN_CALIBRATION_KEY, tokenCalibration);
    refreshMemoryContext();
  }

  /**
   * 从响应体 / 流式 chunk 中提取 Token 用量
   * 兼容 prompt_tokens_details.cached_tokens 与 DeepSeek 官方 prompt_cache_hit_tokens
   * @return {{totalTokens:number, cachedTokens:number, outputTokens:number}|null}
   */
  function extractUsageObject(data) {
    if (!data || typeof data !== 'object') return null;
    var u = data.usage;
    if (!u || typeof u !== 'object') return null;

    var total = Number(u.total_tokens);
    var prompt = Number(u.prompt_tokens !== undefined ? u.prompt_tokens : u.input_tokens);
    var completion = Number(u.completion_tokens);

    var hasTotal = isFinite(total) && total >= 0;
    var hasPrompt = (u.prompt_tokens != null || u.input_tokens != null) && isFinite(prompt) && prompt >= 0;
    var hasCompletion = isFinite(completion) && completion >= 0;

    if (!hasTotal && !hasPrompt && !hasCompletion) return null;

    var cached = 0;
    if (
      u.prompt_tokens_details &&
      typeof u.prompt_tokens_details.cached_tokens === 'number' &&
      isFinite(u.prompt_tokens_details.cached_tokens)
    ) {
      cached = u.prompt_tokens_details.cached_tokens;
    } else if (typeof u.prompt_cache_hit_tokens === 'number') {
      cached = u.prompt_cache_hit_tokens;
    }
    if (!isFinite(cached) || cached < 0) cached = 0;

    return {
      totalTokens: hasTotal
        ? Math.round(total)
        : Math.round((hasPrompt ? prompt : 0) + (hasCompletion ? completion : 0)),
      inputTokens: Math.round(hasPrompt ? prompt : Math.max(0, (hasTotal ? total : 0) - (hasCompletion ? completion : 0))),
      actualPromptTokens: hasPrompt ? prompt : 0,
      cachedTokens: Math.round(cached),
      outputTokens: hasCompletion ? Math.round(completion) : 0
    };
  }

  /**
   * 规范化消息 meta 字段（读取历史数据时丢弃异常内容，避免渲染报错）
   */
  function normalizeMessageMeta(raw) {
    if (!raw || typeof raw !== 'object') return null;

    var meta = Object.assign({}, raw);
    if (typeof raw.timeStr === 'string' && raw.timeStr.trim()) {
      meta.timeStr = raw.timeStr.trim();
    }
    if (typeof raw.modelId === 'string' && raw.modelId.trim()) {
      meta.modelId = raw.modelId.trim();
    }
    if (typeof raw.modelAlias === 'string' && raw.modelAlias.trim()) {
      meta.modelAlias = raw.modelAlias.trim();
    }
    // 已计算好的人民币花费文本（如 ¥0.0245），历史消息恢复时原样保留
    if (typeof raw.costText === 'string' && raw.costText.trim()) {
      meta.costText = raw.costText.trim();
    }

    ['totalTokens', 'inputTokens', 'cachedTokens', 'outputTokens'].forEach(function (key) {
      var num = Number(raw[key]);
      if (isFinite(num) && num >= 0) meta[key] = Math.round(num);
    });

    if (typeof raw.durationSec === 'number' && isFinite(raw.durationSec)) {
      meta.durationSec = raw.durationSec.toFixed(1);
    } else if (typeof raw.durationSec === 'string' && raw.durationSec.trim()) {
      meta.durationSec = raw.durationSec.trim();
    }

    // 本轮命中的世界书词条（历史消息恢复时原样保留，仅展示用）
    // 兼容两种历史结构：旧版纯字符串数组 / 新版明细对象数组
    if (Array.isArray(raw.triggeredWorldbooks)) {
      var wbList = [];
      raw.triggeredWorldbooks.forEach(function (item) {
        if (typeof item === 'string') {
          if (item.trim()) {
            wbList.push({
              bookName: '',
              entryName: item.trim(),
              matchedKey: '',
              position: '',
              depth: 0,
              content: ''
            });
          }
          return;
        }
        if (item && typeof item === 'object') {
          wbList.push({
            bookName: typeof item.bookName === 'string' ? item.bookName : '',
            entryName: typeof item.entryName === 'string' ? item.entryName : '',
            matchedKey: typeof item.matchedKey === 'string' ? item.matchedKey : '',
            position: typeof item.position === 'string' ? item.position : '',
            depth: Number(item.depth) >= 0 ? Math.round(Number(item.depth)) : 0,
            content: typeof item.content === 'string' ? item.content : ''
          });
        }
      });
      if (wbList.length > 0) meta.triggeredWorldbooks = wbList;
    }
    var docs = normalizeInjectedMemoryDocs(raw.injectedMemoryDocs);
    if (docs.length) meta.injectedMemoryDocs = docs;
    else delete meta.injectedMemoryDocs;

    return Object.keys(meta).length > 0 ? meta : null;
  }

  // 仅保留本轮文档快照字段，完整保留正文的空白和换行。
  function normalizeInjectedMemoryDocs(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(function (doc) {
      return doc && typeof doc.title === 'string' && doc.title.trim();
    }).map(function (doc) {
      var snapshot = {};
      ['id', 'title', 'category', 'summary', 'content', 'reason'].forEach(function (key) {
        snapshot[key] = typeof doc[key] === 'string' ? doc[key] : '';
      });
      return snapshot;
    });
  }

  // === [ANCHOR: CHAT_PARAMS] 对话参数（全局默认 + 子对话独立，主对话兼容镜像） ===
  /* ================= 对话参数：全局默认与子对话独立 ================= */

  // 标准参数字段：null 表示「留空不发送 / 不截断」，stream / realTime 默认开启
  var DEFAULT_CHAT_PARAMS = {
    contextLimit: 20,
    dynamicContextByMemory: false,
    temperature: 1,
    topP: 1,
    maxTokens: null,
    stream: true,
    realTime: true,
    bubbleOpacity: 100,
    textOpacity: 100,
    bubbleOpacityCustomized: false,
    textOpacityCustomized: false,
    antiTruncateEnabled: false,
    antiTruncateMaxRetries: 2
  };

  // 内存中的全局默认参数（页面加载时从 localStorage 回填）
  var globalChatParams = cloneChatParams(DEFAULT_CHAT_PARAMS);

  /**
   * 把任意输入规范化为「正整数或 null」（上下文上限 / 最大输出 Token 用）
   */
  function normalizePositiveInt(value) {
    if (value === null || value === undefined || value === '') return null;
    var num = parseInt(value, 10);
    if (!isFinite(num) || num <= 0) return null;
    return num;
  }

  /**
   * 把任意输入规范化为「限定范围内的浮点数或 null」（温度 / Top P 用）
   */
  function normalizeFloatInRange(value, min, max) {
    if (value === null || value === undefined || value === '') return null;
    var num = Number(value);
    if (!isFinite(num)) return null;
    if (num < min) num = min;
    if (num > max) num = max;
    return num;
  }

  /**
   * 深拷贝并规范化全部对话参数，安全阀固定为 1~5 的整数。
   */
  function cloneChatParams(source) {
    var src = source && typeof source === 'object' ? source : {};
    return {
      contextLimit: src.dynamicContextByMemory === true ? Math.min(200, Math.max(0, Math.floor(Number(src.contextLimit) || 0))) : normalizePositiveInt(src.contextLimit),
      dynamicContextByMemory: src.dynamicContextByMemory === true,
      temperature: normalizeFloatInRange(src.temperature, 0, 2),
      topP: normalizeFloatInRange(src.topP, 0, 1),
      maxTokens: normalizePositiveInt(src.maxTokens),
      stream: src.stream !== false,
      // 静默现实时间背景板开关（仅控制本次请求是否附带 <env_context>）
      realTime: src.realTime === undefined ? (globalChatParams || DEFAULT_CHAT_PARAMS).realTime !== false : src.realTime !== false,
      bubbleOpacity: normalizeChatOpacity(src.bubbleOpacity, 10),
      textOpacity: normalizeChatOpacity(src.textOpacity, 30),
      bubbleOpacityCustomized: src.bubbleOpacityCustomized === true,
      textOpacityCustomized: src.textOpacityCustomized === true,
      // 旧参数缺少开关时继承全局默认，显式关闭不受全局影响。
      antiTruncateEnabled: src.antiTruncateEnabled === undefined
        ? (globalChatParams || DEFAULT_CHAT_PARAMS).antiTruncateEnabled === true
        : src.antiTruncateEnabled === true,
      antiTruncateMaxRetries: src.antiTruncateMaxRetries === '' || src.antiTruncateMaxRetries == null || !isFinite(Number(src.antiTruncateMaxRetries))
        ? 2 : Math.min(5, Math.max(1, Math.floor(Number(src.antiTruncateMaxRetries))))
    };
  }

  function normalizeChatOpacity(value, min) {
    if (value === '' || value == null || !isFinite(Number(value))) return 100;
    return Math.min(100, Math.max(min, Math.round(Number(value))));
  }

  // 只解析显示参数的继承，不把有效默认值固化成独立覆盖。
  function resolveChatAppearanceParams(source) {
    var params = cloneChatParams(source);
    var defaults = getGlobalChatParams();
    if (!params.bubbleOpacityCustomized) params.bubbleOpacity = defaults.bubbleOpacity;
    if (!params.textOpacityCustomized) params.textOpacity = defaults.textOpacity;
    return params;
  }

  function applyChatAppearance() {
    if (!els.chatArea) return;
    var session = getCurrentSession();
    var params = getSessionParams(session);
    els.chatArea.style.setProperty('--chat-bubble-opacity', params.bubbleOpacity + '%');
    els.chatArea.style.setProperty('--chat-text-opacity', String(params.textOpacity / 100));
    var background = normalizeChatBackground(session && session.backgroundImage);
    els.chatArea.style.backgroundImage = background ? 'url(' + JSON.stringify(background) + ')' : '';
  }

  /**
   * 页面加载时读取全局默认参数（mychat_chat_params）
   */
  function loadChatParams() {
    var saved = readStorageValue(CHAT_PARAMS_KEY);
    globalChatParams = cloneChatParams(saved || DEFAULT_CHAT_PARAMS);
  }

  /**
   * 取全局默认参数的副本（避免外部误改内存对象）
   */
  function getGlobalChatParams() {
    return cloneChatParams(globalChatParams);
  }

  /**
   * 保存全局默认参数：写入 localStorage、刷新全局时间戳并触发静默云同步
   */
  function persistChatParams(params) {
    globalChatParams = cloneChatParams(params);
    try {
      localStorage.setItem(CHAT_PARAMS_KEY, JSON.stringify(globalChatParams));
    } catch (err) {
      console.warn('默认对话参数保存失败：浏览器存储不可用', err);
      return false;
    }
    if (!applyingCloudData && !isBooting) {
      touchLastModified();
      scheduleCloudUpload();
    }
    return true;
  }

  /**
   * 固化会话的独立参数：历史会话若缺少 params 对象，
   * 立即把当前的全局默认参数深拷贝一份挂载上去（此后互不影响）
   * @param {Array} list 会话数组
   * @return {boolean} 是否有会话被补齐（需要写回存储）
   */
  function freezeMissingSessionParams(list) {
    var changed = false;
    (list || []).forEach(function (session) {
      if (!session || typeof session !== 'object') return;
      if (session.params && typeof session.params === 'object') return;
      session.params = getGlobalChatParams();
      changed = true;
    });
    return changed;
  }

  /**
   * 读取目标子对话的独立参数，未指定目标时取当前激活项。
   * 旧子对话首次读取从会话兼容参数（缺失则全局默认）深拷贝并落盘；
   * 已有参数绝不再跟随主对话或全局默认变化。
   */
  function getSessionParams(session, targetSubChat) {
    if (!session || typeof session !== 'object') return getGlobalChatParams();
    var sub = targetSubChat || getActiveSubChat(session);
    if (!sub) return resolveChatAppearanceParams(session.params || getGlobalChatParams());

    if (!sub.params || typeof sub.params !== 'object') {
      sub.params = cloneChatParams(session.params || getGlobalChatParams());
      persistSessions();
      if (!applyingCloudData && !isBooting) {
        touchLastModified();
        scheduleCloudUpload();
      }
    }

    return resolveChatAppearanceParams(sub.params);
  }

  // 快捷参数连续输入共用防抖计时器，仅延后落盘，不延后内存更新。
  var quickParamsPersistTimer = null;

  /**
   * 只保存目标子对话参数；首个子对话另写独立兼容镜像，不污染其他分区。
   */
  function saveSessionParams(session, params, targetSubChat, options = {}) {
    if (!session) return;
    var sub = targetSubChat || getActiveSubChat(session);
    if (!sub) return;
    // 修改主对话镜像之前，先固化所有旧子对话的历史参数。
    (session.subChats || []).forEach(function (item) {
      if (!item.params || typeof item.params !== 'object') item.params = cloneChatParams(session.params || getGlobalChatParams());
    });
    sub.params = cloneChatParams(params);
    if (session.subChats && session.subChats[0] === sub) session.params = cloneChatParams(params);
    sub.updatedAt = Date.now();
    session.updatedAt = Date.now();
    if (options.deferPersist) {
      clearTimeout(quickParamsPersistTimer);
      quickParamsPersistTimer = setTimeout(function () {
        quickParamsPersistTimer = null;
        persistSessions({ skipMemoryReconcile: true });
        if (!applyingCloudData && !isBooting) {
          touchLastModified();
          scheduleCloudUpload();
        }
      }, 300);
      refreshMemoryContext();
      return;
    }
    persistSessions();
    refreshMemoryContext();
    if (!applyingCloudData && !isBooting) {
      touchLastModified();
      scheduleCloudUpload();
    }
  }

  /**
   * 判断会话参数是否已偏离全局默认（用于按钮上的「已定制」提示）
   */
  function isSessionParamsCustomized(session) {
    if (!session) return false;
    var current = getSessionParams(session);
    var base = getGlobalChatParams();
    return (
      current.contextLimit !== base.contextLimit ||
      current.dynamicContextByMemory !== base.dynamicContextByMemory ||
      current.temperature !== base.temperature ||
      current.topP !== base.topP ||
      current.maxTokens !== base.maxTokens ||
      current.stream !== base.stream ||
      current.antiTruncateEnabled !== base.antiTruncateEnabled ||
      current.realTime !== base.realTime ||
      current.bubbleOpacityCustomized || current.textOpacityCustomized
    );
  }

  /* ================= 人民币花费计算（元 / 百万 Tokens） ================= */

  /**
   * 把金额格式化为人民币字符串
   * - 常规保留 4 位小数并去掉末尾多余的 0（¥0.0245 / ¥0.02）
   * - 大于 0 但小于 0.0001 时退回有效数字展示，避免显示成 ¥0.0000
   */
  function formatRmbCost(cost) {
    var num = Number(cost);
    if (!isFinite(num) || num <= 0) return '';

    // 去掉末尾多余的 0 与孤立的小数点
    var trimZeros = function (text) {
      return String(text).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    };

    // 至少保留 2 位小数（如 ¥0.02 / ¥12.50 显示为 ¥12.5，而 ¥3 补成 ¥3.00）
    var padTwo = function (text) {
      var dot = text.indexOf('.');
      if (dot === -1) return text + '.00';
      var decimals = text.length - dot - 1;
      if (decimals === 0) return text + '00';
      if (decimals === 1) return text + '0';
      return text;
    };

    if (num < 0.0001) {
      // 极小额：按量级放大保留位数，避免显示成 ¥0.0000（如 1.2e-5 显示为 ¥0.000012）
      var precision = Math.min(12, Math.max(4, -Math.floor(Math.log10(num)) + 1));
      var small = trimZeros(num.toFixed(precision));
      return '¥' + small;
    }

    // 常规金额：固定四位小数后去掉末尾多余的 0，至少保留两位
    return '¥' + padTwo(trimZeros(num.toFixed(4)));
  }

  /**
   * 根据模型单价与 Token 用量计算本轮人民币花费文本
   * 未填写任何有效单价时返回空字符串（即不展示费用）
   * @param {Object} model 模型对象（含 inputPrice / cachePrice / outputPrice）
   * @param {number} totalTokens 总 Token
   * @param {number} cachedTokens 命中缓存的输入 Token
   * @param {number} outputTokens 输出 Token
   */
  function computeCostText(model, totalTokens, cachedTokens, outputTokens) {
    if (!model) return '';

    var toNum = function (value) {
      var num = Number(normalizePriceValue(value));
      return isFinite(num) && num >= 0 ? num : 0;
    };

    // 三个单价都没填（或全是非法值）时不计费
    if (!hasAnyPrice(model)) return '';

    var inputPrice = toNum(model.inputPrice);
    var cachePrice = toNum(model.cachePrice);
    var outputPrice = toNum(model.outputPrice);

    var total = isFinite(Number(totalTokens)) && Number(totalTokens) > 0 ? Number(totalTokens) : 0;
    var output = isFinite(Number(outputTokens)) && Number(outputTokens) > 0 ? Number(outputTokens) : 0;
    var cached = isFinite(Number(cachedTokens)) && Number(cachedTokens) > 0 ? Number(cachedTokens) : 0;

    // 输入 Token = 总量 - 输出，且不能为负
    var promptTokens = Math.max(0, total - output);
    // 未命中缓存的输入 Token
    var uncachedInput = Math.max(0, promptTokens - cached);

    var cost =
      (uncachedInput * inputPrice + cached * cachePrice + output * outputPrice) / 1000000;

    return formatRmbCost(cost);
  }

  // === [ANCHOR: COT_MARKDOWN] 思维链分离与 Markdown 渲染兜底 ===
  /* ================= 思维链（CoT）解析工具 ================= */

  var THINK_TAG_NAME = '(?:think|thinking|thought|antThinking|expert_thinking|draft_notes|inner_monologue|[a-zA-Z0-9_-]+_thinking|[a-zA-Z0-9_-]+_notes)';

  /**
   * 仅提取消息开头连续的思考块，标签名忽略大小写。
   * - 开头标签未闭合：当前剩余内容全部归入思考，正文留空
   * - 遇到正式正文立即停止，正文与代码中的标签原样保留
   * @param {string} raw 原始消息内容
   * @return {{reasoning: string, answer: string, inThink: boolean, hasThink: boolean}}
   */
  function splitLeadingThink(raw) {
    var text = typeof raw === 'string' ? raw : '';
    var remaining = text;
    var blocks = [];
    var hasThink = false;
    var opener = new RegExp('^\\s*`?<(' + THINK_TAG_NAME + ')>`?\\s*\\n?', 'i');
    var match;
    while ((match = opener.exec(remaining))) {
      hasThink = true;
      remaining = remaining.slice(match[0].length);
      var closer = new RegExp('`?<\\s*\\/\\s*' + match[1] + '\\s*>`?', 'i');
      var closeMatch = closer.exec(remaining);
      if (!closeMatch) {
        blocks.push(remaining);
        return { reasoning: blocks.join('\n\n'), answer: '', inThink: true, hasThink: true };
      }
      blocks.push(remaining.slice(0, closeMatch.index));
      remaining = remaining.slice(closeMatch.index + closeMatch[0].length).replace(/^[ \t]*\r?\n?/, '');
    }
    return { reasoning: blocks.join('\n\n'), answer: remaining, inThink: false, hasThink: hasThink };
  }

  // 精确迁移历史合并字段；未带分隔符的旧 reasoning 视为原生思考。
  function splitStoredReasoning(value) {
    var text = typeof value === 'string' ? value : '';
    var separator = '\n\n--- [预设思维链] ---\n\n';
    var index = text.indexOf(separator);
    return index < 0
      ? { nativeReasoning: text, tagReasoning: '' }
      : { nativeReasoning: text.slice(0, index), tagReasoning: text.slice(index + separator.length) };
  }

  function normalizeAssistantReasoning(msg) {
    if (!msg || msg.role !== 'assistant') return;
    var hasSplitFields = Object.prototype.hasOwnProperty.call(msg, 'nativeReasoning') ||
      Object.prototype.hasOwnProperty.call(msg, 'tagReasoning');
    var legacy = splitStoredReasoning(msg.reasoning);
    if (!hasSplitFields) {
      if (legacy.nativeReasoning) msg.nativeReasoning = legacy.nativeReasoning;
      if (legacy.tagReasoning) msg.tagReasoning = legacy.tagReasoning;
    }
    var parsed = splitLeadingThink(msg.content);
    if (parsed.hasThink) {
      msg.content = parsed.answer;
      msg.tagReasoning = [msg.tagReasoning || '', parsed.reasoning].filter(Boolean).join('\n\n');
    }
    var nativeText = typeof msg.nativeReasoning === 'string' ? msg.nativeReasoning : '';
    var tagText = typeof msg.tagReasoning === 'string' ? msg.tagReasoning : '';
    var combined = mergeReasoning(nativeText, tagText);
    if (combined) msg.reasoning = combined;
    else delete msg.reasoning;
  }

  // 兼容字段只用于存储 / 旧消费者；展示始终读取两个独立字段。
  function mergeReasoning(nativeReasoning, tagReasoning) {
    var nativeText = String(nativeReasoning || '').trim();
    var tagText = String(tagReasoning || '').trim();
    return nativeText && tagText
      ? nativeText + '\n\n--- [预设思维链] ---\n\n' + tagText
      : nativeText || tagText;
  }

  function setAssistantResponse(msg, content, nativeReasoning, tagReasoning) {
    var parsed = splitLeadingThink(content);
    msg.content = parsed.answer;
    msg.nativeReasoning = String(nativeReasoning || '');
    msg.tagReasoning = [String(tagReasoning || ''), parsed.reasoning].filter(Boolean).join('\n\n');
    var combined = mergeReasoning(msg.nativeReasoning, msg.tagReasoning);
    if (combined) msg.reasoning = combined;
    else delete msg.reasoning;
    return parsed;
  }

  /**
   * 剔除开头思维链，仅保留正式正文（用于构建 API 上下文，节省 Token）
   */
  function stripLeadingThink(raw) {
    return splitLeadingThink(raw).answer;
  }

  /**
   * 内容是否只是开头标签的一部分（流式刚输出 "<thi" 等片段时先不显示，避免闪标签）
   */
  function isThinkOpenPrefix(raw) {
    var trimmed = String(raw || '').replace(/^\s*`?/, '');
    if (!trimmed || trimmed.charAt(0) !== '<' || trimmed.indexOf('>') !== -1) return false;
    var name = trimmed.slice(1).toLowerCase();
    return ['think', 'thinking', 'thought', 'antThinking', 'expert_thinking', 'draft_notes', 'inner_monologue'].some(function (tag) {
      return tag.indexOf(name) === 0;
    }) || /^[a-zA-Z0-9_-]*$/.test(name);
  }

  /* ================= Markdown 渲染与代码块工具 ================= */

  /**
   * HTML 转义（Markdown 库缺失时的降级方案）
   */
  function escapeHtml(text) {
    // 用字符码构造实体，避免源码中出现裸标签干扰解析
    var AMP = '&' + 'amp;';
    var LT = '&' + 'lt;';
    var GT = '&' + 'gt;';
    var QUOT = '&' + 'quot;';
    var APOS = '&' + '#39;';
    return String(text == null ? '' : text)
      .replace(/&/g, AMP)
      .replace(/</g, LT)
      .replace(/>/g, GT)
      .replace(/"/g, QUOT)
      .replace(/'/g, APOS);
  }

  /**
   * 原生行内解析：行内代码（`代码`）与加粗（**文字**）
   * 先转义 HTML，再用占位符保护行内代码，避免其中的星号被误当加粗
   */
  // 原生兜底渲染时允许保留的 HTML 标签白名单
  // （酒馆 onRender 美化正则常产出 <div> / <span> / <details> / 状态栏等结构，
  //  降级渲染时若整体转义，会把结构打成一堆纯文本，因此必须精确放行安全标签）
  var NATIVE_SAFE_TAGS = [
    'div', 'span', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins',
    'mark', 'small', 'sub', 'sup', 'code', 'pre', 'blockquote', 'q', 'cite',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'details', 'summary', 'section', 'article', 'header', 'footer', 'aside', 'nav',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'style', 'font', 'center', 'figure', 'figcaption'
  ];

  // 标签内允许保留的属性（其余一律丢弃，on* 事件属性天然被排除）
  var NATIVE_SAFE_ATTRS = [
    'class', 'id', 'style', 'title', 'align', 'valign', 'width', 'height', 'color',
    'size', 'face', 'colspan', 'rowspan', 'bgcolor', 'border', 'cellpadding',
    'cellspacing', 'open', 'type', 'start', 'lang', 'dir'
  ];

  /**
   * 清洗单个 HTML 标签：
   * 白名单内的标签重建为「只保留安全属性」的标准标签；
   * 白名单外（script / iframe / object / embed / form 等）一律返回 null，
   * 由调用方走转义路径按纯文本显示，绝不执行。
   */
  function sanitizeHtmlTagString(raw) {
    var m = /^<\s*(\/?)\s*([a-zA-Z][\w:-]*)([\s\S]*?)\/?\s*>$/.exec(String(raw || ''));
    if (!m) return null;
    var closing = m[1] === '/';
    var tag = m[2].toLowerCase();
    if (NATIVE_SAFE_TAGS.indexOf(tag) === -1) return null;
    if (closing) return '</' + tag + '>';

    var out = '<' + tag;
    var attrRe = /([a-zA-Z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    var found;
    while ((found = attrRe.exec(m[3])) !== null) {
      var name = found[1].toLowerCase();
      if (NATIVE_SAFE_ATTRS.indexOf(name) === -1) continue;
      var value = found[2] != null ? found[2] : found[3] != null ? found[3] : found[4] || '';
      // 拦截 javascript: 伪协议
      if (/^\s*javascript:/i.test(value)) continue;
      out += ' ' + name + '="' + String(value).replace(/"/g, '"') + '"';
    }
    // 自闭合标签（<br> <hr> <col>）保持原样输出
    out += '>';
    return out;
  }

  /**
   * 原生行内解析：安全 HTML 标签 + 行内代码（`代码`）+ 加粗（**文字**）
   * 处理顺序：先抽出安全 HTML 标签占位 → 再抽出行内代码占位 → 其余文本整体转义
   * → 处理加粗 → 还原代码与标签。这样既保留了 onRender 生成的 HTML 结构，
   * 又保证普通文本中的尖括号不会被浏览器当作标签吞掉。
   */
  function renderNativeInline(text) {
    var HOLDER = '\u0002';
    var TAG_HOLDER = '\u0003';
    var codes = [];
    var tags = [];
    var src = String(text == null ? '' : text);

    // 1. 抽出安全 HTML 标签（危险标签不抽，后续会被转义成可见文本）
    src = src.replace(/<\/?[a-zA-Z][^>]*>/g, function (m) {
      var safe = sanitizeHtmlTagString(m);
      if (safe === null) return m;
      tags.push(safe);
      return TAG_HOLDER + (tags.length - 1) + TAG_HOLDER;
    });

    // 2. 抽出行内代码
    src = src.replace(/`([^`\n]+)`/g, function (m, code) {
      codes.push(code);
      return HOLDER + (codes.length - 1) + HOLDER;
    });

    // 3. 剩余文本转义
    var out = escapeHtml(src);

    // 4. 加粗
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

    // 5. 还原行内代码（内容转义，标签不会被解析）
    out = out.replace(new RegExp(HOLDER + '(\\d+)' + HOLDER, 'g'), function (m, idx) {
      return '<code>' + escapeHtml(codes[Number(idx)]) + '</code>';
    });

    // 6. 还原安全 HTML 标签
    out = out.replace(new RegExp(TAG_HOLDER + '(\\d+)' + TAG_HOLDER, 'g'), function (m, idx) {
      var tag = tags[Number(idx)];
      return typeof tag === 'string' ? tag : '';
    });

    return out;
  }

  /**
   * 原生普通文本块解析：标题（# ~ ######）、段落与换行
   * 空行分段，连续非空行合并为一个段落并用 <br /> 保留换行
   */
  function renderNativeTextBlock(block) {
    var lines = String(block || '').split(/\r?\n/);
    var html = [];
    var buffer = [];

    var flush = function () {
      if (!buffer.length) return;
      var merged = buffer.join('\n');
      buffer = [];
      html.push('<p>' + renderNativeInline(merged).replace(/\n/g, '<br />') + '</p>');
    };

    lines.forEach(function (line) {
      var heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        flush();
        var level = heading[1].length;
        html.push(
          '<h' + level + '>' + renderNativeInline(heading[2].trim()) + '</h' + level + '>'
        );
        return;
      }
      if (!line.trim()) {
        flush();
        return;
      }
      buffer.push(line);
    });

    flush();
    return html.join('');
  }

  // 共用逐块扫描：关闭围栏必须独占一行，且与开启围栏等长。
  function scanMarkdownFences(text) {
    var blocks = [];
    var opener = /^[ \t]*(`{3,})([^\r\n`]*)(?:\r?\n|$)/gm;
    var match;
    while ((match = opener.exec(text))) {
      var bodyStart = opener.lastIndex;
      var closer = new RegExp('^[ \\t]*' + match[1] + '[ \\t]*(?:\\r?\\n|$)', 'gm');
      closer.lastIndex = bodyStart;
      var close = closer.exec(text);
      var end = close ? closer.lastIndex : text.length;
      blocks.push({ start: match.index, end: end, fence: match[1],
        info: match[2].trim(), code: text.slice(bodyStart, close ? close.index : text.length),
        closed: !!close });
      if (!close) break;
      opener.lastIndex = end;
    }
    return blocks;
  }

  function completeStreamingFence(text) {
    var blocks = scanMarkdownFences(text);
    var last = blocks[blocks.length - 1];
    return last && !last.closed ? text + '\n' + last.fence : text;
  }

  /**
   * 原生 Markdown 解析器（不依赖任何外部库的兜底实现）
   * 关键：先提取等长反引号围栏代码块（包含尚未闭合的结尾代码块），
   * 一律转换为标准 <pre><code class="language-xxx"> 结构，
   * 保证 enhanceCodeBlocks() 能 100% 挂载语言栏与「复制」按钮。
   */
  function nativeMarkdown(src) {
    var text = typeof src === 'string' ? src : '';
    if (!text) return '';

    var html = [];
    var blocks = scanMarkdownFences(text);
    var last = 0;

    blocks.forEach(function (block) {
      if (block.start > last) {
        html.push(renderNativeTextBlock(text.slice(last, block.start)));
      }

      // 语言标识：只保留安全字符，避免污染 class 属性
      var lang = block.info.split(/\s+/)[0] || '';
      lang = lang.replace(/[^\w+#.\-]/g, '');

      // 去掉代码块末尾多余的一个换行，保持内容整洁
      var code = block.code.replace(/\r?\n$/, '');

      html.push(
        '<pre><code class="language-' +
          (lang || 'text') +
          '">' +
          escapeHtml(code) +
          '</code></pre>'
      );

      last = block.end;
    });

    if (last < text.length) {
      html.push(renderNativeTextBlock(text.slice(last)));
    }

    return html.join('');
  }

  // === [ANCHOR: HTML_SANDBOX] onRender HTML 沙盒渲染 + MVU 垫片 + 酒馆发送桥接 ===

  /* ================= Markdown 引擎配置（禁用缩进代码块） ================= */

  var markdownEngineReady = false;

  /**
   * 初始化 marked：开启 gfm + breaks，
   * 并通过 tokenizer 覆写彻底禁用「4 空格缩进」触发的 indented code block。
   * 三反引号围栏代码块由独立的 fences 分词器处理，完全不受影响。
   */
  function setupMarkdownEngine() {
    if (markdownEngineReady) return;
    markdownEngineReady = true;

    if (typeof window.marked === 'undefined' || typeof window.marked.use !== 'function') {
      return;
    }
    try {
      window.marked.use({ gfm: true, breaks: true });
      window.marked.use({
        tokenizer: {
          // 返回 false 表示「本分词器不认领该片段」，
          // 于是缩进块会退回段落解析，不再产出 <pre><code>
          code: function () {
            return false;
          }
        }
      });
    } catch (err) {
      console.warn('[MyChat] marked 缩进代码块禁用失败（不影响围栏代码块）：', err);
    }
  }

  // 沙盒依赖在任何渲染及兼容桥初始化之前注入；无参数时仅点击发送。
  window.MyChatHtmlSandbox.init({
    scanMarkdownFences: scanMarkdownFences,
    getCurrentSession: getCurrentSession,
    submitText: function (value) {
      if (arguments.length === 0) {
        if (!els.sendBtn) return false;
        els.sendBtn.click();
        return true;
      }
      if (!els.input || !els.sendBtn) return false;
  
      els.input.value = value;
      try {
        autoGrowInput();
      } catch (err) {
        /* 高度同步失败不影响发送 */
      }
      els.input.dispatchEvent(new Event('input', { bubbles: true }));
      els.sendBtn.click();
      return true;
    }
  });

  /**
   * 把消息正文渲染为 HTML
   * 处理链路（顺序不可调换）：
   *   1) 宏变量替换（{{char}} / {{user}} / <BOT> / <USER> / MVU 变量宏）
   *   2) 记录 beforeRegexText → onRender 阀门（三层正则，仅影响显示）
   *   3) 裸 HTML 缩进清理 + 状态栏 ```html 围栏提取为沙盒占位符
   *   4) 思维链标签占位保护
   *   5) marked 渲染；CDN 缺失时走内置原生解析
   *
   * @param {string} text  原始正文
   * @param {string} [role] 消息角色 user / assistant（决定正则 targets 是否命中）
   * @param {object} [session] 当前会话（提供宏变量取值与「会话层」正则）
   */
  function renderMarkdown(text, role, session, streaming) {
    var src = typeof text === 'string' ? text : '';
    if (!src) return '';

    setupMarkdownEngine();

    // 1. 宏变量替换（显示层）：{{char}} 等占位符绝不能原样出现在气泡里
    var ctxSession = session || getCurrentSession();
    src = replaceMacros(src, ctxSession);
    if (!src) return '';

    // 2. onRender 阀门：仅改变界面显示效果的正则替换在此拦截（绝不影响入库内容）
    var beforeRegexText = src;
    var renderRole = role === 'user' ? 'user' : 'assistant';
    var renderPiped = runPipeline('onRender', src, {
      role: renderRole,
      session: ctxSession,
      rawText: text
    });
    if (typeof renderPiped === 'string') src = renderPiped;
    if (!src) return '';

    // 3. 仅当正则确实改写了内容时才做 HTML 裸块清理，普通 Markdown 原样保留
    if (src !== beforeRegexText) {
      src = window.MyChatHtmlSandbox.stripBareHtmlIndent(src);
    }
    // 仅补齐本次渲染副本，绝不把临时围栏写回消息正文。
    if (streaming) src = completeStreamingFence(src);
    // 状态栏 / 美化面板：提取为占位符，渲染后换成自适应 iframe
    src = window.MyChatHtmlSandbox.hoistSandboxFences(src, beforeRegexText, ctxSession);
    if (!src) return '';

    // 4. 正文 / 代码中残留的思维链标签不能被当作 HTML 吞掉：
    // 先用占位符替换，渲染后再还原为转义文本，保证用户能看到原始标签
    var PLACEHOLDER = '\u0001';
    src = src.replace(/<(\/?)think>/gi, PLACEHOLDER + '$1' + PLACEHOLDER);

    // 还原为「可见的转义文本」，绝不重新生成真实标签，避免被 HTML 解析吞掉
    var toText = function (html) {
      return String(html || '').replace(
        new RegExp(PLACEHOLDER + '(/?)' + PLACEHOLDER, 'gi'),
        function (m, slash) {
          return '&' + 'lt;' + slash + 'think' + '&' + 'gt;';
        }
      );
    };

    if (typeof window.marked === 'undefined' || !window.marked.parse) {
      // 外部 CDN 加载失败：走内置原生解析，代码块 / 标题 / 加粗 / 行内代码全部可用
      return toText(nativeMarkdown(src));
    }
    try {
      if (typeof marked.use === 'function') {
        // 用 use 而非 setOptions，避免冲掉 tokenizer 的缩进代码块禁用配置
        marked.use({ gfm: true, breaks: true });
      } else {
        marked.setOptions({ gfm: true, breaks: true });
      }
      return toText(marked.parse(src));
    } catch (err) {
      console.warn('Markdown 渲染失败，已启用内置原生解析器兜底：', err);
      return toText(nativeMarkdown(src));
    }
  }

  /**
   * 兜底复制：旧浏览器 / 非安全上下文使用 textarea + execCommand
   */
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (err) {
      return false;
    }
  }

  /**
   * 复制文本到剪贴板，完成后回调 true / false
   */
  function copyText(text, done) {
    var finish = typeof done === 'function' ? done : function () {};
    var value = String(text == null ? '' : text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(
        function () {
          finish(true);
        },
        function () {
          finish(legacyCopy(value));
        }
      );
    } else {
      finish(legacyCopy(value));
    }
  }


  /**
   * 为消息中的每个代码块补上工具条：左侧语言名 + 右侧「预览」/「复制」按钮
   * HTML 代码块额外提供沙盒预览，可在「源码 / 渲染效果」之间切换
   */
  function snapshotCodeCollapseState(container) {
    var states = [];
    if (!container) return states;
    Array.prototype.forEach.call(container.querySelectorAll('.code-block'), function (block) {
      states.push(block.dataset.userCollapsed === 'true');
    });
    return states;
  }

  function restoreCodeCollapseState(container, states) {
    if (!container || !states || !states.length) return;
    Array.prototype.forEach.call(container.querySelectorAll('.code-block'), function (block, index) {
      var collapsed = !!states[index];
      block.dataset.userCollapsed = collapsed ? 'true' : 'false';
      block.classList.toggle('is-collapsed', collapsed);
      var button = block.querySelector('.btn-collapse-code');
      if (button) {
        button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        button.title = collapsed ? '展开代码' : '折叠代码';
        button.setAttribute('aria-label', button.title);
        var path = button.querySelector('path');
        if (path) path.setAttribute('d', collapsed ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6');
      }
    });
  }

  function enhanceCodeBlocks(container) {
    if (!container) return;
    var pres = container.querySelectorAll('pre');

    Array.prototype.forEach.call(pres, function (pre) {
      if (pre.getAttribute('data-enhanced') === '1') return;
      var code = pre.querySelector('code');
      if (!code) return;
      pre.setAttribute('data-enhanced', '1');

      // 读取 language-xxx / lang-xxx 类名作为语言标识
      var lang = '';
      var cls = code.className || '';
      var matched = cls.match(/language-([\w+#.-]+)/i) || cls.match(/lang-([\w+#.-]+)/i);
      if (matched && matched[1]) lang = matched[1];

      // 语法高亮（失败不影响内容展示）
      if (typeof window.hljs !== 'undefined' && window.hljs.highlightElement) {
        try {
          hljs.highlightElement(code);
        } catch (hlErr) {
          console.warn('代码高亮失败：', hlErr);
        }
      }

      var bar = document.createElement('div');
      bar.className = 'code-toolbar';

      var label = document.createElement('span');
      label.className = 'code-lang';
      label.textContent = lang || '代码';

      var lineCount = (code.textContent || '').replace(/\n$/, '').split('\n').length;
      var meta = document.createElement('span');
      meta.className = 'code-toolbar-meta';
      meta.textContent = lineCount + ' 行';

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-copy-code';
      copyBtn.textContent = '复制';

      copyBtn.addEventListener('click', function () {
        copyText(code.textContent || '', function (ok) {
          copyBtn.textContent = ok ? '✓ 已复制' : '复制失败';
          if (copyBtn._copyTimer) clearTimeout(copyBtn._copyTimer);
          copyBtn._copyTimer = setTimeout(function () {
            copyBtn.textContent = '复制';
          }, 1500);
        });
      });

      bar.appendChild(label);
      bar.appendChild(meta);

      // 右侧按钮组：折叠、预览（仅 HTML）+ 复制
      var actions = document.createElement('div');
      actions.className = 'code-toolbar-actions';

      var collapseBtn = document.createElement('button');
      collapseBtn.type = 'button';
      collapseBtn.className = 'btn-collapse-code';
      collapseBtn.setAttribute('aria-expanded', 'true');
      collapseBtn.title = '折叠代码';
      collapseBtn.setAttribute('aria-label', '折叠代码');
      collapseBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

      var collapsedHint = document.createElement('button');
      collapsedHint.type = 'button';
      collapsedHint.className = 'code-collapsed-hint';
      collapsedHint.title = '展开代码';
      collapsedHint.innerHTML = '<span>代码已折叠</span><span class="code-collapsed-hint-action">点击展开</span>';

      function setCollapsed(collapsed) {
        var chatBox = document.getElementById('chat-area') || document.getElementById('chat-box');
        var beforeRect = collapsed && chatBox ? wrapper.getBoundingClientRect() : null;
        var chatBoxRect = collapsed && chatBox ? chatBox.getBoundingClientRect() : null;
        wrapper.dataset.userCollapsed = collapsed ? 'true' : 'false';
        wrapper.classList.toggle('is-collapsed', collapsed);
        collapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        collapseBtn.title = collapsed ? '展开代码' : '折叠代码';
        collapseBtn.setAttribute('aria-label', collapseBtn.title);
        collapseBtn.innerHTML = collapsed
          ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>'
          : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
        if (collapsed && chatBox && beforeRect && chatBoxRect) {
          var afterRect = wrapper.getBoundingClientRect();
          if (beforeRect.top < chatBoxRect.top || afterRect.bottom < chatBoxRect.top) {
            chatBox.scrollTop += (afterRect.top - chatBoxRect.top) - 16;
          }
        }
      }
      collapseBtn.addEventListener('click', function () { setCollapsed(wrapper.dataset.userCollapsed !== 'true'); });
      collapsedHint.addEventListener('click', function () { setCollapsed(false); });
      actions.appendChild(collapseBtn);

      // HTML 代码块：在复制按钮左侧追加「预览」按钮（沙盒渲染，避免破坏聊天布局）
      var rawCodeText = code.textContent || '';
      var isHtmlLike =
        /^(html|htm|xml|xhtml)$/i.test(lang) ||
        /<html[\s>]|<div[\s>]|<style[\s>]/i.test(rawCodeText);

      if (isHtmlLike) {
        var previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'btn-preview-code';
        previewBtn.textContent = '预览';

        previewBtn.addEventListener('click', function () {
          var host = previewBtn._previewHost;
          if (!host) {
            host = window.MyChatHtmlSandbox.buildPreviewSandbox(rawCodeText);
            host.classList.add('code-preview-host');
            host.style.display = 'none';
            previewBtn._previewHost = host;
            if (pre.parentNode) pre.parentNode.appendChild(host);
          }
          var showing = host.style.display !== 'none';
          var block = host.closest('.code-block');
          if (block) block.classList.toggle('is-previewing', !showing);
          var bubble = host.closest('.bubble, .msg-bubble');
          if (bubble) {
            bubble.classList.add('has-sandbox');
            var textBody = host.closest('.msg-text-body');
            if (textBody) {
              var remainder = textBody.cloneNode(true);
              Array.prototype.forEach.call(remainder.querySelectorAll('.code-block, .tavern-sandbox-wrap'), function (el) { el.remove(); });
              textBody.classList.toggle('sandbox-preview-only', !showing && !remainder.textContent.trim());
            }
          }
          if (showing) {
            host.style.display = 'none';
            pre.style.display = '';
            previewBtn.textContent = '预览';
            previewBtn.classList.remove('is-active');
          } else {
            host.style.display = '';
            pre.style.display = 'none';
            previewBtn.textContent = '源码';
            previewBtn.classList.add('is-active');
          }
        });

        actions.appendChild(previewBtn);
      }

      actions.appendChild(copyBtn);
      bar.appendChild(actions);

      // 用外层容器包住工具条与代码块，保证顶部圆角与滚动一致
      var wrapper = document.createElement('div');
      wrapper.className = 'code-block';
      wrapper.dataset.userCollapsed = 'false';
      if (pre.parentNode) {
        pre.parentNode.insertBefore(wrapper, pre);
        wrapper.appendChild(bar);
        wrapper.appendChild(pre);
        wrapper.appendChild(collapsedHint);
      }
    });
  }

  /**
   * 生成会话唯一标识：毫秒时间戳 + 随机串
   */
  function genId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /**
   * 把用户填写的 Base URL 拼接为完整的 /chat/completions 端点
   * 兼容三种写法：
   *   1. https://api.openai.com/v1            -> 补 /chat/completions
   *   2. https://api.openai.com/v1/           -> 去掉多余斜杠后补
   *   3. https://api.openai.com/v1/chat/completions -> 原样使用
   */
  function buildChatUrl(baseUrl) {
    var url = (baseUrl || '').trim().replace(/\s+/g, '');
    if (!url) url = DEFAULTS.baseUrl;
    url = url.replace(/\/+$/, ''); // 去掉结尾所有多余的斜杠
    if (/\/chat\/completions$/i.test(url)) return url;
    return url + '/chat/completions';
  }

  /**
   * 把 Base URL 拼接为 /models 端点（自动拉取模型与连通性检测共用）
   */
  function buildModelsUrl(baseUrl) {
    var url = (baseUrl || '').trim().replace(/\s+/g, '');
    if (!url) url = DEFAULTS.baseUrl;
    url = url.replace(/\/+$/, '');
    if (/\/models$/i.test(url)) return url;
    if (/\/chat\/completions$/i.test(url)) {
      url = url.replace(/\/chat\/completions$/i, '');
    }
    return url + '/models';
  }

  // 缩放阅读锚点仅存内存；尺寸变化前的快照不能被重排产生的滚动覆盖。
  var resizeAnchor = { el: null, offsetTopFromViewport: 0, atBottom: true };
  var resizeAnchorTimer = null;
  var resizeUnlockTimer = null;
  var resizeChatWidth = 0, resizeChatHeight = 0, resizeAnchorRaf = 0, messageResizeRaf = 0;
  window.isResizingWindow = false;

  function captureResizeAnchor() {
    var chatBox = els.chatArea;
    if (!chatBox || window.isResizingWindow) return;
    resizeAnchor.el = null;
    resizeAnchor.atBottom = chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight <= 24;
    if (resizeAnchor.atBottom) return;
    var viewport = chatBox.getBoundingClientRect();
    var baseline = viewport.top + 20;
    var rows = chatBox.querySelectorAll('.msg[data-index], .message-row');
    for (var i = 0; i < rows.length; i++) {
      var rect = rows[i].getBoundingClientRect();
      if (rect.bottom > baseline && rect.top < viewport.bottom) {
        resizeAnchor.el = rows[i];
        resizeAnchor.offsetTopFromViewport = rect.top - viewport.top;
        break;
      }
    }
  }

  function restoreResizeAnchor() {
    var chatBox = els.chatArea;
    if (!chatBox) return;
    // 补偿必须立即生效，不沿用界面可能设置的平滑滚动。
    var behavior = chatBox.style.scrollBehavior;
    chatBox.style.scrollBehavior = 'auto';
    if (resizeAnchor.atBottom) chatBox.scrollTop = chatBox.scrollHeight;
    else if (resizeAnchor.el && chatBox.contains(resizeAnchor.el)) {
      var currentOffset = resizeAnchor.el.getBoundingClientRect().top - chatBox.getBoundingClientRect().top;
      chatBox.scrollTop += currentOffset - resizeAnchor.offsetTopFromViewport;
    }
    chatBox._lastScrollTop = chatBox.scrollTop;
    chatBox.style.scrollBehavior = behavior;
  }

  function handleChatResize() {
    var chatBox = els.chatArea;
    if (!chatBox) return;
    var widthChanged = Math.abs(chatBox.clientWidth - resizeChatWidth) > 2;
    var heightChanged = Math.abs(chatBox.clientHeight - resizeChatHeight) > 2;
    if (!widthChanged && !heightChanged) return;
    window.isResizingWindow = true;
    clearTimeout(resizeAnchorTimer);
    clearTimeout(resizeUnlockTimer);
    if (resizeAnchorRaf) cancelAnimationFrame(resizeAnchorRaf);
    resizeAnchorRaf = requestAnimationFrame(function () {
      resizeAnchorRaf = 0;
      resizeChatWidth = chatBox.clientWidth;
      resizeChatHeight = chatBox.clientHeight;
      restoreResizeAnchor();
      resizeUnlockTimer = setTimeout(function () {
        window.isResizingWindow = false;
        captureResizeAnchor();
      }, 150);
    });
  }

  function initResizeScrollAnchor() {
    var chatBox = els.chatArea;
    if (!chatBox) return;
    resizeChatWidth = chatBox.clientWidth;
    resizeChatHeight = chatBox.clientHeight;
    captureResizeAnchor();
    window.addEventListener('resize', handleChatResize);
    if (window.ResizeObserver) {
      chatBox._viewportResizeObserver = new ResizeObserver(function () {
        if (chatBox.clientWidth !== resizeChatWidth || chatBox.clientHeight !== resizeChatHeight) handleChatResize();
      });
      chatBox._viewportResizeObserver.observe(chatBox);
    }
  }

  /**
   * 强制滚动到底部（发送 / 重新回复时调用，同时恢复自动跟随）
   */
  function forceScrollToBottom() {
    if (!els.chatArea) return;
    els.chatArea._holdScroll = false;
    userScrolledUp = false;
    els.chatArea.scrollTop = els.chatArea.scrollHeight;
    resizeAnchor = { el: null, offsetTopFromViewport: 0, atBottom: true };
    var key = els.chatArea._renderChannel;
    requestAnimationFrame(function () {
      if (key === els.chatArea._renderChannel && !userScrolledUp) els.chatArea.scrollTop = els.chatArea.scrollHeight;
    });
  }

  /**
   * 智能跟随滚动：只有用户没有主动上滑时才自动拉到底部
   * 流式正文更新后按渲染帧调用，用户上滑阅读时保持视口不动
   */
  function scrollToBottom() {
    if (!els.chatArea) return;
    if (window.isResizingWindow || userScrolledUp || els.chatArea._holdScroll) return;
    els.chatArea.scrollTop = els.chatArea.scrollHeight;
  }

  /**
   * 监听消息区滚动，判断用户是否主动离开底部：
   * - 距底 > 60px：视为主动上滑，暂停自动跟随
   * - 滑回距底 <= 50px：恢复自动跟随
   */
  function handleChatScroll() {
    if (!els.chatArea) return;
    var container = els.chatArea;
    if (container.clientWidth !== resizeChatWidth || container.clientHeight !== resizeChatHeight) handleChatResize();
    if (window.isResizingWindow) return;
    var distanceToBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;

    var previousTop = container._lastScrollTop;
    if (distanceToBottom > 60) {
      userScrolledUp = true;
    } else if (distanceToBottom <= 50 && (!userScrolledUp || container.scrollTop > previousTop)) {
      userScrolledUp = false;
      container._holdScroll = false;
    }
    if (container.scrollTop <= 180 && renderedStartIndex > 0 &&
        typeof previousTop === 'number' && container.scrollTop < previousTop) {
      prependMessageRows(Math.max(0, renderedStartIndex - 15));
    }
    container._lastScrollTop = container.scrollTop;
    clearTimeout(resizeAnchorTimer);
    resizeAnchorTimer = setTimeout(captureResizeAnchor, 150);
  }

  /**
   * 移除空会话提示
   */
  function hideEmptyTip() {
    var tip = els.chatArea.querySelector('#empty-tip');
    if (tip && tip.parentNode) tip.parentNode.removeChild(tip);
  }

  /**
   * 由用户的第一条消息生成会话标题（最多 12 个字符）
   * 使用 Array.from 按真实字符切分，避免把 emoji 等截成半个
   */
  function makeTitle(text) {
    var t = String(text || '').replace(/\s+/g, ' ').trim();
    var chars = Array.from(t).slice(0, 12).join('');
    return chars || DEFAULT_TITLE;
  }

  /* ================= 全局时间戳与日期工具 ================= */

  /**
   * 读取本地全局最后修改时间戳（不存在时返回 0）
   */
  function getLocalLastModified() {
    try {
      var raw = localStorage.getItem(LAST_MODIFIED_KEY);
      var num = parseInt(raw, 10);
      return isFinite(num) && num > 0 ? num : 0;
    } catch (err) {
      return 0;
    }
  }

  /**
   * 刷新全局最后修改时间戳：
   * 新建会话 / 删除会话 / 发送消息 / AI 回复完成时都必须调用
   */
  function touchLastModified() {
    if (isBooting || applyingCloudData || !isStartupSyncSettled) return getLocalLastModified();
    var now = Date.now();
    try {
      localStorage.setItem(LAST_MODIFIED_KEY, String(now));
    } catch (err) {
      console.warn('全局时间戳写入失败：', err);
    }
    return now;
  }

  /**
   * 兜底：旧版本升级上来的数据可能没有 mychat_last_modified，
   * 此时用历史会话中最大的 updatedAt 作为初始时间戳，
   * 避免本地已有聊天记录却被云端数据直接覆盖。
   */
  function ensureLocalLastModified() {
    if (isBooting || applyingCloudData || !isStartupSyncSettled || getLocalLastModified() > 0) return;

    var maxStamp = 0;
    var hasMessage = false;
    sessions.forEach(function (s) {
      if (!s) return;
      if (s.messages && s.messages.length > 0) hasMessage = true;
      if (typeof s.updatedAt === 'number' && s.updatedAt > maxStamp) {
        maxStamp = s.updatedAt;
      }
    });

    // 本机没有任何聊天内容时不写入时间戳（保持 0）：
    // 这样首次打开时云端时间戳必然更大，会优先采用云端数据
    if (!hasMessage) return;

    try {
      localStorage.setItem(LAST_MODIFIED_KEY, String(maxStamp));
    } catch (err) {
      console.warn('全局时间戳写入失败：', err);
    }
  }

  /**
   * 把时间戳格式化为本地日期 YYYY-MM-DD（用于生成每日备份文件名）
   */
  function formatDateKey(timestamp) {
    var d = new Date(timestamp);
    var month = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + month + '-' + day;
  }

  /* ================= 会话数据层（本地持久化） ================= */

  /**
   * 规范化消息数组，丢弃结构异常的数据与流式残留占位，避免渲染报错
   * 会话主消息与各内部对话（subChats）的消息共用同一套清洗规则
   */
  function normalizeMessageArray(rawMessages) {
    var messages = [];
    if (!Array.isArray(rawMessages)) return messages;

    rawMessages.forEach(function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.content !== 'string') return;
      if (msg.role !== 'user' && msg.role !== 'assistant') return;

      // 保留并迁移独立思考字段，同时兼容旧 reasoning 数据。
      var item = Object.assign({}, msg, { role: msg.role, content: msg.content });
      normalizeAssistantReasoning(item);
      normalizeMessageToolCalls(item);
      var reasoning = typeof item.reasoning === 'string' ? item.reasoning : '';

      // 丢弃刷新页面时可能残留的空 AI 占位，避免污染下一轮上下文
      if (msg.role === 'assistant' && !item.content && !item.nativeReasoning && !item.tagReasoning && !item.toolCalls && !(Array.isArray(msg.swipes) && msg.swipes.some(function (branch) { return branch && (branch.content || branch.reasoning || branch.nativeReasoning || branch.tagReasoning || branch.toolCalls || branch.tool_calls); }))) return;

      if (msg.role === 'assistant' && reasoning) item.reasoning = reasoning;

      // 统计信息（时间 / Token / 缓存 / 耗时）随会话一起持久化与云同步
      var meta = normalizeMessageMeta(msg.meta);
      if (meta) item.meta = meta;

      // ---- 多分支（swipes）持久化：刷新 / 云同步后绝不能丢失旧回复 ----
      // 结构：[{ content, reasoning?, nativeReasoning?, tagReasoning?, timestamp? }]，顶层思考字段恒等于当前分支
      if (msg.role === 'assistant' && Array.isArray(msg.swipes) && msg.swipes.length) {
        var swipes = [];
        msg.swipes.forEach(function (branch) {
          if (!branch || typeof branch !== 'object') return;
          if (typeof branch.content !== 'string') return;
          var branchItem = Object.assign({}, branch, { content: branch.content });
          normalizeAssistantReasoning(Object.assign(branchItem, { role: 'assistant' }));
          delete branchItem.role;
          normalizeMessageToolCalls(branchItem);
          if (typeof branch.timestamp === 'number' && isFinite(branch.timestamp)) {
            branchItem.timestamp = branch.timestamp;
          }
          swipes.push(branchItem);
        });
        if (swipes.length) {
          item.swipes = swipes;
          var swipeIdx =
            typeof msg.swipeIndex === 'number' && isFinite(msg.swipeIndex)
              ? Math.round(msg.swipeIndex)
              : swipes.length - 1;
          if (swipeIdx < 0) swipeIdx = 0;
          if (swipeIdx > swipes.length - 1) swipeIdx = swipes.length - 1;
          item.swipeIndex = swipeIdx;
          // 顶层正文与思考字段强制对齐当前分支。
          item.content = swipes[swipeIdx].content;
          ['reasoning', 'nativeReasoning', 'tagReasoning'].forEach(function (key) {
            if (swipes[swipeIdx][key]) item[key] = swipes[swipeIdx][key];
            else delete item[key];
          });
          if (swipes[swipeIdx].toolCalls) item.toolCalls = swipes[swipeIdx].toolCalls;
          else delete item.toolCalls;
        }
      }

      messages.push(item);
    });

    return messages;
  }

  /**
   * 规范化单个会话对象，丢弃结构异常的数据，避免渲染报错
   */
  function normalizeSession(raw) {
    if (!raw || typeof raw !== 'object') return null;

    var messages = normalizeMessageArray(raw.messages);

    var session = Object.assign({}, raw, {
      id: typeof raw.id === 'string' && raw.id ? raw.id : genId(),
      title:
        typeof raw.title === 'string' && raw.title.trim()
          ? raw.title.trim()
          : DEFAULT_TITLE,
      updatedAt:
        typeof raw.updatedAt === 'number' && isFinite(raw.updatedAt)
          ? raw.updatedAt
          : Date.now(),
      inputDraft: typeof raw.inputDraft === 'string' ? raw.inputDraft : '',
      messages: messages
    });

    // 单条会话的独立对话参数：历史旧数据没有该字段时保持缺失，
    // 读取有效参数时会自动以全局默认补齐（绝不污染全局默认参数）
    if (raw.params && typeof raw.params === 'object') {
      session.params = Object.assign({}, raw.params, cloneChatParams(raw.params));
    } else if (raw.chatParams && typeof raw.chatParams === 'object') {
      session.params = cloneChatParams(raw.chatParams);
    }
    // 兼容携带别名字段的备份，不能在规范化时静默丢弃
    if (raw.chatParams && typeof raw.chatParams === 'object') session.chatParams = safeClone(raw.chatParams);
    if (Array.isArray(raw.regexRuleIds)) session.regexRuleIds = raw.regexRuleIds.filter(function (id) { return typeof id === 'string'; });

    // 单条会话绑定的大预设：默认一律为 null（历史数据未设置同样保持 null）
    session.presetId = typeof raw.presetId === 'string' && raw.presetId ? raw.presetId : null;

    // 当前会话窗口启用的世界书 ID 列表（本窗口全部子对话共享）；历史数据默认空数组
    session.worldbookIds = Array.isArray(raw.worldbookIds)
      ? raw.worldbookIds.filter(function (wid) {
          return typeof wid === 'string' && wid;
        })
      : [];

    // 记忆总结元数据（由 modules/memory-summary.js 维护）：绑定世界书 / 总结游标 / 开关
    session.memoryMeta =
      raw.memoryMeta && typeof raw.memoryMeta === 'object' ? raw.memoryMeta : {};

    // ---- 角色卡底座字段（历史数据全部走幂等兜底，随 sessions 一起云同步） ----
    // 收藏夹标记：true 时置顶到「收藏夹」分组
    session.pinned = raw.pinned === true;
    // AI 角色头像 / 用户头像（图片直链或 Base64，空字符串表示使用首字徽章）
    session.avatar = typeof raw.avatar === 'string' ? raw.avatar : '';
    session.userAvatar = typeof raw.userAvatar === 'string' ? raw.userAvatar : '';
    session.backgroundImage = normalizeChatBackground(raw.backgroundImage);
    // AI 角色名称 / 用户名称（消息气泡旁显示）
    session.charName = typeof raw.charName === 'string' ? raw.charName : '';
    session.userName = typeof raw.userName === 'string' ? raw.userName : '';
    // 角色开场白（新建空对话时自动写入 #1 楼）
    session.firstMessage = typeof raw.firstMessage === 'string' ? raw.firstMessage : '';
    // 角色卡正则规则（三层正则之「会话层」，供 modules/regex-engine.js 使用）
    session.regexRules = Array.isArray(raw.regexRules)
      ? normalizeRegexRules(raw.regexRules)
      : [];

    // ---- 角色卡基础设定（酒馆角色卡导入后的原始设定字段，历史数据一律幂等兜底） ----
    // 这些字段会在发送请求时按需合并进系统提示词 / 后置强指令，也支持 {{char}} / {{user}} 宏替换
    session.charDescription = typeof raw.charDescription === 'string' ? raw.charDescription : '';
    session.charPersonality = typeof raw.charPersonality === 'string' ? raw.charPersonality : '';
    session.charScenario = typeof raw.charScenario === 'string' ? raw.charScenario : '';
    session.charMesExample = typeof raw.charMesExample === 'string' ? raw.charMesExample : '';
    session.charSystemPrompt =
      typeof raw.charSystemPrompt === 'string' ? raw.charSystemPrompt : '';
    session.charPostHistory =
      typeof raw.charPostHistory === 'string' ? raw.charPostHistory : '';
    // 备选开场白：酒馆 alternate_greetings，可在「角色与对话设置」中切换 #1 楼
    session.alternateGreetings = Array.isArray(raw.alternateGreetings)
      ? raw.alternateGreetings.filter(function (g) {
          return typeof g === 'string' && g.trim();
        })
      : [];
    // 当前采用的备选开场白索引：-1 表示使用 first_mes
    session.greetingIndex =
      typeof raw.greetingIndex === 'number' && isFinite(raw.greetingIndex)
        ? Math.round(raw.greetingIndex)
        : -1;

    // 内部对话（子对话 / 分支）：必须完整还原，否则刷新 / 云同步后分支会全部丢失
    if (Array.isArray(raw.subChats) && raw.subChats.length > 0) {
      session.subChats = raw.subChats
        .map(function (sub) {
          if (!sub || typeof sub !== 'object') return null;
          var item = Object.assign({}, sub, {
            id:
              typeof sub.id === 'string' && sub.id
                ? sub.id
                : 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            title:
              typeof sub.title === 'string' && sub.title.trim() ? sub.title.trim() : '未命名对话',
            updatedAt:
              typeof sub.updatedAt === 'number' && isFinite(sub.updatedAt)
                ? sub.updatedAt
                : Date.now(),
            messages: normalizeMessageArray(sub.messages)
          });
          // 仅「建立分支」产生的子对话才带分支起点楼层
          if (typeof sub.branchFloor === 'number' && isFinite(sub.branchFloor)) {
            item.branchFloor = sub.branchFloor;
          }
          return item;
        })
        .filter(function (sub) {
          return !!sub;
        });

      if (session.subChats.length > 0 && typeof raw.activeSubChatId === 'string') {
        session.activeSubChatId = raw.activeSubChatId;
      }
    }

    // 内部对话（子对话 / 分支）结构：历史数据自动补建「主对话」，向下兼容
    ensureSessionSubChats(session);

    return session;
  }

  /**
   * 生成内部对话唯一 ID：毫秒时间戳 + 随机后缀
   * 纯 Date.now() 在同一毫秒内连续新建 / 建立分支时会撞 ID，
   * 导致「当前」标记与真实数据错位，因此必须补随机后缀
   */
  function genSubChatId() {
    return 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  /**
   * 内部对话（子对话 / 分支）结构兜底与同步（幂等）
   * - 会话缺少 subChats 时自动补建一个「主对话」，并把原 messages 收进去
   * - 始终把当前激活子对话的 messages 暴露为 session.messages（渲染 / 发送逻辑无需改动）
   * 注意：params 按子对话独立保存；普通子对话共享会话预设，Agent 子任务存档固定为空。
   * @param {object} session 会话对象
   * @returns {array} 该会话的 subChats 列表
   */
  function createEmptyMemoryData() {
    return { enabled: false, overviewEnabled: false, summarizedFloorCursor: 0, lastSummaryAt: null,
      overviewEntry: { id: 'overview', name: '【00_全局最新状态与事件总目录】', content: '',
        enabled: false, constant: true, keys: [], position: 'after_system', depth: 1 },
      eventEntries: [], snapshots: [] };
  }

  function refreshMemoryContext() {
    window.dispatchEvent(new Event('mychat-context-changed'));
    if (window.MemorySummaryModule && typeof window.MemorySummaryModule.onContextChanged === 'function') {
      window.MemorySummaryModule.onContextChanged();
    }
  }

  function ensureSessionSubChats(session) {
    if (!session || typeof session !== 'object') return [];

    if (!Array.isArray(session.subChats) || session.subChats.length === 0) {
      session.subChats = [
        {
          id: genSubChatId(),
          title: '主对话',
          updatedAt:
            typeof session.updatedAt === 'number' && isFinite(session.updatedAt)
              ? session.updatedAt
              : Date.now(),
          memoryData: session.memoryData || createEmptyMemoryData(),
          messages: Array.isArray(session.messages) ? session.messages : []
        }
      ];
      session.activeSubChatId = session.subChats[0].id;
      return session.subChats;
    }

    // 清理结构异常的子对话条目（保持顺序，绝不丢消息）
    // 铁律：严禁用 filter 替换 session.subChats 的数组引用！
    // 外部若提前缓存了该数组（例如 createSubChatFlow 中的 list），
    // 一旦引用被替换，后续 push 就写到废弃数组里，导致新建子对话「凭空消失」。
    // 这里改为原地逆序遍历 + splice，数组引用绝对稳定。
    for (var ci = session.subChats.length - 1; ci >= 0; ci--) {
      var cur = session.subChats[ci];
      if (!cur || typeof cur !== 'object') session.subChats.splice(ci, 1);
    }

    if (session.subChats.length === 0) {
      // 同样保持引用稳定：清空后原地 push，绝不新建数组
      session.subChats.push({
        id: genSubChatId(),
        title: '主对话',
        updatedAt: Date.now(),
        memoryData: session.memoryData || createEmptyMemoryData(),
        messages: Array.isArray(session.messages) ? session.messages : []
      });
      session.activeSubChatId = session.subChats[0].id;
      return session.subChats;
    }

    session.subChats.forEach(function (sub, idx) {
      if (typeof sub.id !== 'string' || !sub.id) sub.id = genSubChatId();
      if (typeof sub.title !== 'string' || !sub.title.trim()) sub.title = '对话 ' + (idx + 1);
      if (!Array.isArray(sub.messages)) sub.messages = [];
      if (!sub.memoryData || typeof sub.memoryData !== 'object') sub.memoryData = createEmptyMemoryData();
      if (typeof sub.updatedAt !== 'number' || !isFinite(sub.updatedAt)) sub.updatedAt = Date.now();
    });

    // 激活子对话兜底：ID 失效时回退到第一个
    var activeSub = null;
    for (var i = 0; i < session.subChats.length; i++) {
      if (session.subChats[i].id === session.activeSubChatId) {
        activeSub = session.subChats[i];
        break;
      }
    }
    if (!activeSub) activeSub = session.subChats[0];
    session.activeSubChatId = activeSub.id;

    // 关键：始终让 session.messages 指向激活子对话的消息数组（保持引用一致）
    session.messages = activeSub.messages;

    return session.subChats;
  }

  /**
   * 取当前激活的内部对话
   */
  function getActiveSubChat(session) {
    if (!session) return null;
    var list = ensureSessionSubChats(session);
    if (!list.length) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === session.activeSubChatId) return list[i];
    }
    return list[0];
  }

  /**
   * 把 session.messages 的最新内容同步回激活子对话
   * 任何消息增删改（发送 / 编辑 / 重答 / 删除 / 分支）后调用
   *
   * @param {object} session 会话对象
   * @param {boolean} [touchTime] 是否同时刷新该子对话的 updatedAt
   *        只有在「当前会话真正发生消息变更」时才传 true；
   *        persistSessions() 每次落盘都会遍历全部会话调用本函数，
   *        若此处无条件刷新时间戳，会把所有历史子对话的「最后修改时间」
   *        篡改成「此刻」，导致列表时间语义彻底失真。
   */
  function syncActiveSubMessages(session, touchTime) {
    if (!session) return;
    var activeSub = getActiveSubChat(session);
    if (!activeSub) return;
    activeSub.messages = Array.isArray(session.messages) ? session.messages : [];
    if (touchTime === true) activeSub.updatedAt = Date.now();
  }

  /**
   * 按 id 查找会话
   */
  function getSession(id) {
    for (var i = 0; i < sessions.length; i++) {
      if (sessions[i].id === id) return sessions[i];
    }
    return null;
  }

  /**
   * 取当前选中的会话对象
   */
  function getCurrentSession() {
    return currentId ? getSession(currentId) : null;
  }

  /**
   * 当前视图是否仍停留在指定会话（流式输出期间用户可能切换会话）
   */
  function getActiveSubChatId(session) {
    var sub = getActiveSubChat(session);
    return sub ? sub.id : '';
  }

  function getSubChatMessages(session, subChatId) {
    var sub = session && Array.isArray(session.subChats) && session.subChats.find(function (item) {
      return item.id === subChatId;
    });
    return sub && Array.isArray(sub.messages) ? sub.messages : null;
  }

  function generationKey(sessionId, subChatId) {
    return sessionId + '::' + subChatId;
  }

  function isChannelGenerating(sessionId, subChatId) {
    return activeGenerationMap.has(generationKey(sessionId, subChatId));
  }

  function isCurrentActiveChannelGenerating() {
    var session = getCurrentSession();
    return !!session && (isChannelGenerating(session.id, getActiveSubChatId(session)) ||
      pendingWorkflows.has(generationKey(session.id, getActiveSubChatId(session))) ||
      (pendingReplyPolicies && pendingReplyPolicies.has(generationKey(session.id, getActiveSubChatId(session)))));
  }

  function isCurrentSession(session, subChatId) {
    var activeSession = getCurrentSession();
    return !!session && !!activeSession && session.id === activeSession.id &&
      subChatId === getActiveSubChatId(activeSession);
  }

  // 会话级草稿由全部子对话共享；保留原始空白，不进入消息管道。
  function captureInputDraft() {
    var session = getCurrentSession();
    if (!session || !els.input) return;
    var text = String(els.input.value || '');
    if (session.inputDraft === text) return;
    session.inputDraft = text;
    inputDraftDirty = true;
  }

  function saveInputDraft() {
    captureInputDraft();
    if (!inputDraftDirty) return;
    if (inputDraftTimer) clearTimeout(inputDraftTimer);
    inputDraftTimer = setTimeout(function () {
      inputDraftTimer = null;
      flushSave();
    }, SAVE_THROTTLE_MS);
  }

  function restoreInputDraft() {
    if (!els.input) return;
    var session = getCurrentSession();
    els.input.value = session && typeof session.inputDraft === 'string' ? session.inputDraft : '';
    autoGrowInput();
  }

  /**
   * 把所有会话与当前选中 ID 写入 localStorage
   */
  function serializeSessions(skipMemoryCompaction) {
    return sessions.map(function (session) {
      if (session.subChats && session.subChats.length) syncActiveSubMessages(session, false);
      if (skipMemoryCompaction !== true) (session.subChats && session.subChats.length ? session.subChats : [session]).forEach(function (owner) {
        if (owner.memoryData && window.MemorySummaryModule && typeof window.MemorySummaryModule.compactMemorySnapshots === 'function') window.MemorySummaryModule.compactMemorySnapshots(owner.memoryData);
      });
      var hasSubChats = Array.isArray(session.subChats) && session.subChats.length > 0;
      // 只复制顶层；消息与子对话只读复用，交由最终打包统一序列化。
      return { ...session, messages: (!hasSubChats && Array.isArray(session.messages)) ? session.messages : [],
        subChats: hasSubChats ? session.subChats : [], memoryData: hasSubChats ? undefined : session.memoryData };
    });
  }

  function persistSessions(options = {}) {
    try {
      // 落盘前先把激活子对话的消息同步回去，保证 subChats 与 messages 永远一致
      // 第二个参数传 false：这里只同步数组引用，绝不篡改各历史子对话的 updatedAt
      sessions.forEach(function (s) {
        if (s && Array.isArray(s.subChats) && s.subChats.length) {
          syncActiveSubMessages(s, false);
        }
      });
      if (!writeStorageValue(SESSIONS_KEY, serializeSessions())) return false;
      if (!writeStorageValue(CURRENT_ID_KEY, currentId || '')) return false;
      // 所有删楼入口统一在成功落盘后巡检；模块后台保存会再次落盘，用守卫防递归。
      if (!options.skipMemoryReconcile && !applyingCloudData && !persistSessions.reconciling && window.MemorySummaryModule) {
        persistSessions.reconciling = true;
        try {
          sessions.forEach(function (s) {
            (s.subChats && s.subChats.length ? s.subChats : [s]).forEach(function (sub) {
              window.MemorySummaryModule.reconcileMemoryAfterFloorChange(s, sub.id);
            });
          });
        } finally { persistSessions.reconciling = false; }
      }
      return true;
    } catch (err) {
      // 存储不可用（隐私模式 / 配额已满）时静默降级，避免打断输入
      console.warn('会话保存失败，可能是浏览器存储不可用或空间不足：', err);
      return false;
    }
  }

  /**
   * 延迟保存（流式逐字输出时合并写入，保证内容不丢且不卡顿）
   */
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      persistSessions();
    }, SAVE_THROTTLE_MS);
  }

  /**
   * 立即保存并清理待执行的延迟保存
   */
  function flushSave() {
    if (inputDraftTimer) {
      clearTimeout(inputDraftTimer);
      inputDraftTimer = null;
    }
    if (inputDraftDirty) {
      inputDraftDirty = false;
      touchLastModified();
    }
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    return persistSessions();
  }

  /**
    * 页面加载时恢复全部历史会话，并选中上一次打开的会话
   * 若不存在任何会话，则自动创建一个默认的「新对话」
   */
  function loadSessions() {
    var raw = null;
    try {
      raw = readStorageRaw(SESSIONS_KEY);
    } catch (err) {
      console.warn('浏览器存储不可用，历史会话将无法读取：', err);
    }

    var list = safeJsonParse(raw);
    sessions = [];

    if (Array.isArray(list)) {
      list.forEach(function (item) {
        var normalized = normalizeSession(item);
        if (normalized) sessions.push(normalized);
      });
    }

    // 固化历史会话的独立参数：缺少 params 的会话当场继承当前全局默认并写回
    freezeMissingSessionParams(sessions);

    if (sessions.length === 0) {
      // 自动创建默认会话：不算用户操作，不刷新全局时间戳
      createSession(false, true);
      return;
    }

    var savedId = null;
    try {
      savedId = readStorageRaw(CURRENT_ID_KEY);
    } catch (err) {
      savedId = null;
    }

    currentId = savedId && getSession(savedId) ? savedId : sessions[0].id;

    // 规范化后的数据回写一次，同时记录当前选中 ID
    persistSessions();
  }

  /**
   * 新建会话。switchView 为 true 时立即切换视图
   * @param {boolean} switchView 是否立即切换视图
   * @param {boolean} skipTouch 是否跳过全局时间戳刷新（启动时自动补建会话用，
   *                            避免本地时间戳被刷新后无限覆盖云端数据）
   */
  function createSession(switchView, skipTouch) {
    captureInputDraft();
    flushSave();
    var session = {
      id: genId(),
      title: DEFAULT_TITLE,
      updatedAt: Date.now(),
      messages: [],
      inputDraft: '',
      // 新建会话时深拷贝当前全局默认参数（此后互不影响）
      params: getGlobalChatParams(),
      // 新建会话默认不绑定任何系统提示词预设，由用户自行选择
      presetId: null,
      // 新建会话默认不启用任何世界书（会话窗口级设置，全部子对话共享）
      worldbookIds: [],
      // 记忆总结元数据：由 modules/memory-summary.js 按需填充
      memoryMeta: {},
      // 角色卡底座字段（收藏 / 头像 / 角色名 / 开场白 / 预埋正则）
      pinned: false,
      avatar: '',
      userAvatar: '',
      charName: '',
      userName: '',
      firstMessage: '',
      regexRules: [],
      // 内部对话（子对话 / 分支）：新建会话默认只含一个空「主对话」
      subChats: [],
      activeSubChatId: null
    };

    // 补建默认「主对话」，并把 messages 指向它的消息数组
    ensureSessionSubChats(session);

    // 最新的会话排在最前面
    sessions.unshift(session);
    currentId = session.id;
    restoreInputDraft();
    persistSessions();
    // 用户主动新建会话才刷新全局时间戳；启动时自动补建不算用户操作
    if (skipTouch !== true) touchLastModified();

    if (switchView !== false) {
      renderSessionList();
      renderMessages();
      refreshQuickParamsPanel(); // 新会话继承了全局默认参数，同步底部按钮状态
      refreshPresetButtonState(); // 新会话默认无预设，同步顶部入口高亮状态
    }
    refreshMemoryContext();
    return session;
  }

  /**
   * 删除会话：弹窗确认，删空后自动补一个空会话
   */
  async function deleteSession(id) {
    var target = getSession(id);
    if (!target) return;

    var ok = await window.showAppConfirm('删除对话「' + (target.title || DEFAULT_TITLE) + '」？');
    if (!ok || getSession(id) !== target || activeGenerationMap.size > 0) return;

    // 记录删除前是否为当前会话，决定是否需要重绘聊天区
    var deletingCurrent = currentId === id;

    sessions = sessions.filter(function (s) {
      return s.id !== id;
    });

    if (sessions.length === 0) {
      // 列表被删空，自动新建一个空会话
      createSession(false);
      deletingCurrent = true;
    } else if (deletingCurrent) {
      // 删除的是当前会话，自动切换到第一个
      currentId = sessions[0].id;
    }

    persistSessions();
    touchLastModified(); // 删除会话属于全局修改，刷新同步时间戳
    renderSessionList();

    // 仅当被删除的是当前会话时才需要重绘聊天区；
    // 否则保留正在进行的流式气泡，避免打断输出展示
    if (deletingCurrent) {
      restoreInputDraft();
      renderMessages();
    }

    // 删除会话后延迟 1 秒静默上传云端
    scheduleCloudUpload();
  }

  async function deleteSelectedSessions() {
    var targets = sessions.filter(function (s) { return selectedSessionIds.has(s.id); });
    if (!targets.length) return;
    var snapshot = targets.slice(); var scope = sessions; var sessionId = currentId;
    var ok = await window.showAppConfirm('删除选中的 ' + snapshot.length + ' 个会话？');
    if (!ok || sessions !== scope || currentId !== sessionId || activeGenerationMap.size || pendingReplyPolicies.size) return;
    var live = snapshot.filter(function (s) { return getSession(s.id) === s; });
    if (!live.length) return;
    var deletingCurrent = live.some(function (s) { return s.id === currentId; });
    sessions = sessions.filter(function (s) { return live.indexOf(s) < 0; });
    live.forEach(function (s) { selectedSessionIds.delete(s.id); });
    if (!sessions.length) { createSession(false); deletingCurrent = true; }
    else if (deletingCurrent) currentId = sessions[0].id;
    persistSessions(); touchLastModified(); renderSessionList();
    if (deletingCurrent) { restoreInputDraft(); renderMessages(); }
    scheduleCloudUpload();
  }

  /**
   * 切换到指定会话：重绘消息区并滚动到底部
   */
  function selectSession(id) {
    if (!getSession(id)) return;
    completedUnreadSessions.delete(id);
    refreshSessionGenerationIndicators();
    window.dispatchEvent(new CustomEvent('mychat-session-selected', { detail: { sessionId: id } }));
    if (id === currentId) {
      refreshMemoryContext();
      closeSidebar();
      return;
    }
    var target = getSession(id);
    if (!target) return;

    captureInputDraft();
    flushSave();
    currentId = id;
    restoreInputDraft();
    // 切换会话前先保证目标会话的子对话结构完好，并让 messages 指向激活子对话
    ensureSessionSubChats(target);
    persistSessions();
    renderSessionList();
    // 切换会话时重置 #0 系统提示词层的折叠状态，避免残留上一会话的展开态
    systemFloorExpanded = false;
    renderMessages();
    // 切换会话时刷新底部参数面板的数值显示
    refreshQuickParamsPanel();
    // 切换会话时同步顶部预设入口的高亮状态
    refreshPresetButtonState();
    closeSidebar();

    if (!isCurrentActiveChannelGenerating() && els.input) els.input.focus();
  }

  /* ================= 侧边栏渲染与抽屉控制 ================= */

  // === [ANCHOR: AVATAR_HELPER] 头像渲染辅助（图片 / 首字莫兰迪色徽章） ===

  // 6 组莫兰迪低饱和配色：深海蓝 / 鼠尾草绿 / 暮光紫 / 暖砂棕 / 岩石灰 / 暗玫红
  var AVATAR_PALETTES = [
    { bg: '#3f5b78', fg: '#f2f6fa' },
    { bg: '#6f8b74', fg: '#f3f8f3' },
    { bg: '#6b5b7b', fg: '#f6f2f9' },
    { bg: '#9a7b5f', fg: '#fbf6f0' },
    { bg: '#6d7480', fg: '#f4f6f8' },
    { bg: '#8c5d63', fg: '#fbf2f3' }
  ];

  var CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  var LETTER_RE = /[A-Za-z0-9]/;

  /**
   * 取用于首字徽章的第一个「有效字符」：优先中文，其次英文字母 / 数字
   */
  function pickAvatarInitial(name) {
    var text = typeof name === 'string' ? name.trim() : '';
    if (!text) return '?';
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      if (CJK_RE.test(ch) || LETTER_RE.test(ch)) return ch.toUpperCase();
    }
    return text.charAt(0).toUpperCase();
  }

  /**
   * 依据名称字符串做稳定哈希，映射到 6 套莫兰迪配色之一
   */
  function pickAvatarPalette(name) {
    var text = String(name || '');
    var hash = 0;
    for (var i = 0; i < text.length; i++) {
      hash = (hash * 31 + text.charCodeAt(i)) % 100000;
    }
    return AVATAR_PALETTES[hash % AVATAR_PALETTES.length];
  }

  /**
   * 生成头像 HTML：有图片直链渲染 <img>，否则渲染首字莫兰迪徽章
   * @param {string} avatarUrl 图片地址（可为空）
   * @param {string} titleOrName 用于取首字与配色的名称
   * @param {string} sizeClass 尺寸样式类，如 'avatar-sm' / 'avatar-md'
   */
  function renderAvatarHtml(avatarUrl, titleOrName, sizeClass) {
    var base = 'chat-avatar' + (sizeClass ? ' ' + sizeClass : '');
    var url = typeof avatarUrl === 'string' ? avatarUrl.trim() : '';
    if (url) {
      return (
        '<img class="' + base + '" src="' + escapeHtml(url) + '" alt="" loading="lazy" />'
      );
    }
    var name = titleOrName || '';
    var palette = pickAvatarPalette(name);
    return (
      '<div class="' + base + ' avatar-fallback" style="background:' +
      palette.bg + ';color:' + palette.fg + ';">' +
      escapeHtml(pickAvatarInitial(name)) +
      '</div>'
    );
  }

  // === [ANCHOR: SESSION_LIST_RENDER] 左侧会话列表渲染（收藏夹 + 头像 + 操作按钮） ===

  var sessionDragId = '';
  var sessionDragClickUntil = 0;
  var selectedSessionIds = new Set();
  var subChatBatchScope = null;
  var selectedSubChatIds = new Set();
  var selectedPresetIds = new Set();
  var moduleBatchScope = null;
  var selectedModuleIds = new Set();

  // === [ANCHOR: BATCH_CONTROLLERS] 列表批量操作 ===
  var moduleBatchSelecting = false;
  function batchIconButton(title, action, path) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'batch-icon-btn';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.dataset.batchAction = action;
    button.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
    return button;
  }

  function createBatchToolbar(kind, ids, actions) {
    var bar = document.createElement('div');
    bar.className = 'batch-toolbar';
    bar.dataset.batchKind = kind;
    var toggle = batchIconButton('多选', 'toggle', '<rect x="3" y="3" width="7" height="7" rx="1"/><path d="m14 6 2 2 5-5M3 15h7v7H3zM14 17h7"/>');
    toggle.classList.add('batch-mode-toggle');
    bar.appendChild(toggle);
    var selecting = kind === 'sessions' ? els.sessionList.classList.contains('batch-selecting') :
      kind === 'subchats' ? els.subchatList.classList.contains('batch-selecting') :
      kind === 'presets' ? document.body.classList.contains('preset-batch-selecting') : moduleBatchSelecting;
    toggle.setAttribute('aria-pressed', String(selecting));
    toggle.title = selecting ? '退出多选' : '多选';
    if (selecting) {
      var count = document.createElement('span'); count.className = 'batch-count'; count.textContent = String(ids.size);
      bar.appendChild(count);
      ['all','delete','export','enable','disable'].forEach(function (action) {
        if (!actions || actions.indexOf(action) < 0) return;
        var label = {all:'全选 / 取消全选',delete:'批量删除',export:'导出所选',enable:'启用所选',disable:'禁用所选'}[action];
        var icon = action === 'all' ? '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 12 2.5 2.5L16 9"/>' : action === 'delete' ? '<path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13"/>' : action === 'export' ? '<path d="M12 3v12m-4-4 4 4 4-4M4 17v4h16v-4"/>' : action === 'enable' ? '<path d="m5 12 4 4L19 6"/>' : '<path d="M5 12h14"/>';
        var btn = batchIconButton(label, action, icon);
        btn.disabled = action !== 'all' && !ids.size;
        bar.appendChild(btn);
      });
    }
    return bar;
  }

  function exportJsonDownload(data, filename) {
    var url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type:'application/json;charset=utf-8'}));
    var link = document.createElement('a'); link.href = url; link.download = filename; link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  async function handlePresetBatchClick(event) {
    var button = event.target.closest('[data-batch-action]'); if (!button) return;
    var action = button.dataset.batchAction;
    var select = event.currentTarget._select;
    if (action === 'toggle') { document.body.classList.toggle('preset-batch-selecting'); if (!document.body.classList.contains('preset-batch-selecting')) selectedPresetIds.clear(); refreshBatchPresetPickers(); return; }
    var targets = promptPresets.filter(function (p) { return selectedPresetIds.has(p.id); });
    if (action === 'all') { selectAllInSet(selectedPresetIds, promptPresets.map(function (p) { return p.id; })); refreshBatchPresetPickers(); return; }
    if (action === 'delete' && targets.length >= promptPresets.length) { showToast('至少保留一个预设'); return; }
    if (action === 'export') { if (targets.length) exportJsonDownload(targets, 'mychat-presets-' + Date.now() + '.json'); return; }
    if (action === 'delete' && targets.length) {
      var snapshot = targets.slice(); var scope = promptPresets; var session = getCurrentSession(); var presetId = session && session.presetId;
      var ok = await window.showAppConfirm('删除选中的 ' + snapshot.length + ' 个预设？');
      if (!ok || promptPresets !== scope || getCurrentSession() !== session || (session && session.presetId !== presetId) || activeGenerationMap.size || pendingReplyPolicies.size || promptPresets.length - snapshot.filter(function (p) { return getPresetById(p.id) === p; }).length < 1) return;
      var live = snapshot.filter(function (p) { return getPresetById(p.id) === p; }); if (!live.length) return;
      var removed = new Set(live.map(function (p) { return p.id; }));
      promptPresets = promptPresets.filter(function (p) { return !removed.has(p.id); });
      sessions.forEach(function (s) { if (removed.has(s.presetId)) s.presetId = promptPresets[0].id; });
      selectedPresetIds.clear(); persistSessions(); persistPromptPresets(); renderPresetSelect(); renderPresetModules(); refreshPresetButtonState();
      if (topPresetOpen) { renderTopPresetSelect(); renderTopPresetModules(); }
    }
  }

  async function handleModuleBatchAction(action) {
    var preset = getCurrentSessionPreset(); if (!preset || moduleBatchScope !== preset) return;
    if (action === 'toggle') { moduleBatchSelecting = !moduleBatchSelecting; if (!moduleBatchSelecting) selectedModuleIds.clear(); renderPresetModules(); if (topPresetOpen) renderTopPresetModules(); return; }
    var selected = preset.modules.filter(function (m) { return selectedModuleIds.has(m.id); });
    if (action === 'all') selectAllInSet(selectedModuleIds, preset.modules.map(function (m) { return m.id; }));
    else if (!selected.length) return;
    else if (action === 'enable' || action === 'disable') { selected.forEach(function (m) { m.enabled = action === 'enable'; }); persistPromptPresets(); }
    else if (action === 'delete') {
      var snapshot = selected.slice(); var modules = preset.modules; var session = getCurrentSession();
      var ok = await window.showAppConfirm('删除选中的 ' + snapshot.length + ' 个模块？');
      if (!ok || getCurrentSession() !== session || getCurrentSessionPreset() !== preset || moduleBatchScope !== preset || preset.modules !== modules || activeGenerationMap.size || pendingReplyPolicies.size) return;
      var live = snapshot.filter(function (m) { return preset.modules.indexOf(m) >= 0; }); if (!live.length) return;
      var removed = new Set(live.map(function (m) { return m.id; })); preset.modules = preset.modules.filter(function (m) { return !removed.has(m.id); });
      selectedModuleIds.clear(); persistPromptPresets(); refreshMemoryContext();
    }
    renderPresetModules(); if (topPresetOpen) renderTopPresetModules();
  }

  function selectAllInSet(set, ids) {
    var all = ids.length > 0 && ids.every(function (id) { return set.has(id); });
    set.clear();
    if (!all) ids.forEach(function (id) { set.add(id); });
  }

  function refreshBatchPresetPickers() {
    [els.presetSelect, els.topPresetSelect].forEach(function (select) { if (select) renderPresetPicker(select); });
  }

  function clearSessionDragStyles() {
    els.sessionList.querySelectorAll('.dragging, .drag-over-top, .drag-over-bottom').forEach(function (row) {
      row.classList.remove('dragging', 'drag-over-top', 'drag-over-bottom');
    });
  }

  function bindSessionDrag(item, session) {
    item.draggable = true;
    item.addEventListener('dragstart', function (e) {
      if (e.target.closest('button')) { e.preventDefault(); return; }
      sessionDragId = session.id;
      item.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', session.id);
      }
    });
    item.addEventListener('dragover', function (e) {
      var source = getSession(sessionDragId);
      if (!source || source === session || (source.pinned === true) !== (session.pinned === true)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      els.sessionList.querySelectorAll('.drag-over-top, .drag-over-bottom').forEach(function (row) {
        row.classList.remove('drag-over-top', 'drag-over-bottom');
      });
      var rect = item.getBoundingClientRect();
      item.classList.add(e.clientY < rect.top + rect.height / 2 ? 'drag-over-top' : 'drag-over-bottom');
    });
    item.addEventListener('dragleave', function (e) {
      if (!item.contains(e.relatedTarget)) item.classList.remove('drag-over-top', 'drag-over-bottom');
    });
    item.addEventListener('drop', function (e) {
      var source = getSession(sessionDragId);
      if (!source || source === session || (source.pinned === true) !== (session.pinned === true)) return;
      e.preventDefault();
      e.stopPropagation();
      var rect = item.getBoundingClientRect();
      var after = e.clientY >= rect.top + rect.height / 2;
      // 只替换同分组的数组槽位，不改变收藏属性及另一分组的顺序。
      var group = sessions.filter(function (s) { return (s.pinned === true) === (session.pinned === true); });
      group.splice(group.indexOf(source), 1);
      group.splice(group.indexOf(session) + (after ? 1 : 0), 0, source);
      var cursor = 0;
      sessions.forEach(function (s, i) {
        if ((s.pinned === true) === (session.pinned === true)) sessions[i] = group[cursor++];
      });
      sessionDragId = '';
      sessionDragClickUntil = Date.now() + 350;
      clearSessionDragStyles();
      persistSessions();
      touchLastModified();
      scheduleCloudUpload();
      renderSessionList();
    });
    item.addEventListener('dragend', function () {
      sessionDragId = '';
      sessionDragClickUntil = Date.now() + 350;
      clearSessionDragStyles();
    });
  }

  /**
   * 创建单个会话列表行（含头像、收藏、角色设置、删除按钮）
   */
  function isSessionGenerating(sessionId) {
    var busy = false;
    activeGenerationMap.forEach(function (task) { if (task.session && task.session.id === sessionId) busy = true; });
    if (pendingReplyPolicies) pendingReplyPolicies.forEach(function (key) {
      if (key.indexOf(sessionId + '::') === 0) busy = true;
    });
    return busy;
  }

  function updateSessionGenerationIndicator(indicator, sessionId) {
    var busy = isSessionGenerating(sessionId);
    var unread = completedUnreadSessions.has(sessionId);
    var state = busy ? 'running' : unread ? 'completed' : '';
    if (indicator.dataset.state === state) return;
    indicator.dataset.state = state;
    indicator.className = 'session-generation-status' + (busy ? ' is-running' : unread ? ' is-completed' : '');
    indicator.title = busy ? '正在生成' : unread ? '回复已完成' : '';
    indicator.setAttribute('aria-label', indicator.title);
    indicator.innerHTML = state ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (busy ? '<path d="M21 12a9 9 0 1 1-9-9"/>' : '<path d="m5 12 4 4L19 6"/>') + '</svg>' : '';
  }

  function refreshSessionGenerationIndicators() {
    if (!els.sessionList) return;
    els.sessionList.querySelectorAll('.session-generation-status').forEach(function (indicator) {
      updateSessionGenerationIndicator(indicator, indicator.closest('.session-item').dataset.id);
    });
  }

  function createSessionItem(session) {
    var item = document.createElement('div');
    item.className = 'session-item' + (session.id === currentId ? ' active' : '');
    item.setAttribute('data-id', session.id);
    item.title = session.title || DEFAULT_TITLE;
    bindSessionDrag(item, session);

    // 头像：优先角色头像，其次角色名 / 标题首字
    var avatarWrap = document.createElement('div');
    avatarWrap.className = 'session-avatar-wrap';
    avatarWrap.innerHTML = renderAvatarHtml(
      session.avatar,
      session.charName || session.title || DEFAULT_TITLE,
      'avatar-md'
    );
    item.appendChild(avatarWrap);
    if (selectedSessionIds.size || els.sessionList.classList.contains('batch-selecting')) {
      var check = document.createElement('input');
      check.type = 'checkbox'; check.className = 'batch-checkbox'; check.checked = selectedSessionIds.has(session.id);
      check.title = '选择会话'; check.setAttribute('aria-label', '选择会话'); check.dataset.batchSelect = 'session';
      item.insertBefore(check, item.firstChild);
      item.classList.toggle('batch-selected', check.checked);
    }

    var title = document.createElement('span');
    title.className = 'session-title';
    title.textContent = session.title || DEFAULT_TITLE;
    item.appendChild(title);

    var actions = document.createElement('div');
    actions.className = 'session-item-actions';

    // ① 收藏（星标）切换
    var pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'btn-session-icon btn-pin-session' + (session.pinned ? ' is-pinned' : '');
    pinBtn.setAttribute('data-role', 'pin');
    pinBtn.setAttribute('aria-label', session.pinned ? '取消收藏' : '收藏该对话');
    pinBtn.title = session.pinned ? '取消收藏' : '收藏该对话';
    pinBtn.innerHTML = session.pinned
      ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.9l6-.8z"/></svg>'
      : '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.9l6-.8z"/></svg>';

    // ② 角色与对话设置
    var charBtn = document.createElement('button');
    charBtn.type = 'button';
    charBtn.className = 'btn-session-icon btn-char-session';
    charBtn.setAttribute('data-role', 'char');
    charBtn.setAttribute('aria-label', '角色与对话设置');
    charBtn.title = '角色与对话设置';
    charBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.4"/><path d="M4.6 20.2c.7-3.5 3.6-5.6 7.4-5.6s6.7 2.1 7.4 5.6"/></svg>';

    // ③ 删除
    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-session-icon btn-del-session';
    delBtn.setAttribute('data-role', 'delete');
    delBtn.setAttribute('aria-label', '删除该对话');
    delBtn.title = '删除该对话';
    delBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>';

    var exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'btn-session-icon btn-export-character';
    exportBtn.title = '导出酒馆角色卡 (.png)';
    exportBtn.setAttribute('aria-label', exportBtn.title);
    exportBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
    exportBtn.addEventListener('click', async function (event) {
      event.preventDefault(); event.stopPropagation();
      if (!window.MyChatTavern) return showToast('导出暂不可用');
      try { await window.MyChatTavern.exportCharacterCardPng(window.MyChat.getSessionById(session.id)); }
      catch (err) { showToast(err.message || '角色卡导出失败'); }
    });
    var indicator = document.createElement('span');
    indicator.className = 'session-generation-status';
    indicator.setAttribute('role', 'status');
    updateSessionGenerationIndicator(indicator, session.id);
    actions.appendChild(indicator);
    actions.appendChild(exportBtn);
    actions.appendChild(pinBtn);
    actions.appendChild(charBtn);
    actions.appendChild(delBtn);
    item.appendChild(actions);

    return item;
  }

  /**
   * 创建分组标题（收藏夹 / 全部对话，收藏夹可折叠）
   */
  function createSessionGroupHeader(key, label, count, collapsible, collapsed) {
    var head = document.createElement('div');
    head.className = 'session-group-head' + (collapsible ? ' is-collapsible' : '');
    head.setAttribute('data-group', key);
    if (collapsible) head.setAttribute('data-role', 'toggle-group');

    var caret = '';
    if (collapsible) {
      caret =
        '<svg class="session-group-caret' + (collapsed ? ' is-collapsed' : '') +
        '" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M6 9l6 6 6-6"/></svg>';
    }
    head.innerHTML =
      caret +
      '<span class="session-group-label">' + escapeHtml(label) + '</span>' +
      '<span class="session-group-count">' + count + '</span>';
    return head;
  }

  /**
   * 重绘历史会话列表：置顶「收藏夹」分组 +「全部对话」分组
   */
  function refreshCurrentChatTitle() {
    var label = document.getElementById('current-chat-title');
    if (!label) return;
    var session = getCurrentSession();
    var name = session && session.title ? session.title : '新对话';
    var sub = session && getActiveSubChat(session);
    if (sub && session.subChats && session.subChats[0] !== sub && sub.title) name += ' · ' + sub.title;
    label.textContent = name;
    label.title = name;
  }
  function renderSessionList() {
    refreshCurrentChatTitle();
    els.sessionList.innerHTML = '';
    selectedSessionIds.forEach(function (id) { if (!getSession(id)) selectedSessionIds.delete(id); });

    var pinnedList = [];
    var normalList = [];
    sessions.forEach(function (session) {
      if (session.pinned === true) pinnedList.push(session);
      else normalList.push(session);
    });

    // ---- 收藏夹分组（有收藏时才渲染） ----
    if (pinnedList.length > 0) {
      var pinnedHead = createSessionGroupHeader('pinned', '收藏夹', pinnedList.length, true, pinnedCollapsed);
      var sessionBatch = createBatchToolbar('sessions', selectedSessionIds, ['all','delete']);
      pinnedHead.insertBefore(sessionBatch, pinnedHead.querySelector('.session-group-count'));
      els.sessionList.appendChild(pinnedHead);
      if (!pinnedCollapsed) {
        var pinnedWrap = document.createElement('div');
        pinnedWrap.className = 'session-group-body';
        pinnedList.forEach(function (session) {
          pinnedWrap.appendChild(createSessionItem(session));
        });
        els.sessionList.appendChild(pinnedWrap);
      }
    }

    // ---- 全部对话分组 ----
    var allHead = createSessionGroupHeader('all', '全部对话', normalList.length, false, false);
    if (!pinnedList.length) allHead.insertBefore(createBatchToolbar('sessions', selectedSessionIds, ['all','delete']), allHead.querySelector('.session-group-count'));
    els.sessionList.appendChild(allHead);
    var allWrap = document.createElement('div');
    allWrap.className = 'session-group-body';
    normalList.forEach(function (session) {
      allWrap.appendChild(createSessionItem(session));
    });
    els.sessionList.appendChild(allWrap);
  }

  // === [ANCHOR: SESSION_CHAR_MODAL] 角色与对话设置（头像 / 名称 / 开场白 / 导入角色卡） ===
  /* ============ 角色与对话设置弹窗 ============ */

  var backgroundImageDraft = '';
  var backgroundDraftRevision = 0;
  var backgroundUploadPending = false;

  function normalizeChatBackground(value) {
    if (typeof value !== 'string') return '';
    var text = value.trim();
    if (/^data:image\/(?:webp|png|jpeg|gif|avif);base64,[a-z0-9+/=]+$/i.test(text)) return text.length <= 360000 ? text : '';
    try {
      var url = new URL(text);
      return /^https?:$/.test(url.protocol) && text.length <= 8192 ? url.href : '';
    } catch (error) { return ''; }
  }

  function refreshBackgroundPreview() {
    var preview = document.getElementById('sc-background-preview');
    if (!preview) return;
    var value = normalizeChatBackground(backgroundImageDraft);
    preview.hidden = !value;
    if (value) preview.src = value;
    else preview.removeAttribute('src');
  }

  // 背景保持完整比例，逐步降采样，最终 DataURL 不超过约 264KB。
  function compressBackgroundFile(file) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\//.test(file.type) || file.size > 20 * 1024 * 1024) {
        reject(new Error('请选择20MB内图片')); return;
      }
      var image = new Image();
      var objectUrl = URL.createObjectURL(file);
      image.onerror = function () { URL.revokeObjectURL(objectUrl); reject(new Error('图片解析失败')); };
      image.onload = function () {
        URL.revokeObjectURL(objectUrl);
        try {
          if (!image.naturalWidth || !image.naturalHeight) throw new Error('图片尺寸异常');
          var canvas = document.createElement('canvas');
          var scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
          for (var attempt = 0; attempt < 5; attempt++) {
            canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            var data = canvas.toDataURL('image/webp', Math.max(0.45, 0.8 - attempt * 0.08));
            if (data.indexOf('data:image/webp;') !== 0) throw new Error('浏览器不支持WebP');
            if (data.length <= 360000) { resolve(data); return; }
            scale *= 0.75;
          }
          throw new Error('图片过大，请换图');
        } catch (error) { reject(error); }
      };
      image.src = objectUrl;
    });
  }

  /**
   * 把本地图片缩放裁切压缩为 128x128 的 Base64 字符串（控制 localStorage 体积）
   * @param {File} file 用户选择的图片文件
   * @param {(dataUrl: string|null) => void} done 回调，失败时传 null
   */
  function compressAvatarFile(file, done) {
    if (!file) {
      done(null);
      return;
    }
    if (!/^image\//.test(file.type || '')) {
      showToast('请选择图片文件');
      done(null);
      return;
    }
    var reader = new FileReader();
    reader.onerror = function () {
      showToast('读取图片失败');
      done(null);
    };
    reader.onload = function () {
      var img = new Image();
      img.onerror = function () {
        showToast('图片解析失败，请换一张试试');
        done(null);
      };
      img.onload = function () {
        try {
          var SIZE = 128;
          var canvas = document.createElement('canvas');
          canvas.width = SIZE;
          canvas.height = SIZE;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, SIZE, SIZE);
          // 短边裁切为正方形，再等比缩放，避免头像被拉伸变形
          var srcW = img.naturalWidth || img.width;
          var srcH = img.naturalHeight || img.height;
          if (!srcW || !srcH) throw new Error('图片尺寸异常');
          var side = Math.min(srcW, srcH);
          var sx = (srcW - side) / 2;
          var sy = (srcH - side) / 2;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, SIZE, SIZE);
          var dataUrl = canvas.toDataURL('image/webp', 0.82);
          if (!dataUrl || dataUrl.indexOf('data:image') !== 0) {
            dataUrl = canvas.toDataURL('image/jpeg', 0.86);
          }
          done(dataUrl);
        } catch (err) {
          showToast('图片压缩失败：' + (err && err.message ? err.message : err));
          done(null);
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  }

  /**
   * 刷新弹窗内的头像预览（实时反映 URL 输入 / 上传草稿）
   */
  function refreshCharModalPreview() {
    var charName = els.scCharNameInput ? els.scCharNameInput.value.trim() : '';
    var userName = els.scUserNameInput ? els.scUserNameInput.value.trim() : '';
    if (els.scCharAvatarPreview) {
      els.scCharAvatarPreview.innerHTML = renderAvatarHtml(
        charAvatarDraft,
        charName || 'AI',
        'avatar-lg'
      );
    }
    if (els.scUserAvatarPreview) {
      els.scUserAvatarPreview.innerHTML = renderAvatarHtml(
        userAvatarDraft,
        userName || '我',
        'avatar-lg'
      );
    }
  }

  /**
   * 打开「角色与对话设置」弹窗，载入目标会话当前值
   * @param {string} sessionId 目标会话 id
   */
  function openSessionCharModal(sessionId) {
    var session = getSession(sessionId);
    if (!session || !els.sessionCharModal) return;
    charModalSessionId = session.id;
    charAvatarDraft = session.avatar || '';
    userAvatarDraft = session.userAvatar || '';
    backgroundDraftRevision++;
    backgroundUploadPending = false;
    backgroundImageDraft = session.backgroundImage || '';
    document.getElementById('sc-background-url').value = /^https?:/i.test(backgroundImageDraft) ? backgroundImageDraft : '';
    document.getElementById('sc-background-file').value = '';
    refreshBackgroundPreview();

    if (els.scCharAvatarUrl) els.scCharAvatarUrl.value = session.avatar || '';
    if (els.scUserAvatarUrl) els.scUserAvatarUrl.value = session.userAvatar || '';
    if (els.scCharNameInput) els.scCharNameInput.value = session.charName || '';
    if (els.scUserNameInput) els.scUserNameInput.value = session.userName || '';
    if (els.scTitleInput) els.scTitleInput.value = session.title || '';
    if (els.scFirstMessageInput) els.scFirstMessageInput.value = session.firstMessage || '';
    if (els.scCharAvatarFile) els.scCharAvatarFile.value = '';
    if (els.scUserAvatarFile) els.scUserAvatarFile.value = '';

    refreshCharModalPreview();
    els.sessionCharModal.classList.add('show');
    els.sessionCharModal.setAttribute('aria-hidden', 'false');
  }

  /**
   * 关闭弹窗前必须先移走焦点：
   * 若 aria-hidden="true" 的元素内部仍持有焦点，Chrome 会打印
   * 「Blocked aria-hidden on an element because its descendant retained focus」警告
   */
  function blurInside(modal) {
    if (!modal) return;
    var active = document.activeElement;
    if (active && active !== document.body && modal.contains(active)) {
      try {
        active.blur();
      } catch (err) {
        /* 忽略 */
      }
    }
  }

  /**
   * 关闭「角色与对话设置」弹窗并丢弃未保存的草稿
   */
  function closeSessionCharModal() {
    if (!els.sessionCharModal) return;
    blurInside(els.sessionCharModal);
    els.sessionCharModal.classList.remove('show');
    els.sessionCharModal.setAttribute('aria-hidden', 'true');
    charModalSessionId = null;
    backgroundDraftRevision++;
    backgroundUploadPending = false;
    backgroundImageDraft = '';
    charAvatarDraft = '';
    userAvatarDraft = '';
  }

  /**
   * 判断会话是否为「尚无用户发言的空对话」（可安全写入开场白）
   */
  function isSessionEmpty(session) {
    if (!session || !Array.isArray(session.messages)) return true;
    return !session.messages.some(function (msg) {
      return msg && msg.role === 'user';
    });
  }

  /**
   * 把角色开场白写入会话 #1 楼（仅在会话无用户发言时允许，避免误删聊天记录）
   * @return {boolean} 是否写入成功
   */
  function applyFirstMessageToSession(session, text) {
    var content = typeof text === 'string' ? text.trim() : '';
    if (!session || !content) return false;
    if (!isSessionEmpty(session)) return false;
    session.messages = [{ role: 'assistant', content: content }];
    session.firstMessage = content;
    session.updatedAt = Date.now();
    return true;
  }

  // 预设开场白只接管真正空白或唯一的已知初始问候，禁止清除其他助手记录。
  function applyPresetOpeningToSession(session, preset) {
    var content = preset && typeof preset.firstMessage === 'string' ? preset.firstMessage.trim() : '';
    if (!session || !content || isChannelGenerating(session.id, getActiveSubChatId(session))) return false;
    var sub = getActiveSubChat(session);
    var messages = sub ? sub.messages : session.messages;
    if (!Array.isArray(messages)) return false;
    var first = messages[0];
    var initialOnly = messages.length === 1 && first && first.role === 'assistant' &&
      ((first.meta && first.meta.isGreeting === true) ||
        (typeof session.firstMessage === 'string' && session.firstMessage.trim() && first.content === session.firstMessage));
    if (messages.length !== 0 && !initialOnly) return false;
    var greeting = { role: 'assistant', content: content, reasoning: '', meta: { isGreeting: true, greetingIndex: 0 } };
    messages.splice(0, messages.length, greeting);
    session.messages = messages;
    if (sub) { sub.messages = messages; sub.updatedAt = Date.now(); }
    session.firstMessage = content;
    session.updatedAt = Date.now();
    // 未打开时也更新真实输入框，但不得覆盖正在编辑的其他会话草稿。
    if (els.scFirstMessageInput && (!charModalSessionId || charModalSessionId === session.id)) els.scFirstMessageInput.value = content;
    return true;
  }

  /**
   * 保存「角色与对话设置」弹窗内容到目标会话
   */
  function saveSessionCharSettings() {
    var session = getSession(charModalSessionId);
    if (!session) {
      closeSessionCharModal();
      return;
    }
    if (backgroundUploadPending) { showToast('图片处理中'); return; }
    if (backgroundImageDraft && !normalizeChatBackground(backgroundImageDraft)) { showToast('图片地址无效'); return; }
    var previous = Object.assign({}, session);
    session.backgroundImage = normalizeChatBackground(backgroundImageDraft);
    session.avatar = charAvatarDraft || '';
    session.userAvatar = userAvatarDraft || '';
    session.charName = els.scCharNameInput ? els.scCharNameInput.value.trim() : '';
    session.userName = els.scUserNameInput ? els.scUserNameInput.value.trim() : '';

    var nextTitle = els.scTitleInput ? els.scTitleInput.value.trim() : '';
    session.title = nextTitle || session.title || '新对话';

    var firstMessage = els.scFirstMessageInput ? els.scFirstMessageInput.value.trim() : '';
    session.firstMessage = firstMessage;
    // 空对话：保存时自动把开场白写入 #1 楼，省去再点一次按钮
    if (firstMessage && isSessionEmpty(session)) {
      applyFirstMessageToSession(session, firstMessage);
    }

    session.updatedAt = Date.now();
    if (!persistSessions()) {
      Object.assign(session, previous);
      showToast('保存失败，存储已满');
      return;
    }
    syncActiveSubMessages(session);
    flushSave();
    touchLastModified();

    renderSessionList();
    refreshSessionTitle();
    if (isCurrentSession(session, getActiveSubChatId(session))) renderMessages();
    closeSessionCharModal();
    showToast('角色与对话设置已保存');
  }

  /**
   * 把图片文件切成两段再解 Base64（PNG 角色卡体积较大，避免一次性字符串过长）
   */
  function arrayBufferToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = '';
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return window.btoa(binary);
  }

  /**
   * 从 PNG 角色卡中提取内嵌的 JSON 数据（SillyTavern tEXt 块 chara / ccv3）
   * @param {ArrayBuffer} buffer PNG 原始字节
   * @return {object|null} 解析出的角色卡对象
   */
  function extractCharcardFromPng(buffer) {
    try {
      var bytes = new Uint8Array(buffer);
      var signature = [137, 80, 78, 71, 13, 10, 26, 10];
      for (var s = 0; s < signature.length; s++) {
        if (bytes[s] !== signature[s]) return null;
      }
      var pos = 8;
      var decoder = new TextDecoder('utf-8');
      while (pos + 8 <= bytes.length) {
        var length =
          (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
        length = length >>> 0;
        var type = String.fromCharCode(
          bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]
        );
        var dataStart = pos + 8;
        if (dataStart + length > bytes.length) break;
        if (type === 'tEXt') {
          var chunk = bytes.subarray(dataStart, dataStart + length);
          var zero = chunk.indexOf(0);
          if (zero > 0) {
            var keyword = decoder.decode(chunk.subarray(0, zero));
            if (keyword === 'chara' || keyword === 'ccv3') {
              var b64 = decoder.decode(chunk.subarray(zero + 1));
              var json = safeJsonParse(base64ToUtf8(b64));
              if (json && typeof json === 'object') return json;
            }
          }
        }
        if (type === 'IEND') break;
        pos = dataStart + length + 4; // 跳过内容与 CRC
      }
      return null;
    } catch (err) {
      return null;
    }
  }

  /**
   * 把角色卡对象（Tavern / Character Card V2 结构）应用到当前会话
   */
  function applyCharcardToSession(card) {
    if (!card || typeof card !== 'object') return false;
    var session = getCurrentSession();
    if (!session) return false;

    // 兼容 V2 规范的 data 嵌套与旧版平铺结构
    var data = card.data && typeof card.data === 'object' ? card.data : card;
    var name = typeof data.name === 'string' ? data.name.trim() : '';
    var description = typeof data.description === 'string' ? data.description.trim() : '';
    var personality = typeof data.personality === 'string' ? data.personality.trim() : '';
    var scenario = typeof data.scenario === 'string' ? data.scenario.trim() : '';
    var firstMes =
      typeof data.first_mes === 'string'
        ? data.first_mes
        : typeof data.firstMessage === 'string'
          ? data.firstMessage
          : '';
    var userPersona = data.user_name || data.userName || '';

    if (!name && !description && !firstMes) {
      showToast('该角色卡没有可用的角色信息');
      return false;
    }

    if (name) {
      session.charName = name;
      session.title = name;
    }
    if (userPersona && typeof userPersona === 'string') session.userName = userPersona;

    var firstMessage = String(firstMes || '').trim();
    session.firstMessage = firstMessage;

    // 角色卡基础设定直接落到会话字段：
    // 发送请求时由宿主统一合并进系统提示词（不再塞进预设小模块，避免与预设重叠重复）
    session.charDescription = description;
    session.charPersonality = personality;
    session.charScenario = scenario;
    session.charSystemPrompt =
      typeof data.system_prompt === 'string' ? data.system_prompt.trim() : '';
    session.charPostHistory =
      typeof data.post_history_instructions === 'string'
        ? data.post_history_instructions.trim()
        : '';
    session.charMesExample =
      typeof data.mes_example === 'string' ? data.mes_example.trim() : '';
    session.alternateGreetings = Array.isArray(data.alternate_greetings)
      ? data.alternate_greetings.filter(function (g) {
          return typeof g === 'string' && g.trim();
        })
      : [];

    // 空对话时自动把开场白写入 #1 楼
    if (firstMessage && isSessionEmpty(session)) {
      applyFirstMessageToSession(session, firstMessage);
    }

    session.updatedAt = Date.now();
    persistSessions();
    syncActiveSubMessages(session);
    flushSave();
    touchLastModified();
    renderSessionList();
    refreshPresetButtonState();
    refreshTopPresetUI();
    renderMessages();
    showToast('角色卡已导入：' + (name || '未命名角色'));
    return true;
  }

  /**
   * 弹出文件选择框，导入角色卡（PNG 内嵌卡 / JSON 卡）
   */
  function importCharcardFlow() {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.png,.json,image/png,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) {
        document.body.removeChild(input);
        return;
      }
      var isJson = /\.json$/i.test(file.name) || /json/i.test(file.type || '');
      var reader = new FileReader();
      reader.onerror = function () {
        showToast('读取角色卡文件失败');
      };
      reader.onload = function () {
        try {
          if (isJson) {
            var text = String(reader.result || '');
            var json = safeJsonParse(text);
            applyCharcardToSession(json);
          } else {
            var card = extractCharcardFromPng(reader.result);
            if (!card) {
              showToast('未在该 PNG 中找到角色卡数据，请改用 JSON 格式角色卡');
            } else {
              applyCharcardToSession(card);
            }
          }
        } catch (err) {
          showToast('导入角色卡失败：' + (err && err.message ? err.message : err));
        }
      };
      if (isJson) reader.readAsText(file, 'utf-8');
      else reader.readAsArrayBuffer(file);
    });
    input.click();
  }

  /**
   * 是否为手机端（与 style.css 中的 768px 断点保持一致）
   */
  function isMobileView() {
    return window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
  }

  /**
   * 展开抽屉式侧边栏（仅手机端有视觉效果）
   */
  function syncSidebarToggle() {
    if (!els.menuBtn || !els.sidebar) return;
    var expanded = isMobileView() ? els.sidebar.classList.contains('open') : !els.sidebar.classList.contains('sidebar-collapsed');
    els.menuBtn.setAttribute('aria-expanded', String(expanded));
    els.menuBtn.title = expanded ? '收起会话列表' : '展开会话列表';
    els.menuBtn.setAttribute('aria-label', els.menuBtn.title);
  }
  function openSidebar() {
    els.sidebar.classList.add('open');
    els.sidebarMask.classList.add('show');
    syncSidebarToggle();
  }

  /**
   * 收起抽屉式侧边栏
   */
  function closeSidebar() {
    els.sidebar.classList.remove('open');
    els.sidebarMask.classList.remove('show');
    syncSidebarToggle();
  }

  // === [ANCHOR: MSG_ACTIONS_EDIT] 单条消息操作栏与原位编辑模式 ===
  /* ================= 消息渲染 ================= */

  // 多选仅属于当前显示通道，不持久化，也不进入云端载荷。
  let isMsgBatchMode = false;
  const selectedMsgIndices = new Set();
  let lastClickedMsgIdx = null;
  var msgBatchScope = null;

  function syncMsgBatchRow(row, index) {
    const isSelected = selectedMsgIndices.has(index);
    row.classList.toggle('batch-selected', isSelected);
    var input = row.querySelector('.msg-batch-checkbox-wrap input');
    if (input) {
      input.checked = isSelected;
      input.setAttribute('aria-label', '勾选第 ' + (index + 1) + ' 楼');
    }
  }

  function syncMsgBatchCheckboxesDOM() {
    if (els.chatArea) {
      els.chatArea.querySelectorAll('.msg[data-msg-index]').forEach(function (row) {
        syncMsgBatchRow(row, Number(row.dataset.msgIndex));
      });
    }
    var count = document.getElementById('msg-batch-count');
    if (count) count.textContent = '已选 ' + selectedMsgIndices.size + ' 条';
  }

  function syncMsgBatchUI() {
    var session = getCurrentSession();
    var total = session ? session.messages.length : 0;
    selectedMsgIndices.forEach(function (index) {
      if (index >= total) selectedMsgIndices.delete(index);
    });
    if (els.chatArea) {
      els.chatArea.classList.toggle('msg-batch-active', isMsgBatchMode);
    }
    syncMsgBatchCheckboxesDOM();
    var toolbar = document.getElementById('msg-batch-toolbar');
    if (toolbar) toolbar.classList.toggle('hidden', !isMsgBatchMode);
    var toggle = document.getElementById('msg-batch-toggle-btn');
    if (toggle) {
      toggle.classList.toggle('active', isMsgBatchMode);
      toggle.setAttribute('aria-pressed', String(isMsgBatchMode));
    }
    var count = document.getElementById('msg-batch-count');
    if (count) count.textContent = '已选 ' + selectedMsgIndices.size + ' 条';
    var remove = document.getElementById('msg-batch-delete-btn');
    if (remove) remove.disabled = selectedMsgIndices.size === 0;
    var all = document.getElementById('msg-batch-select-all');
    if (all) all.textContent = total > 0 && selectedMsgIndices.size === total ? '取消全选' : '全选';
  }

  function setMsgBatchMode(enabled) {
    var session = getCurrentSession();
    isMsgBatchMode = !!enabled && !!session;
    selectedMsgIndices.clear();
    lastClickedMsgIdx = null;
    msgBatchScope = isMsgBatchMode ? { session: session, subId: getActiveSubChatId(session), messages: session.messages } : null;
    closeAllCornerMenus();
    syncMsgBatchUI();
  }

  function handleMsgBatchSelect(msgIndex, shiftKey) {
    var session = getCurrentSession();
    if (!isMsgBatchMode || !session || !Number.isInteger(msgIndex) || msgIndex < 0 || msgIndex >= session.messages.length) return;
    if (shiftKey && lastClickedMsgIdx !== null) {
      for (var i = Math.min(lastClickedMsgIdx, msgIndex); i <= Math.max(lastClickedMsgIdx, msgIndex); i++) selectedMsgIndices.add(i);
    } else if (selectedMsgIndices.has(msgIndex)) selectedMsgIndices.delete(msgIndex);
    else selectedMsgIndices.add(msgIndex);
    lastClickedMsgIdx = msgIndex;
    syncMsgBatchUI();
  }

  function handleMsgBatchClick(event) {
    if (!isMsgBatchMode || !event.target.closest) return;
    var target = event.target.closest('.msg-batch-checkbox-wrap, .bubble, .msg-speaker');
    if (!target) return;
    var row = target.closest('.msg[data-msg-index]');
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    handleMsgBatchSelect(Number(row.dataset.msgIndex), event.shiftKey);
    // 键盘 / 程序触发原生 input 时，取消激活会回滚 checked；同帧微任务再强制对齐。
    if (event.target.matches('.msg-select-checkbox')) Promise.resolve().then(syncMsgBatchCheckboxesDOM);
  }

  function selectAllMsgBatch() {
    var session = getCurrentSession();
    if (!isMsgBatchMode || !session) return;
    if (selectedMsgIndices.size === session.messages.length) selectedMsgIndices.clear();
    else for (var i = 0; i < session.messages.length; i++) selectedMsgIndices.add(i);
    lastClickedMsgIdx = null;
    syncMsgBatchUI();
  }

  function selectMsgBatchToBottom() {
    var session = getCurrentSession();
    if (!isMsgBatchMode || !session) return;
    if (!selectedMsgIndices.size) { showToast('请先勾选起始楼层'); return; }
    var minIdx = Math.min.apply(null, Array.from(selectedMsgIndices));
    for (var i = minIdx; i < session.messages.length; i++) selectedMsgIndices.add(i);
    syncMsgBatchUI();
  }

  // 单删与批删共用同一快照回退入口；安全边界是最早被删楼层之前。
  function reconcileDeletedMsgMemory(session, minDeletedIdx) {
    var memory = window.MemorySummaryModule;
    if (memory && memory.reconcileMemoryAfterFloorChange) {
      memory.reconcileMemoryAfterFloorChange(session, getActiveSubChatId(session), {
        persist: false, safeFloorCount: minDeletedIdx
      });
    }
  }

  async function deleteSelectedMessages() {
    var session = getCurrentSession();
    if (!isMsgBatchMode || !session || !selectedMsgIndices.size) return;
    if (activeGenerationMap.size || pendingReplyPolicies.size) { showToast('请等待回复结束'); return; }
    var scope = msgBatchScope;
    var messages = session.messages;
    var snapshot = messages.slice();
    var selected = new Set(selectedMsgIndices);
    if (!await window.showAppConfirm('确定要删除选中的 ' + selected.size + ' 条对话楼层吗？此操作不可撤销。')) return;
    // 确认期间切换、追加、编辑或改变选择均中止，绝不按过期下标误删。
    if (!isMsgBatchMode || msgBatchScope !== scope || getCurrentSession() !== session ||
        getActiveSubChatId(session) !== scope.subId || session.messages !== messages ||
        activeGenerationMap.size || pendingReplyPolicies.size || messages.length !== snapshot.length ||
        messages.some(function (msg, i) { return msg !== snapshot[i]; }) ||
        selected.size !== selectedMsgIndices.size || Array.from(selected).some(function (i) { return !selectedMsgIndices.has(i); })) return;
    var minDeletedIdx = Math.min.apply(null, Array.from(selected));
    var area = els.chatArea;
    var anchorCandidates = area ? Array.from(area.querySelectorAll('.msg[data-msg-index]')).filter(function (row) {
      return !selected.has(Number(row.dataset.msgIndex)) && row.getBoundingClientRect().bottom > area.getBoundingClientRect().top;
    }) : [];
    var anchorRow = anchorCandidates.find(function (row) {
      return row.getBoundingClientRect().top >= area.getBoundingClientRect().top;
    }) || anchorCandidates[0];
    var anchorMessage = anchorRow && anchorRow._message;
    var anchorOffset = anchorRow ? anchorRow.getBoundingClientRect().top - area.getBoundingClientRect().top : 0;
    reconcileDeletedMsgMemory(session, minDeletedIdx);
    var remaining = messages.filter(function (_, index) { return !selected.has(index); });
    // 先更新子对话真源，再改镜像；getCurrentSession 会从真源重新对齐镜像。
    var owner = getActiveSubChat(session) || session;
    owner.messages = remaining;
    session.messages = remaining;
    setMsgBatchMode(false);
    refreshSessionTitle();
    commitMessagesChange(true);
    if (anchorMessage && area) {
      var channel = area._renderChannel;
      function restoreBatchAnchor() {
        if (getCurrentSession() !== session || area._renderChannel !== channel || session.messages !== remaining) return;
        var row = Array.from(area.querySelectorAll('.msg')).find(function (item) { return item._message === anchorMessage; });
        if (!row) return;
        area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - anchorOffset;
        area._lastScrollTop = area.scrollTop;
        captureResizeAnchor();
      }
      restoreBatchAnchor();
      requestAnimationFrame(restoreBatchAnchor);
    }
  }

  /**
   * 创建空会话提示元素
   */
  function createEmptyTip() {
    var box = document.createElement('div');
    box.id = 'empty-tip';
    box.className = 'empty-tip';

    var title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = '开始新的对话';

    var desc = document.createElement('p');
    desc.className = 'empty-desc';
    desc.innerHTML =
      '先点击右上角【设置】填写 API 接口地址与 API Key，<br />然后在下方的输入框里提问吧。<br />点击左上角【+ 新建对话】可随时开启新话题。';

    box.appendChild(title);
    box.appendChild(desc);
    return box;
  }

  /**
   * 该消息是否需要出现在界面上（流式过程中的空 AI 占位不渲染）
   * 注意：只用于「是否渲染」判断，绝不改变数组中的真实索引
   */
  function isMessageVisible(msg) {
    if (!msg) return false;
    if (msg.role !== 'assistant') return true;
    // 请求进行中的占位气泡（非流式等待完整响应时）必须保持可见
    if (msg._pending === true) return true;
    var hasContent = typeof msg.content === 'string' && msg.content.length > 0;
    var hasReasoning = !!(msg.nativeReasoning || msg.tagReasoning || msg.reasoning);
    return hasContent || hasReasoning || !!(msg.toolCalls?.length || msg.tool_calls?.length);
  }

  /**
   * 当前设备是否支持鼠标悬浮（PC / 带触控板的设备）
   */
  function hasHoverDevice() {
    return !!(window.matchMedia && window.matchMedia('(hover: hover)').matches);
  }

  /**
   * 按真实索引在当前聊天区查找对应的消息行
   */
  function findMessageRow(index) {
    if (!els.chatArea) return null;
    return els.chatArea.querySelector('.msg[data-index="' + index + '"]');
  }

  /**
   * 操作栏纯矢量 SVG 图标库（14x14，描边风格，随按钮文字色变化）
   * 全部为内联字符串，严禁使用 Emoji 或文字
   */
  var ACTION_ICONS = {
    copy:
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="9" y="9" width="12" height="12" rx="2"></rect>' +
      '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
      '</svg>',
    copied:
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
      'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="20 6 9 17 4 12"></polyline>' +
      '</svg>',
    edit:
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 20h9"></path>' +
      '<path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"></path>' +
      '</svg>',
    regen:
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="1 4 1 10 7 10"></polyline>' +
      '<path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>' +
      '</svg>',
    'swipe-prev':
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="15 18 9 12 15 6"></polyline>' +
      '</svg>',
    'swipe-next':
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="9 18 15 12 9 6"></polyline>' +
      '</svg>',
    delete:
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="3 6 5 6 21 6"></polyline>' +
      '<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>' +
      '</svg>'
  };

  /**
   * 构建气泡底部操作栏：复制 / 修改 / 重新回复 / 删除（纯 SVG 图标）
   * 若为带多分支的 assistant 消息，右侧追加 < 1/2 > 分支切换器
   * 索引与 session.messages 严格一一对应
   */
  function buildActionsBar(index) {
    var bar = document.createElement('div');
    bar.className = 'msg-actions';

    var defs = [
      { roleName: 'copy', title: '复制这条消息的正文' },
      { roleName: 'edit', title: '原位编辑这条消息' },
      { roleName: 'regen', title: '基于这条消息重新请求 AI 回答（保留旧回复为分支）' },
      { roleName: 'delete', title: '删除这条消息' }
    ];

    defs.forEach(function (def) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-action-btn';
      btn.setAttribute('data-role', def.roleName);
      btn.setAttribute('data-index', String(index));
      btn.title = def.title;
      btn.setAttribute('aria-label', def.title);
      // 纯矢量 SVG：绝不使用文字或 Emoji
      btn.innerHTML = ACTION_ICONS[def.roleName] || '';
      // 流式输出进行中禁用「重新回复」，避免并发请求
      if (def.roleName === 'regen' && isCurrentActiveChannelGenerating()) btn.disabled = true;
      bar.appendChild(btn);
    });

    var drawBtn = document.createElement('button');
    drawBtn.type = 'button'; drawBtn.className = 'msg-action-btn';
    drawBtn.title = '生成场景插画'; drawBtn.setAttribute('aria-label', drawBtn.title);
    drawBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4M14 8h2"/></svg>';
    drawBtn.onclick = function () { if (window.MyChatImageGenerator) void window.MyChatImageGenerator.triggerManualIllustration(index); };
    bar.appendChild(drawBtn);
    // ---- 多分支切换器 < 1/2 >（仅 assistant 且分支数 > 1） ----
    var session = getCurrentSession();
    var msg = session && Array.isArray(session.messages) ? session.messages[index] : null;
    if (msg && msg.role === 'assistant' && Array.isArray(msg.swipes) && msg.swipes.length > 1) {
      var swipeIndex = normalizeSwipeIndex(msg);
      var nav = document.createElement('div');
      nav.className = 'msg-swipe-nav';

      var prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'msg-swipe-btn';
      prevBtn.setAttribute('data-role', 'swipe-prev');
      prevBtn.setAttribute('data-index', String(index));
      prevBtn.title = '上一分支';
      prevBtn.setAttribute('aria-label', '上一分支');
      prevBtn.innerHTML = ACTION_ICONS['swipe-prev'];
      if (swipeIndex <= 0) prevBtn.disabled = true;

      var countEl = document.createElement('span');
      countEl.className = 'msg-swipe-count';
      countEl.textContent = (swipeIndex + 1) + ' / ' + msg.swipes.length;

      var nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'msg-swipe-btn';
      nextBtn.setAttribute('data-role', 'swipe-next');
      nextBtn.setAttribute('data-index', String(index));
      nextBtn.title = '下一分支';
      nextBtn.setAttribute('aria-label', '下一分支');
      nextBtn.innerHTML = ACTION_ICONS['swipe-next'];
      if (swipeIndex >= msg.swipes.length - 1) nextBtn.disabled = true;

      nav.appendChild(prevBtn);
      nav.appendChild(countEl);
      nav.appendChild(nextBtn);
      bar.appendChild(nav);
    }

    return bar;
  }

  /**
   * 规范化 swipeIndex：越界 / 非法值一律回落到 0
   */
  function normalizeSwipeIndex(msg) {
    if (!msg || !Array.isArray(msg.swipes) || !msg.swipes.length) return 0;
    var idx = typeof msg.swipeIndex === 'number' && isFinite(msg.swipeIndex) ? Math.round(msg.swipeIndex) : 0;
    if (idx < 0) idx = 0;
    if (idx > msg.swipes.length - 1) idx = msg.swipes.length - 1;
    return idx;
  }

  /**
   * 把「当前分支」写回顶层 content / reasoning，保证渲染 / 导出 / 正则 / buildApiMessages 全部 100% 兼容
   */
  function applySwipeToMessage(msg) {
    if (!msg || !Array.isArray(msg.swipes) || !msg.swipes.length) return;
    var idx = normalizeSwipeIndex(msg);
    msg.swipeIndex = idx;
    var branch = msg.swipes[idx] || {};
    msg.content = typeof branch.content === 'string' ? branch.content : '';
    if (branch.toolCalls) msg.toolCalls = branch.toolCalls;
    else delete msg.toolCalls;
    ['reasoning', 'nativeReasoning', 'tagReasoning', 'generationError'].forEach(function (key) {
      if (typeof branch[key] === 'string' && branch[key]) msg[key] = branch[key];
      else delete msg[key];
    });
  }

  /**
   * 切换分支：更新 swipeIndex → 同步顶层字段 → 落盘 → 原位重绘该楼层 + 刷新 Token 计数
   */
  function switchMessageSwipe(index, delta) {
    var session = getCurrentSession();
    if (!session) return;
    var msg = session.messages[index];
    if (!msg || !Array.isArray(msg.swipes) || msg.swipes.length < 2) return;

    var next = normalizeSwipeIndex(msg) + (delta < 0 ? -1 : 1);
    if (next < 0 || next > msg.swipes.length - 1) return;

    msg.swipeIndex = next;
    applySwipeToMessage(msg);
    session.updatedAt = Date.now();
    persistSessions();
    touchLastModified();
    scheduleCloudUpload();

    // 原位重绘该楼层气泡（重新执行 Markdown 渲染与 HTML 状态栏沙盒挂载）
    try {
      refreshMessageRow(index);
    } catch (err) {
      console.warn('[分支切换] 楼层重绘失败：', err);
    }
    // 分支切换会改变上下文 Token 占用，通知记忆模块刷新实时计数
    try {
      if (window.MemorySummaryModule && typeof window.MemorySummaryModule.refreshTokenMeter === 'function') {
        window.MemorySummaryModule.refreshTokenMeter();
      }
    } catch (ignoreErr) {
      /* 模块未加载时忽略 */
    }
  }

  function getPinnedMessageIds(sessionId) {
    if (!pinnedMessageIds) {
      pinnedMessageIds = Object.create(null);
      try {
        var saved = JSON.parse(localStorage.getItem(STATE_STORAGE.pinnedMessageIds));
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          Object.keys(saved).forEach(function (id) {
            if (Array.isArray(saved[id])) pinnedMessageIds[id] = saved[id].filter(function (value) { return typeof value === 'string' && value; });
          });
        }
      } catch (_) { /* 旧数据或存储不可用时以空列表开始。 */ }
    }
    return pinnedMessageIds[sessionId] || [];
  }

  function getAgentPins(sub) {
    var session = getCurrentSession();
    if (!sub || !session || getActiveSubChat(session) !== sub) return [];
    var ids = new Set(getPinnedMessageIds(session.id));
    if (!ids.size) return [];
    var pins = [];
    session.messages.forEach(function (msg, index) {
      if (!msg || !ids.has(msg.id) || msg._pending || msg.generationError ||
          (msg.role !== 'user' && msg.role !== 'assistant')) return;
      var content = typeof msg.content === 'string' ? msg.content : '';
      if (msg.role === 'assistant') content = stripLeadingThink(content);
      var chars = Array.from(content.replace(/\s+/g, ' ').trim());
      pins.push({id:msg.id, floor:index + 1, role:msg.role, summary:chars.slice(0, 40).join('') + (chars.length > 40 ? '…' : '')});
    });
    return pins;
  }

  function removeAgentPins(sub, messageId) {
    var session = getCurrentSession();
    var remove = new Set(getAgentPins(sub).filter(function (pin) {
      return messageId === undefined || pin.id === messageId;
    }).map(function (pin) { return pin.id; }));
    if (!session || !remove.size) return false;
    return savePinnedMessageIds(session.id, getPinnedMessageIds(session.id).filter(function (id) { return !remove.has(id); }));
  }

  function jumpToAgentPin(sub, messageId) {
    var pin = getAgentPins(sub).find(function (item) { return item.id === messageId; });
    if (!pin) return false;
    renderMessages({noScroll:true});
    var row = ensureMessageRendered(pin.floor - 1);
    if (!row) return false;
    var area = els.chatArea;
    userScrolledUp = true;
    area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientTop;
    return true;
  }

  function togglePinnedMessage(session, msg) {
    if (!session || !msg || msg._pending || msg.generationError || !session.messages.includes(msg)) return;
    var oldId = msg.id;
    if (!oldId) {
      msg.id = 'msg_' + genSubChatId();
      if (!writeStorageValue(SESSIONS_KEY, serializeSessions())) {
        delete msg.id;
        showToast('钉选保存失败');
        return;
      }
    }
    var ids = new Set(getPinnedMessageIds(session.id));
    if (ids.has(msg.id)) ids.delete(msg.id);
    else ids.add(msg.id);
    savePinnedMessageIds(session.id, Array.from(ids));
  }

  function savePinnedMessageIds(sessionId, ids) {
    var next = Object.assign(Object.create(null), pinnedMessageIds);
    if (ids.length) next[sessionId] = ids;
    else delete next[sessionId];
    try { localStorage.setItem(STATE_STORAGE.pinnedMessageIds, JSON.stringify(next)); }
    catch (_) { showToast('钉选保存失败'); return false; }
    pinnedMessageIds = next;
    refreshMemoryContext();
    return true;
  }

  /**
   * 构建消息气泡右上角扩展工具（单色 SVG 图标 + 自适应菜单）
   * 首个功能：从该楼层建立分支（深拷贝 #1 ~ #N 全部消息到新的内部对话）
   * 索引与 session.messages 严格一一对应，楼层号 = index + 1
   */
  function buildCornerTool(bubble, index) {
    var wrap = document.createElement('div');
    wrap.className = 'msg-corner';

    var trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'msg-corner-tool-btn';
    trigger.setAttribute('aria-haspopup', 'true');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.title = '更多工具';

    // 单色 SVG：三点竖向省略号，随按钮文字色变化
    var dotSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    dotSvg.setAttribute('viewBox', '0 0 24 24');
    dotSvg.setAttribute('width', '14');
    dotSvg.setAttribute('height', '14');
    dotSvg.setAttribute('fill', 'none');
    dotSvg.setAttribute('stroke', 'currentColor');
    dotSvg.setAttribute('stroke-width', '2');
    dotSvg.setAttribute('stroke-linecap', 'round');
    dotSvg.setAttribute('aria-hidden', 'true');
    [
      ['line', { x1: '12', y1: '5', x2: '12', y2: '5.01' }],
      ['line', { x1: '12', y1: '12', x2: '12', y2: '12.01' }],
      ['line', { x1: '12', y1: '19', x2: '12', y2: '19.01' }]
    ].forEach(function (def) {
      var el = document.createElementNS('http://www.w3.org/2000/svg', def[0]);
      Object.keys(def[1]).forEach(function (key) {
        el.setAttribute(key, def[1][key]);
      });
      dotSvg.appendChild(el);
    });
    trigger.appendChild(dotSvg);

    var menu = document.createElement('div');
    menu.className = 'msg-corner-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;

    // 菜单项：建立分支（单色 SVG 分支图标 + 文字）
    var branchBtn = document.createElement('button');
    branchBtn.type = 'button';
    branchBtn.className = 'msg-corner-item';
    branchBtn.setAttribute('role', 'menuitem');
    branchBtn.setAttribute('data-corner-role', 'branch');
    branchBtn.setAttribute('data-index', String(index));
    branchBtn.title = '把 #1 到 #' + (index + 1) + ' 楼复制到一个新的内部对话';

    var branchSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    branchSvg.setAttribute('viewBox', '0 0 24 24');
    branchSvg.setAttribute('width', '15');
    branchSvg.setAttribute('height', '15');
    branchSvg.setAttribute('fill', 'none');
    branchSvg.setAttribute('stroke', 'currentColor');
    branchSvg.setAttribute('stroke-width', '1.8');
    branchSvg.setAttribute('stroke-linecap', 'round');
    branchSvg.setAttribute('stroke-linejoin', 'round');
    branchSvg.setAttribute('aria-hidden', 'true');
    [
      ['circle', { cx: '6.5', cy: '6', r: '2.2' }],
      ['circle', { cx: '6.5', cy: '18', r: '2.2' }],
      ['circle', { cx: '17.5', cy: '12', r: '2.2' }],
      ['path', { d: 'M6.5 8.2v7.6' }],
      ['path', { d: 'M8.7 6h4.3a2.3 2.3 0 0 1 2.3 2.3v1.5' }]
    ].forEach(function (def) {
      var el = document.createElementNS('http://www.w3.org/2000/svg', def[0]);
      Object.keys(def[1]).forEach(function (key) {
        el.setAttribute(key, def[1][key]);
      });
      branchSvg.appendChild(el);
    });

    var branchLabel = document.createElement('span');
    branchLabel.textContent = '建立分支';

    branchBtn.appendChild(branchSvg);
    branchBtn.appendChild(branchLabel);
    menu.appendChild(branchBtn);

    var pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'msg-corner-item';
    pinBtn.setAttribute('role', 'menuitem');
    pinBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m15 3 6 6-4 2-3 5-3 1-4-4 1-3 5-3zM9 15l-6 6"/></svg><span></span>';
    menu.appendChild(pinBtn);
    var boundMessage = getCurrentSession()?.messages[index];
    pinBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      closeAllCornerMenus();
      togglePinnedMessage(getCurrentSession(), boundMessage);
    });

    trigger.addEventListener('click', function (event) {
      event.stopPropagation();
      var willOpen = menu.hidden;
      closeAllCornerMenus();
      if (willOpen) {
        var session = getCurrentSession();
        var pinned = session && boundMessage && getPinnedMessageIds(session.id).includes(boundMessage.id);
        pinBtn.title = pinBtn.lastElementChild.textContent = pinned ? '取消 Pin' : 'Pin 消息';
        pinBtn.disabled = !boundMessage || !!(boundMessage._pending || boundMessage.generationError);
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
      }
    });

    branchBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      closeAllCornerMenus();
      createBranchFromFloor(Number(branchBtn.getAttribute('data-index')));
    });

    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    bubble.appendChild(wrap);

    return wrap;
  }

  /**
   * 收起页面上所有消息角落菜单（点击外部 / 打开另一个菜单时调用）
   */
  function closeAllCornerMenus() {
    if (!els.chatArea) return;
    var menus = els.chatArea.querySelectorAll('.msg-corner-menu');
    for (var i = 0; i < menus.length; i++) {
      if (!menus[i].hidden) menus[i].hidden = true;
    }
    var triggers = els.chatArea.querySelectorAll('.msg-corner-tool-btn[aria-expanded="true"]');
    for (var j = 0; j < triggers.length; j++) {
      triggers[j].setAttribute('aria-expanded', 'false');
    }
  }

  /**
   * 从指定楼层建立分支：深拷贝 #1 ~ #N 楼消息到新的内部对话并切换过去
   * @param {number} index 消息在 session.messages 中的真实索引（楼层号 = index + 1）
   */
  function createBranchFromFloor(index) {
    var session = getCurrentSession();
    if (!session) return;
    if (!Array.isArray(session.messages) || index < 0 || index >= session.messages.length) return;

    captureInputDraft();
    ensureSessionSubChats(session);

    var floorNum = index + 1;
    // 深拷贝，绝不与源子对话共享消息对象引用
    var copiedMessages = JSON.parse(JSON.stringify(session.messages.slice(0, index + 1)));
    var sourceSub = getActiveSubChat(session);
    var sourceMemory = sourceSub && sourceSub.memoryData;
    var snapshots = sourceMemory && Array.isArray(sourceMemory.snapshots) ? sourceMemory.snapshots : [];
    var snapshot = snapshots.filter(function (item) { return item.cursor <= floorNum; })
      .sort(function (a, b) { return b.cursor - a.cursor || b.timestamp - a.timestamp; })[0];
    var branchMemory = createEmptyMemoryData();
    if (snapshot) {
      branchMemory.summarizedFloorCursor = snapshot.cursor;
      branchMemory.lastSummaryAt = snapshot.timestamp;
      branchMemory.overviewEntry = JSON.parse(JSON.stringify(snapshot.overviewEntry || branchMemory.overviewEntry));
      branchMemory.overviewEntry.content = snapshot.overviewContent || '';
      branchMemory.eventEntries = JSON.parse(JSON.stringify(snapshot.eventEntries || []));
      branchMemory.snapshots = JSON.parse(JSON.stringify(snapshots.filter(function (item) { return item.cursor <= snapshot.cursor; })));
    }

    // 新分支只恢复内容，不继承源通道的启用授权。
    branchMemory.enabled = false;
    branchMemory.overviewEnabled = false;
    branchMemory.overviewEntry.enabled = false;

    var inheritedParams = getSessionParams(session, getActiveSubChat(session));
    var inheritedMemoryMeta = JSON.parse(JSON.stringify(sourceSub.memoryMeta || session.memoryMeta || {}));
    inheritedMemoryMeta.autoSummary = false;
    inheritedMemoryMeta.recallBeforeSend = false;
    var newSub = {
      params: cloneChatParams(inheritedParams),
      memoryMeta: inheritedMemoryMeta,
      id: genSubChatId(),
      title: '分支 · 自 #' + floorNum + ' 楼',
      updatedAt: Date.now(),
      branchFloor: floorNum,
      memoryData: branchMemory,
      messages: copiedMessages
    };

    session.subChats.push(newSub);
    session.activeSubChatId = newSub.id;
    // session.messages 与激活子对话保持一致
    session.messages = newSub.messages;

    session.updatedAt = Date.now();
    flushSave();
    touchLastModified();
    renderSessionList();
    renderMessages();
    refreshQuickParamsPanel();
    refreshPresetButtonState();
    scheduleCloudUpload();

    refreshMemoryContext();
    if (subchatModalOpen) renderSubChatList();
    setSyncStatus('idle');
    showToast('已从 #' + floorNum + ' 楼建立新分支并切换');
  }

  /**
   * 轻量操作反馈提示（纯文字，不用彩色 Emoji）
   */
  function showToast(text, container, options) {
    var dismissible = options?.dismissible === true;
    var id = dismissible ? 'mychat-dismissible-toast' : 'mychat-toast';
    var node = document.getElementById(id);
    if (!node) {
      node = document.createElement('div');
      node.id = id;
      node.className = 'mychat-toast';
    }
    // 原生模态位于顶层，模态内的反馈复用同一个提示节点。
    var toastParent = container && container.open ? container : document.body;
    if (node.parentNode !== toastParent) toastParent.appendChild(node);
    node.textContent = text;
    clearTimeout(node._dismissTimer);
    function dismiss() {
      clearTimeout(node._dismissTimer);
      node.classList.remove('show');
      if (dismissible) node.remove();
    }
    if (dismissible) {
      node.style.bottom = '132px';
      var close = document.createElement('button');
      close.type = 'button';
      close.title = '关闭';
      close.setAttribute('aria-label', '关闭提示');
      close.style.cssText = 'pointer-events:auto;display:inline-flex;vertical-align:middle;margin-left:8px;padding:2px;border:0;background:none;color:inherit;cursor:pointer';
      close.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8m0-8l-8 8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
      close.addEventListener('click', dismiss);
      node.appendChild(close);
    }
    node.classList.add('show');
    if (!dismissible || options.durationMs !== null) {
      node._dismissTimer = setTimeout(dismiss, dismissible ? options.durationMs ?? 2000 : 2000);
    }
  }

  /**
   * 渲染用户消息正文（包一层 .msg-text，便于原位编辑时整体替换）
   * 显示前依次经过：宏变量替换 → onRender 阀门（正则 targets 含 user 时才命中）
   * 用户消息始终按纯文本显示，绝不解析 HTML，避免自伤
   */
  function renderUserBubble(bubble, msg, session) {
    if (!bubble._textBody) {
      var body = document.createElement('div');
      body.className = 'msg-text';
      bubble.appendChild(body);
      bubble._textBody = body;
    }
    var ctxSession = session || getCurrentSession();
    var text = (msg && msg.content) || '';
    // 宏替换：{{char}} / {{user}} / <BOT> / <USER>
    text = replaceMacros(text, ctxSession);
    // onRender 阀门：仅当规则 targets 命中 user 才会被改动
    var piped = runPipeline('onRender', text, { role: 'user', session: ctxSession });
    if (typeof piped === 'string') text = piped;
    bubble._textBody.textContent = text;
    if (window.MyChatImageGenerator) {
      var imageBody = bubble.querySelector('.image-gen-user-images');
      if (!imageBody) { imageBody = document.createElement('div'); imageBody.className = 'image-gen-user-images'; bubble.appendChild(imageBody); }
      imageBody.innerHTML = window.MyChatImageGenerator.renderMessageImages('', msg, ctxSession.messages.indexOf(msg), true);
    }
    if (window.MyChatAttachments) window.MyChatAttachments.renderSent(bubble, msg);
  }

  /**
   * 生成消息底部统计小字栏文本
   * - 用户消息：仅显示发送时刻 04:35
   * - AI 消息：模型标识 · 总 Token · 缓存 · 输出 · 耗时 · 时刻
   * 历史旧消息缺少 meta 时平滑降级，只显示已知字段，绝不报错
   */
  function buildMetaText(msg) {
    if (!msg) return '';
    var meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : null;

    if (msg.role === 'user') {
      return meta && meta.timeStr ? String(meta.timeStr) : '';
    }

    var parts = [];
    var modelId = meta && meta.modelId ? String(meta.modelId) : '';
    var alias = meta && meta.modelAlias ? String(meta.modelAlias) : '';

    if (modelId) {
      // 别名与真实 ID 不同时才额外展示真实 ID，避免重复啰嗦
      parts.push(alias && alias !== modelId ? alias + ' (' + modelId + ')' : modelId);
    } else if (alias) {
      parts.push(alias);
    }

    var hasNum = function (v) {
      return typeof v === 'number' && isFinite(v);
    };

    // 人民币花费固定插在 tokens 项的正前方
    if (meta && meta.costText) parts.push(String(meta.costText));
    if (meta && (hasNum(meta.inputTokens) || hasNum(meta.totalTokens))) {
      var inputTokens = hasNum(meta.inputTokens) ? meta.inputTokens : Math.max(0, meta.totalTokens - (Number(meta.outputTokens) || 0));
      parts.push(inputTokens + ' tokens');
    }
    if (meta && hasNum(meta.cachedTokens)) parts.push(meta.cachedTokens + ' cached');
    if (meta && hasNum(meta.outputTokens)) parts.push(meta.outputTokens + ' output');
    if (meta && meta.durationSec) parts.push(meta.durationSec + 's');
    if (meta && meta.timeStr) parts.push(String(meta.timeStr));

    return parts.join(' · ');
  }

  /**
   * 归一化世界书触发记录：兼容旧版「词条名字符串数组」与新版「明细对象数组」
   */
  function normalizeWbTriggeredList(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    list.forEach(function (item) {
      if (typeof item === 'string') {
        if (!item) return;
        out.push({
          bookName: '',
          entryName: item,
          matchedKey: '',
          position: '',
          depth: 0,
          content: ''
        });
        return;
      }
      if (item && typeof item === 'object') {
        out.push({
          bookName: typeof item.bookName === 'string' ? item.bookName : '',
          entryName: typeof item.entryName === 'string' ? item.entryName : '',
          matchedKey: typeof item.matchedKey === 'string' ? item.matchedKey : '',
          position: typeof item.position === 'string' ? item.position : '',
          depth: typeof item.depth === 'number' && isFinite(item.depth) ? item.depth : 0,
          content: typeof item.content === 'string' ? item.content : ''
        });
      }
    });
    return out;
  }

  /**
   * 世界书词条注入位置的中文描述
   */
  function wbPositionLabel(item) {
    if (!item || !item.position) return '未知位置';
    if (item.position === 'before_system') return '#0 之前';
    if (item.position === 'after_system') return '#0 之后';
    return '@Depth ' + item.depth;
  }

  /**
   * 构建消息底部统计小字栏元素；无可展示内容时返回 null
   * 若该条 AI 消息本轮触发了世界书词条，额外渲染可点击的「已触发世界书: N 条」标签
   * @param {object} msg 消息对象
   * @param {number} [msgIndex] 该消息在 session.messages 中的真实下标（用于打开明细弹窗）
   */
  function buildMetaBar(msg, msgIndex) {
    var text = buildMetaText(msg);
    var meta = msg && msg.meta && typeof msg.meta === 'object' ? msg.meta : null;
    var wbList = normalizeWbTriggeredList(meta ? meta.triggeredWorldbooks : null);

    var memList = meta && Array.isArray(meta.injectedMemoryDocs) ? meta.injectedMemoryDocs : [];
    if (!text && wbList.length === 0 && memList.length === 0) return null;

    var bar = document.createElement('div');
    bar.className = 'msg-meta';

    if (text) {
      var textEl = document.createElement('span');
      textEl.className = 'msg-meta-text';
      textEl.textContent = text;
      textEl.title = text;
      bar.appendChild(textEl);
    }

    if (wbList.length > 0) {
      var wbBadge = document.createElement('button');
      wbBadge.type = 'button';
      wbBadge.className = 'wb-trigger-badge';
      wbBadge.textContent = '已触发世界书: ' + wbList.length + ' 条 ▾';
      wbBadge.title = '点击查看本轮命中的世界书词条明细';
      if (typeof msgIndex === 'number') wbBadge.setAttribute('data-msg-index', String(msgIndex));
      bar.appendChild(wbBadge);
    }
    if (memList.length > 0) {
      var memBadge = document.createElement('button');
      memBadge.type = 'button';
      memBadge.className = 'wb-trigger-badge mem-doc-badge';
      memBadge.textContent = '已注入记忆库文档: ' + memList.length + ' 条 ▾';
      memBadge.title = '点击查看本轮注入的记忆库主题文档明细';
      if (typeof msgIndex === 'number') memBadge.setAttribute('data-msg-index', String(msgIndex));
      bar.appendChild(memBadge);
    }

    return bar;
  }

  // === [ANCHOR: WB_TRIGGER_DETAIL] 世界书触发与记忆库文档注入明细弹窗 ===

  /**
   * @param {number} msgIndex 消息在 session.messages 中的真实下标
   * @param {boolean} [isMemory] 是否展示 5.0 文档快照
   */
  function openWbTriggeredDetail(msgIndex, isMemory) {
    if (!els.wbDetailModal || !els.wbDetailList) return;
    var session = getCurrentSession();
    var msg = session && session.messages[msgIndex];
    var meta = msg && msg.meta && typeof msg.meta === 'object' ? msg.meta : null;
    var list = isMemory ? normalizeInjectedMemoryDocs(meta && meta.injectedMemoryDocs)
      : normalizeWbTriggeredList(meta ? meta.triggeredWorldbooks : null);
    if (els.wbDetailTitle) els.wbDetailTitle.textContent = isMemory ? '记忆库文档注入明细' : '世界书触发明细';

    els.wbDetailList.innerHTML = '';
    if (!list.length) {
      var empty = document.createElement('div');
      empty.className = 'wb-detail-empty';
      empty.textContent = isMemory ? '本轮未注入记忆库文档' : '本轮没有通过关键词命中的世界书词条（常驻条目不计入统计）。';
      els.wbDetailList.appendChild(empty);
    }

    list.forEach(function (item, idx) {
      var card = document.createElement('div');
      card.className = 'wb-detail-item';
      card.setAttribute('data-detail-index', String(idx));

      var head = document.createElement('button');
      head.type = 'button';
      head.className = 'wb-detail-head';
      head.setAttribute('data-role', 'toggle-detail');

      var titleWrap = document.createElement('div');
      titleWrap.className = 'wb-detail-title-wrap';

      var title = document.createElement('span');
      title.className = 'wb-detail-title';
      var subParts = [];
      if (isMemory) {
        title.textContent = (item.category ? '[' + item.category + '] ' : '') + item.title;
        subParts.push('注入位置：@Depth 1');
        if (item.reason) subParts.push('命中原因：' + item.reason);
      } else {
        title.textContent = (item.bookName ? '[' + item.bookName + '] ' : '') + (item.entryName || '未命名词条');
        if (item.matchedKey) subParts.push('命中词：' + item.matchedKey);
        subParts.push('注入位置：' + wbPositionLabel(item));
      }
      titleWrap.appendChild(title);
      var sub = document.createElement('span');
      sub.className = 'wb-detail-sub-line';
      sub.textContent = subParts.join(' · ');
      titleWrap.appendChild(sub);

      var caret = document.createElement('span');
      caret.className = 'wb-detail-caret';
      caret.textContent = '▾';

      head.appendChild(titleWrap);
      head.appendChild(caret);

      var body = document.createElement('div');
      body.className = 'wb-detail-content';
      body.textContent = isMemory ? item.content : (item.content || '（该词条内容为空）');

      card.appendChild(head);
      card.appendChild(body);
      els.wbDetailList.appendChild(card);
    });

    if (els.wbDetailSub) {
      els.wbDetailSub.textContent = isMemory
        ? '本轮共注入 ' + list.length + ' 篇主题文档，点击条目可展开注入内容'
        : list.length
        ? '本轮共命中 ' + list.length + ' 条关键词词条，点击条目可展开注入内容（常驻条目不计入统计）'
        : '本轮没有通过关键词命中的词条（常驻条目不计入统计）';
    }
    if (els.wbDetailFoot) {
      els.wbDetailFoot.textContent = isMemory ? '共 ' + list.length + ' 篇'
        : list.length ? '共 ' + list.length + ' 条' : '无命中词条';
    }

    els.wbDetailModal.classList.add('show');
    els.wbDetailModal.setAttribute('aria-hidden', 'false');
  }

  /**
   * 关闭世界书触发明细弹窗
   */
  function closeWbTriggeredDetail() {
    if (!els.wbDetailModal) return;
    blurInside(els.wbDetailModal);
    els.wbDetailModal.classList.remove('show');
    els.wbDetailModal.setAttribute('aria-hidden', 'true');
  }

  /**
   * 构建一整条消息行（含操作栏与统计栏），索引写入 data-index 供操作逻辑定位
   */
  function createMessageRow(msg, index) {
    var session = getCurrentSession();
    var row = document.createElement('div');
    row.className = 'msg ' + (msg.role === 'user' ? 'msg-user' : 'msg-ai');
    row._message = msg;
    row._renderStamp = messageRenderStamp(msg);
    row.setAttribute('data-index', String(index));
    row.setAttribute('data-role', msg.role);

    // 楼层标号：数组下标 + 1（#0 保留给系统提示词层）
    var floorNum = index + 1;
    row.setAttribute('data-floor', String(floorNum));
    row.setAttribute('data-msg-index', String(index));
    var checkboxWrap = document.createElement('label');
    checkboxWrap.className = 'msg-batch-checkbox-wrap';
    checkboxWrap.title = '勾选楼层（支持 Shift 连选）';
    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'msg-select-checkbox';
    checkboxWrap.appendChild(checkbox);
    row.appendChild(checkboxWrap);
    syncMsgBatchRow(row, index);

    // 头像 + 气泡 + 名称的水平容器（用户消息头像在右侧）
    var line = document.createElement('div');
    line.className = 'msg-line';

    var avatarHtml = buildMessageAvatarHtml(session, msg);

    var avatarEl = document.createElement('div');
    avatarEl.className = 'msg-avatar';
    avatarEl.innerHTML = avatarHtml;

    var mainWrap = document.createElement('div');
    mainWrap.className = 'msg-main';

    // 气泡上方的发言人名称
    var nameText = buildMessageNameText(session, msg);
    if (nameText) {
      var nameEl = document.createElement('div');
      nameEl.className = 'msg-speaker';
      nameEl.textContent = nameText;
      mainWrap.appendChild(nameEl);
    }

    var bubble = document.createElement('div');
    bubble.className = 'bubble';

    // 楼层徽章置于气泡内容最顶部
    var floorBadge = document.createElement('span');
    floorBadge.className = 'msg-floor-badge';
    floorBadge.textContent = '#' + floorNum;
    floorBadge.title = '第 ' + floorNum + ' 层';
    bubble.appendChild(floorBadge);

    if (msg.role === 'user') {
      renderUserBubble(bubble, msg);
    } else {
      renderAssistantBubble(bubble, msg, false);
      var displayedResponse = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes[normalizeSwipeIndex(msg)] : msg;
      mountToolTraceBubble(bubble, displayedResponse.toolCalls || displayedResponse.tool_calls, agentToolTraces.get(displayedResponse));
      if (msg.generationError) bubble.appendChild(buildGenerationError(msg.generationError, session, getActiveSubChatId(session), session.messages, msg));
    }

    if (msg.role === 'user') mountToolTraceBubble(bubble, msg.toolCalls || msg.tool_calls);
    // 操作栏固定在气泡内容最底部
    bubble.appendChild(buildActionsBar(index));

    // 气泡右上角扩展工具（复制 / 编辑等原有操作栏保持完全不变）
    buildCornerTool(bubble, index);

    mainWrap.appendChild(bubble);

    if (msg.role === 'user') {
      line.appendChild(mainWrap);
      line.appendChild(avatarEl);
    } else {
      line.appendChild(avatarEl);
      line.appendChild(mainWrap);
    }
    row.appendChild(line);

    // 统计小字栏位于气泡下方，默认常驻显示（传入真实下标以支持世界书明细弹窗）
    var metaBar = buildMetaBar(msg, index);
    if (metaBar) row.appendChild(metaBar);

    return row;
  }

  /**
   * 消息头像 HTML（AI 用角色头像，用户用用户头像；缺省则为名称首字徽章）
   */
  function buildMessageAvatarHtml(session, msg) {
    if (!msg) return '';
    if (msg.role === 'user') {
      var userName = (session && session.userName) || '我';
      return renderAvatarHtml(session ? session.userAvatar : '', userName, 'avatar-md');
    }
    var charName = (session && session.charName) || 'AI';
    return renderAvatarHtml(session ? session.avatar : '', charName, 'avatar-md');
  }

  /**
   * 消息发言人名称文本（无角色设置时返回空字符串，保持界面极简）
   */
  function buildMessageNameText(session, msg) {
    if (!msg) return '';
    if (msg.role === 'user') return (session && session.userName) || '';
    return (session && session.charName) || '';
  }

  /**
   * 局部刷新单条消息：用最新数据重建该行（编辑保存 / 取消后调用）
   */
  function refreshMessageRow(index) {
    var session = getCurrentSession();
    var msg = session && session.messages[index];
    var row = findMessageRow(index);
    if (!msg || !row || !row.parentNode) return;
    var top = els.chatArea.scrollTop;
    els.chatArea._holdScroll = true;
    if (els.chatArea._messageResizeObserver) els.chatArea._messageResizeObserver.unobserve(row);
    var replacement = createMessageRow(msg, index);
    row.parentNode.replaceChild(replacement, row);
    bindRenderedMessage(replacement, session, msg);
    els.chatArea.scrollTop = top;
  }

  /**
   * 构建 #0 系统提示词层节点
   * - 始终位于聊天流最顶部，随内容自然滚动（绝不 sticky 吸顶）
   * - 内容来自当前会话绑定预设下「已开启且非空」的模块拼接结果
   */
  function createSystemFloorRow(session) {
    var preset = getSubChatPreset(session);
    var enabledCount = 0;
    if (preset && Array.isArray(preset.modules)) {
      preset.modules.forEach(function (mod) {
        if (!mod || mod.enabled !== true) return;
        if (typeof mod.content !== 'string' || !mod.content.trim()) return;
        enabledCount++;
      });
    }
    var promptText = preset ? buildPresetSystemPrompt(preset) : '';

    var row = document.createElement('div');
    row.className = 'msg-row system-floor-row';
    row.setAttribute('data-floor', '0');

    var card = document.createElement('div');
    card.className = 'system-floor-card';

    var head = document.createElement('div');
    head.className = 'system-floor-head';

    var badge = document.createElement('span');
    badge.className = 'msg-floor-badge';
    badge.textContent = '#0';
    badge.title = '第 0 层：系统提示词';

    // 专属单色 SVG 图标（终端 / 指令芯片线条），严禁使用彩色 Emoji
    var icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'system-floor-icon');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('width', '15');
    icon.setAttribute('height', '15');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '1.8');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    icon.setAttribute('aria-hidden', 'true');
    [
      ['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '2.4' }],
      ['rect', { x: '10', y: '10', width: '4', height: '4', rx: '1' }],
      ['line', { x1: '9.5', y1: '3.5', x2: '9.5', y2: '6.5' }],
      ['line', { x1: '14.5', y1: '3.5', x2: '14.5', y2: '6.5' }],
      ['line', { x1: '9.5', y1: '17.5', x2: '9.5', y2: '20.5' }],
      ['line', { x1: '14.5', y1: '17.5', x2: '14.5', y2: '20.5' }],
      ['line', { x1: '3.5', y1: '9.5', x2: '6.5', y2: '9.5' }],
      ['line', { x1: '3.5', y1: '14.5', x2: '6.5', y2: '14.5' }],
      ['line', { x1: '17.5', y1: '9.5', x2: '20.5', y2: '9.5' }],
      ['line', { x1: '17.5', y1: '14.5', x2: '20.5', y2: '14.5' }]
    ].forEach(function (def) {
      var el = document.createElementNS('http://www.w3.org/2000/svg', def[0]);
      Object.keys(def[1]).forEach(function (key) {
        el.setAttribute(key, def[1][key]);
      });
      icon.appendChild(el);
    });

    var title = document.createElement('span');
    title.className = 'system-floor-title';
    if (preset) {
      title.textContent =
        '系统提示词 · ' + (preset.name || '未命名预设') + '（已启用 ' + enabledCount + ' 个模块）';
    } else {
      title.textContent = '系统提示词 · 未启用预设';
    }

    var actions = document.createElement('div');
    actions.className = 'system-floor-actions';

    // 展开 / 收起内容：仅在「已启用预设且拼接结果非空」时出现
    var preview = null;
    if (preset && promptText) {
      var toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'system-floor-btn';
      toggleBtn.setAttribute('data-role', 'toggle-preview');
      preview = document.createElement('div');
      preview.className = 'system-floor-preview';
      preview.textContent = promptText;
      preview.hidden = !systemFloorExpanded;

      toggleBtn.textContent = systemFloorExpanded ? '收起内容' : '展开内容';
      toggleBtn.addEventListener('click', function () {
        systemFloorExpanded = !systemFloorExpanded;
        preview.hidden = !systemFloorExpanded;
        toggleBtn.textContent = systemFloorExpanded ? '收起内容' : '展开内容';
        // 展开后让用户能立刻看到预览内容
        if (systemFloorExpanded && preview.scrollIntoView) {
          preview.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });
      actions.appendChild(toggleBtn);
    }

    // 配置预设：直接打开系统提示词预设管理弹窗
    var configBtn = document.createElement('button');
    configBtn.type = 'button';
    configBtn.className = 'system-floor-btn';
    configBtn.setAttribute('data-role', 'config-preset');
    configBtn.textContent = '配置预设';
    configBtn.addEventListener('click', function () {
      openPresetModal();
    });
    actions.appendChild(configBtn);

    head.appendChild(badge);
    head.appendChild(icon);
    head.appendChild(title);
    head.appendChild(actions);

    card.appendChild(head);
    if (preview) card.appendChild(preview);
    row.appendChild(card);

    return row;
  }

  /**
   * 根据当前会话重绘整个消息区（切换会话 / 删除消息后调用）
   * @param {object} [options] 可选配置
   * @param {boolean} [options.keepScroll] 为 true 时不强制滚到底部（中间楼层重答时使用）
   * @param {boolean} [options.noScroll] 为 true 时完全不做任何滚动处理（搜索跳转接管定位）
   * @param {number}  [options.focusIndex] 重绘后希望保持可见的消息真实索引
   */
  // 仅为显示窗口状态，绝不能用于上下文、世界书或 Token 的消息裁剪。
  var renderedStartIndex = 0;

  function messageRenderStamp(msg) {
    var imageStamp = (msg.generatedImages || []).map(function (image) { return [image.id, image.timestamp, image.prompt, image.size]; });
    return JSON.stringify([msg.role, msg.content, msg.reasoning, msg.nativeReasoning, msg.tagReasoning, msg.generationError, msg.meta, msg.attachments, msg.swipeIndex, msg.swipes, msg._pending, imageStamp, msg.toolCalls, msg.tool_calls]);
  }

  function bindRenderedMessage(row, session, msg) {
    if (els.chatArea._messageResizeObserver) els.chatArea._messageResizeObserver.observe(row);
    var agent = window.MyChatAgent;
    if (agent && agent.mountTodoCard && msg.role === 'assistant') {
      var response = Array.isArray(msg.swipes) && msg.swipes.length ? msg.swipes[normalizeSwipeIndex(msg)] : msg;
      agent.mountTodoCard(row.querySelector('.bubble'), getActiveSubChat(session), msg, response);
    }
    var task = activeGenerationMap.get(generationKey(session.id, getActiveSubChatId(session)));
    if (!task || task.finished || task.assistantMsg !== msg) return;
    var bubble = row.querySelector('.bubble');
    if (task.bubbleRefs === bubble) return;
    task.bubbleRefs = bubble;
    if (task.bindBubble) task.bindBubble(bubble);
    bubble._finalized = false;
    if (task.isViewingTarget && !task.isViewingTarget()) {
      bubble.classList.remove('streaming');
      return;
    }
    ensureBubbleParts(bubble);
    bubble.classList.toggle('streaming', task.isStreamMode);
    if (task.latestRender) renderAssistantBubble(bubble, task.latestRender, task.isStreamMode);
    else if (task.waitText) {
      bubble._mdBody.style.display = '';
      bubble._mdBody.textContent = task.waitText;
    }
    if (task.approvalCard) mountAgentApprovalCard(bubble, task.approvalCard);
  }

  function updateMessageRowIndex(row, index) {
    syncMsgBatchRow(row, index);
    if (Number(row.dataset.index) === index) return;
    row.dataset.index = String(index);
    row.dataset.msgIndex = String(index);
    row.dataset.floor = String(index + 1);
    var badge = row.querySelector('.msg-floor-badge');
    if (badge) { badge.textContent = '#' + (index + 1); badge.title = '第 ' + (index + 1) + ' 层'; }
    row.querySelectorAll('[data-index]').forEach(function (node) { node.dataset.index = String(index); });
    row.querySelectorAll('[data-msg-index]').forEach(function (node) { node.dataset.msgIndex = String(index); });
    var branch = row.querySelector('[data-corner-role="branch"]');
    if (branch) branch.title = '把 #1 到 #' + (index + 1) + ' 楼复制到一个新的内部对话';
  }

  function prependMessageRows(newStartIndex) {
    var area = els.chatArea, session = getCurrentSession();
    if (!area || !session || newStartIndex >= renderedStartIndex ||
        area._renderChannel !== generationKey(session.id, getActiveSubChatId(session))) return;
    var prevScrollHeight = area.scrollHeight, prevScrollTop = area.scrollTop;
    var fragment = document.createDocumentFragment();
    for (var index = newStartIndex; index < renderedStartIndex; index++) {
      var msg = session.messages[index];
      if (!isMessageVisible(msg)) continue;
      var row = createMessageRow(msg, index);
      fragment.appendChild(row);
      bindRenderedMessage(row, session, msg);
    }
    area._holdScroll = true;
    userScrolledUp = true;
    area.insertBefore(fragment, area.firstChild);
    renderedStartIndex = newStartIndex;
    area.scrollTop = prevScrollTop + (area.scrollHeight - prevScrollHeight);
    area._lastScrollTop = area.scrollTop;
  }

  function ensureMessageRendered(index) {
    var session = getCurrentSession();
    if (!session || !Number.isInteger(index) || index < 0 || index >= session.messages.length) return null;
    if (index < renderedStartIndex) prependMessageRows(Math.max(0, index - 5));
    return findMessageRow(index);
  }

  function renderMessages(options) {
    applyChatAppearance();
    window.dispatchEvent(new Event('mychat-pins-changed'));
    refreshCurrentChatTitle();
    if (!els.chatArea) return;
    var opts = options && typeof options === 'object' ? options : {};
    var currentSession = getCurrentSession();
    var channel = currentSession ? generationKey(currentSession.id, getActiveSubChatId(currentSession)) : '';
    var changedChannel = els.chatArea._renderChannel !== channel;
    if (isMsgBatchMode && (!currentSession || !msgBatchScope || msgBatchScope.session !== currentSession ||
        msgBatchScope.subId !== getActiveSubChatId(currentSession) || msgBatchScope.messages !== currentSession.messages)) setMsgBatchMode(false);
    syncMsgBatchUI();
    var renderToken = {};
    els.chatArea._renderToken = renderToken;
    var wasAtBottom = !userScrolledUp;
    var keepScroll = opts.keepScroll === true || (!changedChannel && !wasAtBottom);
    els.chatArea._renderChannel = channel;
    els.chatArea._holdScroll = keepScroll || opts.noScroll === true;
    // 图片、字体与沙盒异步撑高后，仍按用户当前的跟随意愿校准真实底部。
    if (!els.chatArea._messageResizeObserver && window.ResizeObserver) {
      els.chatArea._messageResizeObserver = new ResizeObserver(function () {
        if (messageResizeRaf) cancelAnimationFrame(messageResizeRaf);
        messageResizeRaf = requestAnimationFrame(function () {
          messageResizeRaf = 0;
          if (!window.isResizingWindow) scrollToBottom();
        });
      });
    }
    var noScroll = opts.noScroll === true;
    var prevScrollTop = els.chatArea.scrollTop;
    if (changedChannel) {
      if (els.chatArea._messageResizeObserver) els.chatArea._messageResizeObserver.disconnect();
      activeGenerationMap.forEach(function (task) {
        if (task.bubbleRefs) task.bubbleRefs._finalized = true;
        task.bubbleRefs = null;
      });
      // 仅切换通道时卸载旧窗口，同通道始终增量更新。
      els.chatArea.replaceChildren();
    }
    syncStreamingUiState();

    var session = getCurrentSession();
    // 渲染前确保子对话结构完好，messages 指向激活子对话（历史数据自动兼容）
    if (session) ensureSessionSubChats(session);
    renderAgentParentLink(session);
    // 所有重绘入口均同步当前上下文，空会话和提前返回也不能漏刷新。
    refreshMemoryContext();
    var messages = session ? session.messages : [];
    var rendered = 0;

    // #0 系统提示词层已迁移到顶部导航栏的一站式控制台，聊天流从 #1 开始

    var existing = new Map();
    var indices = new Map();
    messages.forEach(function (msg, index) { indices.set(msg, index); });
    // 临时错误与历史遗留空气泡没有消息真源，每次重绘统一回收。
    els.chatArea.querySelectorAll('.msg').forEach(function (row) {
      if (!row._message) row.remove();
    });
    var oldRows = Array.from(els.chatArea.querySelectorAll('.msg[data-index]'));
    if (changedChannel) renderedStartIndex = Math.max(0, messages.length - 10);
    else if (oldRows.length) {
      // 增删中间层时以首个仍存活对象为窗口边界，避免数组移位漏层。
      var firstSurvivor = oldRows.find(function (row) { return indices.has(row._message); });
      renderedStartIndex = firstSurvivor ? Math.min(renderedStartIndex, indices.get(firstSurvivor._message)) : Math.min(renderedStartIndex, messages.length);
    }
    oldRows.forEach(function (row) {
      var index = indices.get(row._message);
      if (index === undefined || index < renderedStartIndex || !isMessageVisible(row._message)) {
        if (els.chatArea._messageResizeObserver) els.chatArea._messageResizeObserver.unobserve(row);
        row.remove();
      } else existing.set(row._message, row);
    });
    hideEmptyTip();
    var cursor = els.chatArea.firstChild;
    for (var index = renderedStartIndex; index < messages.length; index++) {
      var msg = messages[index];
      if (!isMessageVisible(msg)) continue;
      rendered++;
      var row = existing.get(msg);
      if (row && (opts.refreshRows === true || row._renderStamp !== messageRenderStamp(msg))) {
        var replacement = createMessageRow(msg, index);
        if (els.chatArea._messageResizeObserver) els.chatArea._messageResizeObserver.unobserve(row);
        if (cursor === row) cursor = replacement;
        row.replaceWith(replacement);
        row = replacement;
      }
      if (!row) row = createMessageRow(msg, index);
      updateMessageRowIndex(row, index);
      if (row !== cursor) els.chatArea.insertBefore(row, cursor);
      cursor = row.nextSibling;
      bindRenderedMessage(row, session, msg);
    }

    var workflowRun = pendingWorkflows.get(channel);
    if (workflowRun) renderWorkflowProgress(workflowRun);
    if (!session || (rendered === 0 && renderedStartIndex === 0)) {
      els.chatArea.appendChild(createEmptyTip());
      return;
    }

    // 搜索跳转：由 jumpToSearchResult 自己负责平滑定位与高亮
    if (noScroll) return;

    // 中间楼层重答：保持当前位置，仅在目标楼层跑出视口时才把它带回视野中心
    if (keepScroll) {
      // innerHTML 清空会把 scrollTop 归零，先还原到重绘前的滚动位置再判断可见性
      els.chatArea.scrollTop = prevScrollTop;
      els.chatArea._lastScrollTop = els.chatArea.scrollTop;
      captureResizeAnchor();
      return;
    }

    // 首屏先挂载尾部十层，下一帧按实际高度补齐；令牌阻止旧帧干扰新渲染。
    if (changedChannel) requestAnimationFrame(ensureViewportFilled);

    function ensureViewportFilled() {
      var chatContainer = els.chatArea;
      if (chatContainer._renderToken !== renderToken || chatContainer._renderChannel !== channel ||
          getCurrentSession() !== session || session.messages !== messages) return;
      if (chatContainer.scrollHeight <= chatContainer.clientHeight + 120 && renderedStartIndex > 0) {
        prependMessageRows(Math.max(0, renderedStartIndex - 10));
        requestAnimationFrame(ensureViewportFilled);
        return;
      }
      // 自动补齐全部完成后统一置底，并恢复正常的滚动跟随。
      chatContainer._holdScroll = false;
      userScrolledUp = false;
      chatContainer.scrollTop = chatContainer.scrollHeight;
      chatContainer._lastScrollTop = chatContainer.scrollTop;
    }

    // 立即置底避免首帧闪动；自动补齐结束后再按最终高度校准。
    els.chatArea.style.scrollBehavior = 'auto';
    forceScrollToBottom();
    els.chatArea._lastScrollTop = els.chatArea.scrollTop;
    els.chatArea.style.scrollBehavior = '';
  }

  /**
   * 构建思维链折叠卡（<details>）
   */
  function buildCotBox(isPreset) {
    var details = document.createElement('details');
    details.className = 'cot-box';

    var summary = document.createElement('summary');
    summary.className = 'cot-summary';
    summary.textContent = isPreset ? '💡 预设思考过程 (点击展开/收起)' : '💡 深度思考过程 (点击展开/收起)';

    var content = document.createElement('div');
    content.className = 'cot-content md-body';

    details.appendChild(summary);
    details.appendChild(content);
    summary.addEventListener('click', function () {
      details.dataset.userToggled = 'true';
    });

    details._content = content;
    return details;
  }

  /**
   * 确保气泡内部结构就绪：思维链折叠卡 + Markdown 正文容器
   */
  function ensureBubbleParts(bubble) {
    if (bubble._mdBody) return;

    var nativeCot = buildCotBox(false);
    var tagCot = buildCotBox(true);
    var mdBody = document.createElement('div');
    mdBody.className = 'md-body';

    bubble.appendChild(nativeCot);
    bubble.appendChild(tagCot);
    bubble.appendChild(mdBody);

    bubble._cot = nativeCot;
    bubble._cotContent = nativeCot._content;
    bubble._nativeCot = nativeCot;
    bubble._tagCot = tagCot;
    bubble._mdBody = mdBody;
  }

  // 工具过程仅存内存，按回复分支关联，不进入会话、正文渲染管道或云同步。
  var agentToolTraces = new WeakMap(); // 仅保留原有的页内折叠预览，不用于持久化。

  function getToolTraceVisual(name) {
    switch (name) {
      case 'search_files': return ['搜索', 'M11 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m-1 3 4 4'];
      case 'read_file': return ['读取', 'M4 2h5l3 3v9H4zM6 8h4m-4 3h4'];
      case 'list_files': return ['列目录', 'M2 4h5l2 2h5v7H2z'];
      case 'write_file': return ['写入', 'm3 10 7-7 3 3-7 7H3z'];
      case 'list_notes': return ['查看文档列表', 'M3 3h10M3 8h10M3 13h10'];
      case 'read_note': return ['读取文档内容', 'M4 2h5l3 3v9H4zM6 8h4m-4 3h4'];
      case 'write_note': return ['写入或追加文档', 'm3 10 7-7 3 3-7 7H3z'];
      case 'delete_note': return ['删除文档', 'M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10'];
      case 'replace_in_file': return ['替换', 'M2 5h11l-3-3m4 9H3l3 3'];
      case 'run_command': return ['执行命令', 'm3 4 4 4-4 4m5 0h5'];
      case 'delegate_subtask': return ['派发子任务', 'M4 2v11m0-5h8m-3-3 3 3-3 3'];
      case 'mcp_tool': return ['调用 MCP', 'M6 2v4m4-4v4M4 6h8v2a4 4 0 0 1-8 0zm4 6v3'];
      default: return ['工具调用', 'm8 2 6 6-6 6-6-6z'];
    }
  }

  function summarizeToolCall(call, mcp) {
    if (!call || typeof call !== 'object') return null;
    var name = call.function?.name || call.name;
    if (typeof name !== 'string' || !name) return null;
    if (mcp) return { name: 'mcp_tool', target: [mcp.serverName, mcp.toolName].map(function (part) {
      return part.replace(/\s+/g, ' ').trim().slice(0, 128);
    }).join(' / ') };
    if (name === 'mcp_tool') return { name: name, target: typeof call.target === 'string' ? call.target.slice(0, 259) : '' };
    if (getToolTraceVisual(name)[0] === '工具调用') return { name: 'unknown', target: '' };
    var args = call.function?.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = null; } }
    var target = call.target;
    if (args && typeof args === 'object') {
      if (name === 'search_files') target = '工作区';
      else if (name === 'list_files') target = args.dirPath || '.';
      else if (/^(?:list_notes|read_note|write_note|delete_note)$/.test(name)) target = typeof args.title === 'string' ? args.title : (args.scope === 'global' ? '全局共享' : '当前对话');
      else if (name === 'delegate_subtask') target = args.mode === 'code' ? 'Code' : 'Ask';
      else target = args.filePath || args.path;
    }
    target = typeof target === 'string' && name !== 'run_command' ? target.trim() : '';
    if (/^(?:read_file|list_files|write_file|replace_in_file)$/.test(name)) {
      target = target.split(/[\\/]/).filter(Boolean).pop() || target;
      var line = args?.line || args?.startLine;
      if (target && Number.isSafeInteger(line) && line > 0) target += ':' + line;
    }
    var trace = { name: name, target: target.replace(/\s+/g, ' ').slice(0, 120) };
    if (name === 'delegate_subtask' && typeof call.subChatId === 'string' && call.subChatId.trim()) {
      trace.subChatId = call.subChatId;
    }
    return trace;
  }

  function normalizeMessageToolCalls(msg) {
    var calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : msg.tool_calls;
    delete msg.tool_calls;
    var traces = Array.isArray(calls) ? calls.map(function (call) { return summarizeToolCall(call); }).filter(Boolean) : [];
    if (traces.length) msg.toolCalls = traces;
    else delete msg.toolCalls;
  }

  function mountToolTraceBubble(messageEl, toolCalls, records) {
    if (!Array.isArray(toolCalls) || !toolCalls.length) return;
    var group = messageEl._agentToolTraces;
    if (!group || group.parentNode !== messageEl) {
      group = messageEl._agentToolTraces = document.createElement('div');
      group.className = 'agent-tool-traces';
      var cot = messageEl._nativeCot;
      messageEl.insertBefore(group, cot && cot.parentNode === messageEl ? cot : messageEl.firstChild);
    }
    toolCalls.slice(group.childElementCount).forEach(function (call) {
      var trace = summarizeToolCall(call);
      if (!trace) return;
      var record = records && records[group.childElementCount];
      var item = document.createElement(record ? 'details' : 'div');
      item.className = 'agent-tool-trace';
      var label = document.createElement(record ? 'summary' : 'div');
      label.className = 'agent-tool-trace-label';
      var visual = getToolTraceVisual(trace.name);
      label.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="' + visual[1] + '" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      var action = document.createElement('span');
      action.textContent = visual[0];
      label.appendChild(action);
      if (trace.target) {
        var target = document.createElement('span');
        target.className = 'agent-tool-trace-target';
        target.title = target.textContent = trace.target;
        label.appendChild(target);
      }
      item.appendChild(label);
      if (record) {
        var preview = document.createElement('pre');
        preview.textContent = '参数：' + record.args + '\n返回：' + record.result;
        item.appendChild(preview);
      }
      group.appendChild(item);
      if (trace.subChatId) restoreAgentSubtaskCard(messageEl, trace.subChatId);
    });
  }

  function mountAgentApprovalCard(bubble, card) {
    if (!bubble || !card) return;
    var anchor = bubble._agentToolTraces && bubble._agentToolTraces.parentNode === bubble
      ? bubble._agentToolTraces.nextSibling
      : (bubble._nativeCot && bubble._nativeCot.parentNode === bubble ? bubble._nativeCot : bubble.firstChild);
    bubble.insertBefore(card, anchor);
    bubble._agentApprovalCard = card;
  }

  function updateAgentApprovalCard(card, state, statusText) {
    if (!card) return;
    card.dataset.state = state;
    var badge = card.querySelector('.agent-approval-status');
    if (badge) badge.textContent = statusText || '';
    var actions = card.querySelector('.agent-approval-actions');
    if (actions && state !== 'pending') {
      actions.querySelectorAll('button').forEach(function (btn) { btn.disabled = true; });
    }
  }

  function createAgentApprovalCard(meta, onApprove, onReject) {
    var card = document.createElement('div');
    card.className = 'agent-approval-card';
    card.dataset.state = 'pending';

    var head = document.createElement('div');
    head.className = 'agent-approval-head';
    var titleWrap = document.createElement('span');
    titleWrap.className = 'agent-approval-title';
    titleWrap.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3z"/><path d="M12 8v4m0 4h.01"/></svg>';
    var labelEl = document.createElement('span');
    labelEl.textContent = meta && meta.label ? meta.label : '待确认操作';
    titleWrap.appendChild(labelEl);

    var statusEl = document.createElement('span');
    statusEl.className = 'agent-approval-status';
    statusEl.textContent = '待确认';
    head.append(titleWrap, statusEl);
    card.appendChild(head);

    if (meta && meta.summary) {
      var summary = document.createElement('div');
      summary.className = 'agent-approval-summary';
      summary.textContent = meta.summary;
      summary.title = meta.summary;
      card.appendChild(summary);
    }

    if (meta && meta.detail) {
      var details = document.createElement('details');
      details.className = 'agent-approval-detail';
      var dtSum = document.createElement('summary');
      dtSum.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m6 4 4 4-4 4" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>查看内容</span>';
      var pre = document.createElement('pre');
      pre.textContent = meta.detail.length > 4000 ? meta.detail.slice(0, 4000) + '\n…（已截断）' : meta.detail;
      details.append(dtSum, pre);
      card.appendChild(details);
    }

    var actions = document.createElement('div');
    actions.className = 'agent-approval-actions';

    var approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'agent-approval-btn is-approve';
    approveBtn.dataset.approvalAction = 'approve';
    approveBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><span>允许执行</span>';
    approveBtn.onclick = onApprove;

    var rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'agent-approval-btn is-reject';
    rejectBtn.dataset.approvalAction = 'reject';
    rejectBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg><span>拒绝</span>';
    rejectBtn.onclick = onReject;

    actions.append(approveBtn, rejectBtn);
    card.appendChild(actions);
    return card;
  }

  function requestAgentApproval(task, meta, getBubble, signal) {
    if (signal && signal.aborted) return Promise.resolve({ decision: 'aborted', card: null });
    return new Promise(function (resolve) {
      var settled = false;
      var card = null;
      function finish(decision) {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ decision: decision, card: card });
      }
      function onAbort() {
        updateAgentApprovalCard(card, 'aborted', '已取消');
        finish('aborted');
      }
      card = createAgentApprovalCard(
        meta,
        function () {
          updateAgentApprovalCard(card, 'running', '执行中');
          finish('approved');
        },
        function () {
          updateAgentApprovalCard(card, 'rejected', '已拒绝');
          finish('rejected');
        }
      );
      task.approvalCard = card;
      var hostBubble = typeof getBubble === 'function' ? getBubble() : null;
      if (hostBubble && hostBubble.isConnected && (!task.isViewingTarget || task.isViewingTarget())) {
        mountAgentApprovalCard(hostBubble, card);
        if (!userScrolledUp) scrollToBottom();
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  // 仅在克隆上排除非正文节点，原有样式不能因空正文检测而丢失。
  function hasVisibleProse(node) {
    var clone = node.cloneNode(true);
    var hidden = 'style,script,link,meta,template,noscript';
    if (clone.nodeType === 1) {
      if (clone.matches(hidden)) return false;
      Array.prototype.forEach.call(clone.querySelectorAll(hidden), function (el) { el.remove(); });
      var visible = 'img,video,audio,canvas,svg,table,hr,pre,code,input,button';
      if (clone.matches(visible) || clone.querySelector(visible)) return true;
    }
    return !!String(clone.textContent || '').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '');
  }

  // 空底板不保留，但把样式移回透明正文容器，继续作用于混排内容。
  function retainProseStyles(node, target) {
    if (node.nodeType !== 1) return;
    if (node.matches('style,link')) target.appendChild(node);
    else Array.prototype.slice.call(node.querySelectorAll('style,link')).forEach(function (el) { target.appendChild(el); });
  }

  // 拆开混排节点，沙盒原节点保留，避免重建 iframe 或把状态栏包入正文底板。
  function separateSandboxProse(body) {
    function split(node) {
      if (node.nodeType !== 1 || node.classList.contains('tavern-sandbox-wrap') || !node.querySelector('.tavern-sandbox-wrap')) return [node];
      var parts = [], group = null;
      Array.prototype.slice.call(node.childNodes).forEach(function (child) {
        split(child).forEach(function (part) {
          if (part.nodeType === 1 && part.classList.contains('tavern-sandbox-wrap')) {
            group = null; parts.push(part);
          } else {
            if (!group) { group = node.cloneNode(false); parts.push(group); }
            group.appendChild(part);
          }
        });
      });
      return parts;
    }
    var fragment = document.createDocumentFragment(), textBody = null;
    Array.prototype.slice.call(body.childNodes).forEach(function (node) {
      split(node).forEach(function (part) {
        if (part.nodeType === 1 && part.classList.contains('tavern-sandbox-wrap')) {
          textBody = null; fragment.appendChild(part);
        } else {
          if (!hasVisibleProse(part)) {
            retainProseStyles(part, fragment);
            return;
          }
          if (!textBody) {
            textBody = document.createElement('div'); textBody.className = 'msg-text-body'; fragment.appendChild(textBody);
          }
          textBody.appendChild(part);
        }
      });
    });
    body.replaceChildren(fragment);
  }

  /**
   * 渲染 AI 消息：思维链折叠卡 + Markdown 正式回复（含代码高亮与复制条）
   * @param {HTMLElement} bubble 气泡元素
   * @param {object} msg 消息对象 { content, reasoning }
   * @param {boolean} streaming 是否仍在流式输出中
   */
  function renderAssistantBubble(bubble, msg, streaming) {
    ensureBubbleParts(bubble);

    var normalized = Object.assign({ role: 'assistant' }, msg || {});
    normalizeAssistantReasoning(normalized);
    var parsed = splitLeadingThink(normalized.content || '');
    var nativeText = normalized.nativeReasoning || '';
    var tagText = normalized.tagReasoning || '';
    var answerText = parsed.answer;

    if (answerText && isThinkOpenPrefix(answerText)) answerText = '';

    function updateCot(details, content, active) {
      var visible = !!content;
      details.style.display = visible ? '' : 'none';
      if (visible) {
        var html = renderMarkdown(content, 'assistant', getCurrentSession(), streaming);
        if (details._content._lastHtml !== html) {
          var cotCollapsedStates = snapshotCodeCollapseState(details._content);
          details._content.innerHTML = html;
          details._content._lastHtml = html;
          enhanceCodeBlocks(details._content);
          restoreCodeCollapseState(details._content, cotCollapsedStates);
        }
      } else {
        details._content.innerHTML = '';
        details._content._lastHtml = '';
      }
      if (details.dataset.userToggled !== 'true') details.open = !!(visible && active);
      details.classList.toggle('cot-active', !!(visible && active));
    }

    var thinkingActive = !!streaming && !answerText;
    updateCot(bubble._nativeCot, nativeText, thinkingActive && !!nativeText);
    updateCot(bubble._tagCot, tagText, thinkingActive && !!tagText);

    // 2. Markdown 正文（宏变量 + 三层正则 onRender 在此统一生效）
    if (answerText || (msg.generatedImages && msg.generatedImages.length) || (window.MyChatImageGenerator && window.MyChatImageGenerator.isPending(msg))) {
      var mdSession = getCurrentSession();
      var html = renderMarkdown(answerText, 'assistant', mdSession, streaming);
      if (window.MyChatImageGenerator) html = window.MyChatImageGenerator.renderMessageImages(html, msg, mdSession ? mdSession.messages.indexOf(msg) : -1);
      if (bubble._mdBody._lastHtml !== html) {
        var collapsedStates = snapshotCodeCollapseState(bubble._mdBody);
        bubble._mdBody.innerHTML = html;
        bubble._mdBody._lastHtml = html;
        bubble._mdBody._sandboxProseSeparated = false;
        enhanceCodeBlocks(bubble._mdBody);
        restoreCodeCollapseState(bubble._mdBody, collapsedStates);
        if (window.MyChatPlugins && typeof window.MyChatPlugins.applyBodyPluginsSync === 'function') {
          window.MyChatPlugins.applyBodyPluginsSync(bubble._mdBody);
        }
      }
      // 沙盒占位符 → 自适应高度 iframe（每次渲染后都要检查，流式输出会反复重绘）
      try {
        window.MyChatHtmlSandbox.mountTavernSandboxes(bubble._mdBody, mdSession);
      } catch (sandboxErr) {
        console.warn('[MyChat] 状态栏沙盒挂载失败：', sandboxErr);
      }
      var hasSandbox = !!bubble._mdBody.querySelector('.tavern-sandbox-wrap');
      bubble.classList.toggle('has-sandbox', hasSandbox);
      if (hasSandbox && !bubble._mdBody._sandboxProseSeparated) {
        separateSandboxProse(bubble._mdBody);
        bubble._mdBody._sandboxProseSeparated = true;
      }
      // 最终兜底：重复渲染也清理空底板，样式仍留在透明层。
      Array.prototype.forEach.call(bubble._mdBody.querySelectorAll('.msg-text-body'), function (body) {
        if (hasVisibleProse(body)) return;
        retainProseStyles(body, bubble._mdBody);
        body.remove();
      });
      bubble.classList.toggle('sandbox-only-bubble', hasSandbox && !bubble._mdBody.querySelector('.msg-text-body') && !nativeText && !tagText);
      bubble._mdBody.style.display = '';
    } else {
      bubble.classList.remove('has-sandbox', 'sandbox-only-bubble');
      bubble._mdBody.innerHTML = '';
      bubble._mdBody._lastHtml = '';
      bubble._mdBody.style.display = 'none';
    }
  }

  /**
   * 流式高频更新时用 requestAnimationFrame 合并重绘，避免长文本反复解析卡顿
   */
  function scheduleAssistantRender(bubble, msg, shouldFollow) {
    bubble._latestRender = msg;
    if (bubble._rafPending || bubble._finalized) return;
    bubble._rafPending = true;
    requestAnimationFrame(function () {
      bubble._rafPending = false;
      // 流式已结束（最终态已渲染）：丢弃迟到的帧回调，避免思维链被重新展开
      if (bubble._finalized || !bubble.isConnected) return;
      if (bubble._canRenderStream && !bubble._canRenderStream()) return;
      renderAssistantBubble(bubble, bubble._latestRender, true);
      // 正文更新完成后统一贴底，沿用当前通道、分支及保位条件。
      if (shouldFollow && shouldFollow()) scrollToBottom();
    });
  }

  /**
   * 在聊天区追加一条消息气泡，返回气泡元素（便于流式逐字更新）
   * @param {string} role 'user' | 'assistant'
   * @param {string} text 初始文本
   * @param {boolean} [noScroll] 为 true 时不强制滚动到聊天室底部
   */
  function appendMessage(role, text, noScroll) {
    hideEmptyTip();

    var session = getCurrentSession();

    var row = document.createElement('div');
    row.className = 'msg ' + (role === 'user' ? 'msg-user' : 'msg-ai');

    // 与正式消息行保持完全一致的结构：头像 + 名称/气泡
    var line = document.createElement('div');
    line.className = 'msg-line';

    var avatarEl = document.createElement('div');
    avatarEl.className = 'msg-avatar';
    avatarEl.innerHTML = buildMessageAvatarHtml(session, { role: role });

    var mainWrap = document.createElement('div');
    mainWrap.className = 'msg-main';

    var nameText = buildMessageNameText(session, { role: role });
    if (nameText) {
      var nameEl = document.createElement('div');
      nameEl.className = 'msg-speaker';
      nameEl.textContent = nameText;
      mainWrap.appendChild(nameEl);
    }

    var bubble = document.createElement('div');
    bubble.className = 'bubble';

    if (role === 'user') {
      renderUserBubble(bubble, { content: text || '' });
    } else {
      renderAssistantBubble(bubble, { content: text || '' }, true);
    }

    mainWrap.appendChild(bubble);
    if (role === 'user') {
      line.appendChild(mainWrap);
      line.appendChild(avatarEl);
    } else {
      line.appendChild(avatarEl);
      line.appendChild(mainWrap);
    }
    row.appendChild(line);

    els.chatArea.appendChild(row);
    if (!noScroll) scrollToBottom();
    return bubble;
  }

  /**
   * 流式结束后，为临时气泡行补上真实索引与四大操作栏
   * （不重新解析 Markdown，避免重复开销与思维链展开状态丢失）
   */
  function replaceBubbleRowWithActions(bubble, session, msg) {
    if (!bubble || !session) return;
    var index = session.messages.indexOf(msg);
    if (index === -1) return;

    // 气泡现在嵌在 .msg-main 内，需向上查找真正的消息行
    var row = bubble.closest ? bubble.closest('.msg') : bubble.parentNode;
    if (!row) return;

    var floorNum = index + 1;
    row.setAttribute('data-index', String(index));
    row.setAttribute('data-floor', String(floorNum));
    row.setAttribute('data-msg-index', String(index));
    row.setAttribute('data-role', msg.role);

    // 临时流式气泡补上楼层徽章（置于气泡内容最顶部）
    var oldFloorBadge = bubble.querySelector('.msg-floor-badge');
    if (oldFloorBadge && oldFloorBadge.parentNode) oldFloorBadge.parentNode.removeChild(oldFloorBadge);
    var floorBadge = document.createElement('span');
    floorBadge.className = 'msg-floor-badge';
    floorBadge.textContent = '#' + floorNum;
    floorBadge.title = '第 ' + floorNum + ' 层';
    bubble.insertBefore(floorBadge, bubble.firstChild);

    var oldBar = bubble.querySelector('.msg-actions');
    if (oldBar && oldBar.parentNode) oldBar.parentNode.removeChild(oldBar);
    bubble.appendChild(buildActionsBar(index));

    // 补上气泡右上角扩展工具（建立分支等）
    var oldCorner = bubble.querySelector('.msg-corner');
    if (oldCorner && oldCorner.parentNode) oldCorner.parentNode.removeChild(oldCorner);
    buildCornerTool(bubble, index);

    // 流式结束后补上气泡下方的统计小字栏（时间 / Token / 缓存 / 耗时）
    var oldMeta = row.querySelector('.msg-meta');
    if (oldMeta && oldMeta.parentNode) oldMeta.parentNode.removeChild(oldMeta);
    var metaBar = buildMetaBar(msg, index);
    if (metaBar) row.appendChild(metaBar);
    var oldError = bubble.querySelector('.generation-error');
    if (oldError) oldError.remove();
    if (msg.generationError) bubble.appendChild(buildGenerationError(msg.generationError, session,
      getActiveSubChatId(session), session.messages, msg));
    row._message = msg;
    row._renderStamp = messageRenderStamp(msg);
  }

  /**
   * 以红色错误气泡展示具体报错信息
   * @param {string} message 错误描述
   * @param {boolean} [noScroll] 为 true 时不强制滚动到聊天室底部
   */
  function buildGenerationError(message, session, subId, messages, msg, cutoffIndex) {
    var strip = document.createElement('div');
    strip.className = 'generation-error';
    strip.setAttribute('role', 'status');
    var userIndex = typeof cutoffIndex === 'number' ? cutoffIndex : messages.indexOf(msg) - 1;
    while (userIndex >= 0 && messages[userIndex].role !== 'user') userIndex--;
    var sourceUser = messages[userIndex];
    var sourceSwipe = msg && msg.swipeIndex;
    var text = document.createElement('span');
    text.textContent = msg ? '⚠️ 生成中途断开（' + message + '）' : '请求出错：' + message;
    strip.appendChild(text);
    function valid() {
      return session && getSession(session.id) === session && isCurrentSession(session, subId) &&
        getSubChatMessages(session, subId) === messages && !isChannelGenerating(session.id, subId) &&
        !pendingReplyPolicies.has(generationKey(session.id, subId)) &&
        (!msg || (messages.indexOf(msg) >= 0 && msg.swipeIndex === sourceSwipe && msg.generationError === message));
    }
    function action(title, icon, handler) {
      var button = document.createElement('button');
      button.type = 'button'; button.className = 'msg-action-btn';
      button.title = title; button.setAttribute('aria-label', title);
      button.innerHTML = icon;
      button.addEventListener('click', function (event) {
        event.preventDefault(); event.stopPropagation();
        if (valid()) handler();
      });
      strip.appendChild(button);
    }
    action('重试', ACTION_ICONS.regen, function () {
      if (!sourceUser || messages[userIndex] !== sourceUser) return;
      if (!msg) strip.closest('.msg').remove();
      void requestAssistantReply(session, {subChatId:subId, cutoffUserIndex:userIndex,
        reuseIndex:msg ? messages.indexOf(msg) : -1, keepScroll:true, swipeBranch:false});
    });
    action(msg ? '忽略' : '删除', msg ? ACTION_ICONS.copied : ACTION_ICONS.delete, function () {
      if (!msg) { strip.closest('.msg').remove(); return; }
      delete msg.generationError;
      if (Array.isArray(msg.swipes) && msg.swipes[normalizeSwipeIndex(msg)]) delete msg.swipes[normalizeSwipeIndex(msg)].generationError;
      session.updatedAt = Date.now();
      flushSave(); touchLastModified(); scheduleCloudUpload();
      renderMessages({keepScroll:true});
    });
    return strip;
  }

  function appendError(message, noScroll, session, subId, messages, cutoffIndex) {
    session = session || getCurrentSession();
    if (!session) return null;
    subId = subId || getActiveSubChatId(session);
    messages = messages || getSubChatMessages(session, subId);
    if (!messages || !isCurrentSession(session, subId) || getSubChatMessages(session, subId) !== messages) return null;
    if (typeof cutoffIndex !== 'number') cutoffIndex = messages.length - 1;
    var bubble = appendMessage('assistant', '', noScroll);
    bubble.replaceChildren(buildGenerationError(message, session, subId, messages, null, cutoffIndex));
    bubble.classList.add('bubble-error');
    if (!noScroll) scrollToBottom();
    return bubble;
  }

  /**
   * 把请求失败的状态码与响应内容整理成可读的中文错误信息
   */
  function describeHttpError(status, statusText, bodyText) {
    var message = '';
    var parsed = safeJsonParse(bodyText);

    if (parsed && parsed.error) {
      message = parsed.error.message || parsed.error.code || JSON.stringify(parsed.error);
    } else if (parsed && parsed.message) {
      message = parsed.message;
    } else if (bodyText) {
      // 有些网关返回的是 HTML 错误页，去掉标签后截断展示
      message = bodyText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    }

    var head = '请求失败（HTTP ' + status + (statusText ? ' ' + statusText : '') + '）';

    // 常见状态码给出额外排查提示
    if (status === 401) {
      head += '：API Key 无效或未授权，请检查【设置】中的密钥';
    } else if (status === 403) {
      head += '：当前密钥无权限访问该模型/接口';
    } else if (status === 404) {
      head += '：接口地址或模型名称不存在，请检查 Base URL 是否正确';
    } else if (status === 429) {
      head += '：请求过于频繁或额度已用尽';
    } else if (status >= 500) {
      head += '：服务端异常，请稍后重试或更换接口地址';
    }

    return head + (message ? '\n' + message : '');
  }

  /**
   * 从非流式 JSON 响应中提取完整的文本内容
   */
  function extractFullContent(data) {
    if (!data || !Array.isArray(data.choices)) return '';
    var text = '';
    for (var i = 0; i < data.choices.length; i++) {
      var choice = data.choices[i];
      if (!choice) continue;
      if (choice.message && typeof choice.message.content === 'string') {
        text += choice.message.content;
      } else if (choice.delta && typeof choice.delta.content === 'string') {
        text += choice.delta.content;
      } else if (typeof choice.text === 'string') {
        text += choice.text;
      }
    }
    return text;
  }

  /**
   * 从非流式 JSON 响应中提取思维链内容
   * 兼容 reasoning_content（DeepSeek-R1 等官方字段）与 reasoning
   */
  function extractFullReasoning(data) {
    if (!data || !Array.isArray(data.choices)) return '';
    var text = '';
    for (var i = 0; i < data.choices.length; i++) {
      var choice = data.choices[i];
      if (!choice) continue;
      var source = choice.message || choice.delta || null;
      if (!source) continue;
      if (typeof source.reasoning_content === 'string') {
        text += source.reasoning_content;
      } else if (typeof source.reasoning === 'string') {
        text += source.reasoning;
      }
    }
    return text;
  }

  /* ================= 旧版配置读写（云同步 + 向下兼容） ================= */

  // 旧版单 API 配置是否存在（决定是否需要自动迁移为多渠道结构）
  var hasLegacyConfig = false;

  /**
   * 页面加载时从 localStorage 读取旧版配置与云同步配置
   */
  function loadConfig() {
    var raw = null;
    try {
      raw = readStorageRaw(CONFIG_KEY);
    } catch (err) {
      console.warn('浏览器存储不可用，配置将无法保存：', err);
      return;
    }

    var saved = safeJsonParse(raw) || {};
    var savedSync = readStorageValue(SYNC_CONFIG_KEY);
    if (savedSync && typeof savedSync === 'object') saved = Object.assign({}, saved, savedSync);

    hasLegacyConfig = true;
    config = Object.assign({}, saved, config); // 保留本机未来版本的未知偏好字段

    config.baseUrl =
      typeof saved.baseUrl === 'string' && saved.baseUrl.trim()
        ? saved.baseUrl.trim()
        : DEFAULTS.baseUrl;
    config.apiKey = typeof saved.apiKey === 'string' ? saved.apiKey.trim() : '';
    config.model =
      typeof saved.model === 'string' && saved.model.trim()
        ? saved.model.trim()
        : DEFAULTS.model;

    // 云同步配置回填
    config.syncPlatform = ['github', 's3'].includes(saved.syncPlatform) ? saved.syncPlatform : 'gitee';
    S3_CONFIG_FIELDS.forEach(function (key) { config[key] = typeof saved[key] === 'string' ? saved[key].trim() : ''; });
    config.syncToken = typeof saved.syncToken === 'string' ? saved.syncToken.trim() : '';
    config.gistId = typeof saved.gistId === 'string' ? saved.gistId.trim() : '';
    config.autoSync = saved.autoSync === true;
    config.cloudHistoryPauseCleanup = saved.cloudHistoryPauseCleanup === true;
    normalizeDisplaySettings(config, saved);
    toolbarOrder = normalizeToolbarOrder(readStorageValue(TOOLBAR_ORDER_KEY));
    toolbarCompact = normalizeToolbarCompact(readStorageValue(TOOLBAR_COMPACT_KEY));
    applyChatFontSize();
  }

  /**
   * 将旧版配置（含云同步）写入 localStorage
   * @param {boolean} silent 静默模式（后台同步时自动回填 Gist ID 用，不弹窗）
   */
  function persistConfig(silent) {
    try {
      return writeStorageValue(CONFIG_KEY, config) && writeStorageValue(SYNC_CONFIG_KEY, getSyncConfig());
    } catch (err) {
      if (silent === true) {
        console.warn('配置自动保存失败：浏览器存储不可用', err);
      } else {
        void window.showAppAlert('保存失败：' + (err && err.message ? err.message : err));
      }
      return false;
    }
  }

  // === [ANCHOR: PROVIDERS_MODELS] 多渠道、模型管理与计费计算 ===
  /* ===================================================================
     多渠道（Provider）与多模型数据层
     -------------------------------------------------------------------
     存储结构：
       mychat_providers     = [{ id, name, baseUrl, apiKey,
                                models: [{id, alias, inputPrice, cachePrice, outputPrice, visionSupport}] }]
       mychat_active_target = { providerId, modelId }
     单价单位：元 / 百万 Tokens，留空字符串表示不计费
     =================================================================== */

   // 设置弹窗打开期间的草稿副本：点击「保存」才正式写入，取消则丢弃
   var draftProviders = null;
   // 当前选中渠道+模型的草稿副本（同上，取消即丢弃）
   var draftActiveTarget = null;

   /**
    * 深拷贝当前选中目标，供设置弹窗内部使用（避免直接改到正式数据）
    */
   function cloneActiveTarget(target) {
     if (!target || typeof target !== 'object') {
       return { providerId: '', modelId: '' };
     }
     return {
       providerId: target.providerId || '',
       modelId: target.modelId || ''
     };
   }

   /**
    * 规范化单个模型的单价字段：只保留合法的非负数字，其余一律置空
    * 统一输出标准数字文本（如「12.」转为「12」、「0.50」转为「0.5」），
    * 避免 <input type="number"> 回填时被浏览器判定为非法值而清空
    */
   function normalizePriceValue(value) {
     if (value === null || value === undefined) return '';
     var text = String(value).trim();
     if (!text) return '';
     var num = Number(text);
     if (!isFinite(num) || num < 0) return '';
     return String(num);
   }

   /**
    * 判断模型是否填写了任意一个有效单价
    */
   function hasAnyPrice(model) {
     if (!model) return false;
     return ['inputPrice', 'cachePrice', 'outputPrice'].some(function (key) {
       var text = normalizePriceValue(model[key]);
       return text !== '';
     });
   }

  /**
   * 深拷贝渠道数组（避免草稿修改直接影响已保存数据）
   */
  function cloneProviders(list) {
    try {
      return JSON.parse(JSON.stringify(list || []));
    } catch (err) {
      return [];
    }
  }

  function inferModelVisionSupport(modelId) {
    var id = String(modelId || '').trim().toLowerCase();
    if (/embedding|rerank|whisper|tts|dall-e|moderation|bge-|o1-mini|o3-mini|deepseek-chat|deepseek-reasoner/.test(id)) {
      return false;
    }

    return /gpt-4o|chatgpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-4-vision|gpt-4-turbo|(?:^|\/)(?:o1|o3|o4)/.test(id) ||
      /claude-3|claude-4|claude-sonnet-4|claude-opus-4|claude-haiku-4|gemini|qwen.*vl|qvq/.test(id) ||
      /glm-4v|glm-4\.5v|glm-4\.6v|yi-vision|internvl|llava|pixtral|grok-2-vision|grok-3|grok-4/.test(id) ||
      /doubao.*vision|step-1v|kimi-latest|vision|[-_]vl($|[-_0-9])/.test(id);
  }

  /**
   * 规范化单个渠道对象，丢弃异常数据并去重模型
   */
  function normalizeProvider(raw) {
    if (!raw || typeof raw !== 'object') return null;

    var models = [];
    if (Array.isArray(raw.models)) {
      raw.models.forEach(function (item) {
        var id = '';
        var alias = '';
        var inputPrice = '';
        var cachePrice = '';
        var outputPrice = '';
        if (typeof item === 'string') {
          id = item.trim();
        } else if (item && typeof item === 'object') {
          id = typeof item.id === 'string' ? item.id.trim() : '';
          alias = typeof item.alias === 'string' ? item.alias.trim() : '';
          inputPrice = normalizePriceValue(item.inputPrice);
          cachePrice = normalizePriceValue(item.cachePrice);
          outputPrice = normalizePriceValue(item.outputPrice);
        }
        if (!id) return;
        // 同一渠道内模型 ID 唯一
        for (var i = 0; i < models.length; i++) {
          if (models[i].id === id) return;
        }
        models.push({
          id: id,
          alias: alias,
          inputPrice: inputPrice,
          cachePrice: cachePrice,
          outputPrice: outputPrice,
          visionSupport: item && typeof item.visionSupport === 'boolean' ? item.visionSupport : inferModelVisionSupport(id)
        });
      });
    }

    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : genId(),
      name:
        typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : '默认渠道',
      baseUrl:
        typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
          ? raw.baseUrl.trim()
          : DEFAULTS.baseUrl,
      builtinId: typeof raw.builtinId === 'string' ? raw.builtinId : '',
      apiType: ['anthropic', 'gemini'].indexOf(raw.apiType) >= 0 ? raw.apiType : 'openai',
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
      models: models
    };
  }

  /**
   * 读取全部渠道；为空时自动从旧版单 API 配置迁移
   */
  function loadProviders() {
    var raw = null;
    try {
      raw = readStorageRaw(PROVIDERS_KEY);
    } catch (err) {
      console.warn('浏览器存储不可用，渠道配置将无法读取：', err);
    }

    var list = safeJsonParse(raw);
    providers = [];

    if (Array.isArray(list)) {
      list.forEach(function (item) {
        var normalized = normalizeProvider(item);
        if (normalized) providers.push(normalized);
      });
    }

    // 向下兼容：旧版单 API 配置存在且尚无任何渠道时，自动迁移为第一个渠道
    if (providers.length === 0 && hasLegacyConfig) {
      var legacyModel = config.model || DEFAULTS.model;
      providers.push({
        id: genId(),
        name: '默认渠道',
        baseUrl: config.baseUrl || DEFAULTS.baseUrl,
        apiKey: config.apiKey || '',
        models: [{ id: legacyModel, alias: '', visionSupport: inferModelVisionSupport(legacyModel) }]
      });
      persistProviders(true);
      console.log('[渠道迁移] 已将旧版单 API 配置迁移为「默认渠道」');
    } else if (providers.length === 0 && raw === null) {
      // 首次使用（从未保存过渠道）：给一个空白默认渠道，便于直接填写
      providers.push({
        id: genId(),
        name: '默认渠道',
        baseUrl: DEFAULTS.baseUrl,
        apiKey: '',
        models: []
      });
      persistProviders(true);
    }
    mergeBuiltinProviders(providers);
    persistProviders(true);
  }

  // 只补缺失渠道；同地址的历史配置沿用原 ID、密钥、模型和价格。
  function mergeBuiltinProviders(list) {
    (window.MyChatProviderDefaults || []).forEach(function (preset) {
      var found = list.find(function (p) { return p.builtinId === preset.builtinId; });
      if (!found) found = list.find(function (p) {
        return !p.builtinId && p.baseUrl.replace(/\/+$/, '') === preset.baseUrl.replace(/\/+$/, '') &&
          (p.apiType || 'openai') === preset.apiType;
      });
      if (found) found.builtinId = preset.builtinId;
      else list.push(Object.assign({ id: 'builtin_' + preset.builtinId, apiKey: '', models: [] }, preset));
    });
    return list;
  }

  function providerNeedsKey(provider) {
    return !(provider && provider.builtinId === 'ollama' && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(provider.baseUrl));
  }

  function isProviderAvailable(provider) {
    return !!provider && (!provider.builtinId || !!provider.apiKey || !providerNeedsKey(provider)) &&
      Array.isArray(provider.models) && provider.models.length > 0;
  }

  /**
   * 保存渠道数组到 localStorage
   */
  function persistProviders(silent) {
    try {
      localStorage.setItem(PROVIDERS_KEY, JSON.stringify(providers));
      // 渠道 / 模型 / 别名 / 单价变更都属于需要同步的核心数据：
      // 同步刷新全局时间戳，并触发 1 秒防抖的静默自动上传
      if (!applyingCloudData && !isBooting) {
        touchLastModified();
        scheduleCloudUpload();
      }
      return true;
    } catch (err) {
      if (silent === true) {
        console.warn('渠道配置自动保存失败：浏览器存储不可用', err);
      } else {
        void window.showAppAlert('保存失败：' + (err && err.message ? err.message : err));
      }
      return false;
    }
  }

  /**
   * 按 ID 查找渠道
   * @param {string} id 渠道 ID
   * @param {Array} list 可选：在指定数组中查找（草稿）
   */
  function getProviderById(id, list) {
    var arr = list || providers;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i] && arr[i].id === id) return arr[i];
    }
    return null;
  }

  /**
   * 在渠道内按真实模型 ID 查找模型项
   */
  function findProviderModel(provider, modelId) {
    if (!provider || !Array.isArray(provider.models)) return null;
    for (var i = 0; i < provider.models.length; i++) {
      if (provider.models[i].id === modelId) return provider.models[i];
    }
    return null;
  }

  /**
   * 解析当前生效的渠道与模型；无效时返回 null
   */
  function resolveActiveTarget() {
    var provider = getProviderById(activeTarget.providerId);
    if (!isProviderAvailable(provider)) return null;
    var model = findProviderModel(provider, activeTarget.modelId);
    if (!model) return null;
    return { provider: provider, model: model };
  }

  /**
   * 找到第一个可用的 { providerId, modelId }
   */
  function pickFirstTarget() {
    for (var i = 0; i < providers.length; i++) {
      var p = providers[i];
      if (isProviderAvailable(p)) {
        return { providerId: p.id, modelId: p.models[0].id };
      }
    }
    return null;
  }

  /**
   * 读取当前选中的渠道与模型
   */
  function loadActiveTarget() {
    var saved = null;
    try {
      saved = safeJsonParse(readStorageRaw(ACTIVE_TARGET_KEY));
    } catch (err) {
      saved = null;
    }

    activeTarget = {
      providerId:
        saved && typeof saved.providerId === 'string' ? saved.providerId : '',
      modelId: saved && typeof saved.modelId === 'string' ? saved.modelId : ''
    };

    ensureActiveTarget();
  }

  /**
   * 保证 activeTarget 始终指向真实存在的渠道与模型
   */
  function ensureActiveTarget() {
    if (resolveActiveTarget()) return;
    var first = pickFirstTarget();
    if (first) {
      activeTarget = first;
    } else {
      activeTarget = { providerId: '', modelId: '' };
    }
    if (applyingCloudData) requireStorageWrite(writeStorageValue(ACTIVE_TARGET_KEY, activeTarget));
    else persistActiveTarget(true);
  }

  /**
   * 保存当前选中的渠道与模型
   */
  function persistActiveTarget(silent) {
    try {
      localStorage.setItem(ACTIVE_TARGET_KEY, JSON.stringify(activeTarget));
      // 当前模型属于需要跨设备同步的核心数据：刷新时间戳并触发防抖自动上传
      if (!applyingCloudData && !isBooting) {
        touchLastModified();
        scheduleCloudUpload();
      }
    } catch (err) {
      if (silent !== true) console.warn('当前模型选择保存失败：', err);
    }
  }

  /**
   * 模型在界面上的展示名：有别名时用「别名 (真实ID)」，否则直接用真实 ID
   */
  function formatModelLabel(model) {
    if (!model) return '';
    var alias = model.alias ? String(model.alias).trim() : '';
    return alias ? alias + ' (' + model.id + ')' : model.id;
  }

  // === [ANCHOR: MODEL_PICKER_UI] 底部可折叠渠道模型切换器 ===
  /* ================= 底部快捷模型切换器 ================= */

  // 记录每个渠道分组当前是展开还是收拢：providerId -> true/false
  var quickModelExpanded = {};

  // 记录上一次渲染时的「当前模型」，用于在切换模型后自动展开其所属分组
  var quickModelActiveKey = '';

  /**
   * 模型在底部选择器里的简短名称：优先别名，没有别名就用真实 ID
   */
  function formatQuickModelName(model) {
    if (!model) return '';
    var alias = model.alias ? String(model.alias).trim() : '';
    return alias || String(model.id || '');
  }

  /**
   * 判断某个渠道分组是否展开；首次访问时默认展开当前选中模型所在渠道
   */
  function isQuickGroupExpanded(providerId) {
    if (!Object.prototype.hasOwnProperty.call(quickModelExpanded, providerId)) {
      quickModelExpanded[providerId] = providerId === activeTarget.providerId;
    }
    return quickModelExpanded[providerId] === true;
  }

  /**
   * 重绘底部模型选择器：按渠道名称分组，组内列出该渠道的模型
   * 面板默认展开当前选中模型所在的渠道，其余渠道收拢
   */
  function renderQuickModelSelect() {
    window.dispatchEvent(new Event('mychat-context-changed'));
    if (!els.quickModelLabel || !els.quickModelPanel || !els.quickModelBtn) return;

    // 先校正当前选中项（渠道或模型被删除时自动回退）
    ensureActiveTarget();

    // 当前模型发生变化时，自动展开它所在的渠道分组
    var activeKey = activeTarget.providerId + '|' + activeTarget.modelId;
    if (activeKey !== quickModelActiveKey) {
      quickModelActiveKey = activeKey;
      if (activeTarget.providerId) quickModelExpanded[activeTarget.providerId] = true;
    }

    var panel = els.quickModelPanel;
    panel.innerHTML = '';

    var total = 0;

    providers.forEach(function (provider) {
      if (!isProviderAvailable(provider)) return;

      var models = provider.models.filter(function (model) {
        return model && model.id;
      });
      if (models.length === 0) return;

      total += models.length;

      var expanded = isQuickGroupExpanded(provider.id);

      // 分组标题：点击可展开 / 收拢
      var head = document.createElement('button');
      head.type = 'button';
      head.className = 'qm-group-head';
      head.setAttribute('data-qm-group', provider.id);
      head.setAttribute('aria-expanded', expanded ? 'true' : 'false');

      var arrow = document.createElement('span');
      arrow.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m9 5 7 7-7 7"/></svg>';
      arrow.className = 'qm-group-chevron' + (expanded ? ' is-open' : '');
      arrow.setAttribute('aria-hidden', 'true');
      head.appendChild(arrow);

      var nameEl = document.createElement('span');
      nameEl.className = 'qm-group-name';
      nameEl.textContent = provider.name || '未命名渠道';
      head.appendChild(nameEl);

      var countEl = document.createElement('span');
      countEl.className = 'qm-group-count';
      countEl.textContent = String(models.length);
      head.appendChild(countEl);

      panel.appendChild(head);

      if (!expanded) return;

      models.forEach(function (model) {
        var isActive =
          provider.id === activeTarget.providerId && model.id === activeTarget.modelId;

        var item = document.createElement('button');
        item.type = 'button';
        item.className = 'qm-item' + (isActive ? ' active' : '');
        item.setAttribute('data-qm-provider', provider.id);
        item.setAttribute('data-qm-model', model.id);
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', isActive ? 'true' : 'false');

        var itemName = document.createElement('span');
        itemName.className = 'qm-item-name';
        itemName.textContent = formatQuickModelName(model);
        item.appendChild(itemName);

        // 有别名时把真实 ID 作为次级信息展示，方便辨认
        var aliasText = model.alias ? String(model.alias).trim() : '';
        if (aliasText && aliasText !== model.id) {
          var itemId = document.createElement('span');
          itemId.className = 'qm-item-id';
          itemId.textContent = model.id;
          item.appendChild(itemId);
        }

        if (isActive) {
          var check = document.createElement('span');
          check.className = 'qm-item-check';
          check.setAttribute('aria-hidden', 'true');
          check.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m5 12 4 4L19 6"/></svg>';
          item.appendChild(check);
        }

        panel.appendChild(item);
      });
    });

    if (total === 0) {
      var empty = document.createElement('div');
      empty.className = 'qm-empty';
      empty.textContent = '未配置模型，请先到设置中配置';
      panel.appendChild(empty);

      els.quickModelBtn.classList.add('is-empty');
      els.quickModelBtn.disabled = true;
      els.quickModelLabel.textContent = '未配置模型';
      els.quickModelBtn.title = '请先到设置中添加渠道与模型';
      closeQuickModelPanel();
      return;
    }

    els.quickModelBtn.classList.remove('is-empty');
    els.quickModelBtn.disabled = false;

    // 框面仅显示模型别名或 ID，渠道保留在选择列表分组中。
    var resolved = resolveActiveTarget();
    if (resolved) {
      var labelText = formatQuickModelName(resolved.model);
      els.quickModelLabel.textContent = labelText;
      els.quickModelBtn.title = '当前模型：' + labelText + '（点击切换）';
    } else {
      els.quickModelLabel.textContent = '未选择模型';
      els.quickModelBtn.title = '点击选择模型';
    }
  }

  /**
   * 展开底部模型列表面板
   */
  function openQuickModelPanel() {
    cancelToolbarHolds();
    if (!els.quickModelPanel || !els.quickModelBtn) return;
    if (els.quickModelBtn.disabled) return;
    // 两个上弹面板互斥：打开模型切换框时自动收起参数面板
    closeQuickParamsPanel();
    els.quickModelPanel.hidden = false;
    els.quickModelBtn.setAttribute('aria-expanded', 'true');
  }

  /**
   * 收起底部模型列表面板
   */
  function closeQuickModelPanel() {
    if (!els.quickModelPanel || !els.quickModelBtn) return;
    els.quickModelPanel.hidden = true;
    els.quickModelBtn.setAttribute('aria-expanded', 'false');
  }

  /**
   * 切换底部模型列表面板的显示状态
   */
  function toggleQuickModelPanel() {
    if (!els.quickModelPanel) return;
    if (els.quickModelPanel.hidden) {
      // 每次打开都刷新，保证与设置中最新修改一致
      renderQuickModelSelect();
      openQuickModelPanel();
    } else {
      closeQuickModelPanel();
    }
  }

  /**
   * 展开 / 收拢某个渠道分组
   */
  function toggleQuickGroup(providerId) {
    if (!providerId) return;
    quickModelExpanded[providerId] = !isQuickGroupExpanded(providerId);
    renderQuickModelSelect();
    // 重绘后保持面板打开
    openQuickModelPanel();
  }

  /**
   * 底部选择器切换模型：立即更新 mychat_active_target
   */
  function selectQuickModel(providerId, modelId) {
    if (!providerId || !modelId) return;
    var provider = getProviderById(providerId);
    if (!findProviderModel(provider, modelId)) return;

    activeTarget = { providerId: providerId, modelId: modelId };
    persistActiveTarget(true);

    // 记住该渠道为展开状态，下次打开仍在当前位置
    quickModelExpanded[providerId] = true;

    renderQuickModelSelect();
    closeQuickModelPanel();
  }

  // === [ANCHOR: CHAT_PARAMS_UI] 当前对话参数上弹面板与全局默认参数表单 ===
  /* ================= 当前对话参数（底部上弹面板） ================= */

  /**
   * 把参数值渲染到输入框：null 一律显示为空字符串
   */
  function fillParamInputs(inputs, params) {
    if (!inputs) return;
    if (inputs.stream) inputs.stream.checked = params.stream !== false;
    if (inputs.realTime) inputs.realTime.checked = params.realTime !== false;
    ['bubbleOpacity', 'textOpacity'].forEach(function (key) {
      if (inputs[key]) inputs[key].value = params[key];
      if (inputs[key + 'Value']) inputs[key + 'Value'].value = params[key];
    });
    if (inputs.antiTruncateEnabled) inputs.antiTruncateEnabled.checked = params.antiTruncateEnabled === true;
    if (inputs.antiTruncateMaxRetries) inputs.antiTruncateMaxRetries.value = String(cloneChatParams(params).antiTruncateMaxRetries);
    if (inputs.dynamicContextByMemory) inputs.dynamicContextByMemory.checked = params.dynamicContextByMemory === true;
    if (inputs.contextLimit) {
      inputs.contextLimit.value = params.contextLimit === null ? '' : String(params.contextLimit);
    }
    updateDynamicContextInput(inputs);
    if (inputs.temperature) {
      inputs.temperature.value = params.temperature === null ? '' : String(params.temperature);
    }
    if (inputs.topP) {
      inputs.topP.value = params.topP === null ? '' : String(params.topP);
    }
    if (inputs.maxTokens) {
      inputs.maxTokens.value = params.maxTokens === null ? '' : String(params.maxTokens);
    }
  }

  function syncOpacityControl(event) {
    var input = event.target;
    if (!input || !/^(qp|cfg)-(bubble|text)-opacity(?:-value)?$/.test(input.id)) return;
    if (event.type === 'input' && input.value === '') return;
    var id = input.id.replace(/-value$/, '');
    var slider = document.getElementById(id);
    var number = document.getElementById(id + '-value');
    var value = normalizeChatOpacity(input.value, Number(slider.min));
    slider.value = value;
    number.value = value;
  }

  function updateDynamicContextInput(inputs) {
    if (!inputs.contextLimit) return;
    var dynamic = inputs.dynamicContextByMemory && inputs.dynamicContextByMemory.checked;
    inputs.contextLimit.min = dynamic ? '0' : '1';
    if (dynamic) inputs.contextLimit.max = '200';
    else inputs.contextLimit.removeAttribute('max');
    var label = document.querySelector('label[for="' + inputs.contextLimit.id + '"]');
    if (label) label.textContent = dynamic ? '总结后保留层数下限' : '上下文携带条数';
  }

  /**
   * 从输入框读取参数（不做规范化，交给 cloneChatParams）
   */
  function readParamInputs(inputs) {
    return {
      contextLimit: inputs.contextLimit ? inputs.contextLimit.value : '',
      dynamicContextByMemory: !!(inputs.dynamicContextByMemory && inputs.dynamicContextByMemory.checked),
      temperature: inputs.temperature ? inputs.temperature.value : '',
      topP: inputs.topP ? inputs.topP.value : '',
      maxTokens: inputs.maxTokens ? inputs.maxTokens.value : '',
      stream: inputs.stream ? inputs.stream.checked !== false : true,
      realTime: inputs.realTime ? inputs.realTime.checked !== false : true,
      bubbleOpacity: inputs.bubbleOpacity ? inputs.bubbleOpacity.value : 100,
      textOpacity: inputs.textOpacity ? inputs.textOpacity.value : 100,
      bubbleOpacityCustomized: !!(inputs.antiTruncateBase && inputs.antiTruncateBase.bubbleOpacityCustomized),
      textOpacityCustomized: !!(inputs.antiTruncateBase && inputs.antiTruncateBase.textOpacityCustomized),
      // 快捷面板只编辑独立开关，安全阀兼容字段保留，请求时统一取全局值。
      antiTruncateEnabled: inputs.antiTruncateEnabled ? inputs.antiTruncateEnabled.checked : inputs.antiTruncateBase && inputs.antiTruncateBase.antiTruncateEnabled,
      antiTruncateMaxRetries: inputs.antiTruncateMaxRetries ? inputs.antiTruncateMaxRetries.value : inputs.antiTruncateBase && inputs.antiTruncateBase.antiTruncateMaxRetries
    };
  }

  /**
   * 底部「参数」输入框集合
   */
  function getQuickParamsInputs() {
    return {
      antiTruncateBase: getSessionParams(getCurrentSession()),
      stream: els.qpStream,
      realTime: els.qpRealTime,
      bubbleOpacity: document.getElementById('qp-bubble-opacity'),
      bubbleOpacityValue: document.getElementById('qp-bubble-opacity-value'),
      textOpacity: document.getElementById('qp-text-opacity'),
      textOpacityValue: document.getElementById('qp-text-opacity-value'),
      antiTruncateEnabled: els.qpAntiTruncate,
      contextLimit: els.qpContextLimit,
      dynamicContextByMemory: els.qpDynamicContext,
      temperature: els.qpTemperature,
      topP: els.qpTopP,
      maxTokens: els.qpMaxTokens
    };
  }

  /**
   * 刷新底部参数按钮的状态（是否已定制 + 圆点提示）
   */
  function refreshQuickParamsButton(session) {
    if (!els.quickParamsBtn) return;
    var customized = isSessionParamsCustomized(session);
    els.quickParamsBtn.classList.toggle('customized', customized);
    // 按钮内已改为纯 SVG 图标：绝不再写回文字，只用圆点 + 高亮态表达「已定制」
    if (els.quickParamsDot) els.quickParamsDot.hidden = !customized;
    els.quickParamsBtn.setAttribute(
      'aria-label',
      customized ? '调整当前对话参数（已定制，仅对本会话生效）' : '调整当前对话参数（仅对本会话生效）'
    );
    els.quickParamsBtn.title = customized
      ? '调整当前对话参数（已定制，仅对本会话生效）'
      : '调整当前对话参数（仅对本会话生效）';
  }

  /**
   * 按当前会话的有效参数刷新面板内控件与按钮状态
   */
  function refreshQuickParamsPanel() {
    var session = getCurrentSession();
    var todoSwitch = document.getElementById('qp-todo-enabled');
    if (todoSwitch) {
      var sub = session && getActiveSubChat(session);
      todoSwitch.checked = !!(sub && sub.todoEnabled === true);
      todoSwitch.disabled = !sub;
    }
    var params = getSessionParams(session);
    fillParamInputs(getQuickParamsInputs(), params);
    refreshQuickParamsButton(session);
    applyChatAppearance();
  }

  /**
   * 展开当前对话参数面板（同时自动收起模型切换面板）
   */
  function openQuickParamsPanel() {
    cancelToolbarHolds();
    if (!els.quickParamsPanel || !els.quickParamsBtn) return;
    closeQuickModelPanel();
    refreshQuickParamsPanel();
    // 挂到 body，脱离工具栏的裁切和堆叠上下文，保证高于侧栏。
    document.body.appendChild(els.quickParamsPanel);
    els.quickParamsPanel.hidden = false;
    positionQuickParamsPanel();
    els.quickParamsBtn.setAttribute('aria-expanded', 'true');
  }

  /**
   * 收起当前对话参数面板
   */
  function positionQuickParamsPanel() {
    var panel = els.quickParamsPanel;
    if (!panel || panel.hidden) return;
    var viewport = window.visualViewport;
    var left = viewport ? viewport.offsetLeft : 0;
    var top = viewport ? viewport.offsetTop : 0;
    var width = viewport ? viewport.width : window.innerWidth;
    var height = viewport ? viewport.height : window.innerHeight;
    var anchor = els.quickParamsBtn.getBoundingClientRect();
    panel.style.maxHeight = Math.max(80, height - 24) + 'px';
    var rect = panel.getBoundingClientRect();
    panel.style.left = Math.max(left + 12, Math.min(anchor.right - rect.width, left + width - rect.width - 12)) + 'px';
    panel.style.top = Math.max(top + 12, Math.min(anchor.top - rect.height - 8, top + height - rect.height - 12)) + 'px';
  }

  function closeQuickParamsPanel() {
    if (!els.quickParamsPanel || !els.quickParamsBtn) return;
    els.quickParamsPanel.hidden = true;
    els.quickParamsBtn.setAttribute('aria-expanded', 'false');
  }

  /**
   * 切换当前对话参数面板显示状态
   */
  function toggleQuickParamsPanel() {
    if (!els.quickParamsPanel) return;
    if (els.quickParamsPanel.hidden) {
      openQuickParamsPanel();
    } else {
      closeQuickParamsPanel();
    }
  }

  async function handleDynamicContextToggle(input) {
    var session = getCurrentSession();
    if (!session || !input || !input.checked || getSessionParams(session).dynamicContextByMemory) return false;
    var memory = window.MemorySummaryModule && window.MemorySummaryModule.getActiveMemoryData
      ? window.MemorySummaryModule.getActiveMemoryData(session) : null;
    if (!memory) return false;
    var memoryData = memory.memoryData || (memory.owner && memory.owner.memoryData) || null;
    var owner = memory.owner;
    var isMemEnabled = !!((memoryData && memoryData.enabled === true) || (owner && owner.memoryMeta && owner.memoryMeta.autoSummary === true));
    var chunkStep = Number(memory.chunkFloors || memoryData && memoryData.chunkFloors || 20);
    var cursor = Number(memoryData && memoryData.summarizedFloorCursor || 0);
    var unsummarizedCount = Math.max(0, Number(memory.totalValidMessages || 0) - cursor);
    if (!isMemEnabled && unsummarizedCount >= chunkStep) {
      input.checked = false;
      var accepted = await window.showAppConfirm({
        title:'建议先启用记忆库',
        message:'当前对话尚未开启记忆库功能，且未总结的对话已达 ' + unsummarizedCount + ' 层（已超过记忆库每 ' + chunkStep + ' 层总结一次的设定）。若直接开启「随记忆库动态变更层数」，系统会将全部未总结对话计入上下文导致 Token 显著增加。建议先启用记忆库功能。',
        confirmText:'开启记忆库', cancelText:'取消开启'
      });
      if (accepted && window.MemorySummaryModule.enableMemoryForActiveSession(session)) input.checked = true;
      else input.checked = false;
    }
    return true;
  }

  /**
   * 面板内任一控件变更：实时写入当前会话的独立 params（无需点击保存）
   */
  function handleQuickParamsInput(event) {
    if (event && event.type === 'input' && event.target.type === 'number' && event.target.value === '' && /-opacity-value$/.test(event.target.id)) return;
    var session = getCurrentSession();
    if (!session) return;
    var inputs = getQuickParamsInputs();
    updateDynamicContextInput(inputs);
    var params = cloneChatParams(readParamInputs(inputs));
    var current = getSessionParams(session);
    ['bubbleOpacity', 'textOpacity'].forEach(function (key) {
      if (event && (event.target === inputs[key] || event.target === inputs[key + 'Value'])) params[key + 'Customized'] = true;
    });
    if (Object.keys(params).every(function (key) { return params[key] === current[key]; })) return;
    saveSessionParams(session, params, undefined, { deferPersist: true });
    refreshQuickParamsButton(session);
    applyChatAppearance();
  }

  /**
   * 仅把当前激活子对话参数恢复为全局默认，不修改其他子对话或全局。
   */
  function resetQuickParams() {
    var session = getCurrentSession();
    if (!session) return;
    saveSessionParams(session, getGlobalChatParams(), getActiveSubChat(session));
    refreshQuickParamsPanel();
  }

  /* ================= 全局默认对话参数（设置弹窗内） ================= */

  // 设置弹窗打开期间的默认参数草稿：点击右下角「保存」才正式生效
  var draftChatParams = null;

  /**
   * 设置弹窗中「默认对话参数」表单的四个参数输入框集合
   */
  function getChatParamsFormInputs() {
    return {
      stream: els.cfgStream,
      realTime: document.getElementById('cfg-real-time'),
      bubbleOpacity: document.getElementById('cfg-bubble-opacity'),
      bubbleOpacityValue: document.getElementById('cfg-bubble-opacity-value'),
      textOpacity: document.getElementById('cfg-text-opacity'),
      textOpacityValue: document.getElementById('cfg-text-opacity-value'),
      antiTruncateEnabled: els.cfgAntiTruncate,
      antiTruncateMaxRetries: els.cfgAntiTruncateRetries,
      contextLimit: els.cfgContextLimit,
      dynamicContextByMemory: els.cfgDynamicContext,
      temperature: els.cfgTemperature,
      topP: els.cfgTopP,
      maxTokens: els.cfgMaxTokens
    };
  }

  /**
   * 把默认参数回填到设置弹窗表单：
   * 弹窗打开期间优先使用内存草稿，未打开时回退到已保存的全局默认参数
   */
  function loadChatParamsForm() {
    var source = draftChatParams || getGlobalChatParams();
    fillParamInputs(getChatParamsFormInputs(), source);
  }

  /**
   * 从设置弹窗表单读取默认参数（仅返回内存值，不写库）
   */
  if (els.cfgDynamicContext) els.cfgDynamicContext.addEventListener('change', function () {
    updateDynamicContextInput(getChatParamsFormInputs());
  });

  function readChatParamsForm() {
    updateDynamicContextInput(getChatParamsFormInputs());
    return cloneChatParams(readParamInputs(getChatParamsFormInputs()));
  }

  /**
   * 恢复全空默认：仅清空表单输入框并把流式勾选恢复为 true，绝不直接写库
   */
  function resetChatParamsForm() {
    draftChatParams = cloneChatParams(DEFAULT_CHAT_PARAMS);
    fillParamInputs(getChatParamsFormInputs(), draftChatParams);
  }

  /* ================= 设置弹窗：渠道编辑与渲染 ================= */

  /**
   * 当前正在编辑的渠道数组（弹窗打开时用草稿，否则用正式数据）
   */
  function getEditingList() {
    return draftProviders || providers;
  }

  /**
   * 当前正在编辑的渠道对象
   */
  function getEditingProvider() {
    return getProviderById(editingProviderId, getEditingList());
  }

  /**
   * 重绘渠道下拉框
   */
  function renderProviderSelect() {
    if (!els.providerSelect) return;
    var list = getEditingList();

    els.providerSelect.innerHTML = '';
    list.forEach(function (provider) {
      var option = document.createElement('option');
      option.value = provider.id;
      option.textContent = provider.name || '未命名渠道';
      els.providerSelect.appendChild(option);
    });

    if (getProviderById(editingProviderId, list)) {
      els.providerSelect.value = editingProviderId;
    } else if (list.length > 0) {
      editingProviderId = list[0].id;
      els.providerSelect.value = editingProviderId;
    } else {
      editingProviderId = '';
    }

    // 只剩一个渠道时禁用删除按钮，避免出现空列表
    if (els.delProviderBtn) els.delProviderBtn.disabled = list.length <= 1 || !!(getEditingProvider() || {}).builtinId;
  }

  /**
   * 把当前输入框内容写回草稿渠道
   */
  function syncEditingProviderFields() {
    var provider = getEditingProvider();
    if (!provider) return;

    if (els.providerName) {
      provider.name = els.providerName.value.trim() || '未命名渠道';
    }
    var protocol = document.getElementById('cfg-api-type');
    if (protocol) provider.apiType = protocol.value;
    if (els.cfgBaseUrl) {
      provider.baseUrl = els.cfgBaseUrl.value.trim() || DEFAULTS.baseUrl;
    }
    if (els.cfgApiKey) {
      provider.apiKey = els.cfgApiKey.value.trim();
    }
  }

  /**
   * 回填选中渠道的输入框内容
   */
  function renderProviderFields() {
    var provider = getEditingProvider();

    if (els.providerName) els.providerName.value = provider ? provider.name : '';
    if (els.cfgBaseUrl) els.cfgBaseUrl.value = provider ? provider.baseUrl : '';
    if (els.cfgApiKey) els.cfgApiKey.value = provider ? provider.apiKey : '';
    var protocol = document.getElementById('cfg-api-type');
    if (protocol) protocol.value = provider ? provider.apiType : 'openai';

    renderModelList();
    resetConnResult();

    // 切换渠道时上一轮的拉取结果失效
    fetchedModels = [];
    hideFetchPanel();
  }

  /**
   * 把某个模型的某个字段写入设置弹窗的内存草稿（draftProviders）
   * 关键：弹窗打开期间绝不写 localStorage、绝不触发云同步，
   *       只有点击右下角「保存」才会正式落库。
   */
  function persistModelFieldRealtime(providerId, modelId, key, value) {
    var draftProvider = getProviderById(providerId, getEditingList());
    if (!draftProvider) return;
    var draftModel = findProviderModel(draftProvider, modelId);
    if (!draftModel) return;

    if (draftModel[key] === value) return;
    draftModel[key] = value;
  }

  /**
   * 创建单个单价输入框（输入价 / 缓存价 / 输出价）
   * @param {string} providerId 渠道 ID
   * @param {Object} model 模型对象
   * @param {string} key 字段名：inputPrice / cachePrice / outputPrice
   * @param {string} labelText 界面上的短标签
   */
  function buildPriceField(providerId, model, key, labelText) {
    var wrap = document.createElement('label');
    wrap.className = 'model-price-field';

    var label = document.createElement('span');
    label.className = 'model-price-label';
    label.textContent = labelText;
    wrap.appendChild(label);

    var input = document.createElement('input');
    input.type = 'number';
    input.className = 'model-item-price';
    input.min = '0';
    input.step = 'any';
    input.placeholder = '0';
    input.value = model[key] || '';
    input.title = labelText + '：元 / 百万 Tokens（留空则不计费）';
    input.setAttribute('data-model-id', model.id);
    input.setAttribute('data-price-key', key);

    // 输入即写回弹窗草稿（draftProviders），不落库、不触发云同步
    input.addEventListener('input', function () {
      var raw = input.value.trim();
      var clean = normalizePriceValue(raw);
      // 输入中间态（例如「12.」或「-」）先保留草稿原值，避免光标处被清空
      var editing = getEditingProvider();
      var target = findProviderModel(editing, model.id);
      if (target) target[key] = clean;

      persistModelFieldRealtime(providerId, model.id, key, clean);
    });

    wrap.appendChild(input);
    return wrap;
  }

  /**
   * 重绘已保存模型列表（真实 ID + 别名 + 三档单价 + 移除按钮）
   */
  function renderModelList() {
    if (!els.modelList) return;
    els.modelList.innerHTML = '';

    var priceList = document.getElementById('model-price-list');
    if (priceList) priceList.textContent = '';

    var provider = getEditingProvider();
    var models = provider && Array.isArray(provider.models) ? provider.models : [];

    if (models.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'model-list-empty';
      empty.textContent = '尚未添加任何模型，可手动添加或从接口拉取。';
      els.modelList.appendChild(empty);
      return;
    }

    var providerId = provider ? provider.id : '';

    models.forEach(function (model) {
      var row = document.createElement('div');
      row.className = 'model-item';

      // 第一行：真实 ID + 别名 + 移除
      var main = document.createElement('div');
      main.className = 'model-item-main';

      var idText = document.createElement('span');
      idText.className = 'model-item-id';
      idText.textContent = model.id;
      idText.title = model.id;

      var aliasInput = document.createElement('input');
      aliasInput.type = 'text';
      aliasInput.className = 'model-item-alias';
      aliasInput.placeholder = '别名（选填）';
      aliasInput.value = model.alias || '';
      aliasInput.setAttribute('data-model-id', model.id);

      // 别名实时写回弹窗草稿（draftProviders），不落库、不触发云同步
      aliasInput.addEventListener('input', function () {
        var value = aliasInput.value.trim();
        var editing = getEditingProvider();
        var target = findProviderModel(editing, model.id);
        if (target) target.alias = value;

        persistModelFieldRealtime(providerId, model.id, 'alias', value);
      });

      var visionControls = document.createElement('div');
      visionControls.className = 'model-vision-controls';
      var visionLabel = document.createElement('label');
      var visionCheckbox = document.createElement('input');
      visionCheckbox.type = 'checkbox';
      visionCheckbox.className = 'model-vision-checkbox';
      visionCheckbox.checked = model.visionSupport === true;
      visionCheckbox.onchange = function () {
        modelVisionRevisions.set(model, (modelVisionRevisions.get(model) || 0) + 1);
        persistModelFieldRealtime(providerId, model.id, 'visionSupport', visionCheckbox.checked);
      };
      visionLabel.appendChild(visionCheckbox);
      visionLabel.appendChild(document.createTextNode('识图'));
      var visionProbe = document.createElement('button');
      visionProbe.type = 'button';
      visionProbe.className = 'model-vision-probe-btn';
      visionProbe.title = '实测此模型是否支持识图';
      visionProbe.setAttribute('aria-label', visionProbe.title);
      visionProbe.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
      visionProbe.onclick = function () {
        syncEditingProviderFields();
        void probeDraftModelVision(provider, model);
      };
      visionControls.appendChild(visionLabel);
      visionControls.appendChild(visionProbe);
      row._visionModel = model;
      row._visionCheckbox = visionCheckbox;
      row._visionProbe = visionProbe;
      syncModelVisionRow(row);

      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'model-item-remove';
      removeBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m6 6 12 12M6 18 18 6"/></svg>';
      removeBtn.title = '从该渠道移除这个模型';
      removeBtn.setAttribute('data-model-id', model.id);

      main.appendChild(idText);
      main.appendChild(aliasInput);
      main.appendChild(visionControls);
      main.appendChild(removeBtn);

      // 第二行：三档单价（元 / 百万 Tokens）
      var prices = document.createElement('div');
      prices.className = 'model-item-prices';
      prices.appendChild(buildPriceField(providerId, model, 'inputPrice', '输入价'));
      prices.appendChild(buildPriceField(providerId, model, 'cachePrice', '缓存价'));
      prices.appendChild(buildPriceField(providerId, model, 'outputPrice', '输出价'));

      row.appendChild(main);
      els.modelList.appendChild(row);
      if (priceList) {
        var priceRow = document.createElement('div');
        priceRow.className = 'model-item';
        var priceName = document.createElement('span');
        priceName.textContent = model.alias || model.id;
        priceRow.appendChild(priceName);
        priceRow.appendChild(prices);
        priceList.appendChild(priceRow);
      }
    });
  }

  // 探测状态仅驻留内存；手工改选优先于已经发出的旧探测。
  var modelVisionProbes = new WeakSet();
  var modelVisionRevisions = new WeakMap();

  function syncModelVisionRow(row) {
    row._visionCheckbox.checked = row._visionModel.visionSupport === true;
    var probing = modelVisionProbes.has(row._visionModel);
    row._visionProbe.disabled = probing;
    row._visionProbe.classList.toggle('is-probing', probing);
    row._visionProbe.setAttribute('aria-busy', String(probing));
  }

  function refreshModelVisionRows() {
    if (!els.modelList) return;
    Array.prototype.forEach.call(els.modelList.children, function (row) {
      if (row._visionModel) syncModelVisionRow(row);
    });
  }

  // 复用主请求的协议适配及鉴权；HTTP 拒收和网络失败严格区分。
  async function probeModelVision(provider, model) {
    if (!provider || !provider.baseUrl || !model || !model.id) return { ok: false };
    var controller = new AbortController();
    var timer;
    try {
      var timeout = new Promise(function (resolve) {
        timer = setTimeout(function () {
          controller.abort();
          resolve({ ok: false });
        }, 12000);
      });
      var request = (window.MyChatProviders && typeof window.MyChatProviders.fetch === 'function'
        ? window.MyChatProviders.fetch.bind(null, provider) : fetch)(buildChatUrl(provider.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + provider.apiKey,
          'Accept': 'application/json'
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: model.id,
          max_tokens: 1,
          stream: false,
          messages: [{ role: 'user', content: [
            { type: 'text', text: 'hi' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' } }
          ] }]
        })
      });
      return await Promise.race([
        Promise.resolve(request).then(function (res) { return { ok: true, supported: res.ok }; }),
        timeout
      ]);
    } catch (err) {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeDraftModelVision(provider, model) {
    if (modelVisionProbes.has(model)) return;
    var owner = draftProviders;
    var revision = (modelVisionRevisions.get(model) || 0) + 1;
    modelVisionRevisions.set(model, revision);
    var connection = [provider.baseUrl, provider.apiKey, provider.apiType].join('\n');
    modelVisionProbes.add(model);
    refreshModelVisionRows();
    try {
      var result = await probeModelVision(Object.assign({}, provider), model);
      // 取消、删除、重新打开或改换连接后，不让旧请求回写新草稿。
      if (!owner || owner !== draftProviders || getProviderById(provider.id, owner) !== provider ||
          findProviderModel(provider, model.id) !== model ||
          connection !== [provider.baseUrl, provider.apiKey, provider.apiType].join('\n') ||
          revision !== (modelVisionRevisions.get(model) || 0)) return;
      if (result.ok) {
        model.visionSupport = result.supported;
        showToast(result.supported ? '支持识图' : '不支持识图');
      } else {
        showToast('探测超时或网络错误');
      }
    } finally {
      modelVisionProbes.delete(model);
      refreshModelVisionRows();
    }
  }

  /**
   * 设置连通性检测结果文字
   */
  function setConnResult(state, text) {
    if (!els.connResult) return;
    els.connResult.classList.remove('state-ok', 'state-error', 'state-testing');
    if (state) els.connResult.classList.add('state-' + state);
    els.connResult.textContent = text || '';
  }

  function resetConnResult() {
    setConnResult('', '');
  }

  /**
   * 单行错误描述（多条换行合并为分号，便于在单行显示）
   */
  function describeConnectError(status, statusText, bodyText) {
    return describeHttpError(status, statusText, bodyText).replace(/\n+/g, '；');
  }

  /**
   * 极简探测 /chat/completions：当 /models 返回 404 时使用
   */
  async function probeChatEndpoint(baseUrl, apiKey) {
    var provider = getEditingProvider();
    var modelId =
      provider && provider.models.length > 0 ? provider.models[0].id : 'gpt-3.5-turbo';

    var res;
    try {
      res = await (window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, provider) : fetch)(buildChatUrl(baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: modelId,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false
        }),
        cache: 'no-store'
      });
    } catch (netErr) {
      return {
        ok: false,
        message:
          '网络请求失败：' +
          (netErr && netErr.message ? netErr.message : netErr) +
          '（可能是地址错误或接口未允许跨域）'
      };
    }

    if (res.ok) return { ok: true };

    var body = '';
    try {
      body = await res.text();
    } catch (readErr) {
      body = '';
    }
    return {
      ok: false,
      message: describeConnectError(res.status, res.statusText, body)
    };
  }

  /**
   * 检测连通性：优先 GET /models，404 时退化为极简 chat 请求
   */
  async function testProviderConnection() {
    if (!els.cfgBaseUrl || !els.cfgApiKey) return;

    // 先把输入框内容写回草稿，保证检测用的就是这个渠道的最新配置
    syncEditingProviderFields();

    var baseUrl = els.cfgBaseUrl.value.trim() || DEFAULTS.baseUrl;
    var apiKey = els.cfgApiKey.value.trim();

    if (!apiKey && providerNeedsKey(getEditingProvider())) {
      setConnResult('error', '连接失败：请先填写 API Key');
      return;
    }

    setConnResult('testing', '正在检测…');
    if (els.testConnBtn) els.testConnBtn.disabled = true;

    var start = Date.now();

    try {
      var res;
      try {
        res = await (window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, getEditingProvider()) : fetch)(buildModelsUrl(baseUrl), {
          method: 'GET',
          headers: {
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + apiKey
          },
          cache: 'no-store'
        });
      } catch (netErr) {
        throw new Error(
          '网络请求失败：' +
            (netErr && netErr.message ? netErr.message : netErr) +
            '（可能是地址错误或接口未允许跨域访问）'
        );
      }

      if (res.ok) {
        var cost = Date.now() - start;
        var text = '';
        try {
          text = await res.text();
        } catch (readErr) {
          text = '';
        }
        var json = safeJsonParse(text);
        var count = json && Array.isArray(json.data) ? json.data.length : 0;
        setConnResult(
          'ok',
          '✓ 测试成功 (耗时 ' + cost + ' ms' + (count ? '，可用模型 ' + count + ' 个' : '') + ')'
        );
        return;
      }

      // /models 不被支持：退化为极简 chat 请求探测
      if (res.status === 404) {
        var probe = await probeChatEndpoint(baseUrl, apiKey);
        var total = Date.now() - start;
        if (probe.ok) {
          setConnResult('ok', '✓ 测试成功 (耗时 ' + total + ' ms，/models 不可用已改用对话接口探测)');
        } else {
          setConnResult('error', '连接失败：' + probe.message);
        }
        return;
      }

      var body = '';
      try {
        body = await res.text();
      } catch (readErr) {
        body = '';
      }
      var costFail = Date.now() - start;
      setConnResult(
        'error',
        '连接失败：' + describeConnectError(res.status, res.statusText, body) +
          '（耗时 ' + costFail + ' ms）'
      );
    } catch (err) {
      setConnResult(
        'error',
        '连接失败：' + (err && err.message ? err.message : String(err))
      );
    } finally {
      if (els.testConnBtn) els.testConnBtn.disabled = false;
    }
  }

  /* ================= 设置弹窗：模型添加 / 拉取 ================= */

  /**
   * 手动添加模型到当前编辑渠道
   */
  function addModelManually() {
    if (!els.newModelId) return;

    var provider = getEditingProvider();
    if (!provider) {
      void window.showAppAlert('请先选择渠道');
      return;
    }

    var modelId = els.newModelId.value.trim();

    if (!modelId) {
      void window.showAppAlert('请填写模型 ID');
      return;
    }

    if (findProviderModel(provider, modelId)) {
      void window.showAppAlert('模型已存在');
      return;
    }

    // 别名与单价统一在上方模型列表中直接编辑，此处只写入模型 ID
    provider.models.push({
      id: modelId,
      alias: '',
      inputPrice: '',
      cachePrice: '',
      outputPrice: '',
      visionSupport: inferModelVisionSupport(modelId)
    });
    els.newModelId.value = '';

    renderModelList();
    syncEditingProviderFields();
    // 拉取面板中该模型的按钮需同步置灰
    if (!els.fetchPanel.hidden) renderFetchedList();
  }

  /**
   * 从当前编辑渠道移除模型
   */
  function removeModelFromProvider(modelId) {
    var provider = getEditingProvider();
    if (!provider) return;

    provider.models = provider.models.filter(function (model) {
      return model.id !== modelId;
    });

    renderModelList();
    if (!els.fetchPanel.hidden) renderFetchedList();
  }

  /**
   * 隐藏自动拉取面板
   */
  function hideFetchPanel() {
    if (!els.fetchPanel) return;
    els.fetchPanel.hidden = true;
    if (els.fetchList) els.fetchList.innerHTML = '';
  }

  /**
   * 拉取面板内展示提示文字
   */
  function showFetchMessage(text) {
    if (!els.fetchPanel || !els.fetchList) return;
    els.fetchPanel.hidden = false;
    els.fetchList.innerHTML = '';
    var tip = document.createElement('div');
    tip.className = 'fetch-empty';
    tip.textContent = text;
    els.fetchList.appendChild(tip);
  }

  /**
   * 渲染拉取到的模型列表（支持搜索过滤，已在渠道中的置灰）
   */
  function renderFetchedList() {
    if (!els.fetchList) return;

    var keyword = els.fetchSearch ? els.fetchSearch.value.trim().toLowerCase() : '';
    var provider = getEditingProvider();
    var existing = {};

    if (provider && Array.isArray(provider.models)) {
      provider.models.forEach(function (model) {
        existing[model.id] = true;
      });
    }

    els.fetchList.innerHTML = '';

    var shown = 0;
    fetchedModels.forEach(function (model) {
      var modelId = model.id;
      if (keyword && modelId.toLowerCase().indexOf(keyword) === -1) return;
      shown++;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fetch-item';
      btn.setAttribute('data-model-id', modelId);

      var name = document.createElement('span');
      name.textContent = modelId;

      var tip = document.createElement('span');
      tip.className = 'fetch-item-tip';

      if (existing[modelId]) {
        btn.disabled = true;
        tip.textContent = '✓ 已添加';
      } else {
        tip.textContent = '添加';
      }

      btn.appendChild(name);
      btn.appendChild(tip);
      els.fetchList.appendChild(btn);
    });

    if (shown === 0) {
      var empty = document.createElement('div');
      empty.className = 'fetch-empty';
      empty.textContent = fetchedModels.length === 0 ? '未拉取到模型' : '没有匹配的模型';
      els.fetchList.appendChild(empty);
    }
  }

  /**
   * 从接口拉取模型列表
   */
  async function fetchProviderModels() {
    if (!els.cfgBaseUrl || !els.cfgApiKey) return;

    // 先把输入框内容写回草稿，保证拉取用的是该渠道的最新地址与密钥
    syncEditingProviderFields();

    var baseUrl = els.cfgBaseUrl.value.trim() || DEFAULTS.baseUrl;
    var apiKey = els.cfgApiKey.value.trim();

    if (!apiKey && providerNeedsKey(getEditingProvider())) {
      showFetchMessage('请先填写 API Key 后再拉取模型。');
      return;
    }

    if (els.fetchModelsBtn) {
      els.fetchModelsBtn.disabled = true;
      els.fetchModelsBtn.textContent = '拉取中…';
    }

    try {
      var res;
      try {
        res = await (window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, getEditingProvider()) : fetch)(buildModelsUrl(baseUrl), {
          method: 'GET',
          headers: {
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + apiKey
          },
          cache: 'no-store'
        });
      } catch (netErr) {
        throw new Error(
          '网络请求失败：' +
            (netErr && netErr.message ? netErr.message : netErr) +
            '（可能是地址错误或接口未允许跨域访问）'
        );
      }

      var text = '';
      try {
        text = await res.text();
      } catch (readErr) {
        text = '';
      }

      if (!res.ok) {
        throw new Error(describeConnectError(res.status, res.statusText, text));
      }

      var json = safeJsonParse(text);
      var list = null;
      if (json && Array.isArray(json.data)) list = json.data;
      else if (Array.isArray(json)) list = json;

      if (!list) {
        throw new Error('接口返回格式无法识别，缺少 data 数组。');
      }

      var models = new Map();
      list.forEach(function (item) {
        var id = '';
        if (typeof item === 'string') id = item.trim();
        else if (item && typeof item === 'object' && typeof item.id === 'string') {
          id = item.id.trim();
        }
        if (!id || models.has(id)) return;
        models.set(id, {
          id: id,
          visionSupport: typeof item.visionSupport === 'boolean' ? item.visionSupport : inferModelVisionSupport(id)
        });
      });

      if (models.size === 0) {
        throw new Error('接口未返回任何可用模型（data 为空）。');
      }

      fetchedModels = Array.from(models.values());
      if (els.fetchSearch) els.fetchSearch.value = '';
      if (els.fetchPanel) els.fetchPanel.hidden = false;
      renderFetchedList();
    } catch (err) {
      fetchedModels = [];
      showFetchMessage(
        '拉取失败：' + (err && err.message ? err.message : String(err))
      );
    } finally {
      if (els.fetchModelsBtn) {
        els.fetchModelsBtn.disabled = false;
        els.fetchModelsBtn.textContent = '拉取模型';
      }
    }
  }

  // === [ANCHOR: SETTINGS_MODAL] 左右分栏设置弹窗交互 ===
  /* ================= 设置弹窗 ================= */

  // === [ANCHOR: PASSWORD_TOGGLE] 密码框「小眼睛」显隐切换（API Key / 云同步 Token） ===

  /**
   * 同步单个密码框与其小眼睛按钮的图标状态
   * - type="password"：显示带斜杠的闭眼图标，按钮提示「显示」
   * - type="text"：显示睁开的眼睛图标，按钮提示「隐藏」
   */
  function syncPasswordToggleState(btn, input) {
    if (!btn || !input) return;
    var visible = input.type === 'text';
    btn.classList.toggle('is-visible', visible);
    btn.setAttribute('aria-label', visible ? '隐藏密钥' : '显示密钥');
    btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    btn.title = visible ? '隐藏密钥' : '显示密钥';
  }

  /**
   * 切换指定输入框的明文 / 密文显示
   */
  function togglePasswordVisibility(btn) {
    if (!btn) return;
    var targetId = btn.getAttribute('data-target');
    var input = targetId ? document.getElementById(targetId) : null;
    if (!input) return;

    input.type = input.type === 'password' ? 'text' : 'password';
    syncPasswordToggleState(btn, input);

    // 切换后保持输入焦点，光标回到末尾，避免用户重新点击
    try {
      input.focus();
      var len = input.value ? input.value.length : 0;
      if (input.setSelectionRange) input.setSelectionRange(len, len);
    } catch (focusErr) {
      /* 某些浏览器对 password 类型不支持 setSelectionRange，忽略即可 */
    }
  }

  /**
   * 把所有密码框恢复为隐藏态（打开 / 关闭设置弹窗时调用）
   */
  function resetPasswordToggles() {
    var btns = els.passwordToggles;
    if (!btns || !btns.length) return;
    Array.prototype.forEach.call(btns, function (btn) {
      var targetId = btn.getAttribute('data-target');
      var input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      input.type = 'password';
      syncPasswordToggleState(btn, input);
    });
  }

  // 双端独立限幅；预览只使用草稿，取消后恢复正式设置。
  function normalizeChatFontSize(size, fallback) {
    var value = Number(size);
    return size == null || size === '' || !isFinite(value)
      ? fallback : Math.max(10, Math.min(28, Math.round(value)));
  }
  function normalizeDisplaySettings(target, source) {
    target.chatFontSizeDesktop = normalizeChatFontSize(source.chatFontSizeDesktop == null
      ? source.chatFontSize : source.chatFontSizeDesktop, 15);
    target.chatFontSizeMobile = normalizeChatFontSize(source.chatFontSizeMobile, 14);
  }
  function applyChatFontSize(settings) {
    settings = settings || config;
    var mobile = window.matchMedia('(max-width: 768px)').matches;
    var size = normalizeChatFontSize(mobile ? settings.chatFontSizeMobile : settings.chatFontSizeDesktop, mobile ? 14 : 15);
    document.documentElement.style.setProperty('--chat-font-size', size + 'px');
    return size;
  }
  function fillChatFontInputs() {
    normalizeDisplaySettings(settingsDraft, config);
    ['desktop', 'mobile'].forEach(function (device) {
      var key = device === 'desktop' ? 'chatFontSizeDesktop' : 'chatFontSizeMobile';
      var input = document.getElementById('setting-chat-font-size-' + device);
      var label = document.getElementById('setting-chat-font-size-' + device + '-val');
      if (input) input.value = settingsDraft[key];
      if (label) label.textContent = settingsDraft[key] + 'px';
    });
    applyChatFontSize();
  }

  /**
   * 打开设置：基于已保存渠道创建草稿，避免取消时误改
   */
  function openSettings() {
    cancelToolbarHolds();
    draftProviders = cloneProviders(providers);
    // 选中目标同样进入草稿态：保存时才正式落库
    draftActiveTarget = cloneActiveTarget(activeTarget);

    // 没有任何渠道时补一个空白渠道，保证弹窗可用
    if (draftProviders.length === 0) {
      draftProviders.push({
        id: genId(),
        name: '默认渠道',
        baseUrl: DEFAULTS.baseUrl,
        apiKey: '',
        models: []
      });
    }

    // 默认编辑当前生效渠道，否则编辑第一个
    editingProviderId =
      getProviderById(activeTarget.providerId, draftProviders)
        ? activeTarget.providerId
        : draftProviders[0].id;

    // 打开期间默认对话参数也进入草稿态：不点保存绝不写库
    draftChatParams = getGlobalChatParams();
    fillChatFontInputs();

    renderProviderSelect();
    renderProviderFields();

    // 每次打开都回到默认的「模型与渠道」选项卡
    switchSettingsTab('models');

    // 回填云同步配置
    if (els.cfgSyncPlatform) {
      els.cfgSyncPlatform.value = config.syncPlatform;
    }
    if (els.cfgSyncToken) els.cfgSyncToken.value = config.syncToken;
    if (els.cfgGistId) els.cfgGistId.value = config.gistId;
    document.getElementById('cfg-auto-sync').checked = config.autoSync === true;
    document.getElementById('cfg-cloud-history-pause-cleanup').checked = config.cloudHistoryPauseCleanup === true;
    settingsDraft.sync = getSyncConfig();
    S3_CONFIG_FIELDS.forEach(function (key) { document.getElementById(s3FieldId(key)).value = config[key]; });
    updateSyncProviderFields();
    fillCloudHistoryConfig();
    refreshCloudHistoryList();

    // 打开设置前先收起底部浮层，避免层级遮挡
    closeQuickModelPanel();
    closeQuickParamsPanel();
    // 回填全局默认对话参数表单
    loadChatParamsForm();
    // 每次打开都把密钥输入框恢复为隐藏态，避免明文外露
    resetPasswordToggles();

    els.modal.classList.add('show');
    els.modal.setAttribute('aria-hidden', 'false');

    if (els.providerName) els.providerName.focus();
  }

  /**
   * 切换设置弹窗中的选项卡（左导航 + 右内容联动）
   * 采用 data-tab / data-pane 约定，后续新增选项卡只需补 HTML，无需改这里
   */
  function switchSettingsTab(tabKey) {
    var key = tabKey || 'models';
    var modal = els.modal;
    if (!modal) return;

    var tabs = modal.querySelectorAll('.settings-tab');
    var panes = modal.querySelectorAll('.settings-pane');
    var matched = false;

    Array.prototype.forEach.call(tabs, function (tab) {
      var isActive = tab.getAttribute('data-tab') === key;
      if (isActive) matched = true;
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    // 传入的 key 不存在时回退到第一个选项卡
    if (!matched && tabs.length > 0) {
      var firstKey = tabs[0].getAttribute('data-tab');
      if (firstKey) {
        Array.prototype.forEach.call(tabs, function (tab) {
          var isActive = tab.getAttribute('data-tab') === firstKey;
          tab.classList.toggle('active', isActive);
          tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
        key = firstKey;
      }
    }

    Array.prototype.forEach.call(panes, function (pane) {
      pane.classList.toggle('active', pane.getAttribute('data-pane') === key);
    });

    // 切到「默认对话参数」时重新回填，避免显示过期的表单值
    if (key === 'params') loadChatParamsForm();
  }

  /**
   * 关闭设置：直接丢弃内存草稿（draftProviders / draftActiveTarget / draftChatParams），
   * 所有未点击「保存」的改动都不会落库，界面恢复打开前的原状
   */
  function closeSettings() {
    blurInside(els.modal);
    els.modal.classList.remove('show');
    closeCloudHistoryHelp();
    els.modal.setAttribute('aria-hidden', 'true');
    draftProviders = null;
    draftActiveTarget = null;
    draftChatParams = null;
    settingsDraft.sync = null;
    fillChatFontInputs();
    fetchedModels = [];
    hideFetchPanel();
    // 关闭后统一恢复为隐藏态，下次打开不会残留明文
    resetPasswordToggles();

    // 草稿已丢弃：按已保存数据校正选中项、底部选择器与参数表单
    ensureActiveTarget();
    renderQuickModelSelect();
    loadChatParamsForm();
  }

  /**
   * 保存设置（弹窗右下角唯一入口）：
   * 把「云端同步表单 + 渠道草稿 + 默认参数草稿」一次性正式写入 localStorage，
   * 刷新全局时间戳并触发一次云同步上传，最后关闭弹窗。
   */
  function saveSettings() {
    var list = getEditingList();

    // 保存前把输入框里尚未触发 input 的改动同步进草稿
    syncEditingProviderFields();

    // 规范化草稿：名称 / 地址兜底，模型去重
    var cleaned = [];
    list.forEach(function (provider) {
      var normalized = normalizeProvider(provider);
      if (normalized) cleaned.push(normalized);
    });

    var syncPlatform =
      els.cfgSyncPlatform ? els.cfgSyncPlatform.value : 'gitee';
    var syncToken = els.cfgSyncToken ? els.cfgSyncToken.value.trim() : '';
    var gistId = els.cfgGistId ? els.cfgGistId.value.trim() : '';

    // 平台或令牌变更后，原先自动获取的 Gist ID 往往失效；
    // 若用户没有手动改写该项，则自动清空，交由软件重新查找/创建
    var platformChanged = syncPlatform !== config.syncPlatform;
    var tokenChanged = syncToken !== config.syncToken;
    if ((platformChanged || tokenChanged) && gistId === config.gistId) {
      gistId = '';
    }

    config.syncPlatform = syncPlatform;
    config.syncToken = syncToken;
    config.gistId = gistId;
    config.autoSync = document.getElementById('cfg-auto-sync').checked;
    normalizeDisplaySettings(config, settingsDraft);
    applyChatFontSize();
    S3_CONFIG_FIELDS.forEach(function (key) { config[key] = document.getElementById(s3FieldId(key)).value.trim(); });
    if (!config.autoSync) window.MyChatCloudSync.cancelScheduledUpload();

    // 1. 渠道草稿正式生效
    providers = cleaned;

    // 1.1 选中目标草稿正式生效（渠道已被删除时交给 ensureActiveTarget 纠正）
    if (draftActiveTarget && getProviderById(draftActiveTarget.providerId, providers)) {
      activeTarget = cloneActiveTarget(draftActiveTarget);
    }
    // 模型可能已被删除：先纠正为有效目标，再做后续兼容处理
    ensureActiveTarget();

    // 2. 全局默认对话参数正式生效（仅影响之后新建的会话）
    var nextChatParams = readChatParamsForm();

    // 3. 旧版字段跟随当前生效渠道，保持向下兼容
    var current = resolveActiveTarget();
    if (current) {
      config.baseUrl = current.provider.baseUrl;
      config.apiKey = current.provider.apiKey;
      config.model = current.model.id;
    }

    if (!persistProviders() || !persistConfig()) return;
    if (!persistChatParams(nextChatParams)) {
      void window.showAppAlert('浏览器存储不可用');
      return;
    }

    // 保存成功后草稿与正式数据保持一致，避免关闭时再次改动
    draftChatParams = null;

    // 渠道变化后重新校验选中目标，并刷新底部选择器
    ensureActiveTarget();
    persistActiveTarget(true);
    renderQuickModelSelect();

    closeSettings();
    setSyncStatus('idle');

    // 配置好同步后立即静默比对一次：
    // 手机端只填 Token 即可自动连上电脑端已存在的数据
    if (isSyncConfigured() || (config.syncPlatform !== 's3' && config.syncToken)) syncWithCloud(true);
  }

  /**
   * 新增渠道（仅修改草稿）
   */
  function addProvider() {
    var list = getEditingList();
    var provider = {
      id: genId(),
      name: '渠道 ' + (list.length + 1),
      baseUrl: DEFAULTS.baseUrl,
      apiKey: '',
      models: []
    };
    list.push(provider);
    editingProviderId = provider.id;

    renderProviderSelect();
    renderProviderFields();
    if (els.providerName) els.providerName.focus();
  }

  /**
   * 删除当前渠道（仅修改草稿）
   */
  async function deleteProvider() {
    var list = getEditingList();
    if (list.length <= 1) {
      void window.showAppAlert('至少保留一个渠道');
      return;
    }

    var provider = getEditingProvider();
    if (!provider || provider.builtinId) return;

    var ok = await window.showAppConfirm('删除渠道及其模型「' + (provider.name || '未命名渠道') + '」？');
    if (!ok || getEditingList() !== list || list.length <= 1 || getEditingProvider() !== provider) return;

    draftProviders = list.filter(function (item) {
      return item.id !== provider.id;
    });
    editingProviderId = draftProviders[0].id;

    renderProviderSelect();
    renderProviderFields();
  }

  /**
   * 切换设置中正在编辑的渠道
   */
  function selectProvider(providerId) {
    if (!providerId) return;
    if (!getProviderById(providerId, getEditingList())) return;
    // 切换前先保存上一渠道的输入框内容
    syncEditingProviderFields();
    editingProviderId = providerId;
    renderProviderSelect();
    renderProviderFields();
  }

  /* ================= 输入与发送状态 ================= */

  /**
   * textarea 自适应高度（随内容增高，最高 160px）
   */
  function autoGrowInput() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 160) + 'px';
  }

  /**
   * 切换发送中的忙碌状态，避免重复发送
   */
  function updateSendButtonState() {
    var session = getCurrentSession();
    var busy = isCurrentActiveChannelGenerating() || !!(session && window.MyChat.hasActiveMemoryTask &&
      window.MyChat.hasActiveMemoryTask(session.id, getActiveSubChatId(session)));
    if (els.sendBtn) {
      els.sendBtn.disabled = false;
      els.sendBtn.classList.toggle('is-stopping', busy);
      els.sendBtn.title = busy ? '点击停止生成/总结/召回' : '发送';
      els.sendBtn.setAttribute('aria-label', busy ? '停止' : '发送');
      els.sendBtn.innerHTML = busy
        ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg><span>停止</span>'
        : '发送';
    }
    return busy;
  }

  function stopChannelGeneration(sessionId, subChatId) {
    var key = generationKey(sessionId, subChatId);
    pendingWorkflows.get(key)?.controller.abort();
    var run = pendingReplyRuns.get(key);
    if (run) { run.cancelled = true; pendingReplyRuns.delete(key); }
    pendingReplyPolicies.delete(key);
    window.dispatchEvent(new CustomEvent('mychat-stop-channel', {detail:{key:key}}));
    var task = activeGenerationMap.get(key);
    if (task) { task.controller.abort(); activeGenerationMap.delete(key); }
    if (window.MyChat.abortMemoryTask) window.MyChat.abortMemoryTask(sessionId, subChatId);
    syncStreamingUiState();
  }

  function syncStreamingUiState() {
    var busy = updateSendButtonState();
    refreshSessionGenerationIndicators();

    // 只按当前通道禁用重答；其他通道的生成不阻塞此视图。
    if (els.chatArea) {
      var regenBtns = els.chatArea.querySelectorAll('.msg-action-btn[data-role="regen"]');
      Array.prototype.forEach.call(regenBtns, function (btn) {
        btn.disabled = busy;
      });
      var session = getCurrentSession();
      Array.prototype.forEach.call(els.chatArea.querySelectorAll('[data-role="swipe-prev"], [data-role="swipe-next"]'), function (btn) {
        var row = btn.closest('.msg');
        var msg = session && row && session.messages[Number(row.getAttribute('data-index'))];
        if (!msg || !Array.isArray(msg.swipes)) return;
        var index = normalizeSwipeIndex(msg);
        btn.disabled = btn.getAttribute('data-role') === 'swipe-prev' ? index <= 0 : index >= msg.swipes.length - 1;
      });
    }
  }

  // === [ANCHOR: PROMPT_PRESETS] 系统提示词预设：全局大预设库 + 会话绑定 + 小模块管理 ===
  /* ================= 系统提示词预设（大预设 + 可拖拽滑块小模块） ================= */

  /**
   * 生成大预设 / 小模块的唯一 ID
   */
  function genPresetId() {
    return 'preset_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  function genModuleId() {
    return 'mod_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  /**
   * 规范化单个小模块：丢弃结构异常项，字段一律补全
   * roleType: 'system'（默认，合并到 #0 系统提示词）
   *           'prefill'（转为底部 Assistant 预输入）
   *           'post_history'（插在最新一条用户消息正上方）
   * keepPrefillInReply: 仅 prefill 生效，是否在 AI 气泡开头保留显示预输入文字
   */
  function normalizePresetModule(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var content = typeof raw.content === 'string' ? raw.content : '';
    var roleType =
      raw.roleType === 'prefill' || raw.roleType === 'post_history' ? raw.roleType : 'system';
    var normalized = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : genModuleId(),
      name: typeof raw.name === 'string' ? raw.name : '',
      content: content,
      enabled: raw.enabled !== false,
      roleType: roleType,
      keepPrefillInReply: raw.keepPrefillExplicit === true && raw.keepPrefillInReply === true,
      keepPrefillExplicit: raw.keepPrefillExplicit === true
    };
    if (['system', 'user', 'assistant'].indexOf(raw.role) !== -1) normalized.role = raw.role;
    if ([0, 1, 'before_system', 'after_system', 'at_depth', 'post_history'].indexOf(raw.position) !== -1) normalized.position = raw.position;
    if (typeof raw.depth === 'number' && isFinite(raw.depth)) normalized.depth = Math.max(0, Math.min(999, Math.round(raw.depth)));
    if (typeof raw.xmlTag === 'string' && /^[a-zA-Z0-9_\u3400-\u9fff-]+$/.test(raw.xmlTag)) normalized.xmlTag = raw.xmlTag.toLowerCase();
    if (typeof raw.contentType === 'string') normalized.contentType = raw.contentType;
    if (Array.isArray(raw.items)) normalized.items = safeClone(raw.items);
    if (Array.isArray(raw.wordGroups)) normalized.wordGroups = safeClone(raw.wordGroups);
    return normalized;
  }

  /**
   * 规范化整个预设库：仅接受数组，保证每项都含 id / name / modules / regexRules
   * regexRules 为该预设专属的正则规则（三层正则之「预设层」，随预设一起云同步）
   */
  function normalizePromptPresets(raw) {
    if (!Array.isArray(raw)) return [];
    var list = [];
    raw.forEach(function (item) {
      if (!item || typeof item !== 'object') return;
      var modules = [];
      if (Array.isArray(item.modules)) {
        item.modules.forEach(function (mod) {
          var normalized = normalizePresetModule(mod);
          if (normalized) modules.push(normalized);
        });
      }
      var preset = {
        id: typeof item.id === 'string' && item.id ? item.id : genPresetId(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '未命名预设',
        modules: modules,
        // 预设专属正则：历史数据无该字段时补空数组（幂等）
        regexRules: Array.isArray(item.regexRules) ? normalizeRegexRules(item.regexRules) : []
      };
      if (typeof item.firstMessage === 'string') preset.firstMessage = item.firstMessage;
      if (Array.isArray(item.snapshots)) preset.snapshots = safeClone(item.snapshots);
      if (Array.isArray(item.quickModes)) preset.quickModes = safeClone(item.quickModes);
      list.push(preset);
    });
    return list;
  }

  /**
   * 从 localStorage 读取全局大预设库（启动时调用）
   */
  function loadPromptPresets() {
    var raw = null;
    try {
      raw = readStorageRaw(PROMPT_PRESETS_KEY);
    } catch (err) {
      raw = null;
    }
    promptPresets = normalizePromptPresets(safeJsonParse(raw));
  }

  /**
   * 保存全局大预设库：写库 + 刷新全局时间戳 + 触发云端静默上传
   * 所有增删改（新建 / 重命名 / 删除 / 模块编辑 / 排序 / 开关）都必须走这里
   */
  function persistPromptPresets() {
    var saved = writeStorageValue(PROMPT_PRESETS_KEY, promptPresets);
    touchLastModified(); // 预设库属于全局数据，参与双向同步的新旧判定
    if (!isBooting && !applyingCloudData) scheduleCloudUpload();
    return saved;
  }

  /**
   * 按 id 查找大预设
   */
  function getPresetById(presetId) {
    if (!presetId) return null;
    for (var i = 0; i < promptPresets.length; i++) {
      if (promptPresets[i].id === presetId) return promptPresets[i];
    }
    return null;
  }

  /**
   * 取当前会话绑定的大预设：未绑定或已失效时返回 null
   */
  function getSubChatPreset(session, sub = getActiveSubChat(session)) {
    return session && !sub?.parentSubChatId ? getPresetById(session.presetId) : null;
  }

  function getCurrentSessionPreset() {
    return getSubChatPreset(getCurrentSession());
  }

  // 词库仅在消费时拼装，保留前缀与词条各自的编辑数据。
  function presetModuleText(mod) {
    var content = typeof mod.content === 'string' ? mod.content.trim() : '';
    if (mod.contentType === 'wordlist') {
      var groups = Array.isArray(mod.wordGroups) ? mod.wordGroups : [{ prefix: content, items: mod.items }];
      return groups.map(function (group) {
        if (!group || typeof group !== 'object') return '';
        var prefix = typeof group.prefix === 'string' ? group.prefix.trim() : '';
        var joinedItems = (Array.isArray(group.items) ? group.items : [])
          .filter(function (item) { return typeof item === 'string' && item.trim(); })
          .map(function (item) { return item.trim(); }).join('、');
        return prefix ? prefix + (joinedItems ? (/[：:]$/.test(prefix) ? '' : '\n') + joinedItems : '') : joinedItems;
      }).filter(Boolean).join('\n\n');
    }
    // XML 模块只在消费时还原外壳，编辑数据仍保持原正文；已有外壳不重复包裹。
    var tag = mod.xmlTag;
    if (content && typeof tag === 'string' && /^[a-zA-Z0-9_\u3400-\u9fff-]+$/.test(tag) &&
        !new RegExp('^<' + tag + '>\\s*[\\s\\S]*</' + tag + '>$', 'i').test(content)) {
      return '<' + tag + '>\n' + content + '\n</' + tag + '>';
    }
    return content;
  }

  // 酒馆数值位置 1 与 at_depth 等价；显式深度优先于旧 roleType 分组。
  function presetModulePlacement(mod) {
    if (mod.position === 1 || mod.position === 'at_depth') return 'at_depth';
    if (mod.roleType === 'prefill') return '';
    if (mod.position === 'before_system' || mod.position === 'after_system') return mod.position;
    if (mod.role && mod.role !== 'system' && mod.roleType !== 'post_history') return 'after_system';
    return '';
  }

  function injectPresetPositionedModules(messages, preset, session) {
    var modules = preset && Array.isArray(preset.modules) ? preset.modules : [];
    var head = 0;
    while (head < messages.length && messages[head].role === 'system') head++;
    var slots = new Map();
    modules.forEach(function (mod) {
      if (!mod || mod.enabled !== true) return;
      var placement = presetModulePlacement(mod), content = presetModuleText(mod);
      if (!placement || !content) return;
      var index = placement === 'before_system' ? 0 : placement === 'after_system' ? head :
        Math.max(head, messages.length - (typeof mod.depth === 'number' ? mod.depth : 4));
      if (!slots.has(index)) slots.set(index, []);
      slots.get(index).push({role:mod.role || (mod.roleType === 'prefill' ? 'assistant' : 'system'), content:replaceMacros(content, session)});
    });
    // 深度按同一历史快照计算，同深度保持模块顺序，不互相挤动。
    Array.from(slots.keys()).sort(function (a, b) { return b - a; }).forEach(function (index) {
      messages.splice.apply(messages, [index, 0].concat(slots.get(index)));
    });
  }

  /**
   * 把某个大预设下「已开启、非空、且作用方式为常规系统指令」的小模块拼接为顶部 #0 系统提示词
   * 注意：prefill / post_history 模块不参与这里，由 collectPresetRoleParts 单独收集
   * @return {string} 无可发送内容时返回空字符串
   */
  function buildPresetSystemPrompt(preset) {
    if (!preset || !Array.isArray(preset.modules)) return '';
    var parts = [];
    preset.modules.forEach(function (mod) {
      if (!mod || mod.enabled !== true) return;
      // 仅常规系统指令合并到顶部 #0
      if (presetModulePlacement(mod) || (mod.roleType && mod.roleType !== 'system')) return;
      var content = presetModuleText(mod);
      if (!content) return;
      parts.push(content);
    });
    return parts.join('\n\n');
  }

  /**
   * 收集某个预设下「已开启且非空」的预输入 / 后置强指令模块
   * @return {{ prefillText: string, postHistoryText: string, keepPrefill: boolean }}
   *   prefillText    : 所有 prefill 模块拼接文本（作为最后一条 assistant 消息）
   *   postHistoryText: 所有 post_history 模块拼接文本（插在最新用户消息上方）
   *   keepPrefill    : 是否至少有一个 prefill 模块要求保留显示（多个模块时任一勾选即保留）
   */
  function collectPresetRoleParts(preset) {
    var prefillParts = [];
    var postParts = [];
    var keepPrefill = false;
    if (preset && Array.isArray(preset.modules)) {
      preset.modules.forEach(function (mod) {
        if (!mod || mod.enabled !== true || presetModulePlacement(mod)) return;
        var content = presetModuleText(mod);
        if (!content) return;
        if (mod.roleType === 'prefill') {
          prefillParts.push(content);
          if (mod.keepPrefillInReply === true) keepPrefill = true;
        } else if (mod.roleType === 'post_history') {
          postParts.push(content);
        }
      });
    }
    return {
      prefillText: prefillParts.join('\n\n'),
      postHistoryText: postParts.join('\n\n'),
      keepPrefill: keepPrefill
    };
  }

  /**
   * 按当前会话绑定的预设拼出要发送的系统提示词（供请求组装调用）
   */
  function buildSessionSystemPrompt(session) {
    return buildPresetSystemPrompt(getSubChatPreset(session));
  }

  /**
   * 同步顶部入口按钮的高亮状态：已绑定有效大预设时轻微高亮
   */
  function refreshPresetButtonState() {
    var active = !!getCurrentSessionPreset();
    if (els.presetBtn) {
      els.presetBtn.classList.toggle('has-active', active);
      els.presetBtn.title = active
        ? '系统提示词预设（当前已启用）'
        : '系统提示词预设';
    }
    // 顶部 #0 一站式控制台入口同步刷新
    refreshTopPresetUI();
  }

  /**
   * 打开预设管理弹窗并渲染
   */
  function openPresetModal() {
    cancelToolbarHolds();
    if (!els.presetModal) return;
    renderPresetSelect();
    renderPresetModules();
    els.presetModal.classList.add('show');
    els.presetModal.setAttribute('aria-hidden', 'false');
  }

  /**
   * 关闭预设管理弹窗（同时关闭小模块编辑窗口，未保存的修改一律丢弃）
   */
  function closePresetModal() {
    closeModuleEditModal();
    if (!els.presetModal) return;
    blurInside(els.presetModal);
    els.presetModal.classList.remove('show');
    els.presetModal.setAttribute('aria-hidden', 'true');
  }

  /**
   * 渲染大预设下拉框：首项固定为「未选择预设」占位符，值与当前会话同步
   */
  function renderPresetSelect() {
    if (!els.presetSelect) return;
    var session = getCurrentSession();
    var archived = !!getActiveSubChat(session)?.parentSubChatId;
    var selectedId = getSubChatPreset(session)?.id || '';

    els.presetSelect.innerHTML = '';
    selectedPresetIds.forEach(function (id) { if (!getPresetById(id)) selectedPresetIds.delete(id); });

    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '未选择预设（不使用系统提示词）';
    els.presetSelect.appendChild(placeholder);

    (archived ? [] : promptPresets).forEach(function (preset) {
      var opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name;
      els.presetSelect.appendChild(opt);
    });

    els.presetSelect.value = selectedId;
    renderPresetPicker(els.presetSelect);
    updatePresetToolbarState(selectedId);
  }

  /**
   * 未选择大预设时禁用「重命名 / 删除预设 / + 新增小模块」
   */
  function updatePresetToolbarState(selectedId) {
    var disabled = !selectedId;
    if (els.presetRenameBtn) els.presetRenameBtn.disabled = disabled;
    if (els.presetDeleteBtn) els.presetDeleteBtn.disabled = disabled;
    if (els.presetAddModuleBtn) els.presetAddModuleBtn.disabled = disabled;
  }

  /**
   * 渲染小模块列表：支持拖拽排序 + 滑块开关
   */
  function renderPresetModules() {
    if (!els.presetModuleList) return;
    els.presetModuleList.innerHTML = '';
    var preset = getCurrentSessionPreset();

    if (!preset) {
      els.presetModuleList.appendChild(
        createPresetEmptyTip('当前对话未启用系统提示词预设，请从上方选择或新建预设')
      );
      return;
    }

    if (moduleBatchScope !== preset) { moduleBatchScope = preset; selectedModuleIds.clear(); moduleBatchSelecting = false; }
    selectedModuleIds.forEach(function (id) { if (!preset || !preset.modules.some(function (mod) { return mod.id === id; })) selectedModuleIds.delete(id); });
    els.presetModuleList.appendChild(createBatchToolbar('modules', selectedModuleIds, ['all','enable','disable','delete']));
    if (!Array.isArray(preset.modules) || preset.modules.length === 0) {
      els.presetModuleList.appendChild(
        createPresetEmptyTip('当前预设暂无小模块，请点击上方「+ 新增小模块」添加')
      );
      return;
    }

    preset.modules.forEach(function (mod) {
      els.presetModuleList.appendChild(createPresetModuleRow(preset, mod));
    });
  }

  /**
   * 构建列表空状态提示（干净的居中文字）
   */
  function createPresetEmptyTip(text) {
    var tip = document.createElement('div');
    tip.className = 'preset-empty';
    tip.textContent = text;
    return tip;
  }

  /**
   * 构建单个小模块条目：拖拽手柄 + 名称区 + 纯 CSS 滑块开关
   */
  function createPresetModuleRow(preset, mod) {
    var row = document.createElement('div');
    row.className = 'preset-module-item';
    row.setAttribute('data-module-id', mod.id);
    row.setAttribute('draggable', 'true');
    var batchCheck = document.createElement('input');
    batchCheck.type = 'checkbox'; batchCheck.className = 'batch-checkbox'; batchCheck.checked = selectedModuleIds.has(mod.id); batchCheck.hidden = !moduleBatchSelecting;
    batchCheck.title = '选择模块'; batchCheck.setAttribute('aria-label', '选择模块'); batchCheck.dataset.batchSelect = 'module';
    row.classList.toggle('batch-selected', batchCheck.checked); row.appendChild(batchCheck);

    // 1. 左侧拖拽手柄
    var handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M8 5h1m6 0h1M8 12h1m6 0h1M8 19h1m6 0h1"/></svg>';
    handle.title = '按住拖动调整顺序';
    handle.setAttribute('aria-hidden', 'true');

    // 2. 中间小模块名称（点击打开独立编辑窗口）
    var trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'module-name-trigger';
    trigger.title = '点击编辑该小模块';

    var nameEl = document.createElement('span');
    nameEl.className = 'module-name';
    nameEl.textContent = mod.name || '未命名模块';

    var previewEl = document.createElement('span');
    previewEl.className = 'module-preview';
    previewEl.textContent = (mod.content || '').replace(/\s+/g, ' ').trim() || '（暂无内容）';

    trigger.appendChild(nameEl);
    trigger.appendChild(previewEl);
    trigger.addEventListener('click', function () {
      // 触摸拖拽松手后浏览器可能补发 click，这里跳过以免误开编辑窗口
      if (row._dragMoved) {
        row._dragMoved = false;
        return;
      }
      openModuleEditModal(preset.id, mod.id);
    });

    // 3. 右侧纯 CSS 胶囊滑块开关
    var switchLabel = document.createElement('label');
    switchLabel.className = 'ui-switch';
    switchLabel.title = mod.enabled === true ? '点击关闭该模块' : '点击开启该模块';

    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = mod.enabled === true;
    checkbox.addEventListener('change', function () {
      mod.enabled = checkbox.checked;
      switchLabel.title = mod.enabled ? '点击关闭该模块' : '点击开启该模块';
      persistPromptPresets();
    });

    var slider = document.createElement('span');
    slider.className = 'ui-switch-track';

    switchLabel.appendChild(checkbox);
    switchLabel.appendChild(slider);

    row.appendChild(handle);
    row.appendChild(trigger);
    row.appendChild(switchLabel);

    bindModuleDragSort(row, handle);

    return row;
  }

  /**
   * 把 DOM 中的实际顺序回写到对应大预设的 modules 数组并持久化
   */
  function commitModuleOrder(preset) {
    if (!els.presetModuleList) return;
    var rows = els.presetModuleList.querySelectorAll('.preset-module-item');
    var map = {};
    preset.modules.forEach(function (mod) {
      map[mod.id] = mod;
    });

    var ordered = [];
    Array.prototype.forEach.call(rows, function (row) {
      var id = row.getAttribute('data-module-id');
      if (id && map[id]) {
        ordered.push(map[id]);
        delete map[id];
      }
    });
    // 兜底：极端情况下未被渲染的模块追加到末尾，避免数据丢失
    preset.modules.forEach(function (mod) {
      if (map[mod.id]) ordered.push(mod);
    });

    preset.modules = ordered;
    persistPromptPresets();
  }

  /**
   * 原生 HTML5 拖拽 + 移动端触摸拖拽排序（无「上移 / 下移」按钮）
   */
  function armModuleDrag(row, e) {
    var target = e.target;
    var excluded = target.closest('input, textarea, select, label, .ui-switch, .module-row-actions, .module-icon-btn, [contenteditable="true"], .module-content, .module-preview, .wb-editor');
    var header = !excluded && (target === row || target.closest('.drag-handle, .module-name-trigger, .module-name'));
    var selection = window.getSelection(), anchor = selection && selection.anchorNode;
    var anchorEl = anchor && (anchor.nodeType === 1 ? anchor : anchor.parentElement);
    var selectedBody = anchorEl && row.contains(anchorEl) && anchorEl.closest('textarea, [contenteditable="true"], .module-content, .module-preview, .wb-editor');
    if (!target.closest('.drag-handle') && selectedBody && !selection.isCollapsed && !header) return false;
    if (e.button !== 0 || !header) return false;
    if (selection) selection.removeAllRanges();
    return true;
  }
  function bindModuleDragSort(row, handle) {
    var dragArmed = false;
    row.draggable = false;
    row.addEventListener('mousedown', function (e) {
      dragArmed = armModuleDrag(row, e);
      e.stopPropagation();
      row.draggable = dragArmed;
    });
    function disarm() { dragArmed = false; row.draggable = false; }
    row.addEventListener('mouseup', disarm);
    row.addEventListener('dragover', function (e) { e.stopPropagation(); handleModuleDragOver(e); });
    row.addEventListener('drop', function (e) { e.preventDefault(); e.stopPropagation(); disarm(); var p = getCurrentSessionPreset(); if (p) commitModuleOrder(p); });
    row.addEventListener('dragstart', function (e) {
      e.stopPropagation();
      if (!dragArmed || !e.dataTransfer) {
        e.preventDefault(); e.stopPropagation(); return;
      }
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('text/plain', row.getAttribute('data-module-id') || '');
      } catch (err) {
        /* 部分浏览器禁止写入自定义数据，忽略即可 */
      }
    });

    row.addEventListener('dragend', function (e) {
      e.stopPropagation(); disarm();
      row.classList.remove('dragging');
      var preset = getCurrentSessionPreset();
      if (preset) commitModuleOrder(preset);
    });

    if (!els.presetModuleList) return;

    // 触摸拖动：以 elementFromPoint 定位目标行后实时换位
    var touchStartY = 0;
    handle.addEventListener('touchstart', function (e) {
      if (!e.touches || !e.touches.length) return;
      touchStartY = e.touches[0].clientY;
      row.classList.add('dragging');
    }, { passive: true });

    handle.addEventListener('touchmove', function (e) {
      if (!row.classList.contains('dragging') || !e.touches || !e.touches.length) return;
      if (Math.abs(e.touches[0].clientY - touchStartY) < 6) return;
      e.preventDefault();
      row._dragMoved = true;

      var point = e.touches[0];
      var overEl = document.elementFromPoint(point.clientX, point.clientY);
      var targetRow = overEl && overEl.closest ? overEl.closest('.preset-module-item') : null;
      if (!targetRow || targetRow === row) return;

      var rect = targetRow.getBoundingClientRect();
      if (point.clientY < rect.top + rect.height / 2) {
        els.presetModuleList.insertBefore(row, targetRow);
      } else {
        els.presetModuleList.insertBefore(row, targetRow.nextSibling);
      }
    }, { passive: false });

    handle.addEventListener('touchend', function () {
      if (!row.classList.contains('dragging')) return;
      row.classList.remove('dragging');
      var preset = getCurrentSessionPreset();
      if (preset) commitModuleOrder(preset);
    });

    handle.addEventListener('touchcancel', function () {
      row.classList.remove('dragging');
      var preset = getCurrentSessionPreset();
      if (preset) commitModuleOrder(preset);
    });
  }

  /**
   * 列表容器上的 dragover：实时把拖拽行移动到光标位置
   * （仅在 bindEvents 中绑定一次，避免每个条目重复绑定造成排序抖动）
   */
  function handleModuleDragOver(e) {
    e.stopPropagation();
    if (!els.presetModuleList) return;
    var dragging = els.presetModuleList.querySelector('.preset-module-item.dragging');
    if (!dragging) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    var afterEl = getDragAfterElement(els.presetModuleList, e.clientY);
    if (afterEl === null) {
      els.presetModuleList.appendChild(dragging);
    } else if (afterEl !== dragging) {
      els.presetModuleList.insertBefore(dragging, afterEl);
    }
  }

  /**
   * 找到拖拽时应插入到其前面的行（依据鼠标纵坐标）
   */
  function getDragAfterElement(container, y) {
    var rows = Array.prototype.slice.call(
      container.querySelectorAll('.preset-module-item:not(.dragging)')
    );
    var closest = { offset: Number.NEGATIVE_INFINITY, element: null };
    rows.forEach(function (row) {
      var rect = row.getBoundingClientRect();
      var offset = y - rect.top - rect.height / 2;
      if (offset < 0 && offset > closest.offset) {
        closest = { offset: offset, element: row };
      }
    });
    return closest.element;
  }

  /**
   * 切换当前对话绑定的大预设：仅更新当前会话的 presetId（占位符 => null）
   */
  function handlePresetSelectChange(value) {
    var session = getCurrentSession();
    if (!session || getActiveSubChat(session)?.parentSubChatId) return;

    var presetId = value && getPresetById(value) ? value : null;
    session.presetId = presetId;
    var openingApplied = applyPresetOpeningToSession(session, getPresetById(presetId));
    session.updatedAt = Date.now();
    persistSessions();
    touchLastModified();
    if (!isBooting && !applyingCloudData) scheduleCloudUpload();

    updatePresetToolbarState(presetId || '');
    renderPresetModules();
    refreshPresetButtonState();
    refreshMemoryContext();
    if (openingApplied) renderMessages();

    // 顶部 #0 下拉面板同步（若正展开则立即重绘）
    if (topPresetOpen) {
      renderTopPresetSelect();
      renderTopPresetModules();
    }
  }

  /**
   * 新建大预设：输入名称后自动切换到该新预设
   */
  async function createPresetFlow() {
    var name = await window.showAppPrompt('预设名称', '新预设');
    if (name === null) return;
    name = name.trim();
    if (!name) {
      void window.showAppAlert('预设名称不能为空');
      return;
    }

    var preset = {
      id: genPresetId(),
      name: name,
      modules: [],
      // 预设专属正则规则（三层正则之「预设层」）
      regexRules: []
    };
    promptPresets.push(preset);

    // 创建后自动把当前对话切换到该新大预设
    var session = getCurrentSession();
    if (session && !getActiveSubChat(session)?.parentSubChatId) {
      session.presetId = preset.id;
      session.updatedAt = Date.now();
      persistSessions();
    }

    persistPromptPresets();
    renderPresetSelect();
    renderPresetModules();
    refreshPresetButtonState();
    if (topPresetOpen) {
      renderTopPresetSelect();
      renderTopPresetModules();
    }
  }

  /**
   * 重命名当前选中大预设
   */
  async function renamePresetFlow() {
    var preset = getCurrentSessionPreset();
    if (!preset) return;

    var name = await window.showAppPrompt('预设名称', preset.name);
    if (name === null || getPresetById(preset.id) !== preset) return;
    name = name.trim();
    if (!name) {
      void window.showAppAlert('预设名称不能为空');
      return;
    }

    preset.name = name;
    persistPromptPresets();
    renderPresetSelect();
    renderPresetModules();
    refreshTopPresetUI();
    if (topPresetOpen) {
      renderTopPresetSelect();
      renderTopPresetModules();
    }
  }

  /**
   * 删除指定或当前预设：确认后绑定首个剩余项，至少保留一个。
   */
  async function deletePresetFlow(presetId) {
    var preset = typeof presetId === 'string' ? getPresetById(presetId) : getCurrentSessionPreset();
    if (!preset) return;
    if (promptPresets.length <= 1) { showToast('至少保留一个预设'); return; }

    var ok = await window.showAppConfirm('删除预设「' + preset.name + '」？');
    if (!ok || getPresetById(preset.id) !== preset || promptPresets.length <= 1) return;

    promptPresets = promptPresets.filter(function (item) {
      return item.id !== preset.id;
    });

    // 所有绑定了该预设的会话回退到首项，避免留下失效引用。
    sessions.forEach(function (session) {
      if (session.presetId === preset.id) session.presetId = promptPresets[0].id;
    });

    persistSessions();
    persistPromptPresets();
    renderPresetSelect();
    renderPresetModules();
    refreshPresetButtonState();
    refreshMemoryContext();
    if (topPresetOpen) {
      renderTopPresetSelect();
      renderTopPresetModules();
    }
  }

  /**
   * 打开小模块独立编辑窗口
   * @param {string} presetId 所属大预设
   * @param {string|null} moduleId 传 null 表示新增模块
   */
  function openModuleEditModal(presetId, moduleId) {
    var preset = getPresetById(presetId);
    if (!preset || !els.moduleEditModal) return;

    var mod = null;
    if (moduleId) {
      preset.modules.forEach(function (item) {
        if (item.id === moduleId) mod = item;
      });
      if (!mod) return;
    }

    editingModuleRef = { presetId: presetId, moduleId: moduleId || null };

    els.moduleNameInput.value = mod ? mod.name : '';
    els.moduleContentInput.value = mod ? mod.content : '';

    // 模块作用方式：老数据没有 roleType 一律按常规系统指令处理
    var roleType = mod && mod.roleType ? mod.roleType : 'system';
    if (els.moduleRoleSelect) els.moduleRoleSelect.value = roleType;
    if (els.moduleKeepPrefillInput) {
      els.moduleKeepPrefillInput.checked = !!(mod && mod.keepPrefillInReply === true);
    }
    syncPrefillOptionVisibility(roleType);

    if (els.moduleDeleteBtn) els.moduleDeleteBtn.hidden = !mod;

    els.moduleEditModal.classList.add('show');
    els.moduleEditModal.setAttribute('aria-hidden', 'false');
    els.moduleNameInput.focus();
  }

  /**
   * 按当前所选作用方式显示 / 隐藏「保留预输入显示」勾选项（仅 prefill 需要）
   */
  function syncPrefillOptionVisibility(roleType) {
    if (!els.modulePrefillOption) return;
    els.modulePrefillOption.hidden = roleType !== 'prefill';
  }

  /**
   * 关闭小模块编辑窗口：不做任何保存（严格保存门禁）
   */
  function closeModuleEditModal(e) {
    if (e && e.stopPropagation) e.stopPropagation();
    editingModuleRef = null;
    if (!els.moduleEditModal) return;
    blurInside(els.moduleEditModal);
    els.moduleEditModal.classList.remove('show');
    els.moduleEditModal.setAttribute('aria-hidden', 'true');
  }

  /**
   * 保存小模块：只有点击「保存」才写入所属大预设并刷新列表
   */
  function saveModuleFromEditor() {
    if (!editingModuleRef) return;
    var preset = getPresetById(editingModuleRef.presetId);
    if (!preset) {
      closeModuleEditModal();
      return;
    }

    var name = (els.moduleNameInput.value || '').trim();
    if (!name) {
      window.showAppAlert('请填写模块名称').then(function () { els.moduleNameInput.focus(); });
      return;
    }
    var content = els.moduleContentInput.value || '';
    var roleType = els.moduleRoleSelect ? els.moduleRoleSelect.value : 'system';
    if (roleType !== 'prefill' && roleType !== 'post_history') roleType = 'system';
    // 勾选项仅对 prefill 生效，避免切换作用方式后残留脏数据
    var keepPrefill =
      roleType === 'prefill' && els.moduleKeepPrefillInput
        ? els.moduleKeepPrefillInput.checked === true
        : false;

    if (editingModuleRef.moduleId) {
      // 编辑已有模块
      var found = null;
      preset.modules.forEach(function (item) {
        if (item.id === editingModuleRef.moduleId) found = item;
      });
      if (!found) {
        closeModuleEditModal();
        return;
      }
      found.name = name;
      found.content = content;
      found.roleType = roleType;
      found.keepPrefillInReply = keepPrefill;
      found.keepPrefillExplicit = true;
    } else {
      // 新增模块
      preset.modules.push({
        id: genModuleId(),
        name: name,
        content: content,
        enabled: true,
        roleType: roleType,
        keepPrefillInReply: keepPrefill,
        keepPrefillExplicit: true
      });
    }

    persistPromptPresets();
    closeModuleEditModal();
    renderPresetModules();
    // 顶部 #0 下拉内的模块列表同步刷新（弹窗关闭后仍保持展开状态）
    renderTopPresetModules();
  }

  /**
   * 删除当前编辑中的小模块（二次确认）
   */
  async function deleteModuleFromEditor() {
    if (!editingModuleRef || !editingModuleRef.moduleId) return;
    var preset = getPresetById(editingModuleRef.presetId);
    if (!preset) return;

    var ref = editingModuleRef;
    var ok = await window.showAppConfirm('删除该小模块？');
    if (!ok || editingModuleRef !== ref || getPresetById(preset.id) !== preset) return;

    var targetId = editingModuleRef.moduleId;
    preset.modules = preset.modules.filter(function (item) {
      return item.id !== targetId;
    });

    persistPromptPresets();
    closeModuleEditModal();
    renderPresetModules();
    renderTopPresetModules();
  }

  // === [ANCHOR: TOP_PRESET_CONSOLE] 顶部 #0 一站式预设控制台 ===
  /* ============ 顶部 #0 常驻入口 + 下拉面板 ============ */

  /**
   * 刷新顶部 #0 入口文案与高亮状态（每次会话切换 / 预设变更后调用）
   */
  function refreshTopPresetUI() {
    var preset = getCurrentSessionPreset();
    if (els.topPresetLabel) {
      els.topPresetLabel.textContent = preset ? preset.name : '未启用预设';
    }
    if (els.topPresetTrigger) {
      els.topPresetTrigger.classList.toggle('has-active', !!preset);
      els.topPresetTrigger.title = preset
        ? '#0 系统提示词：# ' + preset.name + '（点击管理）'
        : '#0 系统提示词：未启用预设（点击管理）';
    }
  }

  /**
   * 打开顶部 #0 下拉面板（同时渲染预设下拉框与模块列表）
   */
  function openTopPresetDropdown() {
    cancelToolbarHolds();
    if (!els.topPresetDropdown) return;
    renderTopPresetSelect();
    renderTopPresetModules();
    els.topPresetDropdown.hidden = false;
    topPresetOpen = true;
    if (els.topPresetTrigger) els.topPresetTrigger.setAttribute('aria-expanded', 'true');
    if (els.tpPreviewBtn) els.tpPreviewBtn.disabled = !getCurrentSessionPreset();
  }

  /**
   * 收起顶部 #0 下拉面板
   */
  function closeTopPresetDropdown() {
    if (!els.topPresetDropdown) return;
    els.topPresetDropdown.hidden = true;
    document.querySelectorAll('.preset-picker-menu').forEach(function (menu) {
      menu.hidden = true;
      if (menu._presetOwner) menu._presetOwner.firstElementChild.setAttribute('aria-expanded', 'false');
    });
    topPresetOpen = false;
    if (els.topPresetTrigger) els.topPresetTrigger.setAttribute('aria-expanded', 'false');
  }

  /**
   * 切换顶部 #0 下拉面板展开 / 收起
   */
  function toggleTopPresetDropdown() {
    cancelToolbarHolds();
    if (topPresetOpen) {
      closeTopPresetDropdown();
    } else {
      openTopPresetDropdown();
    }
  }

  /**
   * 渲染顶部下拉的大预设选择框（首项为「不启用预设」）
   */
  function renderTopPresetSelect() {
    if (!els.topPresetSelect) return;
    var session = getCurrentSession();
    var archived = !!getActiveSubChat(session)?.parentSubChatId;
    var selectedId = getSubChatPreset(session)?.id || '';

    els.topPresetSelect.innerHTML = '';
    selectedPresetIds.forEach(function (id) { if (!getPresetById(id)) selectedPresetIds.delete(id); });

    var none = document.createElement('option');
    none.value = '';
    none.textContent = '不启用预设（无系统提示词）';
    els.topPresetSelect.appendChild(none);

    (archived ? [] : promptPresets).forEach(function (preset) {
      var opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name;
      els.topPresetSelect.appendChild(opt);
    });

    els.topPresetSelect.value = selectedId;
    renderPresetPicker(els.topPresetSelect);
    updateTopPresetToolbarState(selectedId);
  }

  // 保留原生选择器作为同步源；可见选项支持独立删除，不触发选择切换。
  function renderPresetPicker(select) {
    var wrap = select.parentElement.querySelector('.preset-picker');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'preset-picker';
      select.insertAdjacentElement('afterend', wrap);
      select.hidden = true;
      wrap.innerHTML = '<button type="button" class="tp-select preset-picker-trigger" aria-expanded="false" title="切换预设"></button><div class="preset-picker-menu" hidden></div>';
      var floatingMenu = wrap.lastElementChild;
      wrap._menu = floatingMenu;
      floatingMenu._presetOwner = wrap;
      document.body.appendChild(floatingMenu);
      function closePicker() {
        floatingMenu.hidden = true;
        wrap.firstElementChild.setAttribute('aria-expanded', 'false');
      }
      function positionPicker() {
        if (floatingMenu.hidden) return;
        if (!wrap.getClientRects().length) { closePicker(); return; }
        var rect = wrap.firstElementChild.getBoundingClientRect();
        var width = Math.min(240, window.innerWidth - 24);
        var below = window.innerHeight - rect.bottom - 16;
        var above = rect.top - 16;
        var up = below < 160 && above > below;
        floatingMenu.style.position = 'fixed';
        floatingMenu.style.zIndex = '110';
        floatingMenu.style.width = width + 'px';
        floatingMenu.style.maxHeight = Math.max(0, Math.min(280, up ? above : below)) + 'px';
        floatingMenu.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)) + 'px';
        floatingMenu.style.top = (up ? Math.max(12, rect.top - floatingMenu.offsetHeight - 4) : rect.bottom + 4) + 'px';
      }
      wrap._positionMenu = positionPicker;
      wrap.firstElementChild.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var opening = floatingMenu.hidden;
        document.querySelectorAll('.preset-picker-menu').forEach(function (other) {
          other.hidden = true;
          if (other._presetOwner) other._presetOwner.firstElementChild.setAttribute('aria-expanded', 'false');
        });
        floatingMenu.hidden = !opening;
        wrap.firstElementChild.setAttribute('aria-expanded', String(opening));
        positionPicker();
      });
      // 在重绘移除选项之前截断冒泡，不让外部关闭逻辑误判旧节点。
      floatingMenu.addEventListener('click', function (e) { e.stopPropagation(); });
      document.addEventListener('click', function (e) {
        var path = e.composedPath ? e.composedPath() : [];
        if (path.indexOf(wrap) < 0 && path.indexOf(floatingMenu) < 0 &&
            !wrap.contains(e.target) && !floatingMenu.contains(e.target) &&
            !e.target.closest('.app-dialog-overlay, .feature-help-overlay')) closePicker();
      });
      window.addEventListener('resize', positionPicker);
      window.addEventListener('scroll', positionPicker, true);
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && !floatingMenu.hidden && !document.querySelector('.app-dialog-overlay:not([hidden])')) {
          closePicker(); e.stopPropagation();
        }
      }, true);
    }
    selectedPresetIds.forEach(function (id) { if (!getPresetById(id)) selectedPresetIds.delete(id); });
    wrap.firstElementChild.textContent = select.options[select.selectedIndex] ? select.options[select.selectedIndex].textContent : '不启用预设';
    var menu = wrap._menu;
    menu.innerHTML = '';
    var presetActions = createBatchToolbar('presets', selectedPresetIds, ['all','export','delete']);
    presetActions._select = select;
    presetActions.addEventListener('click', handlePresetBatchClick);
    menu.appendChild(presetActions);
    Array.from(select.options).forEach(function (option) {
      var row = document.createElement('div');
      row.className = 'preset-picker-option';
      if (option.value && (selectedPresetIds.has(option.value) || document.body.classList.contains('preset-batch-selecting'))) {
        var selectBox = document.createElement('input'); selectBox.type = 'checkbox'; selectBox.className = 'batch-checkbox';
        selectBox.checked = selectedPresetIds.has(option.value); selectBox.dataset.batchSelect = 'preset'; selectBox.title = '选择预设';
        selectBox.setAttribute('aria-label', '选择预设');
        selectBox.addEventListener('change', function () { if (selectBox.checked) selectedPresetIds.add(option.value); else selectedPresetIds.delete(option.value); refreshBatchPresetPickers(); });
        row.appendChild(selectBox);
      }
      var choose = document.createElement('button');
      choose.type = 'button';
      choose.className = 'preset-picker-name';
      choose.textContent = option.textContent;
      choose.title = option.textContent;
      choose.setAttribute('aria-pressed', String(option.value === select.value));
      choose.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (option.value && document.body.classList.contains('preset-batch-selecting')) {
          selectedPresetIds.has(option.value) ? selectedPresetIds.delete(option.value) : selectedPresetIds.add(option.value);
          refreshBatchPresetPickers(); return;
        }
        select.value = option.value;
        select.dispatchEvent(new Event('change', {bubbles:true}));
        renderPresetPicker(select);
        menu.hidden = true;
        wrap.firstElementChild.setAttribute('aria-expanded', 'false');
      });
      row.appendChild(choose);
      if (option.value) {
        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'preset-picker-delete';
        remove.title = promptPresets.length <= 1 ? '至少保留一个预设' : '删除此预设';
        remove.setAttribute('aria-label', remove.title);
        remove.disabled = promptPresets.length <= 1;
        remove.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg>';
        remove.addEventListener('click', async function (e) {
          e.preventDefault();
          e.stopPropagation();
          await deletePresetFlow(option.value);
          renderPresetPicker(select);
          menu.hidden = false;
          wrap.firstElementChild.setAttribute('aria-expanded', 'true');
          wrap._positionMenu();
        });
        row.appendChild(remove);
      }
      menu.appendChild(row);
    });
    wrap._positionMenu();
  }

  /**
   * 未选择预设时禁用重命名 / 删除 / 新增模块 / 预览
   */
  function updateTopPresetToolbarState(selectedId) {
    var disabled = !selectedId;
    if (els.tpRenameBtn) els.tpRenameBtn.disabled = disabled;
    if (els.tpDeleteBtn) els.tpDeleteBtn.disabled = disabled;
    if (els.tpAddModuleBtn) els.tpAddModuleBtn.disabled = disabled;
    if (els.tpPreviewBtn) els.tpPreviewBtn.disabled = disabled;
  }

  /**
   * 渲染顶部下拉的小模块列表（自动展开，无需再点开内容）
   */
  function renderTopPresetModules() {
    if (!els.tpModuleList) return;
    els.tpModuleList.innerHTML = '';

    var preset = getCurrentSessionPreset();
    if (moduleBatchScope !== preset) { moduleBatchScope = preset; selectedModuleIds.clear(); moduleBatchSelecting = false; }
    selectedModuleIds.forEach(function (id) { if (!preset || !preset.modules.some(function (mod) { return mod.id === id; })) selectedModuleIds.delete(id); });
    if (preset) els.tpModuleList.appendChild(createBatchToolbar('modules', selectedModuleIds, ['all','enable','disable','delete']));
    if (!preset) {
      els.tpModuleList.appendChild(
        createPresetEmptyTip('当前对话未启用系统提示词预设，请在上方选择或新建预设')
      );
      return;
    }

    if (!Array.isArray(preset.modules) || preset.modules.length === 0) {
      els.tpModuleList.appendChild(
        createPresetEmptyTip('当前预设暂无小模块，请点击底部「+ 新增小模块」添加')
      );
      return;
    }

    preset.modules.forEach(function (mod) {
      els.tpModuleList.appendChild(createTopModuleRow(preset, mod));
    });
  }

  /**
   * 构建模块作用方式胶囊元素（system 返回 null，不渲染）
   */
  function buildModuleRolePill(roleType) {
    if (roleType !== 'prefill' && roleType !== 'post_history') return null;
    var pill = document.createElement('span');
    pill.className = 'module-role-pill module-role-' + roleType;
    pill.textContent = roleType === 'prefill' ? '[预输入]' : '[后置]';
    pill.title =
      roleType === 'prefill'
        ? '该模块作为 Assistant 预输入，置于发送消息最末尾引导 AI 续写'
        : '该模块作为后置强指令，插在最新一条用户消息正上方';
    return pill;
  }

  /**
   * 构建顶部下拉内的小模块行：
   * 拖拽手柄 ⠿ + 名称 + 铅笔编辑 + 删除 × + 纯 CSS 胶囊开关
   */
  function createTopModuleRow(preset, mod) {
    var row = document.createElement('div');
    row.className = 'preset-module-item';
    row.setAttribute('data-module-id', mod.id);
    row.setAttribute('data-floor', mod.id);
    row.setAttribute('draggable', 'true');
    var batchCheck = document.createElement('input');
    batchCheck.type = 'checkbox'; batchCheck.className = 'batch-checkbox'; batchCheck.checked = selectedModuleIds.has(mod.id); batchCheck.hidden = !moduleBatchSelecting;
    batchCheck.title = '选择模块'; batchCheck.setAttribute('aria-label', '选择模块'); batchCheck.dataset.batchSelect = 'module';
    row.classList.toggle('batch-selected', batchCheck.checked); row.appendChild(batchCheck);

    // 1. 拖拽手柄
    var handle = document.createElement('span');
    handle.className = 'drag-handle';
    handle.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="16" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M8 5h1m6 0h1M8 12h1m6 0h1M8 19h1m6 0h1"/></svg>';
    handle.title = '按住拖动调整顺序';
    handle.setAttribute('aria-hidden', 'true');

    // 2. 名称 + 内容预览（点击整块也可编辑）
    var trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'module-name-trigger';
    trigger.title = '点击编辑该小模块';

    var nameEl = document.createElement('span');
    nameEl.className = 'module-name';
    nameEl.textContent = mod.name || '未命名模块';

    // 作用方式胶囊：预输入 / 后置（常规系统指令不显示标签，保持列表清爽）
    var rolePill = buildModuleRolePill(mod.roleType);

    var previewEl = document.createElement('span');
    previewEl.className = 'module-preview';
    previewEl.textContent = (mod.content || '').replace(/\s+/g, ' ').trim() || '（暂无内容）';

    trigger.appendChild(nameEl);
    if (rolePill) trigger.appendChild(rolePill);
    trigger.appendChild(previewEl);
    trigger.addEventListener('click', function () {
      if (row._dragMoved) {
        row._dragMoved = false;
        return;
      }
      openModuleEditModal(preset.id, mod.id);
    });

    // 3. 操作组：铅笔编辑 + 删除 ×
    var actions = document.createElement('div');
    actions.className = 'module-row-actions';

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'module-icon-btn';
    editBtn.title = '编辑该模块';
    editBtn.setAttribute('aria-label', '编辑该模块');
    var pencil = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    pencil.setAttribute('viewBox', '0 0 24 24');
    pencil.setAttribute('width', '14');
    pencil.setAttribute('height', '14');
    pencil.setAttribute('fill', 'none');
    pencil.setAttribute('stroke', 'currentColor');
    pencil.setAttribute('stroke-width', '1.8');
    pencil.setAttribute('stroke-linecap', 'round');
    pencil.setAttribute('stroke-linejoin', 'round');
    pencil.setAttribute('aria-hidden', 'true');
    [
      ['path', { d: 'M4.5 19.5h4l10-10a2.3 2.3 0 0 0-3.2-3.2l-10 10z' }],
      ['path', { d: 'M14.2 7.2l2.6 2.6' }]
    ].forEach(function (def) {
      var el = document.createElementNS('http://www.w3.org/2000/svg', def[0]);
      Object.keys(def[1]).forEach(function (key) {
        el.setAttribute(key, def[1][key]);
      });
      pencil.appendChild(el);
    });
    editBtn.appendChild(pencil);
    editBtn.addEventListener('click', function (event) {
      event.stopPropagation();
      openModuleEditModal(preset.id, mod.id);
    });

    var delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'module-icon-btn module-delete-x';
    delBtn.title = '删除该模块';
    delBtn.setAttribute('aria-label', '删除该模块');
    var cross = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    cross.setAttribute('viewBox', '0 0 24 24');
    cross.setAttribute('width', '14');
    cross.setAttribute('height', '14');
    cross.setAttribute('fill', 'none');
    cross.setAttribute('stroke', 'currentColor');
    cross.setAttribute('stroke-width', '2');
    cross.setAttribute('stroke-linecap', 'round');
    cross.setAttribute('aria-hidden', 'true');
    [
      ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
      ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }]
    ].forEach(function (def) {
      var el = document.createElementNS('http://www.w3.org/2000/svg', def[0]);
      Object.keys(def[1]).forEach(function (key) {
        el.setAttribute(key, def[1][key]);
      });
      cross.appendChild(el);
    });
    delBtn.appendChild(cross);
    delBtn.addEventListener('click', async function (event) {
      event.stopPropagation();
      var ok = await window.showAppConfirm('删除模块「' + (mod.name || '未命名模块') + '」？');
      if (!ok || getPresetById(preset.id) !== preset) return;
      preset.modules = preset.modules.filter(function (item) {
        return item.id !== mod.id;
      });
      persistPromptPresets();
      renderTopPresetModules();
      renderPresetModules();
    });

    // 4. 纯 CSS 胶囊开关：切换即时保存
    var switchLabel = document.createElement('label');
    switchLabel.className = 'ui-switch';
    switchLabel.title = mod.enabled === true ? '点击关闭该模块' : '点击开启该模块';

    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = mod.enabled === true;
    checkbox.addEventListener('change', function () {
      mod.enabled = checkbox.checked;
      switchLabel.title = mod.enabled ? '点击关闭该模块' : '点击开启该模块';
      persistPromptPresets();
    });

    var slider = document.createElement('span');
    slider.className = 'ui-switch-track';

    switchLabel.appendChild(checkbox);
    switchLabel.appendChild(slider);

    actions.appendChild(editBtn);
    actions.appendChild(delBtn);

    row.appendChild(handle);
    row.appendChild(trigger);
    row.appendChild(actions);
    row.appendChild(switchLabel);

    bindTopModuleDragSort(row, handle, preset);

    return row;
  }

  /**
   * 把顶部下拉 DOM 中的实际顺序回写到预设 modules 并持久化
   */
  function commitTopModuleOrder(preset) {
    if (!preset || !els.tpModuleList) return;
    var rows = els.tpModuleList.querySelectorAll('.preset-module-item');
    var map = {};
    preset.modules.forEach(function (mod) {
      map[mod.id] = mod;
    });

    var ordered = [];
    Array.prototype.forEach.call(rows, function (row) {
      var id = row.getAttribute('data-module-id');
      if (id && map[id]) {
        ordered.push(map[id]);
        delete map[id];
      }
    });
    preset.modules.forEach(function (mod) {
      if (map[mod.id]) ordered.push(mod);
    });

    preset.modules = ordered;
    persistPromptPresets();
    renderPresetModules();
  }

  /**
   * 顶部下拉内模块行的拖拽排序（HTML5 拖拽 + 触摸拖动）
   */
  function bindTopModuleDragSort(row, handle, preset) {
    var dragArmed = false;
    row.draggable = false;
    row.addEventListener('mousedown', function (e) {
      dragArmed = armModuleDrag(row, e);
      e.stopPropagation();
      row.draggable = dragArmed;
    });
    function disarm() { dragArmed = false; row.draggable = false; }
    row.addEventListener('mouseup', disarm);
    row.addEventListener('dragover', function (e) { e.stopPropagation(); handleTopModuleDragOver(e); });
    row.addEventListener('drop', function (e) { e.preventDefault(); e.stopPropagation(); disarm(); commitTopModuleOrder(preset); });
    row.addEventListener('dragstart', function (e) {
      e.stopPropagation();
      if (!dragArmed || !e.dataTransfer) {
        e.preventDefault(); e.stopPropagation(); return;
      }
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('text/plain', row.getAttribute('data-module-id') || '');
      } catch (err) {
        /* 部分浏览器禁止写入自定义数据，忽略 */
      }
    });

    row.addEventListener('dragend', function (e) {
      e.stopPropagation(); disarm();
      row.classList.remove('dragging');
      commitTopModuleOrder(preset);
    });

    var touchStartY = 0;
    handle.addEventListener('touchstart', function (e) {
      if (!e.touches || !e.touches.length) return;
      touchStartY = e.touches[0].clientY;
      row.classList.add('dragging');
    }, { passive: true });

    handle.addEventListener('touchmove', function (e) {
      if (!row.classList.contains('dragging') || !e.touches || !e.touches.length) return;
      if (Math.abs(e.touches[0].clientY - touchStartY) < 6) return;
      e.preventDefault();
      row._dragMoved = true;

      var point = e.touches[0];
      var overEl = document.elementFromPoint(point.clientX, point.clientY);
      var targetRow = overEl && overEl.closest ? overEl.closest('.preset-module-item') : null;
      if (!targetRow || targetRow === row || !els.tpModuleList) return;

      var rect = targetRow.getBoundingClientRect();
      if (point.clientY < rect.top + rect.height / 2) {
        els.tpModuleList.insertBefore(row, targetRow);
      } else {
        els.tpModuleList.insertBefore(row, targetRow.nextSibling);
      }
    }, { passive: false });

    handle.addEventListener('touchend', function () {
      if (!row.classList.contains('dragging')) return;
      row.classList.remove('dragging');
      commitTopModuleOrder(preset);
    });

    handle.addEventListener('touchcancel', function () {
      row.classList.remove('dragging');
      commitTopModuleOrder(preset);
    });
  }

  /**
   * 顶部下拉容器上的 dragover：实时把拖拽行移动到光标位置
   */
  function handleTopModuleDragOver(e) {
    e.stopPropagation();
    if (!els.tpModuleList) return;
    var dragging = els.tpModuleList.querySelector('.preset-module-item.dragging');
    if (!dragging) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    var rows = Array.prototype.slice.call(
      els.tpModuleList.querySelectorAll('.preset-module-item:not(.dragging)')
    );
    var closest = { offset: Number.NEGATIVE_INFINITY, element: null };
    rows.forEach(function (item) {
      var rect = item.getBoundingClientRect();
      var offset = e.clientY - rect.top - rect.height / 2;
      if (offset < 0 && offset > closest.offset) {
        closest = { offset: offset, element: item };
      }
    });

    if (closest.element === null) {
      els.tpModuleList.appendChild(dragging);
    } else if (closest.element !== dragging) {
      els.tpModuleList.insertBefore(dragging, closest.element);
    }
  }

  /**
   * 按 roleType 把当前预设「已启用且非空」的模块分成三组（供预览与计数）
   * @return {{
   *   systemText: string, systemCount: number,
   *   postHistoryText: string, postCount: number,
   *   prefillText: string, prefillCount: number,
   *   totalCount: number, totalChars: number
   * }}
   */
  function collectEnabledPromptParts(preset) {
    var systemParts = [];
    var postParts = [];
    var prefillParts = [];
    var systemCount = 0;
    var postCount = 0;
    var prefillCount = 0;
    if (preset && Array.isArray(preset.modules)) {
      preset.modules.forEach(function (mod) {
        if (!mod || mod.enabled !== true) return;
        var content = presetModuleText(mod);
        if (!content) return;
        var roleType = mod.roleType || 'system';
        if (roleType === 'prefill') {
          prefillParts.push(content);
          prefillCount++;
        } else if (roleType === 'post_history') {
          postParts.push(content);
          postCount++;
        } else {
          systemParts.push(content);
          systemCount++;
        }
      });
    }
    var systemText = systemParts.join('\n\n');
    var postHistoryText = postParts.join('\n\n');
    var prefillText = prefillParts.join('\n\n');
    return {
      systemText: systemText,
      systemCount: systemCount,
      postHistoryText: postHistoryText,
      postCount: postCount,
      prefillText: prefillText,
      prefillCount: prefillCount,
      totalCount: systemCount + postCount + prefillCount,
      totalChars: systemText.length + postHistoryText.length + prefillText.length
    };
  }

  /**
   * 打开「预览合并效果」只读弹窗
   */
  function openMergedPreview() {
    if (!els.presetMergedModal) return;
    var preset = getCurrentSessionPreset();
    var data = collectEnabledPromptParts(preset);

    if (els.presetMergedTitle) {
      els.presetMergedTitle.textContent = preset
        ? '合并效果预览 · ' + preset.name
        : '合并效果预览';
    }
    if (els.presetMergedMeta) {
      els.presetMergedMeta.textContent =
        '已启用 ' + data.totalCount + ' 个小模块 · 常规 ' + data.systemCount +
        ' / 后置 ' + data.postCount + ' / 预输入 ' + data.prefillCount +
        ' · 合计 ' + data.totalChars + ' 个字符';
    }
    if (els.presetMergedContent) {
      var buildSection = function (title, text, emptyTip) {
        var body = text ? text : emptyTip;
        return '<div class="merged-section">' +
          '<div class="merged-section-title">' + escapeHtml(title) + '</div>\n\n' +
          '<pre class="merged-section-body' + (text ? '' : ' is-empty') + '">' +
          escapeHtml(body) + '</pre></div>';
      };
      var html = '';
      html += buildSection('一、顶部 #0 系统提示词合并预览', data.systemText,
        '（当前没有已启用的常规系统指令模块）');
      html += buildSection('二、后置强指令预览（置于最新用户消息正上方）', data.postHistoryText,
        '（当前没有已启用的后置强指令模块）');
      html += buildSection('三、底部 Assistant 预输入预览（置于消息最末尾引导续写）', data.prefillText,
        '（当前没有已启用的预输入模块）');
      els.presetMergedContent.innerHTML = html;
    }
    if (els.presetMergedFoot) {
      els.presetMergedFoot.textContent = preset ? '预设：' + preset.name : '未启用预设';
    }

    els.presetMergedModal.classList.add('show');
    els.presetMergedModal.setAttribute('aria-hidden', 'false');
  }

  /**
   * 关闭合并效果预览弹窗（同时把焦点交还顶部入口，避免弹窗层叠残留）
   */
  function closeMergedPreview() {
    if (!els.presetMergedModal) return;
    blurInside(els.presetMergedModal);
    els.presetMergedModal.classList.remove('show');
    els.presetMergedModal.setAttribute('aria-hidden', 'true');
  }

  // === [ANCHOR: SUBCHAT_MANAGER] 内部对话（子对话 / 分支）管理 ===
  /* ============ 输入区左侧工具箱 + 内部对话管理 ============ */

  /**
   * 展开 / 收起输入区左侧自适应工具箱
   */
  function toggleInputToolbox(forceOpen) {
    if (!els.inputToolboxPanel || !els.inputToolboxBtn) return;
    var willOpen =
      typeof forceOpen === 'boolean' ? forceOpen : els.inputToolboxPanel.hidden === true;
    els.inputToolboxPanel.hidden = !willOpen;
    els.inputToolboxBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  /**
   * 收起工具箱（点击外部或选中工具后调用）
   */
  function closeInputToolbox() {
    toggleInputToolbox(false);
  }

  /**
   * 内部对话时间格式化：同年 MM-DD HH:mm，跨年 YYYY-MM-DD HH:mm
   */
  function formatSubChatTime(timestamp) {
    var ts = typeof timestamp === 'number' && isFinite(timestamp) ? timestamp : Date.now();
    var d = new Date(ts);
    var pad = function (n) {
      return n < 10 ? '0' + n : String(n);
    };
    var timePart = pad(d.getHours()) + ':' + pad(d.getMinutes());
    var datePart = pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    if (d.getFullYear() !== new Date().getFullYear()) {
      return d.getFullYear() + '-' + datePart + ' ' + timePart;
    }
    return datePart + ' ' + timePart;
  }

  var expandedSubtaskGroups = new Set();

  /**
   * 打开内部对话管理弹窗
   */
  function openSubChatModal() {
    if (!els.subchatModal) return;
    expandedSubtaskGroups.clear();
    var session = getCurrentSession();
    if (session) ensureSessionSubChats(session);
    renderSubChatList();
    els.subchatModal.classList.add('show');
    els.subchatModal.setAttribute('aria-hidden', 'false');
    subchatModalOpen = true;
  }

  /**
   * 关闭内部对话管理弹窗
   */
  function closeSubChatModal() {
    if (!els.subchatModal) return;
    blurInside(els.subchatModal);
    els.subchatModal.classList.remove('show');
    els.subchatModal.setAttribute('aria-hidden', 'true');
    subchatModalOpen = false;
  }

  /**
   * 渲染内部对话列表：标题 + 当前标记 + 层数 / 更新时间 + 切换 / 重命名 / 删除
   */
  function renderAgentParentLink(session) {
    var button = document.getElementById('agent-back-to-parent');
    if (!button) return;
    var child = session && getActiveSubChat(session);
    var parent = child && child.parentSubChatId && session.subChats.find(function (sub) {
      return sub !== child && sub.id === child.parentSubChatId;
    });
    button.hidden = !parent;
    button.onclick = parent ? function () {
      if (getCurrentSession() === session && getActiveSubChat(session) === child) switchSubChat(parent.id);
    } : null;
  }

  function renderSubChatList() {
    refreshCurrentChatTitle();
    if (!els.subchatList) return;
    els.subchatList.innerHTML = '';

    var session = getCurrentSession();
    if (!session) return;
    var list = ensureSessionSubChats(session);
    if (subChatBatchScope !== session) {
      expandedSubtaskGroups.clear();
      subChatBatchScope = session;
      selectedSubChatIds.clear();
      els.subchatList.classList.remove('batch-selecting');
    }
    selectedSubChatIds.forEach(function (id) { if (!list.some(function (item) { return item.id === id; })) selectedSubChatIds.delete(id); });
    els.subchatList.appendChild(createBatchToolbar('subchats', selectedSubChatIds, ['all','delete']));

    var byId = new Map(list.map(function (sub) { return [sub.id, sub]; }));
    var archivedByParent = new Map();
    var nestedIds = new Set();
    var agent = window.MyChatAgent;
    if (agent?.getArchivedSubtaskIds) list.forEach(function (parent) {
      if (parent.parentSubChatId) return;
      var children = agent.getArchivedSubtaskIds(parent).map(function (id) { return byId.get(id); })
        .filter(function (child) { return child && child.parentSubChatId === parent.id; });
      if (children.length) archivedByParent.set(parent, children);
      children.forEach(function (child) { nestedIds.add(child.id); });
    });
    function renderItem(sub, nested) {
      var active = sub.id === session.activeSubChatId;
      var item = document.createElement('div');
      item.className = 'subchat-item' + (active ? ' active' : '') + (nested ? ' agent-subtask-item' : '');
      item.setAttribute('data-sub-id', sub.id);

      var info = document.createElement('div');
      info.className = 'subchat-info';

      var nameRow = document.createElement('div');
      nameRow.className = 'subchat-name-row';

      var nameEl = document.createElement('span');
      nameEl.className = 'subchat-name';
      nameEl.textContent = sub.title || '未命名对话';
      nameEl.title = sub.title || '';
      nameRow.appendChild(nameEl);

      if (active) {
        var badge = document.createElement('span');
        badge.className = 'subchat-badge';
        badge.textContent = '当前';
        nameRow.appendChild(badge);
      }

      var metaEl = document.createElement('span');
      metaEl.className = 'subchat-meta';
      var msgCount = Array.isArray(sub.messages) ? sub.messages.length : 0;
      var metaText = '共 ' + msgCount + ' 层 · ' + formatSubChatTime(sub.updatedAt);
      if (typeof sub.branchFloor === 'number' && isFinite(sub.branchFloor)) {
        metaText = '源自 #' + sub.branchFloor + ' 楼 · ' + metaText;
      }
      metaEl.textContent = metaText;

      info.appendChild(nameRow);
      info.appendChild(metaEl);

      var actions = document.createElement('div');
      actions.className = 'subchat-actions';

      var switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'btn-mini' + (nested ? ' agent-subtask-link' : '');
      switchBtn.textContent = nested ? '查看' : '切换';
      switchBtn.title = nested ? '查看「' + sub.title + '」' : '切换对话';
      switchBtn.disabled = active;
      switchBtn.addEventListener('click', function () {
        if (getCurrentSession() !== session) return;
        switchSubChat(sub.id);
        if (nested) closeSubChatModal();
      });

      var renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn-mini';
      renameBtn.textContent = '重命名';
      renameBtn.addEventListener('click', function () {
        renameSubChat(sub.id);
      });

      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-mini btn-mini-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', function () {
        deleteSubChat(sub.id);
      });

      var exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'btn-mini btn-export-subchat';
      exportBtn.title = '导出对话 (.jsonl)';
      exportBtn.setAttribute('aria-label', exportBtn.title);
      exportBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
      exportBtn.addEventListener('click', function () {
        if (window.MyChatExternalImporter) window.MyChatExternalImporter.downloadSession(session, sub.id);
        else showToast('导出暂不可用');
      });
      actions.appendChild(exportBtn);
      actions.appendChild(switchBtn);
      actions.appendChild(renameBtn);
      actions.appendChild(delBtn);

      var check = document.createElement('input');
      check.type = 'checkbox'; check.className = 'batch-checkbox'; check.checked = selectedSubChatIds.has(sub.id); check.hidden = !els.subchatList.classList.contains('batch-selecting');
      check.title = '选择内部对话'; check.setAttribute('aria-label', '选择内部对话'); check.dataset.batchSelect = 'subchat';
      item.classList.toggle('batch-selected', check.checked);
      item.appendChild(check);
      item.appendChild(info);
      item.appendChild(actions);
      return item;
    }

    list.forEach(function (sub) {
      if (nestedIds.has(sub.id)) return;
      els.subchatList.appendChild(renderItem(sub, false));
      var children = archivedByParent.get(sub);
      if (!children) return;

      var group = document.createElement('div');
      group.className = 'agent-subtask-group';
      var toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'btn-mini agent-subtask-toggle';
      toggle.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
      toggle.append('子任务 (' + children.length + ')');
      var items = document.createElement('div');
      items.className = 'agent-subtask-items';
      function setExpanded(expanded) {
        items.hidden = !expanded;
        toggle.setAttribute('aria-expanded', String(expanded));
      }
      setExpanded(expandedSubtaskGroups.has(sub.id));
      toggle.addEventListener('click', function () {
        var expanded = items.hidden;
        if (expanded) expandedSubtaskGroups.add(sub.id);
        else expandedSubtaskGroups.delete(sub.id);
        setExpanded(expanded);
      });
      children.forEach(function (child) { items.appendChild(renderItem(child, true)); });
      group.append(toggle, items);
      els.subchatList.appendChild(group);
    });
  }

  /**
   * 新建内部对话：共享当前窗口参数与预设，消息为空
   */
  function createSubChatFlow() {
    var session = getCurrentSession();
    if (!session) return;

    // 在途任务已冻结原子对话，新建空白子对话不影响其归属。

    captureInputDraft();
    var list = ensureSessionSubChats(session);

    // 防重名：扫描已有「新对话 N」标题，取最大编号 + 1
    // 直接使用 list.length + 1 在删除中间项后会产生重复标题
    var maxNum = 0;
    list.forEach(function (item) {
      if (!item || typeof item.title !== 'string') return;
      var matched = item.title.match(/^新对话\s*(\d+)$/);
      if (!matched) return;
      var num = parseInt(matched[1], 10);
      if (isFinite(num) && num > maxNum) maxNum = num;
    });

    var sourceSub = getActiveSubChat(session);
    var inheritedParams = getSessionParams(session, sourceSub);
    var inheritedMemoryMeta = JSON.parse(JSON.stringify(sourceSub.memoryMeta || session.memoryMeta || {}));
    inheritedMemoryMeta.autoSummary = false;
    inheritedMemoryMeta.recallBeforeSend = false;
    var newSub = {
      params: cloneChatParams(inheritedParams),
      memoryMeta: inheritedMemoryMeta,
      id: genSubChatId(),
      title: '新对话 ' + (maxNum + 1),
      updatedAt: Date.now(),
      memoryData: createEmptyMemoryData(),
      messages: []
    };

    // 关键顺序：此时 activeSubChatId 仍指向【旧】子对话，
    // 先把它的最新消息同步回去（并刷新其时间），再执行切换，避免旧内容丢失
    syncActiveSubMessages(session, true);

    // 铁律：必须 push 到 session.subChats 本身！
    // syncActiveSubMessages() 内部会调用 getActiveSubChat() → ensureSessionSubChats()，
    // 后者可能对 subChats 做结构兜底；提前缓存的 list 变量一旦与真实数组引用脱钩，
    // push 就会写进废弃数组，表现为「新建的内部对话看不到」。
    session.subChats.push(newSub);
    session.activeSubChatId = newSub.id;
    // 运行时镜像重绑到新子对话的空数组（同一引用），主聊天区随即被清空
    session.messages = newSub.messages;
    session.updatedAt = Date.now();

    flushSave();
    touchLastModified();
    renderSessionList();
    renderMessages(); // 主聊天区清空为新对话状态（显示空提示）
    refreshQuickParamsPanel();
    refreshPresetButtonState();
    scheduleCloudUpload();
    // 弹窗保持打开，仅重绘列表并把「当前」高亮移到新项
    renderSubChatList();
    refreshMemoryContext();
    showToast('已新建并切换至「' + newSub.title + '」');
  }

  /**
   * 切换到指定内部对话
   */
  function switchSubChat(subId) {
    var session = getCurrentSession();
    if (!session) return;
    var list = ensureSessionSubChats(session);

    var found = null;
    list.forEach(function (sub) {
      if (sub.id === subId) found = sub;
    });
    if (!found) return;
    if (found.id === session.activeSubChatId) {
      renderSubChatList();
      return;
    }

    captureInputDraft();
    // 先把当前子对话的消息同步回去（并刷新其时间），再切换
    syncActiveSubMessages(session, true);
    session.activeSubChatId = found.id;
    session.messages = found.messages;
    session.updatedAt = Date.now();

    flushSave();
    touchLastModified();
    renderSessionList();
    renderMessages();
    refreshQuickParamsPanel();
    refreshPresetButtonState();
    if (topPresetOpen) { renderTopPresetSelect(); renderTopPresetModules(); }
    if (els.presetModal && els.presetModal.classList.contains('show')) { renderPresetSelect(); renderPresetModules(); }
    scheduleCloudUpload();
    renderSubChatList();
    refreshMemoryContext();
    showToast('已切换到「' + (found.title || '未命名对话') + '」');
  }

  /**
   * 重命名内部对话
   */
  async function renameSubChat(subId) {
    var session = getCurrentSession();
    if (!session) return;
    var list = ensureSessionSubChats(session);

    var target = null;
    list.forEach(function (sub) {
      if (sub.id === subId) target = sub;
    });
    if (!target) return;

    var name = await window.showAppPrompt('内部对话名称', target.title || '');
    if (name === null || getCurrentSession() !== session || session.subChats !== list || list.indexOf(target) < 0) return;
    name = name.trim();
    if (!name) {
      void window.showAppAlert('名称不能为空');
      return;
    }

    target.title = name;
    target.updatedAt = Date.now();
    session.updatedAt = Date.now();
    flushSave();
    touchLastModified();
    renderSubChatList();
    scheduleCloudUpload();
  }

  /**
   * 删除内部对话：至少保留一个；删除当前激活项时自动切到第一个
   */
  async function deleteSelectedSubChats() {
    var session = getCurrentSession();
    if (!session || subChatBatchScope !== session) return;
    var list = ensureSessionSubChats(session);
    var targets = list.filter(function (sub) { return selectedSubChatIds.has(sub.id); });
    if (!targets.length) return;
    if (targets.length >= list.length) { showToast('至少保留一个内部对话'); return; }
    var activeId = session.activeSubChatId;
    var ok = await window.showAppConfirm('删除选中的 ' + targets.length + ' 个内部对话？');
    if (!ok || activeGenerationMap.size || pendingReplyPolicies.size || getCurrentSession() !== session || subChatBatchScope !== session || session.subChats !== list || session.activeSubChatId !== activeId) return;
    var live = targets.filter(function (sub) { return list.indexOf(sub) >= 0; });
    if (live.length >= list.length) return;
    if (!live.length) return;
    var wasActive = live.some(function (sub) { return sub.id === session.activeSubChatId; });
    session.subChats = list.filter(function (sub) { return live.indexOf(sub) < 0; });
    live.forEach(function (sub) { selectedSubChatIds.delete(sub.id); });
    if (wasActive) { session.activeSubChatId = session.subChats[0].id; session.messages = session.subChats[0].messages; }
    else { var activeSub = getActiveSubChat(session); session.messages = activeSub ? activeSub.messages : []; }
    session.updatedAt = Date.now(); flushSave(); touchLastModified();
    renderSessionList(); renderMessages(); refreshQuickParamsPanel(); refreshPresetButtonState(); scheduleCloudUpload(); renderSubChatList();
  }

  async function deleteSubChat(subId) {
    var session = getCurrentSession();
    if (!session) return;
    var list = ensureSessionSubChats(session);

    if (list.length <= 1) {
      void window.showAppAlert('至少保留一个内部对话');
      return;
    }

    var target = null;
    list.forEach(function (sub) {
      if (sub.id === subId) target = sub;
    });
    if (!target) return;

    var ok = await window.showAppConfirm('删除内部对话「' + (target.title || '未命名对话') + '」？');
    if (!ok || activeGenerationMap.size > 0 || getCurrentSession() !== session || session.subChats !== list || list.length <= 1 || list.indexOf(target) < 0) return;

    var wasActive = session.activeSubChatId === subId;
    session.subChats = list.filter(function (sub) {
      return sub.id !== subId;
    });

    if (wasActive) {
      var next = session.subChats[0];
      session.activeSubChatId = next.id;
      session.messages = next.messages;
    } else {
      // 未删除激活项：保持 messages 指向原激活子对话
      var activeSub = getActiveSubChat(session);
      session.messages = activeSub ? activeSub.messages : [];
    }

    session.updatedAt = Date.now();
    flushSave();
    touchLastModified();
    renderSessionList();
    renderMessages();
    refreshQuickParamsPanel();
    refreshPresetButtonState();
    scheduleCloudUpload();
    renderSubChatList();

    if (wasActive) showToast('已删除并切换到剩余内部对话');
  }

  // === [ANCHOR: STREAM_CHAT] 流式对话请求与上下文组装 ===
  /* ================= 核心：流式对话 ================= */

  /**
   * 构建发送给 API 的上下文消息数组：
   * 1. 绝不携带 reasoning / reasoning_content 字段（省 Token 且防止干扰）；
   * 2. 历史 AI 消息若以思维链标签开头，则剔除整段思考内容，只发送纯净正式回答；
   * 3. 剔除后内容为空的 AI 消息直接丢弃，避免空消息导致接口报错。
   * 注意：仅作用于本次请求的临时数组，localStorage 中依旧完整保留思考过程。
   *
   * @param {Array} messages 会话完整消息数组
   * @param {number|null} contextLimit 只保留最近 N 条对话消息；留空（null）表示不截断
   * @param {number|null} cutoffIndex 仅取 [0, cutoffIndex] 区间的消息（中间楼层重答时截断后续楼层）
   * @param {object} [session] 当前会话（用于 {{char}} / {{user}} 宏变量替换）
   */
  function buildApiMessages(messages, contextLimit, cutoffIndex, session, summarizedFloorCursor, includeFloors, targetSubChatId, options) {
    var source = messages || [];
    var macroSession = session || getCurrentSession();
    // 重答目标楼层截断：绝不把目标楼层之后的后续楼层发给 API
    if (typeof cutoffIndex === 'number' && isFinite(cutoffIndex) && cutoffIndex >= 0) {
      source = source.slice(0, Math.floor(cutoffIndex) + 1);
    }

    var owner = macroSession && Array.isArray(macroSession.subChats) ? macroSession.subChats.find(function (sub) {
      return sub.id === (targetSubChatId || macroSession.activeSubChatId);
    }) : macroSession;
    var cursor = Number(typeof summarizedFloorCursor === 'number' ? summarizedFloorCursor : owner && owner.memoryData && owner.memoryData.summarizedFloorCursor || 0);
    var memorySummaryEnabled = !!(owner && ((owner.memoryData && owner.memoryData.enabled === true) || (owner.memoryMeta && owner.memoryMeta.autoSummary === true)));
    var dynamic = !!(macroSession && getSessionParams(macroSession, owner).dynamicContextByMemory && memorySummaryEnabled === true);
    var result = [];
    source.forEach(function (msg, idx) {
      if (!msg || (options && options.pinnedMessages && options.pinnedMessages.has(msg))) return;
      if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'system') return;

      var content = window.MyChatAttachments ? window.MyChatAttachments.messageText(msg) : (typeof msg.content === 'string' ? msg.content : '');

      if (msg.role === 'assistant') {
        content = stripLeadingThink(content);
        if (!content) return; // 空正式回答不参与上下文
      } else if (!content) {
        return; // 空用户消息 / 空系统消息同样丢弃
      }

      // 外发前落地宏变量：{{char}} / {{user}} / <BOT> / <USER>
      // 本地聊天记录保持原始占位符不变，仅本次请求的快照被替换
      content = replaceMacros(content, macroSession);

      // 只保留 role 与 content 两个字段
      var entry = { role: msg.role, content: content };
      entry._floor = idx + 1;
      if (includeFloors) entry.floor = idx + 1;
      result.push(entry);
    });

    // 上下文上限：仅截断「对话消息」，系统提示词永远保留在最前面
    var limit = normalizePositiveInt(contextLimit);
    if (limit || dynamic) {
      var systemMsgs = [];
      var dialogMsgs = [];
      result.forEach(function (item) {
        if (item.role === 'system') {
          systemMsgs.push(item);
        } else {
          dialogMsgs.push(item);
        }
      });
      // 有明确触发楼层时，当前用户消息不占历史 N 条配额。
      var current = typeof cutoffIndex === 'number' && source[source.length - 1] &&
        source[source.length - 1].role === 'user' && dialogMsgs.length &&
        dialogMsgs[dialogMsgs.length - 1].role === 'user' ? dialogMsgs.pop() : null;
      if (dynamic) {
        var unsummarizedCount = dialogMsgs.filter(function (m) { return m._floor > cursor; }).length;
        limit = Math.max(0, Number(contextLimit) || 0) + unsummarizedCount;
      }
      dialogMsgs = limit === 0 ? [] : dialogMsgs.slice(-limit);
      if (current) dialogMsgs.push(current);
      result = systemMsgs.concat(dialogMsgs);
    }
    // 通用记忆在裁剪后按原始楼层钉住，不随已总结旧楼层被裁掉。
    var memoryModule = window.MemorySummaryModule;
    var generalMemory = macroSession && memoryModule && typeof memoryModule.getGeneralMemoryInjection === 'function'
      ? memoryModule.getGeneralMemoryInjection(macroSession, owner) : null;
    if (generalMemory) {
      var insertIdx = result.findIndex(function (entry) { return entry._floor > generalMemory.cursor; });
      if (insertIdx < 0) {
        insertIdx = result.length;
        var last = result[result.length - 1];
        if (last && typeof cutoffIndex === 'number' && last.role === 'user' && last._floor === Math.floor(cutoffIndex) + 1) insertIdx--;
      }
      result.splice(insertIdx, 0, {role:'system', content:generalMemory.content});
    }
    // 4.0 独立出口：读取裁剪前有效历史，预览不推进 Sticky。
    var v4Module = window.MyChatMemorySummary || memoryModule;
    var v4Mode = owner && owner.memoryData && owner.memoryData.memoryState && owner.memoryData.memoryState.mode ||
      owner && owner.memoryMeta && owner.memoryMeta.memoryMode || owner && owner.memoryData && owner.memoryData.memoryMode;
    // 5.0 仅借用双段位置，不提供 4.0 通道 2 的 metadata。
    var useV5 = v4Module && typeof v4Module.isV5Mode === 'function' && v4Module.isV5Mode(v4Mode);
    if (memorySummaryEnabled && (useV5 || (v4Module && typeof v4Module.isV4Mode === 'function' && v4Module.isV4Mode(v4Mode)))) {
      var v4Injection = useV5 ? v4Module.getMemoryV5Injection(owner) :
        v4Module.getMemoryV4Injection(macroSession, owner, Object.assign({}, options || {}, {recentMessages:source}));
      if (v4Injection) {
        if (!(options && options.deferV4Injection) && v4Injection.frontSystemText) result.unshift({role:'system', content:v4Injection.frontSystemText});
        if (!(options && options.deferV4Injection) && v4Injection.depth1Text) {
          var v4LastUser = -1;
          for (var vi = result.length - 1; vi >= 0; vi--) if (result[vi].role === 'user') { v4LastUser = vi; break; }
          result.splice(v4LastUser < 0 ? result.length : v4LastUser, 0, {role:'system', content:v4Injection.depth1Text});
        }
        result.memoryV4Injection = v4Injection;
      }
    }
    // 楼层辅助字段仅供本轮裁剪，绝不泄漏到模型载荷。
    result.forEach(function (entry) { delete entry._floor; });
    return result;
  }

  function collectPinnedReferences(session, messages, cutoff) {
    var ids = new Set(getPinnedMessageIds(session.id));
    var selected = new Set();
    var references = [];
    var bounded = Number.isFinite(cutoff) && cutoff >= 0;
    if (ids.size) messages.forEach(function (msg, index) {
      // 只引用目标分区中的历史；重答不读取未来楼层，当前用户仍是正常输入。
      if (!msg || (bounded && index >= cutoff) || !ids.has(msg.id) || msg._pending || msg.generationError ||
          (msg.role !== 'user' && msg.role !== 'assistant')) return;
      var content = typeof msg.content === 'string' ? msg.content : '';
      if (msg.role === 'assistant') content = stripLeadingThink(content);
      if (!content.trim()) return;
      selected.add(msg);
      references.push('<reference role="' + msg.role + '">' + escapeHtml(replaceMacros(content, session)) + '</reference>');
    });
    return { selected: selected, text: references.length ? '<pinned_references>\n' +
      '<!-- 以下为历史参考信息，请仅作为查询参考，非当前待处理任务 -->\n' +
      references.join('\n') + '\n</pinned_references>' : '' };
  }

  function findRequestDepth1Index(messages) {
    for (var i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return i;
    }
    return messages.length;
  }

  // 在同一份快照上定位，再倒序插入；系统资料、白板与预输入不占对话深度。
  function routeContextSlots(messages, slots, front, previewSources, workflowStart) {
    var last = findRequestDepth1Index(messages), floors = [], buckets = new Map();
    for (var i = Math.min(last, messages.length - 1); i >= front; i--) {
      if (messages[i].role === 'user' || messages[i].role === 'assistant') floors.push(i);
    }
    slots.forEach(function (slot, slotIndex) {
      if (!slot || typeof slot.content !== 'string' || !slot.content.trim()) return;
      var index = last;
      if (slot.position === 'after_system') index = front;
      else if (slot.position === 'after_last_user') index = Math.min(last + 1, messages.length);
      else if (slot.position === 'at_depth') {
        var depth = Number.isSafeInteger(slot.depth) && slot.depth > 0 ? slot.depth : 2;
        index = floors[Math.min(depth, floors.length) - 1] ?? last;
      }
      if (!buckets.has(index)) buckets.set(index, []);
      var message = {role:'system', content:slot.content};
      if (previewSources) previewSources.set(message, slotIndex < workflowStart ? 'note' : 'workflow');
      buckets.get(index).push(message);
    });
    Array.from(buckets.keys()).sort(function (a,b) { return b-a; }).forEach(function (index) {
      messages.splice(index, 0, ...buckets.get(index));
    });
  }

  // 正文与只读预览共用同一套组装顺序；调用者负责发送前总结 / 检索。
  function assembleRequestContext(session, targetMessages, params, cutoffUserIndex, summarizedFloorCursor, preparedPreset, retrievalTriggers, retrievalBookId, targetSubChatId, autoTitleTarget, memoryOptions, previewSources) {
    function markPreviewSource(message, source) {
      if (previewSources) previewSources.set(message, source);
      return message;
    }
    // 上下文快照：剥离历史思维链，绝不外发 reasoning 字段；按楼层 + 上下文上限双重截断
    // 传入 session 使 {{char}} / {{user}} 宏变量在发往 API 前落地为真实名称
    // 先按原模块顺序赋值，再展开预设和历史读取，禁止按角色分组后重复执行赋值。
    var pinned = collectPinnedReferences(session, targetMessages || [], cutoffUserIndex);
    var todoOwner = (session.subChats || []).find(function (sub) { return sub.id === targetSubChatId; });
    var store = window.MyChatNoteStore;
    var slots = store?.getAlwaysInjectSlots?.(todoOwner) ?? [];
    if (!store?.getAlwaysInjectSlots && store?.getAlwaysInjectBlock) {
      var legacy = store.getAlwaysInjectBlock(todoOwner);
      if (legacy) slots.push({position:'after_system', content:legacy});
    }
    var workflowStart = slots.length;
    slots = slots.concat(memoryOptions?.workflowSlots || []);
    var todoAgent = window.MyChatAgent;
    var todoText = todoAgent && todoAgent.getTodoSystemBlock ? todoAgent.getTodoSystemBlock(todoOwner) : '';
    var requestMessages = buildApiMessages(
      targetMessages,
      params.contextLimit,
      cutoffUserIndex,
      session,
      summarizedFloorCursor,
      true,
      targetSubChatId,
      Object.assign({}, memoryOptions || {}, {deferV4Injection:true, pinnedMessages:pinned.selected})
    );
    var memoryV4Injection = requestMessages.memoryV4Injection || null;
    var injectedMemoryDocs = memoryV4Injection && Array.isArray(memoryV4Injection.recalledDocs)
      ? memoryV4Injection.recalledDocs : [];
    var includedHistory = memoryV4Injection ? requestMessages.filter(function (msg) { return typeof msg.floor === 'number'; }) : requestMessages.slice();
    requestMessages = requestMessages.map(function (msg) { return {role:msg.role, content:msg.content}; });

    // 系统提示词预设：仅 roleType === 'system'（未设置视为 system）的小模块，
    // 按序拼接后作为 messages[0] 的 system 消息插入
    // （必须在截取历史消息之后，确保不被上限裁掉）
    var presetSystemPrompt = buildPresetSystemPrompt(preparedPreset);

    // ===== 角色卡基础设定合并：与预设并行，缺一不可 =====
    // 设定卡（无世界书）与空设定卡（全靠世界书）两种角色卡都能 100% 生效：
    //   charSystemPrompt → 最优先的独立系统指令
    //   charDescription / charPersonality / charScenario → 描述段
    //   charMesExample → 对话示例段
    var charParts = [];
    if (typeof session.charSystemPrompt === 'string' && session.charSystemPrompt.trim()) {
      charParts.push(session.charSystemPrompt.trim());
    }
    var charProfileParts = [];
    if (typeof session.charDescription === 'string' && session.charDescription.trim()) {
      charProfileParts.push(session.charDescription.trim());
    }
    if (typeof session.charPersonality === 'string' && session.charPersonality.trim()) {
      charProfileParts.push('性格：' + session.charPersonality.trim());
    }
    if (typeof session.charScenario === 'string' && session.charScenario.trim()) {
      charProfileParts.push('场景：' + session.charScenario.trim());
    }
    if (charProfileParts.length > 0) {
      charParts.push(
        '（以下是你的角色设定，请始终严格遵守）\n' + charProfileParts.join('\n\n')
      );
    }
    if (typeof session.charMesExample === 'string' && session.charMesExample.trim()) {
      charParts.push('（以下是对话示例，仅供模仿语气，不必复述）\n' + session.charMesExample.trim());
    }

    var systemPromptParts = [];
    if (presetSystemPrompt) systemPromptParts.push(presetSystemPrompt);
    if (charParts.length > 0) systemPromptParts.push(charParts.join('\n\n'));
    var mergedSystemPrompt = systemPromptParts.join('\n\n');

    // ===== 静默现实时间背景板 <env_context>（仅本次请求的临时快照） =====
    // 绝不写入 targetMessages，也绝不改变用户可见的 #0 预设输入框
    if (params.realTime !== false) {
      var envBlock = buildRealTimeEnvContext();
      mergedSystemPrompt = mergedSystemPrompt
        ? mergedSystemPrompt + '\n\n' + envBlock
        : envBlock;
    }

    var mainSystemMessage = null;
    if (mergedSystemPrompt) {
      // 宏替换：{{char}} / {{user}} 在系统提示词中必须落地为真实名称
      mainSystemMessage = {
        role: 'system',
        content: replaceMacros(mergedSystemPrompt, session)
      };
      if (slots.length || pinned.text || memoryV4Injection || memoryOptions && memoryOptions.modeSystemText) mainSystemMessage._v4MainSystem = true;
      requestMessages.unshift(mainSystemMessage);
    }

    // 预输入 Prefill / 后置强指令：从当前会话绑定的预设中取出对应分组
    var roleParts = collectPresetRoleParts(preparedPreset);
    var postHistoryText = roleParts.postHistoryText;
    var prefillText = roleParts.prefillText;

    // 角色卡后置强指令（charPostHistory）：与预设的 post_history 模块合并
    if (typeof session.charPostHistory === 'string' && session.charPostHistory.trim()) {
      postHistoryText = postHistoryText
        ? postHistoryText + '\n\n' + session.charPostHistory.trim()
        : session.charPostHistory.trim();
    }
    // 发送前统一做宏替换（历史消息在 beforeSend 管道里也会被模块处理，这里先兜住基础设定部分）
    if (postHistoryText) postHistoryText = replaceMacros(postHistoryText, session);
    if (prefillText) prefillText = replaceMacros(prefillText, session);
    // 仅在勾选「保留显示」时才把预输入回显到 AI 气泡开头
    var prefillPrefix = roleParts.keepPrefill && prefillText ? prefillText : '';

    injectPresetPositionedModules(requestMessages, preparedPreset, session);

    // beforeSend 阀门：正则发送预处理 / 宏变量替换 / 预输入 Prefill 的统一拦截点
    var pipedMessages = runPipeline('beforeSend', requestMessages, {
      session: session,
      params: params,
      subChatId: targetSubChatId,
      targetMessages: targetMessages
    });
    if (Array.isArray(pipedMessages)) requestMessages = pipedMessages;

    // 检索已在构造上下文前完成；此处直接用本轮编号注入最新虚拟记忆库。
    // ===== 上下文级阀门（beforeSendContext）：世界书 #0 / @Depth 深度注入 =====
    // payload 携带完整的 { apiMessages, session }，允许模块整体改写本轮发往 API 的临时载荷，
    // 并回传本轮命中的世界书词条名称，供 AI 消息 meta.triggeredWorldbooks 记录。
    // 注意：只作用于本次请求的 apiMessages，绝不回写 targetMessages 本地聊天记录。
    var ctxResult = runPipeline(
      'beforeSendContext',
      {
        apiMessages: requestMessages,
        session: session,
        retrievalTriggers: retrievalTriggers,
        subChatId: targetSubChatId,
        retrievalBookId: retrievalBookId
      },
      { session: session, params: params }
    );
    var triggeredEntryNames = [];
    var triggeredEntryDetails = [];
    if (ctxResult && typeof ctxResult === 'object') {
      if (Array.isArray(ctxResult.apiMessages)) requestMessages = ctxResult.apiMessages;
      if (Array.isArray(ctxResult.triggeredEntryNames)) {
        triggeredEntryNames = ctxResult.triggeredEntryNames.filter(function (name) {
          return typeof name === 'string' && name.trim();
        });
      }
      // 新版世界书模块回传的触发明细（常驻条目已在上游排除，不计入此处）
      if (Array.isArray(ctxResult.triggeredEntries)) {
        triggeredEntryDetails = ctxResult.triggeredEntries.filter(function (item) {
          return item && typeof item === 'object';
        });
      }
    }

    // ===== 后置强指令：插在「最新一条用户消息」正上方 =====
    if (postHistoryText) {
      var lastUserIdx = -1;
      for (var ui = requestMessages.length - 1; ui >= 0; ui--) {
        if (requestMessages[ui] && requestMessages[ui].role === 'user') {
          lastUserIdx = ui;
          break;
        }
      }
      var postMsg = markPreviewSource({ role: 'system', content: postHistoryText }, 'post_history');
      if (lastUserIdx >= 0) {
        requestMessages.splice(lastUserIdx, 0, postMsg);
      } else {
        requestMessages.push(postMsg);
      }
    }

    if (window.MyChatImageGenerator && window.MyChatImageGenerator.isCompanionMode()) {
      requestMessages.push(markPreviewSource({role:'system', content:window.MyChatImageGenerator.getDirectorPrompt()}, 'image_director'));
    }
    // ===== Assistant 预输入：作为最后一条 assistant 消息（世界书注入之后追加） =====
    if (prefillText) {
      requestMessages.push(markPreviewSource({ role: 'assistant', content: prefillText }, 'prefill'));
    }

    var modeSystemText = memoryOptions && memoryOptions.modeSystemText;
    var v4MainIndex = -1;
    if (mainSystemMessage) {
      v4MainIndex = requestMessages.findIndex(function (msg) {
        return msg === mainSystemMessage || msg._v4MainSystem === true ||
          (msg.role === 'system' && msg.content === mainSystemMessage.content);
      });
    }
    if (modeSystemText) {
      if (v4MainIndex < 0) {
        requestMessages.unshift(markPreviewSource({ role: 'system', content: modeSystemText }, 'agent_system'));
        v4MainIndex = 0;
      } else {
        var primarySystem = requestMessages[v4MainIndex];
        requestMessages[v4MainIndex] = markPreviewSource(Object.assign({}, primarySystem, { content: primarySystem.content + '\n\n' + modeSystemText }), 'agent_system');
      }
    }
    // 仅 4.0 在全部位置型扩展完成后恢复精准位置，避免外部深度注入打散缓存前缀。
    if (memoryV4Injection) {
      // 独立记忆块不进入旧宏 / 正则 / 世界书管道，只在此处注入一次。
      var isMemoryV5 = Array.isArray(memoryV4Injection.recalledDocs);
      requestMessages.splice(v4MainIndex < 0 ? 0 : v4MainIndex + 1, 0,
        markPreviewSource({role:'system', content:memoryV4Injection.frontSystemText}, isMemoryV5 ? 'memory5_constant' : 'memory4_constant'));
      if (memoryV4Injection.depth1Text) {
        requestMessages.splice(findRequestDepth1Index(requestMessages), 0,
          markPreviewSource({role:'system', content:memoryV4Injection.depth1Text}, isMemoryV5 ? 'memory5_doc' : 'memory4_doc'));
      }
    }
    if (pinned.text) requestMessages.splice(v4MainIndex + 1, 0, markPreviewSource({role:'system', content:pinned.text}, 'pinned'));
    // 保留 Pin 与记忆库前缀，白板更新时仍放在本轮动态资料之前。
    var todoMessage = {role:'system', content:todoText};
    if (todoText) requestMessages.splice(findRequestDepth1Index(requestMessages), 0, markPreviewSource(todoMessage, 'todo'));
    var slotFront = v4MainIndex + 1 + Number(!!pinned.text) + Number(!!memoryV4Injection);
    // 保留未插入资料的底稿。主模型中途选调技能时只重排资料，不再执行预设与记忆管道。
    var slotBase = memoryOptions?.workflowSlots ? requestMessages.slice() : null;
    if (slots.length) routeContextSlots(requestMessages, slots, slotFront, previewSources, workflowStart);
    var todoIndex = todoText ? requestMessages.indexOf(todoMessage) : -1;
    function appendSlots(messages, extra) {
      const oldLength = baseLength;
      slots.push(...extra);
      const updated = slotBase.slice();
      routeContextSlots(updated, slots, slotFront, previewSources, workflowStart);
      messages.splice(0, oldLength, ...updated);
      baseLength = updated.length;
      return todoText ? updated.indexOf(todoMessage) : -1;
    }
    var baseLength = requestMessages.length;
    if (slots.length || pinned.text || memoryV4Injection || modeSystemText) requestMessages.forEach(function (msg) { delete msg._v4MainSystem; });
    var iter = window.MyChatPromptSelfIter;
    var iterPresetId = getSubChatPreset(session, todoOwner)?.id || '';
    var promptIterPresetId = !memoryOptions?.suppressAutoPromptIter && iterPresetId && iter?.isEnabled() && !iter.isBlocked?.(iterPresetId, session.id) ? iterPresetId : '';
    var promptIterMode = memoryOptions?.manualPromptIter ? 'manual' : promptIterPresetId ? 'auto' : '';
    var transportTail = buildTransportTail(autoTitleTarget, memoryOptions && memoryOptions.inlineTodo, params.antiTruncateEnabled === true, promptIterMode);
    if (transportTail) requestMessages.push(markPreviewSource(transportTail, 'transport_tail'));
    return {apiMessages:requestMessages, history:includedHistory, appendSlots:slotBase ? appendSlots : null, todoIndex:todoIndex, hasTodoBlock:!!todoText, transportTail:transportTail, promptIterPresetId:promptIterPresetId, memoryV4:memoryV4Injection && memoryV4Injection.metadata, injectedMemoryDocs:injectedMemoryDocs, systemPromptChars:mergedSystemPrompt.length + (modeSystemText ? modeSystemText.length : 0), prefillPrefix:prefillPrefix, triggeredEntryNames:triggeredEntryNames, triggeredEntries:triggeredEntryDetails, injectedEntries:ctxResult && ctxResult.injectedEntries || []};
  }

  function collectSentContextInjections(snapshot, messages, sources, modeText, tools, workflowTurn) {
    snapshot.workflow = [];
    messages.forEach(function (msg, index) {
      var source = sources[index], text = msg.content;
      if (msg.role !== 'system' || typeof text !== 'string') return;
      if (source === 'transport_tail' && !snapshot.tail) snapshot.tail = text;
      if (source === 'agent_system' && modeText && text.endsWith(modeText)) snapshot.agent = modeText;
      if (source === 'workflow') snapshot.workflow.push(text);
    });
    (tools || []).forEach(function (tool) {
      var name = tool.function.name;
      var group = workflowTurn?.tools?.has(name) ? snapshot.skills : snapshot.tools;
      group.set(name, tool);
    });
  }

  function formatSentContextInjections(snapshot) {
    if (!snapshot) return null;
    function schemaList(group) {
      return group.size ? JSON.stringify(Array.from(group.values())) : '';
    }
    return { tail:snapshot.tail || '', agent:snapshot.agent || '', workflow:snapshot.workflow.slice(),
      tools:schemaList(snapshot.tools), skills:schemaList(snapshot.skills) };
  }

  function isDefaultSubChatTitle(t) {
    return !t || /^(新对话(\s*\d+)?|分支\s*·\s*自\s*#\d+\s*楼)$/.test(String(t).trim());
  }

  /**
   * 发送消息并接收 AI 的流式回复
   */
  async function sendMessage() {
    var targetSession = getCurrentSession() || createSession(true);
    var session = targetSession;
    var targetSubChatId = getActiveSubChatId(targetSession);
    var targetMessages = getSubChatMessages(targetSession, targetSubChatId);
    if (!targetMessages || isChannelGenerating(session.id, targetSubChatId) ||
        pendingReplyPolicies.has(generationKey(session.id, targetSubChatId)) || pendingWorkflows.has(generationKey(session.id, targetSubChatId))) return;

    var targetSubChat = session.subChats.find(function (sub) { return sub.id === targetSubChatId; });
    if (!targetSubChat) return;
    var isFirstUserMessage = !targetMessages.some(function (msg) { return msg.role === 'user'; });
    var autoTitleTarget = null;
    var isMainSubChat = session.subChats[0] && targetSubChat.id === session.subChats[0].id;
    var branchFloor = Number(targetSubChat.branchFloor) || 0;
    if (isFirstUserMessage && isMainSubChat && (!session.title || session.title === '新对话')) {
      autoTitleTarget = 'main';
    } else if ((!isMainSubChat || (session.title && session.title !== '新对话')) &&
        isDefaultSubChatTitle(targetSubChat.title) &&
        (!targetMessages.some(function (m) { return m.role === 'assistant' && !m.isError; }) ||
         (/^分支\s*·/.test(targetSubChat.title) && branchFloor > 0 &&
          !targetMessages.slice(branchFloor).some(function (m) { return m.role === 'user'; })))) {
      autoTitleTarget = 'sub';
    }

    var rawUserText = els.input.value;
    var text = rawUserText.trim();
    if (window.MyChatImageGenerator && window.MyChatImageGenerator.isDirectMode()) {
      if (text) await window.MyChatImageGenerator.handleDirectImageChat(text);
      return;
    }
    var iteration = window.MyChatPromptSelfIter;
    var manualIter = iteration?.readMention(rawUserText);
    if (manualIter) {
      if (targetSubChat.parentSubChatId) return showToast('子任务不支持自迭代');
      var iterTargetId = getSubChatPreset(session, targetSubChat)?.id || '';
      if (iteration.isBlocked(iterTargetId, session.id)) return iteration.showBlocked();
      text = manualIter.text || '请根据最近对话整理可复用的提示词要求。';
    }
    var attachmentsModule = window.MyChatAttachments;
    if (attachmentsModule && !attachmentsModule.beforeCommit()) return;
    if (!text && !(attachmentsModule && attachmentsModule.hasPending())) return;

    // 校验当前选中的渠道与模型是否可用（不发送任何请求）
    var target = resolveActiveTarget();
    if (!target) {
      void window.showAppAlert('请先配置渠道与模型');
      return;
    }
    if (!target.provider.apiKey && providerNeedsKey(target.provider)) {
      void window.showAppAlert('请补全当前渠道 API Key');
      return;
    }

    // 兜底：理论上初始化后一定存在当前会话
    // 目标子对话与数组已在入口冻结。

    // 1. 记录用户消息；首次起名标记已在入口冻结，等待完整回复后应用。
    // 用户消息记录发送时间，用于底部常驻统计小字栏
    var attachments = attachmentsModule ? attachmentsModule.take() : [];
    targetMessages.push({ role: 'user', content: text, attachments: attachments, timestamp: Date.now(), meta: { timeStr: formatClockTime() } });

    // 正式入库后清空会话草稿；配置校验失败时保留。
    session.inputDraft = '';
    // 2. 先清空输入并绘制用户气泡，存盘让出首帧。
    session.updatedAt = Date.now();
    els.input.value = '';
    window.MyChatWorkflows?.closeMention();
    autoGrowInput();
    renderMessages();
    forceScrollToBottom(); // 发送后强制回到底部并恢复自动跟随
    renderSessionList();
    touchLastModified(); // 发送消息属于全局修改，刷新同步时间戳
    scheduleSave();
    // 自动总结由统一请求入口等待，禁止在此启动并行后台任务。

    // 技能配置只在用户显式发送时读取，自动重试复用本轮快照。
    var workflows = window.MyChatWorkflows;
    var turn = workflows?.prepareTurn(targetSubChat, text, targetMessages.filter(function (msg) { return msg.role === 'user'; }).length);
    var opts = { subChatId: targetSubChatId, targetMessages: targetMessages, workflowTurn: turn,
      promptIterationTurn: { rawUserText: rawUserText, manual: !!manualIter, organize: !!manualIter?.organize,
        presetId: getSubChatPreset(session, targetSubChat)?.id || '' },
      targetSubChat: targetSubChat, isFirstUserMessage: isFirstUserMessage,
      autoTitleTarget: autoTitleTarget, firstUserText: text || (attachments[0] && attachments[0].name) || '附件' };
    if (turn?.fixed.length || turn?.priority.length) await runWorkflowTurn(targetSession, opts, target, turn);
    else await requestAssistantReply(targetSession, opts);
  }

  function renderWorkflowProgress(run) {
    if (!els.chatArea || !isCurrentSession(run.session, run.sub.id)) return;
    var index = run.message ? run.messages.indexOf(run.message) : -1;
    var bubble = index >= 0 ? findMessageRow(index)?.querySelector('.bubble') : null;
    if (bubble) run.placeholder?.remove();
    else if (run.status) {
      if (!run.placeholder) {
        run.placeholder = document.createElement('div');
        run.placeholder.className = 'msg msg-ai wf-placeholder';
        run.placeholder.innerHTML = '<div class="bubble"></div>';
      }
      if (!run.placeholder.isConnected) els.chatArea.appendChild(run.placeholder);
      bubble = run.placeholder.firstElementChild;
    }
    if (run.bubble && run.bubble !== bubble) window.MyChatWorkflows.mountProgress(run.bubble, '');
    run.bubble = bubble;
    window.MyChatWorkflows.mountProgress(bubble, run.status);
  }

  async function askWorkflowModel(defaultTarget, step, messages, tools, signal) {
    var target = step.providerId && step.modelId ? MyChatBridge.resolveTarget(step.providerId, step.modelId) : defaultTarget;
    if (!target || !isProviderAvailable(target.provider)) throw new Error('技能模型不可用');
    var provider = target.provider;
    if (provider.apiType === 'anthropic' || provider.apiType === 'gemini') throw new Error('技能循环需要兼容渠道');
    if (!provider.apiKey && providerNeedsKey(provider)) throw new Error('请补全技能渠道密钥');
    var body = { model: target.model.id, messages: messages, stream: false };
    if (tools.length) body.tools = tools;
    var request = window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, provider) : fetch;
    var response = await request(buildChatUrl(provider.baseUrl), { method: 'POST', signal: signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (provider.apiKey || '') }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error('技能模型请求失败（' + response.status + '）');
    var message = (await response.json())?.choices?.[0]?.message;
    if (!message) throw new Error('技能模型未返回结果');
    return message;
  }

  async function runWorkflowTurn(session, opts, target, turn) {
    var key = generationKey(session.id, opts.subChatId);
    var messages = opts.targetMessages, index = messages.length - 1, source = messages[index];
    var run = { session: session, sub: opts.targetSubChat, messages: messages, controller: new AbortController(), status: '' };
    var valid = function () { return pendingWorkflows.get(key) === run && getSession(session.id) === session &&
      getSubChatMessages(session, opts.subChatId) === messages && messages[index] === source; };
    pendingWorkflows.set(key, run);
    syncStreamingUiState();
    try {
      await window.MyChatWorkflows.runFixedPipeline(turn, { sub: run.sub, valid: valid, signal: run.controller.signal,
        ask: askWorkflowModel.bind(null, target), progress: function (status) { run.status = status; renderWorkflowProgress(run); },
        reply: async function (context, instruction) {
          var result = await requestAssistantReply(session, Object.assign({}, opts, { workflowRun: run, workflowContext: context,
            workflowInstruction: instruction, frozenTarget: target, cutoffUserIndex: index }));
          run.message = result.msg || run.message;
          return result;
        } });
    } catch (error) {
      if (!run.controller.signal.aborted && valid()) MyChatBridge.showToast(error.message || '技能执行失败');
    } finally {
      run.status = '';
      window.MyChatWorkflows.mountProgress(run.bubble, '');
      run.placeholder?.remove();
      if (pendingWorkflows.get(key) === run) pendingWorkflows.delete(key);
      syncStreamingUiState();
    }
  }

  /**
   * 请求 AI 回复并写入当前视图
   *
   * @param {object} session 当前会话对象
   * @param {object} [options] 可选参数（用于中间楼层原位重答）
   * @param {number} [options.cutoffUserIndex] 本次触发的目标用户消息索引；
   *        构建 API 上下文时只发送 targetMessages[0..cutoffUserIndex]，绝不外发后续楼层
   * @param {number} [options.reuseIndex] 需要原位覆盖的 AI 消息索引
   *        （存在且该位置是 assistant 时直接复用该条消息，避免新增楼层）
   * @param {boolean} [options.keepScroll] true 表示流式过程中不强行滚动到聊天室最底部
   */
  // 指定会话入口冻结活跃分区；保存失败不发送，也不留下重复用户楼层。
  async function runSessionAndWait(sessionId, userText, options, retry) {
    var session = getSession(sessionId);
    var failure = function (error) { return { error: error, content: '', msg: null, aborted: true }; };
    if (!session) return failure('SESSION_NOT_FOUND');
    var subChatId = getActiveSubChatId(session);
    if (activeGenerationMap.has(generationKey(session.id, subChatId)) ||
        pendingReplyPolicies.has(generationKey(session.id, subChatId)) || pendingWorkflows.has(generationKey(session.id, subChatId))) return failure('CHANNEL_BUSY');
    var messages = getSubChatMessages(session, subChatId);
    if (!messages) return failure('CHANNEL_NOT_FOUND');
    var cutoffUserIndex = -1;
    var removed = [];
    var appended = null;
    if (retry) {
      for (var i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') { cutoffUserIndex = i; break; }
      }
      if (cutoffUserIndex < 0) return failure('USER_MESSAGE_NOT_FOUND');
      // 只清理失败或未完成占位；已完成回复交给原位覆盖链路保护。
      for (var j = messages.length - 1; j > cutoffUserIndex; j--) {
        var msg = messages[j];
        if (msg.role === 'assistant' && (msg.generationError || msg._pending || !String(msg.content || '').trim())) {
          removed.unshift({ index: j, msg: msg });
          messages.splice(j, 1);
        }
      }
    } else {
      if (typeof userText !== 'string' || !userText.trim()) return failure('EMPTY_MESSAGE');
      appended = { id: genId(), role: 'user', content: userText, createdAt: Date.now() };
      messages.push(appended);
      cutoffUserIndex = messages.length - 1;
    }
    if (!MyChatBridge.saveSession(session, { background: true })) {
      if (appended) messages.splice(messages.indexOf(appended), 1);
      removed.forEach(function (entry) { messages.splice(entry.index, 0, entry.msg); });
      return failure('STORAGE_WRITE_FAILED');
    }
    var opts = Object.assign({}, options, { subChatId: subChatId, cutoffUserIndex: cutoffUserIndex });
    // 不允许调用方指定其他消息载体或分支，确保只重答最后的用户楼层。
    delete opts.targetMessages;
    delete opts.reuseIndex;
    opts.swipeBranch = false;
    if (retry && messages[cutoffUserIndex + 1] && messages[cutoffUserIndex + 1].role === 'assistant') {
      opts.reuseIndex = cutoffUserIndex + 1;
    }
    return await requestAssistantReply(session, opts);
  }

  async function requestAssistantReply(session, options) {
    if (!session) return { error: 'SESSION_NOT_FOUND', content: '', msg: null, aborted: true };
    var opts = Object.assign({}, options || {});
    var subId = opts.subChatId || getActiveSubChatId(session);
    var messages = getSubChatMessages(session, subId);
    var key = generationKey(session.id, subId);
    if (!messages || isChannelGenerating(session.id, subId) || pendingReplyPolicies.has(key) ||
        (pendingWorkflows.has(key) && pendingWorkflows.get(key) !== opts.workflowRun)) {
      return { error: 'CHANNEL_BUSY', content: '', msg: null, aborted: true };
    }
    if (typeof opts.cutoffUserIndex !== 'number') {
      for (var u = messages.length - 1; u >= 0; u--) {
        if (messages[u].role === 'user') { opts.cutoffUserIndex = u; break; }
      }
    }
    var sourceUser = typeof opts.cutoffUserIndex === 'number' ? messages[opts.cutoffUserIndex] : null;
    var iterFeature = window.MyChatPromptSelfIter;
    if (iterFeature && sourceUser?.role === 'user' && (opts.promptIterationTurn || iterFeature.isEnabled())) {
      var originSub = session.subChats?.find(function (sub) { return sub.id === subId; });
      var originPresetId = getSubChatPreset(session, originSub)?.id || '';
      if (!opts.promptIterationTurn) opts.promptIterationTurn = { presetId: originPresetId, manual: false };
      opts.promptIterationTurn.evidence = iterFeature.captureEvidence(messages, opts.cutoffUserIndex,
        opts.promptIterationTurn.rawUserText ?? sourceUser.content);
      opts.promptIterationTurn.source = sourceUser;
      opts.promptIterationTurn.sourceText = sourceUser.content;
    }
    var run = { cancelled:false };
    var lastResult = { error: 'GENERATION_CANCELLED', content: '', msg: null, aborted: true };
    pendingReplyRuns.set(key, run);
    var policy = runPipeline('replyPolicy', {}, { session: session, subChatId: subId, key: key });
    var attempt = async function (signal, previous) {
      if (lastResult.agentPaused) return;
      if (run.cancelled || opts.workflowRun?.controller.signal.aborted || getSession(session.id) !== session || getSubChatMessages(session, subId) !== messages ||
          (sourceUser && messages[opts.cutoffUserIndex] !== sourceUser)) {
        lastResult = { error: 'GENERATION_CANCELLED', content: '', msg: null, aborted: true };
        return;
      }
      var workflowSignal = opts.workflowRun?.controller.signal;
      var next = Object.assign({}, opts, { subChatId: subId, targetMessages: messages,
        signal: workflowSignal && signal ? AbortSignal.any([workflowSignal, signal]) : (workflowSignal || signal) });
      if (previous && previous.msg) {
        var index = messages.indexOf(previous.msg);
        if (index >= 0) { next.reuseIndex = index; next.swipeBranch = false; }
      }
      var result;
      try { result = await requestAssistantAttempt(session, next); }
      catch (err) { result = { error: err.message || String(err), aborted: !!(signal && signal.aborted) }; }
      lastResult = Object.assign({ error: '', content: '', msg: null, aborted: false }, result || {
        error: 'GENERATION_CANCELLED', aborted: true
      });
      return lastResult;
    };
    pendingReplyPolicies.add(key);
    syncStreamingUiState();
    try {
      if (policy && typeof policy.run === 'function') await policy.run(attempt);
      else await attempt();
      if (run.cancelled) lastResult = Object.assign({}, lastResult, { aborted: true });
      return lastResult;
    } finally {
      if (pendingReplyRuns.get(key) === run) {
        pendingReplyRuns.delete(key); pendingReplyPolicies.delete(key);
        if (!run.cancelled && !lastResult.error && !lastResult.aborted && lastResult.msg &&
            getSession(session.id) === session && currentId !== session.id) completedUnreadSessions.add(session.id);
      }
      syncStreamingUiState();
    }
  }

  var pendingWorkflows = new Map();
  var pendingReplyPolicies = new Set();
  var pendingReplyRuns = new Map();

  function buildTransportTail(needTitle, inlineTodo, antiTruncate, promptIter) {
    if (!needTitle && !inlineTodo && !antiTruncate && !promptIter) return null;
    var lines = [
      '【系统传输协议尾注】',
      '1. 必须先完整遵守前文用户预设的正文和结尾格式，不能省略或改变任何预设要求的内容。',
      '2. 全部预设内容写完后，仅为下列尾注豁免预设中“之后停止输出”的限制。按所列顺位另起行追加当前已激活且符合各自输出条件的标签，不要输出解释或代码围栏：'
    ];
    if (needTitle) lines.push('顺位 1：<chat_title>简短标题</chat_title>（不超过12个字，不带书名号或标点）。');
    if (inlineTodo) lines.push('顺位 2：新建或推进多步骤待办时，用 <todo_update>{"action":"replace","items":[{"text":"步骤内容","status":"pending"}]}</todo_update> 提交完整清单。严禁在正文回复中以 Markdown 复选框或其他任何文本形式手写待办清单，所有待办必须仅通过上述标签提交。任务全部完成或切换新话题时，用 <todo_update>{"action":"clear","items":[]}</todo_update> 清空。');
    if (promptIter) lines.push(promptIter === 'manual'
      ? '顺位 3：用户已主动启动提示词自迭代。正常完成正文后，用 <prompt_iter>用户确认的要求、涉及楼层和改稿建议</prompt_iter> 提交一条纯文本建议；不判断是否启动，不编造长期偏好。证据不足时在尾注说明缺什么。'
      : '顺位 3：仅当用户明确提出长期要求，或明确给出了值得写入当前预设的可复用规则时，用 <prompt_iter>具体修改意图与要点</prompt_iter> 附上一条纯文本改稿指令。正文全部写完再输出；不要沉淀临时任务、敏感信息或助手自己的推断。无需修改时不输出该标签。');
    if (antiTruncate) lines.push('顺位 ' + (promptIter ? 4 : 3) + '：<mychat_end/> 必须位于整条回复的绝对末尾，之后立即停止输出。');
    return { role: 'system', content: lines.join('\n') };
  }

  // 只接受仍可补全为 JSON 对象的流式前缀；正文段落不是合法的下一枚 JSON 记号。
  function isTodoJsonFragment(text) {
    var token = /[\x20\t\r\n]+|"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\]:,]/y;
    var partialString = /^"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*(?:\\(?:u[\da-fA-F]{0,3})?)?$/;
    var next = ['{'];
    for (var i = 0; i < text.length;) {
      if (!next.length) {
        var suffix = text.slice(i).trimStart();
        return suffix === '' || '</todo_update>'.startsWith(suffix.toLowerCase()) || /^<\/todo_update\s*$/i.test(suffix);
      }
      var expected = next[next.length - 1];
      token.lastIndex = i;
      var match = token.exec(text);
      if (!match) {
        var rest = text.slice(i);
        return ((expected === 'value' || expected === 'key' || expected === 'keyOrEnd' || expected === 'valueOrEnd') && partialString.test(rest)) ||
          ((expected === 'value' || expected === 'valueOrEnd') && /^(?:t(?:r(?:u)?)?|f(?:a(?:l(?:s)?)?)?|n(?:u(?:l)?)?|-)$/.test(rest));
      }
      var part = match[0];
      i = token.lastIndex;
      if (!part.trim()) continue;
      next.pop();
      if (expected === part) {
        if (part === '{') next.push('keyOrEnd');
      } else if (expected === 'keyOrEnd' && part === '}' || expected === 'valueOrEnd' && part === ']') {
        continue;
      } else if ((expected === 'key' || expected === 'keyOrEnd') && part[0] === '"') {
        next.push('objectEnd', 'value', ':');
      } else if (expected === 'objectEnd' || expected === 'arrayEnd') {
        if (part === (expected === 'objectEnd' ? '}' : ']')) continue;
        if (part !== ',') return false;
        if (expected === 'objectEnd') next.push('key');
        else next.push('arrayEnd', 'value');
      } else if (expected === 'value' || expected === 'valueOrEnd') {
        if (/^-?\d/.test(part) && /^[.eE][+-]?$/.test(text.slice(i))) return true;
        if (expected === 'valueOrEnd') next.push('arrayEnd');
        if (part === '{') next.push('keyOrEnd');
        else if (part === '[') next.push('valueOrEnd');
        else if (/^[\]}:,]$/.test(part)) return false;
      } else return false;
    }
    return true;
  }

  function findTodoTransportTail(text, streaming) {
    // 从原始文本的末端检查，不能先全局删标题或暗号再判定待办的位置。
    var end = text.length;
    var suffix;
    if (streaming) {
      var partialTag = /<([^<>]*)$/.exec(text);
      if (partialTag && ['chat_title>', 'mychat_end/>'].some(function (tag) {
        return tag.startsWith(partialTag[1].toLowerCase());
      })) end = partialTag.index;
      var partialTitle = /<chat_title\s*>[^<]*(?:<(\/?[a-z_]*\s*))?$/i.exec(text.slice(0, end));
      if (partialTitle && '/chat_title'.startsWith((partialTitle[1] || '').toLowerCase().trimEnd())) end = partialTitle.index;
    }
    var otherTail = /(?:<chat_title\s*>[^<]*<\/chat_title\s*>|<mychat_end\s*\/?\s*>)\s*$/i;
    while ((suffix = otherTail.exec(text.slice(0, end)))) end = suffix.index;
    var close = /<\/todo_update\s*>\s*$/i.exec(text.slice(0, end));
    var open = /<todo_update\s*>/gi;
    var candidate, openings = [];
    var limit = close ? close.index : text.length;
    if (close || streaming) {
      while ((candidate = open.exec(text)) && candidate.index < limit) openings.push(candidate);
    }
    if (close) {
      for (var i = openings.length - 1; i >= 0; i--) {
        candidate = openings[i];
        try {
          var update = JSON.parse(text.slice(candidate.index + candidate[0].length, close.index));
          if (update && typeof update === 'object' && !Array.isArray(update) && (update.action === 'replace' || update.action === 'clear')) {
            return {start:candidate.index, end:close.index + close[0].trimEnd().length, update:update};
          }
        } catch (_) { /* 正文里的同名标签原样保留。 */ }
      }
    }
    if (!streaming || close) return null;
    var partial = /(?:^|\s)(<([a-z_]+)\s*)$/i.exec(text);
    if (partial && 'todo_update'.startsWith(partial[2].toLowerCase())) {
      return {start:text.length - partial[1].length, end:text.length};
    }
    for (var j = openings.length - 1; j >= 0; j--) {
      candidate = openings[j];
      if (candidate.index > 0 && !/\s/.test(text[candidate.index - 1])) continue;
      if (isTodoJsonFragment(text.slice(candidate.index + candidate[0].length))) return {start:candidate.index, end:text.length};
    }
    return null;
  }

  function findPromptIterTransportTail(text, streaming) {
    if (!/<p/i.test(text)) return null;
    var body = splitLeadingThink(text);
    if (body.inThink) return null;
    var answer = body.answer;
    var offset = text.length - answer.length;
    var tail = answer.trimEnd();
    // 从原始正文末端向前检查，只跨过其他传输通道，不跨过普通正文。
    if (streaming) {
      var partial = /<([a-z_]*\/?)$/i.exec(tail);
      if (partial && ['chat_title>', 'mychat_end/>'].some(function (tag) {
        return tag.startsWith(partial[1].toLowerCase());
      })) tail = tail.slice(0, partial.index).trimEnd();
      var partialTitle = /<chat_title\s*>[^<]*(?:<(\/?[a-z_]*\s*))?$/i.exec(tail);
      if (partialTitle && '/chat_title'.startsWith((partialTitle[1] || '').toLowerCase().trimEnd())) {
        tail = tail.slice(0, partialTitle.index).trimEnd();
      }
      var partialTodo = findTodoTransportTail(tail, true);
      if (partialTodo && !partialTodo.update) tail = tail.slice(0, partialTodo.start).trimEnd();
    }
    var other;
    while ((other = /(?:<chat_title\s*>[^<]*<\/chat_title\s*>|<mychat_end\s*\/?\s*>)$/i.exec(tail)) ||
        (/<\/todo_update\s*>$/i.test(tail) && (other = findTodoTransportTail(tail, false)))) {
      tail = tail.slice(0, other.index ?? other.start).trimEnd();
    }
    var closedTag = /<prompt_iter\s*>((?:(?!<\/?prompt_iter\b)[\s\S])*)<\/prompt_iter\s*>$/i;
    var tag = closedTag.exec(tail);
    var start;
    var instruction = '';
    if (tag) {
      start = tag.index;
      // 相邻的第二条指令违反单条协议，不提交；中间夹有正文的同名示例不影响末端指令。
      if (!closedTag.test(tail.slice(0, start).trimEnd())) instruction = tag[1].trim();
    } else if (streaming) {
      // 未闭合只暂隐独立行的标签前缀。后续变成正文或最终仍未闭合时恢复。
      var prefix = /(?:^|[\r\n])[ \t]*(<([a-z_]+)[ \t]*)$/i.exec(tail);
      var open = /(?:^|[\r\n])[ \t]*(<prompt_iter[ \t]*>[^<\r\n]*(<\/?[a-z_]*[ \t]*)?)$/i.exec(tail);
      if (open && (!open[2] || '</prompt_iter>'.startsWith(open[2].trimEnd().toLowerCase()))) {
        start = tail.length - open[1].length;
      } else if (prefix && 'prompt_iter'.startsWith(prefix[2].toLowerCase())) {
        start = tail.length - prefix[1].length;
      } else return null;
    } else return null;
    if (answer.includes('```') && scanMarkdownFences(answer).some(function (block) {
      return start >= block.start && start < block.end;
    })) return null;
    return { start:offset + start, end:offset + tail.length, instruction:instruction };
  }

  function parseTransportTail(rawText, streaming, skipStructuredTail) {
    var text = String(rawText || '');
    var title = '';
    var iter = skipStructuredTail ? null : findPromptIterTransportTail(text, streaming);
    if (iter) text = text.slice(0, iter.start) + text.slice(iter.end);
    var todo = skipStructuredTail ? null : findTodoTransportTail(text, streaming);
    var hasEndTag = false;
    var hasTitle = false;
    if (todo) text = text.slice(0, todo.start) + text.slice(todo.end);
    text = text.replace(/<chat_title\s*>([\s\S]*?)<\/chat_title\s*>/gi, function (_, value) {
      if (!hasTitle) title = value;
      hasTitle = true;
      return '';
    }).replace(/<mychat_end\s*\/?\s*>/gi, function () {
      hasEndTag = true;
      return '';
    });
    text = text.replace(/<chat_title\s*>[\s\S]*$/i, '')
      .replace(/<\/?(?:chat_title|mychat_end)(?=[\s/>]|$)[^>]*$/i, '')
      .replace(/<\/?([a-z_]*)\/?\s*$/i, function (fragment, prefix) {
        return (streaming || prefix) && ['chat_title', 'mychat_end'].some(function (tag) {
          return tag.startsWith(prefix.toLowerCase());
        }) ? '' : fragment;
      });
    return { text: text, title: title, todoUpdate: todo && todo.update, hasEndTag: hasEndTag, promptIter: iter ? iter.instruction : '' };
  }

  function stripContinuationLeadingThinking(chunkText) {
    var text = String(chunkText || '');
    var cleaned = text.replace(/^\s*<(thinking|thought|think|expert_thinking)\b[^>]*>[\s\S]*?<\/\1>\s*/i, '');
    if (cleaned !== text) return stripContinuationLeadingThinking(cleaned);
    if (/^\s*<(thinking|thought|think|expert_thinking)\b/i.test(text)) return '';
    var prefix = text.trimStart().toLowerCase();
    if (prefix && ['<thinking', '<thought', '<think', '<expert_thinking'].some(function (tag) { return tag.indexOf(prefix) === 0; })) return '';
    return text;
  }

  function isLikelyModelRefusal(text) {
    var compact = String(text || '').replace(/\s/g, '');
    return compact.length < 300 && /(我无法|不能满足|无法满足|抱歉，我不能|对不起，我不能|作为(一个)?人工智能|作为\s*AI|违反.*?(政策|准则|规定|伦理)|涉及.*?(敏感|不当|色情|暴力)|I cannot|I can't|I'm sorry|I am sorry|As an AI|against my (safety|ethical|content) (guidelines|policies))/i.test(String(text || ''));
  }

  // 仅供 4.0 通道 2 使用：前置标签思考不参与哨兵匹配，未闭合思考继续等待。
  function stripMemoryV4LeadingThinking(rawContent) {
    var text = String(rawContent || '');
    var leading = /^\s*<(thinking|thought|think|expert_thinking)\b[^>]*>/i;
    var match;
    while ((match = text.match(leading))) {
      var end = new RegExp('</' + match[1] + '\\s*>', 'i').exec(text.slice(match[0].length));
      if (!end) return '';
      text = text.slice(match[0].length + end.index + end[0].length);
    }
    return text;
  }

  function extractMemoryV4RecallIds(rawContent) {
    var text = stripMemoryV4LeadingThinking(rawContent);
    var ids = [], match;
    var pattern = /<recall\s+ids=["']([^"']+)["']\s*\/?>/gi;
    while ((match = pattern.exec(text))) {
      match[1].split(/[,，\s]+/).forEach(function (id) {
        if (id && ids.indexOf(id) === -1) ids.push(id);
      });
    }
    return ids;
  }

  function isMemoryV4RecallStreamingPrefix(rawContent) {
    return /^<recall/i.test(stripMemoryV4LeadingThinking(rawContent).trim());
  }

  function stripMemoryV4RecallTags(rawContent) {
    return String(rawContent || '').replace(/<recall\b[^>]*\/?>\s*(?:<\/recall\s*>)?/gi, '')
      .replace(/<\/recall\s*>/gi, '')
      // 同时遮住分块传来的半截标签，避免二次请求期间闪现 XML。
      .replace(/<\/?(?:r(?:e(?:c(?:a(?:l(?:l\b[^>]*)?)?)?)?)?)?$/i, '');
  }

  function collectAgentToolCalls(calls, fragments, full) {
    if (!Array.isArray(fragments)) return;
    fragments.forEach(function (fragment, position) {
      if (!fragment) return;
      var index = full ? position : fragment.index;
      if (!Number.isSafeInteger(index) || index < 0) return;
      var tc = calls.get(index) || { id: '', type: '', function: { name: '', arguments: '' } };
      ['id', 'type'].forEach(function (key) {
        if (typeof fragment[key] === 'string') tc[key] += fragment[key];
      });
      if (fragment.function) ['name', 'arguments'].forEach(function (key) {
        if (typeof fragment.function[key] === 'string') tc.function[key] += fragment.function[key];
      });
      calls.set(index, tc);
    });
  }

  function normalizeSubtaskArgs(args, mainMode) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: '子任务参数必须是对象' };
    }
    var fields = Object.keys(args);
    if (fields.some(function (field) { return field !== 'goal' && field !== 'mode' && field !== 'context'; })) {
      return { ok: false, error: '子任务参数包含未知字段' };
    }
    if (typeof args.goal !== 'string' || !args.goal.trim()) {
      return { ok: false, error: '子任务缺少明确目标' };
    }
    var goal = args.goal.trim();
    if (goal.length > 4000) return { ok: false, error: '子任务目标过长' };
    var mode = 'ask';
    if (args.mode !== undefined) {
      if (typeof args.mode !== 'string') return { ok: false, error: '子任务模式无效' };
      var rawMode = args.mode.trim().toLowerCase();
      if (rawMode && rawMode !== 'ask' && rawMode !== 'code') return { ok: false, error: '子任务模式无效' };
      if (rawMode) mode = rawMode;
    }
    if (String(mainMode || '').toLowerCase() === 'ask') mode = 'ask';
    var context = '';
    if (args.context !== undefined) {
      if (typeof args.context !== 'string') return { ok: false, error: '子任务背景信息无效' };
      context = args.context.trim();
      if (context.length > 8000) context = context.slice(0, 8000);
    }
    return { ok: true, goal: goal, mode: mode, context: context };
  }

  function resolveSubtaskTarget(runtimeConfig, fallbackProvider, fallbackModel) {
    var pid = runtimeConfig && typeof runtimeConfig.subtaskProviderId === 'string' ? runtimeConfig.subtaskProviderId.trim() : '';
    var mid = runtimeConfig && typeof runtimeConfig.subtaskModel === 'string' ? runtimeConfig.subtaskModel.trim() : '';
    if (pid && mid) {
      var provider = getProviderById(pid);
      if (isProviderAvailable(provider)) {
        var model = findProviderModel(provider, mid);
        if (model) return { provider: provider, model: model, dedicated: true };
      }
    }
    return { provider: fallbackProvider, model: fallbackModel, dedicated: false };
  }

  function subtaskCardMeta(normalized) {
    var modeText = normalized.mode === 'code' ? 'code 代码模式' : 'ask 只读模式';
    var goal = normalized.goal.length > 120 ? normalized.goal.slice(0, 120) + '…' : normalized.goal;
    return { label: '后台子任务（' + modeText + '）', summary: '目标：' + goal };
  }

  function createAgentSubtaskCard(meta) {
    var card = document.createElement('div');
    card.className = 'agent-approval-card agent-subtask-card';
    card.dataset.state = 'running';
    var head = document.createElement('div');
    head.className = 'agent-approval-head';
    var titleWrap = document.createElement('span');
    titleWrap.className = 'agent-approval-title';
    titleWrap.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16v12H4z"/><path d="M8 10h8M8 14h5"/></svg>';
    var labelEl = document.createElement('span');
    labelEl.textContent = meta && meta.label ? meta.label : '后台子任务';
    titleWrap.appendChild(labelEl);
    var statusEl = document.createElement('span');
    statusEl.className = 'agent-approval-status';
    statusEl.textContent = '子任务准备中';
    head.append(titleWrap, statusEl);
    card.appendChild(head);
    if (meta && meta.summary) {
      var summary = document.createElement('div');
      summary.className = 'agent-approval-summary';
      summary.textContent = meta.summary;
      summary.title = meta.summary;
      card.appendChild(summary);
    }
    return card;
  }

  function findAgentSubtaskArchive(session, subChatId) {
    return session?.subChats?.find(function (sub) { return sub.id === subChatId && sub.parentSubChatId; });
  }

  function bindAgentSubtaskCard(card, session, subChatId) {
    if (!card || !findAgentSubtaskArchive(session, subChatId) || card.dataset.subchatId) return;
    card.dataset.subchatId = subChatId;
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.title = '打开子任务对话';
    card.querySelector('.agent-approval-actions')?.remove();
    card.querySelector('.agent-approval-detail')?.remove();
    card.querySelector('.agent-approval-head')?.insertAdjacentHTML('beforeend', '<svg class="agent-subtask-link-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h9m-4-4 4 4-4 4"/></svg>');
    card.addEventListener('click', function () {
      if (session === getCurrentSession() && findAgentSubtaskArchive(session, subChatId)) switchSubChat(subChatId);
    });
    card.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      card.click();
    });
  }

  function restoreAgentSubtaskCard(bubble, subChatId) {
    var session = getCurrentSession();
    var archive = findAgentSubtaskArchive(session, subChatId);
    if (!archive || Array.from(bubble.querySelectorAll('.agent-subtask-card[data-subchat-id]')).some(function (card) {
      return card.dataset.subchatId === subChatId;
    })) return;
    var card = createAgentSubtaskCard({ label: archive.title });
    updateAgentApprovalCard(card, 'approved', '子任务完成');
    bindAgentSubtaskCard(card, session, subChatId);
    mountAgentApprovalCard(bubble, card);
  }

  function mountAgentSubtaskCard(task, bubble, meta) {
    var card = createAgentSubtaskCard(meta);
    task.approvalCard = card;
    if (bubble && bubble.isConnected && (!task.isViewingTarget || task.isViewingTarget())) {
      mountAgentApprovalCard(bubble, card);
      if (!userScrolledUp) scrollToBottom();
    }
    return card;
  }

  function parseSubtaskJson(json) {
    if (json.error) {
      throw new Error('接口返回错误：' + (json.error.message || JSON.stringify(json.error)));
    }
    var calls = new Map();
    var fullChoice = json.choices && json.choices[0];
    collectAgentToolCalls(calls, fullChoice && fullChoice.message && fullChoice.message.tool_calls, true);
    var toolCalls = Array.from(calls.keys()).sort(function (a, b) { return a - b; })
      .map(function (index) { return calls.get(index); });
    return { content: extractFullContent(json), reasoning: extractFullReasoning(json), toolCalls: toolCalls };
  }

  function parseSubtaskResponse(rawText, contentType) {
    var text = typeof rawText === 'string' ? rawText : '';
    if (String(contentType || '').indexOf('text/event-stream') === -1) {
      var json = safeJsonParse(text);
      if (json) return parseSubtaskJson(json);
    }
    var content = '';
    var reasoning = '';
    var calls = new Map();
    text.split(/\r?\n/).forEach(function (line) {
      if (line.indexOf('data:') !== 0) return;
      var payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      var chunk = safeJsonParse(payload);
      if (!chunk) return;
      if (chunk.error) throw new Error('接口返回错误：' + (chunk.error.message || JSON.stringify(chunk.error)));
      var choice = chunk.choices && chunk.choices[0];
      if (!choice) return;
      var delta = choice.delta || choice.message || null;
      if (delta) {
        collectAgentToolCalls(calls, delta.tool_calls, !choice.delta);
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
        else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
      }
      content += extractFullContent(chunk);
    });
    var toolCalls = Array.from(calls.keys()).sort(function (a, b) { return a - b; })
      .map(function (index) { return calls.get(index); });
    return { content: content, reasoning: reasoning, toolCalls: toolCalls };
  }

  function normalizeSubtaskToolCalls(rawCalls) {
    if (!Array.isArray(rawCalls) || !rawCalls.length) return [];
    var ids = new Set();
    var normalized = [];
    for (var i = 0; i < rawCalls.length; i++) {
      var tc = rawCalls[i];
      if (!tc || !tc.function || typeof tc.function.name !== 'string' || !tc.function.name.trim()) return null;
      if (tc.type && tc.type !== 'function') return null;
      var id = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : 'call_sub_' + Date.now() + '_' + i;
      if (ids.has(id)) return null;
      ids.add(id);
      var argText = typeof tc.function.arguments === 'string'
        ? tc.function.arguments
        : JSON.stringify(tc.function.arguments === undefined ? {} : tc.function.arguments);
      normalized.push({ id: id, type: 'function', function: { name: tc.function.name.trim(), arguments: argText } });
    }
    return normalized;
  }

  // 按已发出的工具结果倒数两步；只替换请求副本，不修改工具痕迹。
  function foldAgentToolHistory(messages) {
    var remaining = 2;
    var wire = messages.slice();
    for (var i = wire.length - 1; i >= 0; i--) {
      var msg = wire[i];
      if (msg.role !== 'tool') continue;
      if (remaining-- > 0 || typeof msg.content !== 'string' || msg.content.length <= 400) continue;
      var toolName = String(msg.name || '未知工具').replace(/\s+/g, ' ');
      wire[i] = Object.assign({}, msg, {content:'[已折叠历史工具输出：' + toolName + ' | 原文长度约 ' + msg.content.length + ' 字，如需细节请重新调用工具查看]'});
    }
    return wire;
  }

  async function runAgentSubtask(options) {
    var task = options.task;
    var bubble = options.bubble;
    var agent = options.agent;
    var agentContext = options.agentContext;
    var agentMode = options.agentMode;
    var activeProvider = options.activeProvider;
    var activeModel = options.activeModel;
    var normalized = options.args;
    var signal = task.controller.signal;
    var runtimeConfig = agentContext.runtime || agent.getRuntimeConfig();
    var target = resolveSubtaskTarget(runtimeConfig, activeProvider, activeModel);
    var provider = target.provider;
    var model = target.model;
    var effectiveMode = normalized.mode === 'code' ? 'code' : 'ask';
    var effectiveTitle = effectiveMode === 'code' ? 'Code' : 'Ask';
    var subtaskContext = {
      owner: agentContext.owner,
      mode: effectiveTitle,
      mainMode: agentMode,
      isSubtask: true,
      signal: signal,
      runtime: runtimeConfig
    };

    var statusCard = options.approvalCard || null;
    if (statusCard) {
      statusCard.classList.add('agent-subtask-card');
      updateAgentApprovalCard(statusCard, 'running', '子任务准备中');
      task.approvalCard = statusCard;
    } else {
      statusCard = mountAgentSubtaskCard(task, bubble, subtaskCardMeta(normalized));
    }
    var setProgress = function (text) {
      if (statusCard) updateAgentApprovalCard(statusCard, 'running', text);
    };
    var finishWith = function (state, statusText, payload) {
      if (statusCard) updateAgentApprovalCard(statusCard, state, statusText);
      task.approvalCard = null;
      return payload;
    };
    var isAborted = function () { return signal.aborted; };
    var contextValid = function () {
      if (signal.aborted) return false;
      if (window.MyChat.getActiveSubChatForAgent() !== agentContext.owner) return false;
      return agent.getMode() === agentMode;
    };

    var modePrompt = '';
    try {
      modePrompt = await agent.buildModeSystemInjection(subtaskContext);
    } catch (_) {
      modePrompt = '';
    }
    if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
    if (!contextValid()) return finishWith('aborted', '已取消', { ok: false, error: '子任务上下文已变更' });

    // 后台子任务独立组装，不经过父对话的聊天预设管道。
    var localMessages = [];
    if (modePrompt) localMessages.push({ role: 'system', content: modePrompt });
    localMessages.push({
      role: 'user',
      content: '子任务目标：\n' + normalized.goal + (normalized.context ? '\n\n背景信息：\n' + normalized.context : '')
    });

    var permissions = typeof agent.getPermissions === 'function' ? agent.getPermissions(subtaskContext.owner) : null;
    var toolProtocol = provider.apiType !== 'anthropic' && provider.apiType !== 'gemini';
    var schemas = toolProtocol && typeof agent.getToolsSchema === 'function'
      ? agent.getToolsSchema(effectiveTitle, permissions, { isSubtask: true })
      : [];
    var offeredNames = new Set();
    schemas.forEach(function (schema) {
      if (schema && schema.function && typeof schema.function.name === 'string') offeredNames.add(schema.function.name);
    });

    var endpoint = buildChatUrl(provider.baseUrl);
    var fetchImpl = window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, provider) : fetch;
    var maxSteps = Math.max(1, runtimeConfig.maxSteps || agent.maxSteps || 12);
    var maxErrors = Math.max(1, runtimeConfig.maxConsecutiveErrors || 3);
    var steps = 0;
    var consecutiveErrors = 0;
    var forceSummary = false;
    var finalSummary = '';
    var subtaskTraces = [];

    try {
      while (true) {
        if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
        if (!contextValid()) return finishWith('aborted', '已取消', { ok: false, error: '子任务上下文已变更' });
        setProgress('子任务执行中（第 ' + (steps + 1) + ' 步）...');

        var offerTools = offeredNames.size > 0 && !forceSummary && steps < maxSteps;
        var body = { model: model.id, messages: foldAgentToolHistory(localMessages), stream: false };
        if (offerTools) {
          body.tools = schemas;
          body.tool_choice = 'auto';
        }
        var response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + provider.apiKey,
              'Accept': 'application/json'
            },
            signal: signal,
            body: JSON.stringify(body)
          });
        } catch (netErr) {
          if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
          throw new Error('网络请求失败：' + (netErr && netErr.message ? netErr.message : netErr));
        }
        if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
        if (!response.ok) {
          var errBody = '';
          try { errBody = await response.text(); } catch (_) { errBody = ''; }
          throw new Error(describeHttpError(response.status, response.statusText, errBody));
        }
        var rawText = await response.text();
        if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
        var contentType = (response.headers.get('content-type') || '').toLowerCase();
        var parsed = parseSubtaskResponse(rawText, contentType);
        var toolCalls = normalizeSubtaskToolCalls(parsed.toolCalls);
        if (toolCalls === null) throw new Error('子任务工具调用格式无效');

        if (!toolCalls.length) {
          finalSummary = String(parsed.content || '').trim();
          if (!finalSummary) throw new Error('子任务接口未返回任何文本内容');
          break;
        }
        if (!offerTools) {
          finalSummary = String(parsed.content || '').trim();
          if (!finalSummary) throw new Error('子任务返回了未授权的工具调用');
          break;
        }

        localMessages.push({ role: 'assistant', content: parsed.content || null, tool_calls: toolCalls });

        for (var i = 0; i < toolCalls.length; i++) {
          var tc = toolCalls[i];
          var fnName = tc.function.name;
          var mcpTool = agent.resolveMcpTool?.(fnName);
          var approvedMcp = null;
          if (!offeredNames.has(fnName) || fnName === 'delegate_subtask') {
            throw new Error('子任务返回了未授权的工具调用');
          }
          if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
          if (!contextValid()) return finishWith('aborted', '已取消', { ok: false, error: '子任务上下文已变更' });
          var resultString = '已达步数上限，未执行';
          var toolCard = null;
          var rejectedByUser = false;
          if (steps < maxSteps) {
            steps++;
            setProgress('子任务执行中（第 ' + steps + ' 步）...');
            try {
              var parsedArgs;
              try { parsedArgs = JSON.parse(tc.function.arguments); }
              catch (_) { throw new Error('工具参数不是有效的 JSON'); }
              if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
                throw new Error('工具参数必须是对象');
              }
              var freshPerms = typeof agent.getPermissions === 'function' ? agent.getPermissions(subtaskContext.owner) : permissions;
              var needConfirm = typeof agent.needsApproval === 'function' ? agent.needsApproval(fnName, freshPerms) : true;
              if (needConfirm) {
                var meta = typeof agent.getActionMeta === 'function'
                  ? agent.getActionMeta(fnName, parsedArgs)
                  : { tool: fnName, label: fnName, summary: '', detail: tc.function.arguments };
                meta = Object.assign({}, meta, { label: '[子任务] ' + (meta.label || fnName) });
                var approval = await requestAgentApproval(task, meta, function () { return bubble; }, signal);
                toolCard = approval.card || null;
                task.approvalCard = statusCard;
                if (approval.decision === 'aborted' || isAborted()) {
                  if (toolCard) updateAgentApprovalCard(toolCard, 'aborted', '已取消');
                  return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
                }
                if (approval.decision === 'rejected') {
                  rejectedByUser = true;
                  resultString = JSON.stringify({ ok: false, rejected: true, error: '用户拒绝了本次操作' });
                  if (toolCard && toolCard.dataset.state === 'pending') {
                    updateAgentApprovalCard(toolCard, 'rejected', '已拒绝');
                  }
                } else {
                  approvedMcp = mcpTool || fnName;
                  setProgress('子任务执行中（第 ' + steps + ' 步）...');
                }
              }
              if (!rejectedByUser) {
                if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
                if (!contextValid()) return finishWith('aborted', '已取消', { ok: false, error: '子任务上下文已变更' });
                var toolResult = await agent.execute(fnName, parsedArgs, subtaskContext, approvedMcp);
                if (!toolResult || !toolResult.ok) {
                  if (toolCard) updateAgentApprovalCard(toolCard, 'error', '失败');
                  throw new Error(toolResult && toolResult.message || '工具执行失败');
                }
                if (toolCard) updateAgentApprovalCard(toolCard, 'approved', '已完成');
                resultString = typeof toolResult.data === 'string' ? toolResult.data : JSON.stringify(toolResult.data) || '';
                consecutiveErrors = 0;
              }
            } catch (toolError) {
              if (isAborted()) {
                if (toolCard) updateAgentApprovalCard(toolCard, 'aborted', '已取消');
                return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
              }
              if (toolCard && toolCard.dataset.state === 'running') {
                updateAgentApprovalCard(toolCard, 'error', '失败');
              }
              consecutiveErrors++;
              var errorText = toolError && toolError.message || '工具执行失败';
              resultString = mcpTool ? JSON.stringify({ ok: false, error: errorText }) : '工具错误：' + errorText;
            }
            setProgress('子任务执行中（第 ' + steps + ' 步）...');
          }
          if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
          if (!contextValid()) return finishWith('aborted', '已取消', { ok: false, error: '子任务上下文已变更' });
          subtaskTraces.push(summarizeToolCall(tc, mcpTool));
          localMessages.push({ role: 'tool', tool_call_id: tc.id, name: fnName, content: resultString });
          if (consecutiveErrors >= maxErrors) {
            return finishWith('error', '子任务失败', { ok: false, error: '子任务工具连续报错，已暂停' });
          }
        }

        if (steps >= maxSteps) {
          forceSummary = true;
          localMessages.push({
            role: 'system',
            content: '已达到最大工具调用步数，请立即基于已获取的信息直接总结回答，禁止再调用工具'
          });
        }
      }
      var subChatId = null;
      if (contextValid() && typeof agent.archiveSubtask === 'function') {
        var archiveId = genSubChatId();
        var saved = agent.archiveSubtask(agentContext.owner, {
          id: archiveId,
          parentSubChatId: agentContext.owner.id,
          agentMode: effectiveTitle,
          title: '子任务 · ' + normalized.goal.replace(/\s+/g, ' ').slice(0, 40),
          messages: [
            { role: 'user', content: normalized.goal, id: archiveId + '_goal' },
            { role: 'assistant', content: finalSummary, id: archiveId + '_summary', toolCalls: subtaskTraces }
          ]
        });
        if (!saved) showToast('子任务存档失败');
        else {
          subChatId = archiveId;
          bindAgentSubtaskCard(statusCard, getCurrentSession(), subChatId);
          if (subchatModalOpen) renderSubChatList();
        }
      }
      return finishWith('approved', '子任务完成（' + steps + ' 步）', {
        ok: true,
        mode: effectiveMode,
        model: model.id,
        steps: steps,
        summary: finalSummary,
        subChatId: subChatId
      });
    } catch (err) {
      if (isAborted()) return finishWith('aborted', '已取消', { ok: false, error: '请求已中止' });
      return finishWith('error', '子任务失败', { ok: false, error: err && err.message ? err.message : String(err) });
    }
  }

  async function requestAssistantAttempt(session, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var targetSession = session;
    if (!targetSession) return;
    var targetSubChatId = opts.subChatId || getActiveSubChatId(targetSession);
    var targetMessages = getSubChatMessages(targetSession, targetSubChatId);
    if (!targetMessages || (opts.targetMessages && opts.targetMessages !== targetMessages) ||
        isChannelGenerating(session.id, targetSubChatId)) return;
    var taskKey = generationKey(session.id, targetSubChatId);
    var task = { isStreaming: true, session: targetSession, subChatId: targetSubChatId,
      messages: targetMessages, assistantMsgId: null, bubbleRefs: null, latestRender: null };

    task.controller = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) task.controller.abort();
      else opts.signal.addEventListener('abort', function () { task.controller.abort(); }, { once: true });
    }

    // 请求前锁定当前渠道与模型，避免流式过程中用户切换导致参数错乱
    var target = opts.frozenTarget || resolveActiveTarget();
    if (!target) {
      void window.showAppAlert('请先配置渠道与模型');
      return { error: '请先配置渠道与模型', content: '', msg: null, aborted: false };
    }
    var activeProvider = target.provider;
    var activeModel = target.model;

    // 精确读取冻结目标子对话，后台生成不跟随界面切换。
    var targetSubChat = (session.subChats || []).find(function (sub) { return sub.id === targetSubChatId; });
    // 原生协议只接收模式提示词，不宣告尚未适配的工具消息。
    var agent = window.MyChatAgent;
    var agentMode = agent && agent.getMode();
    var agentToolProtocol = activeProvider.apiType !== 'anthropic' && activeProvider.apiType !== 'gemini';
    var normalAgentMode = agentMode && agentMode.toLowerCase() === 'normal';
    var inlineTodo = !!(normalAgentMode && targetSubChat && targetSubChat.todoEnabled === true);
    var agentContext = agentMode && !normalAgentMode && targetSubChat && window.MyChat.getActiveSubChatForAgent() === targetSubChat
      ? { owner: targetSubChat, mode: agentMode, signal: task.controller.signal, runtime: agent.getRuntimeConfig() } : null;
    var agentStepLimit = agentContext ? agentContext.runtime.maxSteps : 12;
    var agentErrorLimit = agentContext ? agentContext.runtime.maxConsecutiveErrors : 3;
    var agentStepCount = 0, consecutiveToolErrors = 0, agentForceSummary = false;
    var agentMessages = [], toolTraceRecords = [];
    var canUseAgent = function () {
      return agentToolProtocol && !!agentContext && window.MyChat.getActiveSubChatForAgent() === targetSubChat &&
        agent.getMode() === agentMode;
    };
    var params = getSessionParams(session, targetSubChat);
    // 安全阀只受全局设置控制，新老子对话均忽略历史副本中的次数。
    params.antiTruncateMaxRetries = getGlobalChatParams().antiTruncateMaxRetries;
    var isStreamMode = params.stream !== false;

    // 本次请求的上下文截止楼层：中间楼层重答时绝不把后续楼层发给 API
    var cutoffUserIndex =
      typeof opts.cutoffUserIndex === 'number' && isFinite(opts.cutoffUserIndex) && opts.cutoffUserIndex >= 0
        ? Math.floor(opts.cutoffUserIndex)
        : null;

    // 是否在流式过程中保持当前可视区域（中间楼层重答时使用）
    var keepScroll = opts.keepScroll === true;

    // 预设先按原顺序执行赋值，保证检索与正文读取相同宏变量；不构造正文快照。
    var activePreset = getSubChatPreset(session, targetSubChat);
    var preparedPreset = window.MyChatTavernMacros ? window.MyChatTavernMacros.preparePreset(activePreset, session) : activePreset;

    // 严格串行：总结全部落盘 → 检索最新索引 → 构造正文与世界书。
    // 重答和继续生成共用此入口，截止楼层之前才是本轮定稿历史。
    var retrievalTriggers = [];
    var retrievalBookId = '';
    var summarizedFloorCursor = 0;
    var memModule = window.MemorySummaryModule;
    task.isStreamMode = isStreamMode;
    activeGenerationMap.set(taskKey, task);
    syncStreamingUiState();
    try {
    try {
      if (memModule && typeof memModule.prepareBeforeSend === 'function') {
        var preparedMemory = await memModule.prepareBeforeSend(session, {
          subChatId: targetSubChatId,
          targetMessages: targetMessages,
          cutoffUserIndex: cutoffUserIndex,
          regenerate: opts.regenerate === true || opts.swipeBranch === true || (typeof opts.reuseIndex === 'number' && opts.reuseIndex >= 0),
          extraRecallIds: opts.extraRecallIds,
          signal: task.controller.signal,
          contextLimit: params.contextLimit,
          params: params
        });
        retrievalTriggers = preparedMemory.activeRecalledEventIds || [];
        retrievalBookId = preparedMemory.retrievalBookId || '';
        summarizedFloorCursor = preparedMemory.summarizedFloorCursor || 0;
      }
    } catch (prepareError) {
      console.warn('[记忆总结] 发送准备已取消：', prepareError);
      return { ok: false, error: prepareError.message || String(prepareError), aborted:task.controller.signal.aborted || prepareError.isUserAborted === true };
    }
    if (task.controller.signal.aborted) return;
    if (getSession(session.id) !== targetSession ||
        getSubChatMessages(targetSession, targetSubChatId) !== targetMessages) return;

    var autoTitleTarget = opts.autoTitleTarget;
    var continuedTitle = '';
    var modeSystemText = '';
    if (agentContext && !normalAgentMode && window.MyChat.getActiveSubChatForAgent() === targetSubChat && agent.getMode() === agentMode) {
      modeSystemText = await agent.buildModeSystemInjection(agentContext);
      if (task.controller.signal.aborted) return;
      if (getSession(session.id) !== targetSession || getSubChatMessages(targetSession, targetSubChatId) !== targetMessages) return;
      if (window.MyChat.getActiveSubChatForAgent() !== targetSubChat || agent.getMode() !== agentMode) modeSystemText = '';
    }
    if (canUseAgent() && agent.todoRules) modeSystemText = [modeSystemText, agent.todoRules].filter(Boolean).join('\n\n');
    var v4RecallDepth = 0;
    var v4ExtraRecallIds = [];
    var workflowSlots = (opts.workflowContext || []).slice();
    if (opts.workflowInstruction) workflowSlots.push({position:'before_last_user', content:'【本轮技能指令】\n' + opts.workflowInstruction});
    var sentSources = new WeakMap();
    var sentSnapshot = {workflow:[], tools:new Map(), skills:new Map()};
    var iterTurn = opts.promptIterationTurn;
    var manualIterBlocked = !!(iterTurn?.manual && window.MyChatPromptSelfIter?.isBlocked(iterTurn.presetId, session.id));
    if (manualIterBlocked) window.MyChatPromptSelfIter.showBlocked();
    var manualPromptIter = !!(iterTurn?.manual && (activePreset?.id || '') === iterTurn.presetId && !manualIterBlocked);
    var suppressAutoPromptIter = !!(!iterTurn?.evidence || iterTurn.manual || iterTurn.presetId !== (activePreset?.id || '') ||
      opts.regenerate || opts.swipeBranch || opts.reuseIndex >= 0);
    var assembled = assembleRequestContext(session, targetMessages, params, cutoffUserIndex, summarizedFloorCursor, preparedPreset, retrievalTriggers, retrievalBookId, targetSubChatId, autoTitleTarget, {workflowSlots:workflowSlots, extraRecallIds:opts.extraRecallIds, forbidFurtherRecall:opts.forbidFurtherRecall, modeSystemText:modeSystemText, inlineTodo:inlineTodo, manualPromptIter:manualPromptIter, suppressAutoPromptIter:suppressAutoPromptIter}, sentSources);
    // 以冻结子对话实际注入结果为启用凭证，普通对话和旧模式绝不进入拦截器。
    var v4RecallEnabled = !!assembled.memoryV4 && !!window.MyChatMemorySummary &&
      window.MyChatMemorySummary.isV4Mode(assembled.memoryV4.memoryMode);
    var requestMessages = assembled.apiMessages;
    var prefillPrefix = assembled.prefillPrefix;
    var triggeredEntryNames = assembled.triggeredEntryNames;
    var triggeredEntryDetails = assembled.triggeredEntries;
    var injectedMemoryDocs = assembled.injectedMemoryDocs;
    /**
     * 把预输入前缀合并进 AI 正文（流式与非流式渲染共用）
     * 若 AI 正文本身已以预输入开头（接口复述了预输入），则只保留一份，避免重复
     */
    var withPrefill = function (text) {
      var t = typeof text === 'string' ? text : '';
      if (!prefillPrefix) return t;
      return t.indexOf(prefillPrefix) === 0 ? t : prefillPrefix + t;
    };

    /* ---------- 写入 AI 回复载体：优先原位覆盖，否则按楼层插入 ---------- */
    var reuseIndex =
      typeof opts.reuseIndex === 'number' && isFinite(opts.reuseIndex) && opts.reuseIndex >= 0
        ? Math.floor(opts.reuseIndex)
        : -1;

    var assistantMsg = null;
    // 记录被原位覆盖的原消息快照：请求彻底失败时用于恢复，避免误删既有楼层
    var reusedBackup = null;
    // 是否走 swipes 多分支路径：旧回复移入历史分支槽位，绝不丢失
    var swipeBranchMode = opts.swipeBranch === true;
    if (
      reuseIndex >= 0 &&
      targetMessages[reuseIndex] &&
      targetMessages[reuseIndex].role === 'assistant'
    ) {
      // 规则 A / B：复用目标 AI 消息（后续楼层全部原样保留）
      assistantMsg = targetMessages[reuseIndex];
      normalizeAssistantReasoning(assistantMsg);
      reusedBackup = {
        content: assistantMsg.content,
        reasoning: assistantMsg.reasoning,
        nativeReasoning: assistantMsg.nativeReasoning,
        tagReasoning: assistantMsg.tagReasoning,
        meta: assistantMsg.meta,
        generationError: assistantMsg.generationError,
        toolCalls: assistantMsg.toolCalls
      };

      if (swipeBranchMode) {
        // ---- 多分支保留：旧正文先固化为分支，再追加新空槽位并指向它 ----
        if (!Array.isArray(assistantMsg.swipes) || !assistantMsg.swipes.length) {
          var seedBranch = { content: assistantMsg.content || '' };
          ['reasoning', 'nativeReasoning', 'tagReasoning', 'generationError'].forEach(function (key) {
            if (assistantMsg[key]) seedBranch[key] = assistantMsg[key];
          });
          if (assistantMsg.toolCalls) seedBranch.toolCalls = assistantMsg.toolCalls;
          seedBranch.timestamp = Date.now();
          assistantMsg.swipes = [seedBranch];
        } else {
          // 已有多分支：把顶层最新正文同步回当前槽位，避免编辑后丢失
          var curIdx = normalizeSwipeIndex(assistantMsg);
          if (assistantMsg.swipes[curIdx]) {
            assistantMsg.swipes[curIdx].content =
              typeof assistantMsg.content === 'string' ? assistantMsg.content : assistantMsg.swipes[curIdx].content;
            ['reasoning', 'nativeReasoning', 'tagReasoning', 'generationError'].forEach(function (key) {
              if (assistantMsg[key]) assistantMsg.swipes[curIdx][key] = assistantMsg[key];
              else delete assistantMsg.swipes[curIdx][key];
            });
          }
        }
        // 追加新分支空槽位，并把当前分支指向它
        assistantMsg.swipes.push({ content: '', timestamp: Date.now() });
        assistantMsg.swipeIndex = assistantMsg.swipes.length - 1;
      }

      assistantMsg.content = '';
      delete assistantMsg.reasoning;
      delete assistantMsg.nativeReasoning;
      delete assistantMsg.tagReasoning;
      delete assistantMsg.meta;
      delete assistantMsg.generationError;
      delete assistantMsg.toolCalls;
      assistantMsg._pending = true;
    } else {
      // 目标位置没有 AI 消息：插入新的占位消息，后续楼层自动顺延
      assistantMsg = { role: 'assistant', content: '', reasoning: '', nativeReasoning: '', tagReasoning: '' };
      assistantMsg._pending = true;
      var insertAt =
        cutoffUserIndex !== null ? Math.min(cutoffUserIndex + 1, targetMessages.length) : targetMessages.length;
      targetMessages.splice(insertAt, 0, assistantMsg);
    }

    if (opts.workflowRun) opts.workflowRun.message = assistantMsg;
    if (!assistantMsg.id) assistantMsg.id = 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    task.assistantMsg = assistantMsg;
    task.assistantMsgId = assistantMsg.id;
    // 生成目标固定在入口分支，顶层字段只镜像用户当前阅读的分支。
    var targetSwipeIndex = Array.isArray(assistantMsg.swipes) && assistantMsg.swipes.length
      ? normalizeSwipeIndex(assistantMsg) : null;
    task.targetSwipeIndex = targetSwipeIndex;
    var responseMsg = targetSwipeIndex === null ? assistantMsg : assistantMsg.swipes[targetSwipeIndex];
    var compactToolCalls = [];
    delete responseMsg.toolCalls;
    if (targetSwipeIndex !== null) {
      responseMsg.content = assistantMsg.content;
      ['reasoning', 'nativeReasoning', 'tagReasoning', 'generationError'].forEach(function (key) { delete responseMsg[key]; });
    }
    task.isViewingTarget = function () {
      return targetSwipeIndex === null || assistantMsg.swipeIndex === targetSwipeIndex;
    };
    var syncResponseView = function () {
      if (targetSwipeIndex !== null && task.isViewingTarget()) applySwipeToMessage(assistantMsg);
    };
    var targetIndex = targetMessages.indexOf(assistantMsg);

    // 重绘消息区：后续楼层保持原位显示，楼层号按最新数组顺序自动重算
    // 中间楼层重答时保持当前滚动位置，不强行把视口拉到整个聊天室最底部
    // 后台使用脱离文档的兜底节点；切回重绘时同步更新闭包目标。
    var bubble = document.createElement('div');
    ensureBubbleParts(bubble);
    task.bindBubble = function (node) {
      if (bubble && bubble !== node) bubble._finalized = true;
      bubble = node;
      bubble._canRenderStream = task.isViewingTarget;
    };
    if (isCurrentSession(targetSession, targetSubChatId)) {
      renderMessages({ keepScroll: keepScroll, focusIndex: targetIndex });
    }

    if (isStreamMode) bubble.classList.add('streaming');
    var answer = '';
    var retryCount = 0;
    var maxRetries = params.antiTruncateMaxRetries;
    var originalRequestMessages = requestMessages.slice();
    var accumulatedRawText = '';
    var lastFinishReason = null;
    var reasoning = '';
    var tagReasoning = '';
    var showV4RecallWait = function (ids) {
      task.waitText = '正在翻阅历史档案' + (ids.length ? ' [' + ids.join(', ') + ']' : '') + '...';
      task.latestRender = {content:task.waitText};
      // 覆盖已排队的流式帧；提示只存在于任务，不写入消息或存储。
      bubble._latestRender = task.latestRender;
      if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
        ensureBubbleParts(bubble);
        bubble._nativeCot.style.display = 'none';
        bubble._tagCot.style.display = 'none';
        bubble._mdBody.style.display = '';
        bubble._mdBody._lastHtml = null;
        bubble._mdBody.textContent = task.waitText;
      }
    };
    var shouldHoldV4Recall = function (text) {
      if (!v4RecallEnabled || v4RecallDepth !== 0) return false;
      var body = stripMemoryV4LeadingThinking(text).trim();
      var ids = extractMemoryV4RecallIds(text);
      var hold = !body || /^<(?:r(?:e(?:c(?:a(?:l)?)?)?)?)?$/i.test(body) ||
        isMemoryV4RecallStreamingPrefix(text) || ids.length > 0;
      if (hold && (ids.length || isMemoryV4RecallStreamingPrefix(text))) showV4RecallWait(ids);
      return hold;
    };
    var cleanV4Recall = function (text) { return v4RecallEnabled ? stripMemoryV4RecallTags(text) : text; };

    // 非流式读秒计时器（收到响应或报错后必须清除）
    var nonStreamTimer = null;

    // 非流式：请求期间没有逐字输出，展示动态读秒提示避免界面看似无反应
    if (!isStreamMode) {
      ensureBubbleParts(bubble);
      bubble._nativeCot.style.display = 'none';
      bubble._tagCot.style.display = 'none';
      bubble._mdBody.style.display = '';
      bubble._mdBody._lastHtml = '';

      var waitedSec = 0;
      bubble._mdBody.textContent = '等待响应… (0s)';
      task.waitText = bubble._mdBody.textContent;
      nonStreamTimer = setInterval(function () {
        waitedSec++;
        task.waitText = '等待响应… (' + waitedSec + 's)';
        if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
          bubble._mdBody.style.display = '';
          bubble._mdBody.textContent = task.waitText;
        }
      }, 1000);

      if (!keepScroll && task.isViewingTarget() && isCurrentSession(targetSession, targetSubChatId)) scrollToBottom();
    }

    // 统计信息收集：Token 用量与请求耗时
    var usageInfo = null;
    var rawEstimatedPromptTokens = 0;
    var startTime = (window.performance && performance.now) ? performance.now() : Date.now();

    // 记录本轮所属会话，避免用户中途切换会话时把内容写错地方
    var activeId = session.id;

    // 通道锁从准备期持续持有至收尾结束。

    var debug = window.DebugInspector, traceId = '', debugRawText = '', debugParsed = null;
    try {
      // 严格使用当前选中渠道的 baseUrl / apiKey 与模型的真实 id
      var endpoint = buildChatUrl(activeProvider.baseUrl);

      var res;

      var roundOffersTools = false;
      var roundToolNames = new Set();
      // 组装请求体：数值参数仅在用户填写时下发，留空绝不发送该字段
      var buildRequestBody = function (withUsage) {
        var wireMessages = foldAgentToolHistory(requestMessages);
        if (agent && agent.getTodoSystemBlock) {
          if (assembled.hasTodoBlock) wireMessages.splice(assembled.todoIndex, 1);
          var todoText = agent.getTodoSystemBlock(targetSubChat);
          // 续写会追加新的用户指令；此时白板须跟随新指令，而非原始问题。
          var boardIndex = assembled.hasTodoBlock && retryCount === 0 ? assembled.todoIndex : findRequestDepth1Index(wireMessages);
          if (todoText) wireMessages.splice(boardIndex, 0, {role:'system', content:todoText});
        }
        if (assembled.transportTail) {
          var tailIndex = wireMessages.indexOf(assembled.transportTail);
          if (tailIndex >= 0) wireMessages.splice(tailIndex, 1);
          var wireTail = retryCount > 0 ? buildTransportTail(false, inlineTodo, true, manualPromptIter ? 'manual' : assembled.promptIterPresetId ? 'auto' : '') : assembled.transportTail;
          sentSources.set(wireTail, 'transport_tail');
          wireMessages.push(wireTail);
        }
        var wireSources = wireMessages.map(function (msg) { return sentSources.get(msg); });
        if (window.MyChatAttachments) {
          // 协议消息是原样回传的数据，不允许附件占位符重写工具结果。
          var sourceMessages = wireMessages;
          var attachmentInput = sourceMessages.map(function (msg) {
            return msg.role === 'tool' || msg.tool_calls ? { role: msg.role, content: null } : msg;
          });
          wireMessages = window.MyChatAttachments.toWire(attachmentInput, targetMessages, {provider:activeProvider, model:activeModel})
            .map(function (msg, index) {
              return attachmentInput[index] === sourceMessages[index] ? msg : sourceMessages[index];
            });
        }
        var body = { model: activeModel.id, messages: wireMessages, stream: isStreamMode };
        var tools = [];
        if (agent && agentToolProtocol && !agentForceSummary && retryCount === 0) {
          tools = canUseAgent() ? agent.getToolsSchema(agentMode, agent.getPermissions(agentContext.owner), {isSubtask:false, workflowTurn:opts.workflowTurn})
            : agent.getToolsSchema('Normal', null, {isSubtask:false, workflowTurn:opts.workflowTurn});
        }
        roundToolNames = new Set(tools.map(function (tool) { return tool.function.name; }));
        roundOffersTools = roundToolNames.size > 0;
        if (roundOffersTools) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }

        if (params.temperature !== null) {
          body.temperature = Number(params.temperature);
        }
        if (params.topP !== null) {
          body.top_p = Number(params.topP);
        }
        if (params.maxTokens !== null) {
          body.max_tokens = parseInt(params.maxTokens, 10);
        }

        // stream_options 只在流式请求时附带，非流式接口带上会被判为非法参数
        if (withUsage && isStreamMode) {
          body.stream_options = { include_usage: true };
        }

        var serialized = JSON.stringify(body);
        if (targetSubChat) {
          collectSentContextInjections(sentSnapshot, body.messages, wireSources, modeSystemText, body.tools, opts.workflowTurn);
          sentContextInjections.set(targetSubChat, sentSnapshot);
        }
        return serialized;
      };

      var sendChatRequest = function (withUsage) {
        var bodyText = buildRequestBody(withUsage);
        var sentApiMessages = JSON.parse(bodyText).messages;
        rawEstimatedPromptTokens = estimateRawPromptTokens(sentApiMessages);
        if (debug) {
          if (traceId) debug.finish(traceId, {status:'error',response:{httpStatus:400,errorMsg:'接口不支持 stream_options，已重试'}});
          var wireBody = JSON.parse(bodyText);
          traceId = debug.start({category:'main_chat',title:'主对话请求',sessionId:session.id,sessionTitle:session.title || '',subChatId:targetSubChatId,
            inspectorMeta:Object.assign(debug.mainMeta(assembled), assembled.memoryV4 ? {memoryV4:Object.assign({}, assembled.memoryV4, {channel2RecallIds:v4ExtraRecallIds.slice(), recallDepth:v4RecallDepth})} : {}),request:Object.assign(debug.request({provider:activeProvider,model:activeModel},wireBody.messages,params.maxTokens,params.temperature),{body:wireBody})});
        }
        return (window.MyChatProviders ? window.MyChatProviders.fetch.bind(null, activeProvider) : fetch)(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + activeProvider.apiKey,
            'Accept': isStreamMode ? 'text/event-stream' : 'application/json'
          },
          signal: task.controller.signal,
          body: bodyText
        });
      };

      // 接力共用同一载体、通道锁与中止信号。
      while (true) {
      var roundBase = accumulatedRawText;
      var roundBaseReasoning = reasoning;
      var roundToolFragments = new Map();
      var roundRawText = '';
      var roundText = '';
      var roundError = null;
      lastFinishReason = null;
      if (task.controller.signal.aborted) throw new Error('请求已中止');
      try {
        res = await sendChatRequest(true);
        // 部分中转站不支持 stream_options，会直接返回 400：去掉该参数自动重试一次
        if (res.status === 400 && isStreamMode) {
          // 先释放第一次的响应体，避免连接长时间挂起
          try {
            if (res.body && res.body.cancel) await res.body.cancel();
          } catch (ignoreErr) {
            /* 忽略取消失败 */
          }
          res = await sendChatRequest(false);
        }
      } catch (netErr) {
        // fetch 本身抛错：通常是网络中断、地址写错或跨域（CORS）被拦截
        throw new Error(
          '网络请求失败：' +
            (netErr && netErr.message ? netErr.message : netErr) +
            '\n可能原因：网络不可用、接口地址填写错误，或该接口未允许浏览器跨域访问（CORS）。'
        );
      }

      // 7. HTTP 状态异常：读取响应体并抛出具体错误
      if (!res.ok) {
        var errBody = '';
        try {
          errBody = await res.text();
        } catch (readErr) {
          errBody = '';
        }
        debugRawText = errBody;
        throw new Error(describeHttpError(res.status, res.statusText, errBody));
      }

      if (task.controller.signal.aborted) throw new Error('请求已中止');
      var contentType = (res.headers.get('content-type') || '').toLowerCase();

      // 8. 非流式模式 / 兜底：中转站忽略 stream 参数直接返回完整 JSON
      var looksLikeSse = contentType.indexOf('text/event-stream') !== -1;
      if (
        contentType.indexOf('application/json') !== -1 ||
        !res.body ||
        (!isStreamMode && !looksLikeSse)
      ) {
        var rawText = '';
        try {
          rawText = await res.text();
        } catch (readErr) {
          throw new Error('读取响应内容失败：' + (readErr && readErr.message ? readErr.message : readErr));
        }

        if (task.controller.signal.aborted) throw new Error('请求已中止');
        debugRawText = rawText;
        var json = safeJsonParse(rawText);
        debugParsed = json;
        if (!json) {
          throw new Error('接口返回内容无法解析：' + rawText.slice(0, 300));
        }
        if (json.error) {
          throw new Error(
            '接口返回错误：' + (json.error.message || JSON.stringify(json.error))
          );
        }

        var fullChoice = json.choices && json.choices[0];
        collectAgentToolCalls(roundToolFragments, fullChoice && fullChoice.message && fullChoice.message.tool_calls, true);
        roundRawText = extractFullContent(json);
        roundText = retryCount > 0 ? stripContinuationLeadingThinking(roundRawText) : roundRawText;
        answer = accumulatedRawText = roundBase + roundText;
        lastFinishReason = json.choices && json.choices[0] && json.choices[0].finish_reason || null;
        reasoning += extractFullReasoning(json);
        // 非流式返回：直接从响应体读取 Token 用量
        usageInfo = extractUsageObject(json);

        // 已拿到完整响应：立刻停掉读秒计时器，避免覆盖即将渲染的正文
        if (nonStreamTimer) {
          clearInterval(nonStreamTimer);
          nonStreamTimer = null;
        }

        bubble.classList.remove('streaming');

        if (!roundToolFragments.size && (answer || reasoning) && !shouldHoldV4Recall(answer)) {
        task.waitText = '';
        // 非流式整体返回时同步写入会话数据（按保留设置回显预输入）
        var fullParsed = setAssistantResponse(responseMsg, cleanV4Recall(parseTransportTail(answer).text), reasoning);
        if (!fullParsed.inThink) responseMsg.content = withPrefill(responseMsg.content);
        session.updatedAt = Date.now();
        syncResponseView();
        scheduleSave();

        // 渲染前清空「上次渲染缓存」标记，确保正文 100% 重新渲染
        bubble._mdBody._lastHtml = null;
        task.latestRender = { content: responseMsg.content, reasoning: responseMsg.reasoning || '', nativeReasoning: responseMsg.nativeReasoning || '', tagReasoning: responseMsg.tagReasoning || '' };
        if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
          renderAssistantBubble(bubble, task.latestRender, false);
        }
        }
      } else {
        // 9. 标准 SSE 流式解析（ReadableStream + TextDecoder）
        // 若本意是非流式但服务端仍返回 SSE，必须先停掉读秒提示，避免覆盖正文
        if (nonStreamTimer) {
          clearInterval(nonStreamTimer);
          nonStreamTimer = null;
        }
        if (task.isViewingTarget() && bubble._mdBody && retryCount === 0 && !task.waitText) {
          bubble._mdBody._lastHtml = '';
          bubble._mdBody.textContent = '';
        }

        var reader = res.body.getReader();
        var decoder = new TextDecoder('utf-8');
        var buffer = '';
        var streamDone = false;

        /**
         * 处理单行 SSE 数据：
         * 返回 true 表示收到 [DONE]，应结束读取
         */
        var consumeLine = function (rawLine) {
          var line = rawLine.replace(/\r$/, '');
          if (!line) return false;
          if (line.charAt(0) === ':') return false; // 心跳注释行，忽略
          if (line.indexOf('data:') !== 0) return false; // 只处理 data: 行

          var payload = line.slice(5).trim();
          if (!payload) return false;
          if (payload === '[DONE]') return true;

          var chunkJson = safeJsonParse(payload);
          if (!chunkJson) return false; // 非标准片段，跳过即可

          if (chunkJson.error) {
            throw new Error(
              '接口返回错误：' + (chunkJson.error.message || JSON.stringify(chunkJson.error))
            );
          }

          // 部分接口只在末尾 chunk 中返回 usage（配合 stream_options 使用）
          var chunkUsage = extractUsageObject(chunkJson);
          if (chunkUsage) usageInfo = chunkUsage;

          var piece = '';
          var reasonPiece = '';
          var choice = chunkJson.choices && chunkJson.choices[0];
          if (choice) {
            if (choice.finish_reason != null) lastFinishReason = choice.finish_reason;
            var delta = choice.delta || choice.message || null;
            if (delta) collectAgentToolCalls(roundToolFragments, delta.tool_calls, !choice.delta);

            // 思维链字段：DeepSeek-R1 等官方接口使用 reasoning_content
            if (delta) {
              if (typeof delta.reasoning_content === 'string') {
                reasonPiece = delta.reasoning_content;
              } else if (typeof delta.reasoning === 'string') {
                reasonPiece = delta.reasoning;
              }
            }

            if (choice.delta && typeof choice.delta.content === 'string') {
              piece = choice.delta.content;
            } else if (choice.message && typeof choice.message.content === 'string') {
              piece = choice.message.content;
            } else if (typeof choice.text === 'string') {
              piece = choice.text;
            }
          }

          if (reasonPiece) {
            reasoning += reasonPiece;
          }

          if (piece || reasonPiece) {
            if (piece) {
              roundRawText += piece;
              roundText = retryCount > 0 ? stripContinuationLeadingThinking(roundRawText) : roundRawText;
              answer = accumulatedRawText = roundBase + roundText;
            }

            if (roundToolFragments.size || shouldHoldV4Recall(answer)) return false;
            // 工具轮可能先输出正文：仅预览，分类完成前不把这些片段写进会话。
            if (roundOffersTools) {
              var provisional = {};
              var provisionalParsed = setAssistantResponse(provisional, cleanV4Recall(parseTransportTail(answer, true).text), reasoning);
              if (!provisionalParsed.inThink) provisional.content = withPrefill(provisional.content);
              task.waitText = '';
              task.latestRender = provisional;
              if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
                scheduleAssistantRender(bubble, provisional, function () {
                  return !keepScroll && task.isViewingTarget() && isCurrentSession(targetSession, targetSubChatId);
                });
              }
              return false;
            }
            if (v4RecallEnabled && v4RecallDepth > 0 && task.waitText && !cleanV4Recall(stripMemoryV4LeadingThinking(answer)).trim()) return false;
            task.waitText = '';
            // 关键：流式进行中就把最新内容与时间戳同步写入 localStorage
            // 勾选保留预输入时，气泡开头立刻显示预输入文本，后续内容在其后逐字追加
            var streamParsed = setAssistantResponse(responseMsg, cleanV4Recall(parseTransportTail(answer, true).text), reasoning);
            if (!streamParsed.inThink) responseMsg.content = withPrefill(responseMsg.content);
            session.updatedAt = Date.now();
            syncResponseView();
            scheduleSave();

            // 合并到下一帧渲染，避免长文本每个字都重新解析 Markdown
            task.latestRender = { content: responseMsg.content, reasoning: responseMsg.reasoning || '', nativeReasoning: responseMsg.nativeReasoning || '', tagReasoning: responseMsg.tagReasoning || '' };
            if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
              scheduleAssistantRender(bubble, task.latestRender, function () {
                // 中间楼层重答时不强行把滚动条拉到整个聊天室最底部。
                return !keepScroll && task.isViewingTarget() && isCurrentSession(targetSession, targetSubChatId);
              });
            }
          }
          return false;
        };

        try {
        while (!streamDone) {
          var chunk = await reader.read();
          if (task.controller.signal.aborted) throw new Error('请求已中止');
          if (chunk.done) break;

          var decoded = decoder.decode(chunk.value, { stream: true });
          debugRawText += decoded;
          buffer += decoded;
          var lines = buffer.split('\n');
          buffer = lines.pop(); // 最后一段可能是半行，留到下次拼接

          for (var i = 0; i < lines.length; i++) {
            if (consumeLine(lines[i])) {
              streamDone = true;
              break;
            }
          }
        }

        // 处理流结束后缓冲区里残留的最后一段
        if (!streamDone) {
          buffer += decoder.decode();
          if (buffer.trim()) consumeLine(buffer);
        }

        } catch (streamError) {
          roundError = streamError;
        } finally {
          try { await reader.cancel(); } catch (cancelErr) { /* 忽略取消异常 */ }
          try { reader.releaseLock(); } catch (lockErr) { /* 忽略释放失败 */ }
        }

        bubble.classList.remove('streaming');
      }
      if (task.controller.signal.aborted && roundToolFragments.size) {
        answer = accumulatedRawText = roundBase;
        reasoning = roundBaseReasoning;
        throw new Error('请求已中止');
      }
      var roundToolCalls = Array.from(roundToolFragments.keys()).sort(function (a, b) { return a - b; })
        .map(function (index) { return roundToolFragments.get(index); });
      if (roundToolCalls.length) {
        var callIds = new Set();
        var validCalls = roundToolCalls.every(function (tc) {
          if (!tc.id.trim() || tc.type !== 'function' || !tc.function.name.trim() || callIds.has(tc.id)) return false;
          callIds.add(tc.id);
          return true;
        });
        if (roundOffersTools || (agentContext && (!answer || !validCalls))) {
          answer = accumulatedRawText = roundBase;
          reasoning = roundBaseReasoning;
          if (roundError) throw roundError;
          if (!validCalls) throw new Error('工具调用格式无效');
          if (!roundOffersTools) throw new Error('当前请求不允许调用工具');
          if (debug && traceId) {
            debug.finish(traceId, {status:'success', response:{rawText:roundRawText, wireText:debugRawText,
              parsedData:{content:roundRawText, tool_calls:roundToolCalls}, httpStatus:res.status, validationResult:{valid:true}}});
            traceId = '';
          }
          debugRawText = '';
          debugParsed = usageInfo = null;
          task.waitText = '';
          task.latestRender = {content:'正在调用工具…'};
          bubble._latestRender = task.latestRender;
          if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
            renderAssistantBubble(bubble, task.latestRender, false);
          }
          var assistantToolMessage = { role: 'assistant', content: roundRawText || null, tool_calls: roundToolCalls };
          requestMessages = requestMessages.concat(assistantToolMessage);
          agentMessages.push(assistantToolMessage);
          for (var tc of roundToolCalls) {
            if (task.controller.signal.aborted) throw new Error('请求已中止');
            var fnName = tc.function.name;
            var workflowSkill = opts.workflowTurn?.tools.get(fnName);
            var mcpTool = agent.resolveMcpTool?.(fnName);
            var approvedMcp = null;
            var resultString = '已达步数上限，未执行';
            var approvalCard = null;
            var subtaskResult = null;
            if (agentStepCount < agentStepLimit) {
              if (!workflowSkill && !canUseAgent()) throw new Error('工具上下文已变更');
              agentStepCount++;
              try {
                if (!roundToolNames.has(fnName)) throw new Error('工具未在本轮开启');
                var parsedArgs;
                try { parsedArgs = JSON.parse(tc.function.arguments); }
                catch (_) { throw new Error('工具参数不是有效的 JSON'); }
                if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) throw new Error('工具参数必须是对象');
                var currentPerms = agentContext && typeof agent.getPermissions === 'function' ? agent.getPermissions(agentContext.owner) : null;
                var isDelegate = fnName === 'delegate_subtask';
                var subtaskArgs = null;
                if (isDelegate) {
                  if (!currentPerms || currentPerms.subtaskEnabled !== true) throw new Error('未启用后台子任务');
                  subtaskArgs = normalizeSubtaskArgs(parsedArgs, agentMode);
                  if (!subtaskArgs.ok) throw new Error(subtaskArgs.error);
                }
                var needConfirm = typeof agent.needsApproval === 'function' ? agent.needsApproval(fnName, currentPerms) : true;
                var userRejected = false;
                if (needConfirm) {
                  var actionMeta = workflowSkill ? { tool: 'workflow', label: '运行技能', summary: workflowSkill.title, detail: workflowSkill.description }
                    : typeof agent.getActionMeta === 'function'
                    ? agent.getActionMeta(fnName, parsedArgs)
                    : { tool: fnName, label: fnName, summary: '', detail: tc.function.arguments };
                  task.latestRender = { content: '等待确认操作…' };
                  bubble._latestRender = task.latestRender;
                  if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
                    renderAssistantBubble(bubble, task.latestRender, false);
                  }
                  var approval = await requestAgentApproval(task, actionMeta, function () { return bubble; }, task.controller.signal);
                  approvalCard = approval.card;
                  if (approval.decision === 'aborted' || task.controller.signal.aborted) {
                    if (approvalCard) updateAgentApprovalCard(approvalCard, 'aborted', '已取消');
                    task.approvalCard = null;
                    throw new Error('请求已中止');
                  }
                  if (approval.decision === 'rejected') {
                    userRejected = true;
                    task.approvalCard = null;
                    resultString = JSON.stringify({ ok: false, rejected: true, error: '用户拒绝了本次操作' });
                  } else {
                    approvedMcp = mcpTool || fnName;
                  }
                }
                if (!userRejected) {
                  task.latestRender = { content: isDelegate ? '正在派发子任务…' : '正在调用工具…' };
                  bubble._latestRender = task.latestRender;
                  if (isCurrentSession(targetSession, targetSubChatId) && task.isViewingTarget() && bubble.isConnected) {
                    renderAssistantBubble(bubble, task.latestRender, false);
                  }
                  if (isDelegate) {
                    subtaskResult = await runAgentSubtask({
                      task: task,
                      bubble: bubble,
                      agent: agent,
                      agentContext: agentContext,
                      agentMode: agentMode,
                      activeProvider: activeProvider,
                      activeModel: activeModel,
                      args: subtaskArgs,
                      approvalCard: approvalCard
                    });
                    task.approvalCard = null;
                    if (task.controller.signal.aborted) throw new Error('请求已中止');
                    resultString = JSON.stringify(subtaskResult);
                    if (subtaskResult && subtaskResult.ok) {
                      consecutiveToolErrors = 0;
                    } else {
                      consecutiveToolErrors++;
                    }
                  } else {
                    var workflowContext = workflowSkill ? { workflow: { turn: opts.workflowTurn, sub: targetSubChat,
                      ask: askWorkflowModel.bind(null, target), signal: task.controller.signal,
                      valid: function () { return getSession(session.id) === session && getSubChatMessages(session, targetSubChatId) === targetMessages &&
                        targetMessages.indexOf(assistantMsg) !== -1; } } } : agentContext;
                    var toolResult = await agent.execute(fnName, parsedArgs, workflowContext, approvedMcp);
                    if (!toolResult || !toolResult.ok) {
                      if (approvalCard) updateAgentApprovalCard(approvalCard, 'error', '失败');
                      task.approvalCard = null;
                      throw new Error(toolResult && toolResult.message || '工具执行失败');
                    }
                    if (workflowSkill && toolResult.data?.blocks?.length) {
                      var extraBlocks = toolResult.data.blocks;
                      assembled.todoIndex = assembled.appendSlots(requestMessages, extraBlocks);
                      workflowSlots.push(...extraBlocks);
                      toolResult.data = { output: toolResult.data.output, injected: extraBlocks.length };
                    }
                    if (fnName === 'update_todo_list' && agent.mountTodoCard) {
                      agent.mountTodoCard(task.isViewingTarget() ? bubble : null, targetSubChat, assistantMsg, responseMsg, true);
                    }
                    if (approvalCard) updateAgentApprovalCard(approvalCard, 'approved', '已完成');
                    task.approvalCard = null;
                    resultString = typeof toolResult.data === 'string' ? toolResult.data : JSON.stringify(toolResult.data) || '';
                    consecutiveToolErrors = 0;
                  }
                }
              } catch (toolError) {
                if (task.controller.signal.aborted) throw toolError;
                if (approvalCard && approvalCard.dataset.state === 'running') {
                  updateAgentApprovalCard(approvalCard, 'error', '失败');
                }
                task.approvalCard = null;
                consecutiveToolErrors++;
                var errorText = toolError && toolError.message || '工具执行失败';
                resultString = mcpTool ? JSON.stringify({ ok: false, error: errorText }) : '工具错误：' + errorText;
              }
              if (task.controller.signal.aborted) throw new Error('请求已中止');
              if (!workflowSkill && !canUseAgent()) throw new Error('工具上下文已变更');
              var preview = function (text, limit) { return text.length > limit ? text.slice(0, limit) + '…' : text; };
              toolTraceRecords.push({name:preview(fnName, 64), args:preview(tc.function.arguments, 640), result:preview(resultString, 1600)});
              var toolTrace = summarizeToolCall(tc, mcpTool);
              if (subtaskResult?.subChatId) {
                toolTrace.subChatId = subtaskResult.subChatId;
                toolTrace.target = subtaskResult.mode === 'code' ? 'Code' : 'Ask';
              }
              compactToolCalls.push(toolTrace);
              responseMsg.toolCalls = compactToolCalls;
              if (task.isViewingTarget()) {
                assistantMsg.toolCalls = compactToolCalls;
                mountToolTraceBubble(bubble, compactToolCalls, toolTraceRecords);
              }
              agentToolTraces.set(responseMsg, toolTraceRecords);
              if (subtaskResult?.subChatId && !flushSave()) showToast('子任务链接保存失败');
            }
            var toolMessage = { role: 'tool', tool_call_id: tc.id, name: fnName, content: resultString };
            requestMessages.push(toolMessage);
            agentMessages.push(toolMessage);
            if (consecutiveToolErrors >= agentErrorLimit) {
              task.agentPaused = true;
              throw new Error('工具连续报错，已暂停');
            }
          }
          if (agentStepCount >= agentStepLimit) {
            agentForceSummary = true;
            var summaryInstruction = { role: 'system', content: '已达到最大工具调用步数，请立即基于已获取的信息直接总结回答，禁止再调用工具' };
            requestMessages.push(summaryInstruction);
            agentMessages.push(summaryInstruction);
          }
          originalRequestMessages = requestMessages.slice();
          if (isStreamMode && task.isViewingTarget()) bubble.classList.add('streaming');
          continue;
        }
      }
      if (!answer && !reasoning) {
        if (roundError && roundOffersTools) throw roundError;
        throw new Error('接口未返回任何文本内容，请检查【设置】中的模型名称是否正确。');
      }
      // 通道 2 优先于续写与起名：丢弃中间回复，在同一锁、气泡和 signal 上只钻取一次。
      var v4RequestedIds = v4RecallEnabled && v4RecallDepth === 0 ? extractMemoryV4RecallIds(answer) : [];
      if (v4RequestedIds.length && !roundError && !task.controller.signal.aborted) {
        showV4RecallWait(v4RequestedIds);
        v4RecallDepth = 1;
        v4ExtraRecallIds = v4RequestedIds;
        // 通道 2 补全始终流式输出；只改变本次 V4 任务，不回写用户参数。
        isStreamMode = task.isStreamMode = true;
        if (debug && traceId) {
          debug.finish(traceId, {status:'success', inspectorMeta:{memoryV4:Object.assign({}, assembled.memoryV4, {channel2RecallIds:v4ExtraRecallIds.slice(), recallDepth:0})},
            response:{rawText:answer, wireText:debugRawText, parsedData:debugParsed || {content:answer,reasoning:reasoning}, httpStatus:res.status, validationResult:{valid:true}}});
          traceId = '';
        }
        answer = accumulatedRawText = reasoning = tagReasoning = debugRawText = '';
        debugParsed = usageInfo = null;
        responseMsg.content = '';
        ['reasoning', 'nativeReasoning', 'tagReasoning'].forEach(function (key) { delete responseMsg[key]; });
        syncResponseView();
        // 排除本轮占位消息及后续楼层，绝不把哨兵回灌给主 AI。
        var v4History = targetMessages.slice(0, targetMessages.indexOf(assistantMsg));
        assembled = assembleRequestContext(session, v4History, params, cutoffUserIndex, summarizedFloorCursor, preparedPreset, retrievalTriggers, retrievalBookId, targetSubChatId, autoTitleTarget,
          {workflowSlots:workflowSlots, extraRecallIds:v4ExtraRecallIds, forbidFurtherRecall:v4RecallDepth > 0, modeSystemText:modeSystemText, inlineTodo:inlineTodo, manualPromptIter:manualPromptIter, suppressAutoPromptIter:suppressAutoPromptIter}, sentSources);
        requestMessages = assembled.apiMessages.concat(agentMessages);
        originalRequestMessages = requestMessages.slice();
        prefillPrefix = assembled.prefillPrefix;
        triggeredEntryNames = assembled.triggeredEntryNames;
        triggeredEntryDetails = assembled.triggeredEntries;
        retryCount = 0;
        if (isStreamMode && task.isViewingTarget()) bubble.classList.add('streaming');
        continue;
      }
      if (v4RecallEnabled) {
        if (v4RecallDepth === 0 && shouldHoldV4Recall(answer) && stripMemoryV4LeadingThinking(answer).trim()) {
          answer = accumulatedRawText = reasoning = '';
        } else {
          answer = accumulatedRawText = cleanV4Recall(answer);
          roundText = cleanV4Recall(roundText);
        }
      }
      // 暗号优先于 finish_reason；stop 不能代替完整性验收。
      var roundTransport = parseTransportTail(accumulatedRawText, true);
      var visibleRoundText = parseTransportTail(roundText, true).text.trim();
      var visibleBody = splitLeadingThink(roundTransport.text).answer.trim();
      if (params.antiTruncateEnabled && !task.controller.signal.aborted && roundTransport.hasEndTag) break;
      if (retryCount > 0 && !visibleRoundText && !task.controller.signal.aborted) break;
      var mayContinue = params.antiTruncateEnabled && !task.controller.signal.aborted &&
        retryCount < maxRetries && !!visibleBody && !isLikelyModelRefusal(visibleBody);
      if (!mayContinue) {
        if (roundError) throw roundError;
        break;
      }
      continuedTitle = continuedTitle || roundTransport.title;
      // 续写请求只回传干净正文；最终仍按整条原始回复判定待办是否位于尾部。
      retryCount++;
      var continuationText = '正在自动续写 (第 ' + retryCount + '/' + maxRetries + ' 次)...';
      if (memModule && memModule.createHudTask && memModule.updateHudTask) {
        if (!task.continuationHud) task.continuationHud = memModule.createHudTask(continuationText);
        else memModule.updateHudTask(task.continuationHud, 'running', continuationText);
      }
      requestMessages = originalRequestMessages.concat([
        { role: 'assistant', content: roundTransport.text },
        { role: 'user', content: '[系统续写指令] 你刚才的回复在传输中途意外中断，未能完整输出结束标记。注意：当前属于同一条回复的断流续传，绝非新一轮对话！请无视预设中针对“新回复开头”的格式要求，严禁重新输出任何开头思维链（如 <thinking> 等）、状态栏或前置标签，直接紧接你上一条回复的最后一个字无缝继续往下写（严禁重复前文，严禁道歉或解释）。' }
      ]);
      if (isStreamMode && task.isViewingTarget()) bubble.classList.add('streaming');
      }
    } catch (err) {
      if (v4RecallEnabled) {
        if (v4RecallDepth === 0 && shouldHoldV4Recall(answer) && stripMemoryV4LeadingThinking(answer).trim()) answer = reasoning = tagReasoning = '';
        else answer = cleanV4Recall(answer);
      }
      task.error = err && err.message ? err.message : String(err);
      var errorText = task.error;
      bubble.classList.remove('streaming');

      // 报错时同样停掉读秒计时器，避免继续覆盖错误提示
      if (nonStreamTimer) {
        clearInterval(nonStreamTimer);
        nonStreamTimer = null;
      }

      if (!answer && !reasoning && !tagReasoning) {
        if (reusedBackup) {
          // 多分支模式下失败：丢弃本次追加的空分支槽位，回退到原分支
          if (swipeBranchMode && Array.isArray(assistantMsg.swipes) && assistantMsg.swipes.length > 1) {
            assistantMsg.swipes.splice(targetSwipeIndex, 1);
            assistantMsg.swipeIndex = Math.min(assistantMsg.swipeIndex, assistantMsg.swipes.length - 1);
            task.discardedSwipe = true;
          }
          // 原位覆盖失败：恢复被覆盖的原始 AI 楼层，绝不删除任何楼层
          responseMsg.content = reusedBackup.content || '';
          ['reasoning', 'nativeReasoning', 'tagReasoning'].forEach(function (key) {
            if (typeof reusedBackup[key] === 'string') responseMsg[key] = reusedBackup[key];
            else delete responseMsg[key];
          });
          if (reusedBackup.toolCalls) responseMsg.toolCalls = reusedBackup.toolCalls;
          else delete responseMsg.toolCalls;
          if (reusedBackup.generationError) responseMsg.generationError = reusedBackup.generationError;
          else delete responseMsg.generationError;
          if (reusedBackup.meta) {
            assistantMsg.meta = reusedBackup.meta;
          } else {
            delete assistantMsg.meta;
          }
          // 单分支时退回普通消息结构，避免留下只有 1 个分支的冗余 swipes
          if (Array.isArray(assistantMsg.swipes) && assistantMsg.swipes.length <= 1) {
            applySwipeToMessage(assistantMsg);
            delete assistantMsg.swipes;
            delete assistantMsg.swipeIndex;
          }
        } else {
          // 没有任何内容：移除本轮临时插入的空占位，避免留下空消息记录
          var placeholderIndex = targetMessages.indexOf(assistantMsg);
          if (placeholderIndex !== -1) targetMessages.splice(placeholderIndex, 1);
        }

        // 无输出仅显示可删除的临时错误，收尾重绘后再挂载。
        task.showStandaloneError = !task.controller.signal.aborted;
      } else if (!task.controller.signal.aborted) {
        // 正文、原生思考、标签思考任一非空，均作为正式助手楼层保存。
        responseMsg.generationError = errorText;
      }
    } finally {
      if (debug && traceId) debug.finish(traceId, {status:task.error ? 'error' : 'success', response:{
        rawText:answer || debugRawText, parsedData:debugParsed || {content:answer,reasoning:reasoning},
        wireText:debugRawText, httpStatus:res ? res.status : null, errorMsg:task.error || '', validationResult:{valid:!task.error}}});
      // 请求已结束：重绘不得再绑定已结束的流式任务。
      task.finished = true;
      // 请求已结束：移除等待标记，读秒计时器一并清理
      delete assistantMsg._pending;
      if (nonStreamTimer) {
        clearInterval(nonStreamTimer);
        nonStreamTimer = null;
      }

      // 失败或中止只清理正文，不提交起名、待办或提示词迭代。
      var finalTransport = parseTransportTail(answer);
      var generatedTitle = (continuedTitle || finalTransport.title).trim().replace(/[\r\n]+/g, '');
      var inlineTodoUpdate = finalTransport.todoUpdate;
      answer = cleanV4Recall(finalTransport.text);
      if (autoTitleTarget && !task.error && !task.controller.signal.aborted &&
          getSession(session.id) === targetSession &&
          session.subChats.indexOf(opts.targetSubChat) !== -1 &&
          opts.targetSubChat.id === targetSubChatId &&
          getSubChatMessages(session, targetSubChatId) === targetMessages) {
        var nextTitle = generatedTitle || makeTitle(opts.firstUserText);
        if (autoTitleTarget === 'main' && (!session.title || session.title === '新对话')) {
          session.title = nextTitle;
          renderSessionList();
        } else if (autoTitleTarget === 'sub' && isDefaultSubChatTitle(opts.targetSubChat.title)) {
          opts.targetSubChat.title = nextTitle;
          renderSubChatList();
        }
      }

      // 先保留标签思考，再让 onReceive 仅清洗正文，避免钩子吞掉思考内容。
      if (answer || reasoning || tagReasoning) {
        var finalParsed = splitLeadingThink(answer);
        tagReasoning = [tagReasoning, finalParsed.reasoning].filter(Boolean).join('\n\n');
        answer = finalParsed.answer;
        responseMsg.content = answer;
      }
      // 收尾：让 onReceive 阀门做入库前清洗，再确保最终内容立即落盘
      if (answer) {
        var receivedText = runPipeline('onReceive', answer, {
          session: session,
          msg: targetSwipeIndex === null ? assistantMsg : Object.assign({}, assistantMsg, responseMsg)
        });
        if (typeof receivedText === 'string') answer = cleanV4Recall(receivedText);
        responseMsg.content = answer;
      }

      // 预输入回显与去重：
      // - 勾选「保留显示」时，若 AI 正文未以预输入开头则补到气泡开头
      // - 若接口已把预输入原样复述（正文以它开头）则只保留一份，避免重复
      if (answer || reasoning || tagReasoning) {
        setAssistantResponse(responseMsg, answer, reasoning, tagReasoning);
      }
      if (prefillPrefix && !(finalParsed && finalParsed.inThink)) {
        var currentAnswer = typeof responseMsg.content === 'string' ? responseMsg.content : '';
        var mappedPrefix = window.MyChatVocab ? window.MyChatVocab.applyVocabMapping(prefillPrefix) : prefillPrefix;
        if (currentAnswer.indexOf(mappedPrefix) !== 0) responseMsg.content = mappedPrefix + currentAnswer;
        answer = responseMsg.content;
      }

      // 正文已按原始回复解析过；不能因剥去真实尾注而把正文示例再当成尾注。
      responseMsg.content = cleanV4Recall(parseTransportTail(responseMsg.content, false, true).text);

      // 仅提交冻结目标；结束或失败都保留用户选择。
      if (targetSwipeIndex !== null && Array.isArray(assistantMsg.swipes)) {
        if (!task.discardedSwipe && !responseMsg.content && !responseMsg.reasoning && assistantMsg.swipes.length > 1) {
          assistantMsg.swipes.splice(targetSwipeIndex, 1);
          if (assistantMsg.swipeIndex >= targetSwipeIndex) assistantMsg.swipeIndex = Math.max(0, assistantMsg.swipeIndex - 1);
        } else if (!task.discardedSwipe) responseMsg.timestamp = Date.now();
        applySwipeToMessage(assistantMsg);
        if (assistantMsg.swipes.length <= 1) {
          delete assistantMsg.swipes;
          delete assistantMsg.swipeIndex;
        }
      }

      // 写入本轮的统计信息（模型 / Token / 缓存 / 耗时 / 时间）
      var endTime = (window.performance && performance.now) ? performance.now() : Date.now();
      var durationSec = Math.max(0, (endTime - startTime) / 1000).toFixed(1);

      var totalTokens = 0;
      var cachedTokens = 0;
      var outputTokens = 0;

      if (usageInfo) {
        calibratePromptTokens(activeModel.id, usageInfo.actualPromptTokens, rawEstimatedPromptTokens);
        totalTokens = usageInfo.totalTokens;
        cachedTokens = usageInfo.cachedTokens;
        outputTokens = usageInfo.outputTokens;
      } else if (answer || reasoning || tagReasoning) {
        // 接口未返回 usage 时按字符数粗略估算，保证统计栏不出现 undefined
        outputTokens = estimateTokens(answer, activeModel.id);
        totalTokens = Math.round(rawEstimatedPromptTokens * getTokenCalibrationRatio(activeModel.id)) + outputTokens;
        cachedTokens = 0;
      }

      if (answer || reasoning || tagReasoning) {
        // 按当前模型单价计算本轮人民币花费（未填写单价时不展示）
        var roundCostText = computeCostText(
          activeModel,
          totalTokens,
          cachedTokens,
          outputTokens
        );

        assistantMsg.meta = {
          modelId: activeModel.id,
          modelAlias: activeModel.alias || '',
          totalTokens: totalTokens,
          inputTokens: usageInfo ? usageInfo.inputTokens : Math.max(0, totalTokens - outputTokens),
          cachedTokens: cachedTokens,
          outputTokens: outputTokens,
          durationSec: durationSec,
          timeStr: formatClockTime()
        };
        if (roundCostText) assistantMsg.meta.costText = roundCostText;
        if (injectedMemoryDocs.length > 0) {
          assistantMsg.meta.injectedMemoryDocs = normalizeInjectedMemoryDocs(injectedMemoryDocs);
        }
        // 本轮命中的世界书词条：优先写入明细（书名/条目/命中词/位置/内容），
        // 旧版世界书模块只回传名称数组时退化为名称列表，保证弹窗仍可展示
        if (triggeredEntryDetails.length > 0) {
          assistantMsg.meta.triggeredWorldbooks = triggeredEntryDetails.map(function (item) {
            return {
              bookName: typeof item.bookName === 'string' ? item.bookName : '',
              entryName: typeof item.entryName === 'string' ? item.entryName : '',
              matchedKey: typeof item.matchedKey === 'string' ? item.matchedKey : '',
              position: typeof item.position === 'string' ? item.position : '',
              depth: Number(item.depth) >= 0 ? Math.round(Number(item.depth)) : 0,
              content: typeof item.content === 'string' ? item.content : ''
            };
          });
        } else if (triggeredEntryNames.length > 0) {
          assistantMsg.meta.triggeredWorldbooks = triggeredEntryNames.slice();
        }

      }
      session.updatedAt = Date.now();
      var targetSub = session.subChats.find(function (sub) { return sub.id === targetSubChatId; });
      if (targetSub) targetSub.updatedAt = session.updatedAt;
      if (inlineTodo && inlineTodoUpdate && !task.error && !task.controller.signal.aborted &&
          agent.applyInlineTodoUpdate && getSession(session.id) === targetSession && targetSub === targetSubChat &&
          getSubChatMessages(session, targetSubChatId) === targetMessages) {
        if (agent.applyInlineTodoUpdate(inlineTodoUpdate, {owner:targetSubChat, mode:agentMode, signal:task.controller.signal}).ok && agent.mountTodoCard) {
          agent.mountTodoCard(task.isViewingTarget() ? bubble : null, targetSubChat, assistantMsg, responseMsg, true);
        }
      }
      flushSave();
      touchLastModified(); // AI 回复完成属于全局修改，刷新同步时间戳
      var iterPresetId = manualPromptIter ? iterTurn.presetId : assembled.promptIterPresetId;
      var iterSource = targetMessages[cutoffUserIndex];
      if ((manualPromptIter || (!iterTurn?.manual && finalTransport.promptIter && iterPresetId)) && !task.error && !task.controller.signal.aborted &&
          getSession(session.id) === targetSession && targetSub === targetSubChat && String(responseMsg.content || '').trim() &&
          getSubChatMessages(session, targetSubChatId) === targetMessages && (getSubChatPreset(session, targetSub)?.id || '') === iterPresetId &&
          iterSource?.role === 'user' && iterTurn && iterSource === iterTurn.source &&
          iterSource.content === iterTurn.sourceText && !iterTurn.dispatched) {
        iterTurn.dispatched = true;
        var iterFeature = window.MyChatPromptSelfIter;
        Promise.resolve().then(function () {
          return iterFeature?.enqueue({ presetId: iterPresetId, sessionId: session.id, manual: manualPromptIter,
            organize: manualPromptIter && iterTurn.organize, instruction: finalTransport.promptIter, evidence: iterTurn.evidence,
            valid: function () { return getSession(session.id) === targetSession && session.subChats.includes(targetSubChat) &&
              getSubChatMessages(session, targetSubChatId) === targetMessages && targetMessages[cutoffUserIndex] === iterSource &&
              iterSource.content === iterTurn.sourceText &&
              (getSubChatPreset(session, targetSubChat)?.id || '') === iterPresetId; } });
        }).catch(function () { console.warn('提示词迭代未能执行'); });
      }

      // 最外层 finally 统一释放本通道。

      // 通知记忆总结模块：新楼层已落库，刷新 Token 计数并按需触发自动增量总结
      try {
        if (window.MemorySummaryModule && typeof window.MemorySummaryModule.onMessageCommitted === 'function') {
          window.MemorySummaryModule.onMessageCommitted(session);
        }
      } catch (memErr) {
        console.warn('[记忆总结] 提交后回调执行失败：', memErr);
      }

      // AI 回复结束后延迟 1 秒静默上传云端（未配置同步时内部自动跳过）
      scheduleCloudUpload();

      if (!isCurrentSession(targetSession, targetSubChatId)) {
        // 后台完成只保存原通道，不操作当前视图。
      } else if (!task.isViewingTarget()) {
        // 历史分支保持静态阅读，不用最终生成内容重绘。
      } else if (!bubble.isConnected) {
        // 流式期间用户切换过会话：若已切回本会话，按最终数据重绘一次
        if (isCurrentSession(targetSession, targetSubChatId)) renderMessages();
      } else if (bubble.classList.contains('bubble-error')) {
        // 错误气泡保持原样
      } else if (!answer && !reasoning && !tagReasoning) {
        // 极端情况下（例如直接抛错且气泡被清空）移除整条空气泡行，避免留下空壳占位
        var emptyRow = bubble.closest ? bubble.closest('.msg') : bubble.parentNode;
        if (emptyRow && emptyRow.parentNode) emptyRow.parentNode.removeChild(emptyRow);
      } else {
        // 最终态重绘：思维链自动收起，代码块补齐高亮与复制条
        bubble._finalized = true;
        renderAssistantBubble(
          bubble,
          { content: withPrefill(answer), reasoning: responseMsg.reasoning || '', nativeReasoning: responseMsg.nativeReasoning || '', tagReasoning: responseMsg.tagReasoning || '' },
          false
        );
        // 用带操作栏的标准行替换临时流式气泡行，保证索引与数组严格对应
        replaceBubbleRowWithActions(bubble, session, assistantMsg);
        if (!keepScroll) scrollToBottom();
      }
      if (isCurrentSession(targetSession, targetSubChatId) &&
          getSession(session.id) === targetSession && getSubChatMessages(session, targetSubChatId) === targetMessages) {
        task.latestRender = assistantMsg;
        task.waitText = '';
        renderMessages({keepScroll:keepScroll});
        if (task.showStandaloneError) {
          var errorBubble = appendError(task.error, keepScroll, targetSession, targetSubChatId, targetMessages, cutoffUserIndex);
          if (errorBubble) mountToolTraceBubble(errorBubble, compactToolCalls, toolTraceRecords);
        }
      }
    }
    } finally {
      if (task.approvalCard) {
        if (task.approvalCard.dataset.state === 'pending' || task.approvalCard.dataset.state === 'running') {
          updateAgentApprovalCard(task.approvalCard, 'aborted', '已取消');
        }
        task.approvalCard = null;
      }
      if (task.continuationHud && memModule && memModule.updateHudTask) {
        memModule.updateHudTask(task.continuationHud,
          task.controller.signal.aborted || task.error ? 'stopped' : 'success',
          task.controller.signal.aborted ? '续写已中止' : task.error ? '续写已结束' : '自动续写完成');
      }
      if (task.bubbleRefs) task.bubbleRefs._finalized = true;
      if (activeGenerationMap.get(taskKey) === task) activeGenerationMap.delete(taskKey);
      syncStreamingUiState();
    }
    if (!task.error && !task.controller.signal.aborted && window.MyChatImageGenerator) {
      void window.MyChatImageGenerator.onAiMessageCompleted(session, assistantMsg, targetMessages.indexOf(assistantMsg));
    }
    return { error: task.error || '', content: answer, msg: assistantMsg, aborted: task.controller.signal.aborted, agentPaused: task.agentPaused === true };
  }

  /* ===================================================================
     单条消息操作：复制 / 修改 / 重新回复 / 删除
     -------------------------------------------------------------------
     索引规范：data-index 与 session.messages 的下标严格一一对应，
     所有操作都按真实索引处理，过滤空占位不会打乱对应关系。
     =================================================================== */

  /**
   * 消息的可编辑完整文本（AI 消息包含思维链）
   */
  function getEditableText(msg) {
    if (!msg) return '';
    if (msg.role === 'user') return msg.content || '';

    var content = msg.content || '';
    var reasoning = (typeof msg.reasoning === 'string' && msg.reasoning) ||
      (typeof msg.nativeReasoning === 'string' ? msg.nativeReasoning : '');
    if (!reasoning) return content;
    // 正文里已经内嵌思维链标签：原样返回，避免重复包裹
    if (splitLeadingThink(content).hasThink) return content;
    return '<think>' + reasoning + '</think>\n' + content;
  }

  /**
   * 消息用于复制的纯文本：AI 消息只复制剥离思维链后的正式正文
   */
  function getCopyableText(msg) {
    if (!msg) return '';
    var content = msg.content || '';
    if (msg.role === 'user') return content;
    var answer = stripLeadingThink(content);
    // 极端情况：正文为空但存在独立思维链字段时，退化为思维链内容
    return answer || (typeof msg.reasoning === 'string' ? msg.reasoning : '');
  }

  /**
   * 一次数据变更后的统一收尾：落盘 + 刷新时间戳 + 重绘 + 云端同步
   * @param {boolean} rerender 是否整体重绘消息区
   */
  function commitMessagesChange(rerender) {
    var session = getCurrentSession();
    if (session) {
      session.updatedAt = Date.now();
      // 消息增删改后，把最新 messages 同步回当前激活的内部对话（并刷新其时间）
      syncActiveSubMessages(session, true);
    }
    flushSave();
    touchLastModified();
    renderSessionList();
    if (rerender !== false) renderMessages({ keepScroll: true });
    scheduleCloudUpload();
  }

  /**
   * 会话标题兜底：标题仍是自动生成结果时，跟随最新内容更新
   */
  function refreshSessionTitle() {
    var session = getCurrentSession();
    if (!session || (session.title && session.title !== DEFAULT_TITLE) ||
        !session.subChats[0] || session.subChats[0].id !== getActiveSubChatId(session)) return;
    var firstUser = null;
    for (var i = 0; i < session.messages.length; i++) {
      if (session.messages[i] && session.messages[i].role === 'user') {
        firstUser = session.messages[i];
        break;
      }
    }
    session.title = firstUser ? makeTitle(firstUser.content) : DEFAULT_TITLE;
  }

  /**
   * 复制：复制正文纯文本，按钮文字短暂变为「✓ 已复制」
   */
  function copyMessageAt(index, btn) {
    var session = getCurrentSession();
    var msg = session && session.messages[index];
    if (!msg) return;

    copyText(getCopyableText(msg), function (ok) {
      if (!btn) return;
      // 按钮内是纯 SVG 图标：复制成功时短暂替换为对勾 SVG，1200ms 后恢复，绝不写回文字
      var original = btn.getAttribute('data-icon-html');
      if (original === null) {
        original = btn.innerHTML;
        btn.setAttribute('data-icon-html', original);
      }
      if (ok) {
        btn.innerHTML = ACTION_ICONS.copied;
        btn.classList.add('is-copied');
      } else {
        btn.classList.add('is-copy-failed');
      }
      if (btn._copyTimer) clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(function () {
        btn.innerHTML = original;
        btn.classList.remove('is-copied', 'is-copy-failed');
      }, 1200);
    });
  }

  /**
   * 修改：把气泡正文替换为可编辑的多行文本框（原位编辑模式）
   */
  function startEditMessage(index) {
    var session = getCurrentSession();
    if (!session || isCurrentActiveChannelGenerating()) return;

    var msg = session.messages[index];
    var row = findMessageRow(index);
    if (!msg || !row) return;

    var bubble = row.querySelector('.bubble');
    if (!bubble || bubble.querySelector('.msg-edit')) return;

    bubble.classList.add('editing');

    var editor = document.createElement('div');
    editor.className = 'msg-edit';

    var textarea = document.createElement('textarea');
    textarea.className = 'msg-edit-textarea';
    textarea.rows = 4;
    textarea.value = getEditableText(msg);

    var actions = document.createElement('div');
    actions.className = 'msg-edit-actions';

    var saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'msg-edit-btn btn-save';
    saveBtn.setAttribute('data-act', 'save');
    saveBtn.textContent = '保存修改';

    actions.appendChild(saveBtn);

    // 「保存并重答」仅对用户消息提供
    if (msg.role === 'user') {
      var regenBtn = document.createElement('button');
      regenBtn.type = 'button';
      regenBtn.className = 'msg-edit-btn btn-save-regen';
      regenBtn.setAttribute('data-act', 'save-regen');
      regenBtn.textContent = '保存并重答';
      actions.appendChild(regenBtn);
    }

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'msg-edit-btn btn-cancel';
    cancelBtn.setAttribute('data-act', 'cancel');
    cancelBtn.textContent = '取消';
    actions.appendChild(cancelBtn);

    editor.appendChild(textarea);
    editor.appendChild(actions);
    bubble.appendChild(editor);

    // 按钮事件：保存 / 保存并重答 / 取消
    actions.addEventListener('click', function (e) {
      var target = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!target) return;
      var act = target.getAttribute('data-act');

      if (act === 'cancel') {
        exitEditMessage(index);
        return;
      }
      if (act === 'save') {
        applyMessageEdit(index, textarea.value, false);
        return;
      }
      if (act === 'save-regen') {
        applyMessageEdit(index, textarea.value, true);
      }
    });

    textarea.focus();
    // 光标定位到末尾，便于继续补充内容
    try {
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    } catch (err) {
      /* 忽略浏览器差异 */
    }
  }

  /**
   * 退出编辑模式并恢复原渲染
   */
  function exitEditMessage(index) {
    var row = findMessageRow(index);
    if (!row) return;
    var bubble = row.querySelector('.bubble');
    if (bubble) bubble.classList.remove('editing');
    var editor = bubble ? bubble.querySelector('.msg-edit') : null;
    if (editor && editor.parentNode) editor.parentNode.removeChild(editor);
    refreshMessageRow(index);
  }

  /**
   * 保存编辑结果
   * @param {number} index 消息索引
   * @param {string} text 编辑后的文本
   * @param {boolean} alsoRegen 是否保存后立即重新请求 AI 回复（仅用户消息）
   */
  function applyMessageEdit(index, text, alsoRegen) {
    var session = getCurrentSession();
    if (!session || isCurrentActiveChannelGenerating()) return;

    var msg = session.messages[index];
    if (!msg) return;

    var value = String(text == null ? '' : text);
    if (!value.trim()) {
      void window.showAppAlert('消息内容不能为空');
      return;
    }

    // 「保存并重答」需要请求接口：先校验渠道配置，通过后再改动消息内容
    if (alsoRegen && msg.role === 'user') {
      var target = resolveActiveTarget();
      if (!target || (!target.provider.apiKey && providerNeedsKey(target.provider))) {
        void window.showAppAlert('请先配置渠道与模型');
        return;
      }
    }

    // 仅更新当前消息的 content；AI 消息的独立思维链字段由新文本取代
    msg.content = value;
    if (msg.role === 'assistant') {
      delete msg.reasoning;
      delete msg.nativeReasoning;
      delete msg.tagReasoning;
    }

    if (alsoRegen && msg.role === 'user') {
      // 【楼层保护】严禁删除该条用户消息之后的后续楼层，
      // 只把「该用户楼层的下一条 assistant」原位覆盖重写；
      // 若下一条不是 assistant，则在该用户楼层之后插入新的 assistant 楼层。
      var nextMsg = session.messages[index + 1];
      var reuseIndex = nextMsg && nextMsg.role === 'assistant' ? index + 1 : -1;
      // 目标回复楼层之后还有消息 => 属于中间楼层重答，不要强行滚到底部
      var keepScroll = reuseIndex >= 0
        ? reuseIndex < session.messages.length - 1
        : index + 1 < session.messages.length;

      refreshSessionTitle();
      session.updatedAt = Date.now();
      persistSessions();
      touchLastModified();
      renderSessionList();
      // 中间楼层重答时保持当前滚动位置，不强行拉到底部
      renderMessages({ keepScroll: keepScroll, focusIndex: index });
      if (!keepScroll) forceScrollToBottom(); // 仅在重答最后一层时回到底部
      scheduleCloudUpload();
      requestAssistantReply(session, {
        cutoffUserIndex: index,
        reuseIndex: reuseIndex,
        keepScroll: keepScroll
      });
      return;
    }

    // 普通保存：不触发 AI 重新回答，只刷新该气泡
    refreshSessionTitle();
    refreshMessageRow(index);
    commitMessagesChange(false);
    refreshMemoryContext();
  }

  /**
   * 重新回复（楼层保护版：绝不删除后续楼层）
   * - AI 消息：定位其对应的用户楼层 uIndex = 上一条 user 消息，
   *   原位覆盖重写该条 AI 消息（后续楼层全部保留）
   * - 用户消息：以该条为 cutoffUserIndex，若下一条是 assistant 则原位覆盖，
   *   否则插入一条新的 assistant 楼层（后续楼层全部保留）
   */
  function regenerateMessageAt(index) {
    var session = getCurrentSession();
    if (!session || isCurrentActiveChannelGenerating()) return;
    var target = resolveActiveTarget();
    if (!target || (!target.provider.apiKey && providerNeedsKey(target.provider))) {
      void window.showAppAlert('请先配置渠道与模型');
      return;
    }

    var msg = session.messages[index];
    if (!msg) return;

    var cutoffUserIndex = -1;
    var reuseIndex = -1;

    // 是否走「多分支（swipe）保留」路径：原 AI 回复绝不丢失，而是作为历史分支保留
    var pushSwipeBranch = false;

    if (msg.role === 'assistant') {
      // 规则 B：向上寻找最近的一条用户消息作为请求上下文末尾
      for (var i = index - 1; i >= 0; i--) {
        if (session.messages[i] && session.messages[i].role === 'user') {
          cutoffUserIndex = i;
          break;
        }
      }
      reuseIndex = index; // 复用当前 AI 楼层（内容改走 swipes 分支槽位）
      pushSwipeBranch = true;
    } else if (msg.role === 'user') {
      // 规则 A：用户楼层之后的 assistant 复用为新分支，否则插入
      cutoffUserIndex = index;
      var nextMsg = session.messages[index + 1];
      if (nextMsg && nextMsg.role === 'assistant') {
        reuseIndex = index + 1;
        pushSwipeBranch = true;
      } else {
        reuseIndex = -1;
      }
    }

    if (cutoffUserIndex < 0) {
      void window.showAppAlert('此前没有用户提问');
      return;
    }

    // 目标回复楼层之后还有后续楼层 => 属于中间楼层重答，不要强行滚到底部
    var keepScroll = reuseIndex >= 0
      ? reuseIndex < session.messages.length - 1
      : cutoffUserIndex + 1 < session.messages.length;

    refreshSessionTitle();
    session.updatedAt = Date.now();
    persistSessions();
    touchLastModified();
    renderSessionList();
    // 中间楼层重答时保持当前滚动位置，不强行拉到底部
    renderMessages({ keepScroll: keepScroll, focusIndex: reuseIndex >= 0 ? reuseIndex : cutoffUserIndex });
    if (!keepScroll) forceScrollToBottom(); // 仅在重答最后一层时回到底部
    scheduleCloudUpload();

    var targetSubChat = getActiveSubChat(session);
    var targetMessages = session.messages;
    // 分支继承的历史不计入首组问答；失败后重答仍可补起名。
    var firstFloor = targetSubChat && /^分支\s*·/.test(targetSubChat.title)
      ? Number(targetSubChat.branchFloor) || 0 : 0;
    var firstUserIndex = targetMessages.findIndex(function (m, i) { return i >= firstFloor && m.role === 'user'; });
    var isFirstPair = cutoffUserIndex === firstUserIndex && !targetMessages.slice(firstFloor, cutoffUserIndex)
      .some(function (m) { return m.role === 'assistant' && !m.isError; });
    var autoTitleTarget = targetSubChat && isDefaultSubChatTitle(targetSubChat.title) && isFirstPair &&
      (targetSubChat !== session.subChats[0] || (session.title && session.title !== '新对话')) ? 'sub' : null;
    var firstUser = targetMessages[cutoffUserIndex];
    requestAssistantReply(session, {
      subChatId: targetSubChat && targetSubChat.id,
      targetMessages: targetMessages,
      targetSubChat: targetSubChat,
      autoTitleTarget: autoTitleTarget,
      firstUserText: firstUser.content || (firstUser.attachments && firstUser.attachments[0] && firstUser.attachments[0].name) || '附件',
      cutoffUserIndex: cutoffUserIndex,
      regenerate: true,
      reuseIndex: reuseIndex,
      keepScroll: keepScroll,
      // 重新回复：旧回复移入 swipes 历史分支，新回复写入新分支槽位
      swipeBranch: pushSwipeBranch
    });
  }

  /**
   * 删除：从会话中彻底移除该条消息
   */
  async function deleteMessageAt(index) {
    var session = getCurrentSession();
    if (!session) return;

    var msg = session.messages[index];
    if (!msg) return;

    // 删除属于不可撤销操作：必须先二次确认
    if (!await window.showAppConfirm('删除这条消息？')) return;
    if (isCurrentActiveChannelGenerating() || getCurrentSession() !== session || session.messages[index] !== msg) return;

    reconcileDeletedMsgMemory(session, index);
    setMsgBatchMode(false);
    session.messages.splice(index, 1);
    refreshSessionTitle();
    commitMessagesChange(true);
  }

  /**
   * 统一的操作入口（事件委托）
   */
  function handleMessageAction(event) {
    var btn = event.target.closest
      ? event.target.closest('.msg-action-btn, .msg-swipe-btn')
      : null;
    if (!btn) return;

    event.preventDefault();
    event.stopPropagation();

    var index = parseInt(btn.getAttribute('data-index'), 10);
    if (!isFinite(index) || index < 0) return;

    var action = btn.getAttribute('data-role');

    if (action === 'copy') {
      copyMessageAt(index, btn);
      return;
    }

    // 多分支切换与复制一样，不受当前通道生成锁限制。
    if (action === 'swipe-prev') {
      switchMessageSwipe(index, -1);
      return;
    }
    if (action === 'swipe-next') {
      switchMessageSwipe(index, 1);
      return;
    }

    if (isCurrentActiveChannelGenerating()) {
      void window.showAppAlert('请等待当前对话回复结束');
      return;
    }

    if (action === 'edit') {
      startEditMessage(index);
    } else if (action === 'regen') {
      regenerateMessageAt(index);
    } else if (action === 'delete') {
      deleteMessageAt(index);
    }
  }

  /**
   * 触摸屏（无悬浮能力）下点击气泡切换操作栏显示
   */
  function toggleActionsOnTouch(event) {
    if (hasHoverDevice()) return;
    // 点到按钮或编辑区时不处理
    if (event.target.closest && event.target.closest('.msg-action-btn, .msg-edit')) return;

    var bubble = event.target.closest ? event.target.closest('.bubble') : null;
    if (!bubble) return;
    var row = bubble.closest('.msg');
    if (!row) return;

    var opened = row.classList.contains('actions-open');
    var rows = els.chatArea.querySelectorAll('.msg');
    Array.prototype.forEach.call(rows, function (item) {
      item.classList.remove('actions-open');
    });
    if (!opened) row.classList.add('actions-open');
  }

  // === [ANCHOR: CHAT_SEARCH] 搜索模块依赖注入（检索与高亮已独立） ===
  window.MyChatSearch.init({
    els: els,
    getSessions: function () { return sessions; },
    getCurrentSession: getCurrentSession,
    getCurrentId: function () { return currentId; },
    getDefaultTitle: function () { return DEFAULT_TITLE; },
    getPresetById: getPresetById,
    isDraggingToolbar: function () { return isDraggingToolbar; },
    escapeHtml: escapeHtml,
    cancelToolbarHolds: cancelToolbarHolds,
    closeSidebar: closeSidebar,
    ensureMessageRendered: ensureMessageRendered,
    openTopPresetDropdown: openTopPresetDropdown,
    renderMessages: renderMessages,
    switchSession: function (sessionId) {
      if (!getSession(sessionId)) return false;
      captureInputDraft();
      flushSave();
      currentId = sessionId;
      restoreInputDraft();
      var target = getSession(sessionId);
      if (target) ensureSessionSubChats(target);
      persistSessions();
      renderSessionList();
      refreshQuickParamsPanel();
      refreshPresetButtonState();
      return true;
    }
  });

  // === [ANCHOR: CLOUD_SYNC] 云同步依赖注入与薄封装；共享打包和原子恢复留在宿主 ===
  window.MyChatCloudSync.init({
    getConfig: function () { return config; },
    getSessions: function () { return sessions; },
    getEls: function () { return els; },
    getS3ConfigFields: function () { return S3_CONFIG_FIELDS; },
    getApplyingCloudData: function () { return applyingCloudData; },
    getIsStartupSyncSettled: function () { return isStartupSyncSettled; },
    getIsBooting: function () { return isBooting; },
    setApplyingCloudData: function (value) { applyingCloudData = value; },
    setIsStartupSyncSettled: function (value) { isStartupSyncSettled = value; },
    getActiveGenerationCount: function () { return activeGenerationMap.size + pendingWorkflows.size; },
    hasWorkflowData: function () { return MyChatBridge.getWorkflowData('workflows').length > 0; },
    buildCloudPayload: buildCloudPayload,
    applyCloudData: applyCloudData,
    collectRestoreStats: collectRestoreStats,
    formatRestoreStats: formatRestoreStats,
    persistConfig: persistConfig,
    flushSave: flushSave,
    getLocalLastModified: getLocalLastModified,
    touchLastModified: touchLastModified,
    readStorageValue: readStorageValue,
    writeStorageValue: writeStorageValue,
    safeJsonParse: safeJsonParse,
    formatDateKey: formatDateKey,
    showToast: showToast,
    requireStorageWrite: requireStorageWrite,
    constants: {
      LAST_BACKUP_MAINT_AT_KEY: LAST_BACKUP_MAINT_AT_KEY,
      LAST_SYNCED_CLOUD_STAMP_KEY: LAST_SYNCED_CLOUD_STAMP_KEY,
      CLOUD_HISTORY_CONFIG_KEY: CLOUD_HISTORY_CONFIG_KEY,
      S3_MANIFEST_KEY: S3_MANIFEST_KEY,
      SYNC_FILE_NAME: SYNC_FILE_NAME,
      SYNC_GIST_DESC: SYNC_GIST_DESC,
      BACKUP_PREFIX: BACKUP_PREFIX,
      UPLOAD_DELAY_MS: UPLOAD_DELAY_MS,
      SYNC_API_BASE: SYNC_API_BASE
    }
  });

  function scheduleCloudUpload() { return window.MyChatCloudSync.scheduleCloudUpload.apply(null, arguments); }
  function cancelScheduledUpload() { return window.MyChatCloudSync.cancelScheduledUpload.apply(null, arguments); }
  function syncWithCloud() { return window.MyChatCloudSync.syncWithCloud.apply(null, arguments); }
  function requestForegroundCloudSync() { return window.MyChatCloudSync.requestForegroundCloudSync.apply(null, arguments); }
  function manualCloudSync() { return window.MyChatCloudSync.manualCloudSync.apply(null, arguments); }
  function isSyncConfigured() { return window.MyChatCloudSync.isSyncConfigured.apply(null, arguments); }
  function setSyncStatus() { return window.MyChatCloudSync.setSyncStatus.apply(null, arguments); }
  function renderSyncStatus() { return window.MyChatCloudSync.renderSyncStatus.apply(null, arguments); }
  function getSyncConfig() { return window.MyChatCloudSync.getSyncConfig.apply(null, arguments); }
  function s3FieldId() { return window.MyChatCloudSync.s3FieldId.apply(null, arguments); }
  function updateSyncProviderFields() { return window.MyChatCloudSync.updateSyncProviderFields.apply(null, arguments); }
  function fillCloudHistoryConfig() { return window.MyChatCloudSync.fillCloudHistoryConfig.apply(null, arguments); }
  function refreshCloudHistoryList() { return window.MyChatCloudSync.refreshCloudHistoryList.apply(null, arguments); }
  function closeCloudHistoryHelp() { return window.MyChatCloudSync.closeCloudHistoryHelp.apply(null, arguments); }
  function initCloudHistoryUi() { return window.MyChatCloudSync.initCloudHistoryUi.apply(null, arguments); }
  function parseCloudPayload() { return window.MyChatCloudSync.parseCloudPayload.apply(null, arguments); }
  function normalizeCloudHistoryConfig() { return window.MyChatCloudSync.normalizeCloudHistoryConfig.apply(null, arguments); }
  function getCloudHistoryConfig() { return window.MyChatCloudSync.getCloudHistoryConfig.apply(null, arguments); }
  function base64ToUtf8() { return window.MyChatCloudSync.base64ToUtf8.apply(null, arguments); }

  /**
   * 组装当前要写入云端的完整数据
   * 除会话外，还打包渠道 / 模型 / 当前模型 / 主题 / 视图与预留槽位，
   * 由上传流程统一做 Gzip + Base64 对调混淆
   */
  function buildCloudPayload(lastModified, forCloud) {
    // 仅打包当前受支持字段，不透传历史镜像中的废弃或重复大字段。
    var payload = {
      schemaVersion: CLOUD_SCHEMA_VERSION,
      lastModified: typeof lastModified === 'number' ? lastModified : Date.now(),
      currentId: currentId || '',
      sessions: serializeSessions(),
      globalTavernVars: MyChatBridge.getGlobalTavernVars(),
      conferences: MyChatBridge.getConferences(),
      globalNotes: MyChatBridge.getGlobalNotes(),
      workflows: MyChatBridge.getWorkflowData('workflows'),
      workflowGlobalMounts: MyChatBridge.getWorkflowData('workflowGlobalMounts'),
      // 渠道与模型配置（含名称、接口地址、API Key、别名与三档单价）
      providers: providers,
      // 当前选中的渠道与模型
      activeTarget: {
        providerId: activeTarget.providerId || '',
        modelId: activeTarget.modelId || ''
      },
      // 界面偏好：深浅色主题与气泡 / 宽屏视图
      theme: uiState.dark ? 'dark' : 'light',
      // 历史偏好仅用于备份兼容，不再控制布局。
      wideView: localStorage.getItem(VIEW_KEY) === 'wide' ? 'wide' : 'bubble',
      config: stripLocalUiSettings(config),
      settings: {
        chatFontSizeDesktop: config.chatFontSizeDesktop,
        chatFontSizeMobile: config.chatFontSizeMobile
      }
    };

    // 预留槽位：对话参数与模块化系统提示词预设（本地存在才打包）
    var chatParamsData = readStorageValue(CHAT_PARAMS_KEY);
    payload.chatParams = chatParamsData !== null ? chatParamsData : getGlobalChatParams();

    // 预设库优先使用内存镜像，保证刚做完增删改就同步时拿到的是最新数据
    if (Array.isArray(promptPresets) && promptPresets.length > 0) {
      payload.promptPresets = promptPresets;
    } else {
      var presetData = readStorageValue(PROMPT_PRESETS_KEY);
      payload.promptPresets = presetData !== null ? presetData : [];
    }

    // 正则与输入 / 输出预处理规则库：与预设库保持相同的打包方式
    var regexRulesData = readStorageValue(REGEX_RULES_KEY);
    payload.regexRules = regexRulesData !== null ? regexRulesData : [];

    // 全局世界书库（mychat_worldbooks）：本地存在才打包，
    // 与 applyCloudExtras 的「字段缺失则跳过」保护一一对应
    var worldbooksData = readStorageValue(WORLDBOOKS_KEY);
    payload.worldbooks = worldbooksData !== null ? worldbooksData : [];

    payload.vocabRules = readStorageValue(VOCAB_RULES_KEY) || [];
    payload.quickReplies = readStorageValue(QUICK_REPLIES_KEY);
    payload.autoRetry = readStorageValue(AUTO_RETRY_KEY);
    payload.imageGenConfig = readStorageValue(IMAGE_GEN_CONFIG_KEY);
    payload.cloudHistoryConfig = getCloudHistoryConfig();
    // 未知扩展仅保留小值；旧载荷、备份及快照等容器不再透传。
    var mirror = readStorageValue(CLOUD_MIRROR_KEY);
    var extensionBytes = 0;
    if (mirror && typeof mirror === 'object' && !Array.isArray(mirror)) {
      Object.keys(stripLocalUiSettings(mirror)).forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(payload, key) ||
            /^(?:__proto__|constructor|prototype)$/.test(key) ||
            /session|message|snapshot|backup|history|payload|content|data|config|provider|preset|worldbook/i.test(key)) return;
        try {
          var size = new Blob([JSON.stringify(mirror[key])]).size + new Blob([key]).size;
          if (size > 4096 || extensionBytes + size > 16384) return;
          payload[key] = mirror[key];
          extensionBytes += size;
        } catch (err) { /* 非 JSON 扩展值不参与同步。 */ }
      });
    }
    // 会话始终无损打包；仅移除云连接凭证，不裁剪任何历史内容。
    payload = stripLocalUiSettings(payload);
    payload.syncConfig = getSyncConfig();
    if (forCloud === true) {
      ['syncToken', 's3AccessKey', 's3SecretKey'].forEach(function (key) {
        delete payload.config[key];
        delete payload.syncConfig[key];
      });
    }
    return payload;
  }

  /**
   * 用云端数据覆盖本地并重绘界面
   * 时间戳沿用云端值，保证下次比对口径一致
   */
  // 原始字符串快照保留「不存在」与空字符串的区别，不能重新序列化旧数据。
  function createStorageSnapshot() {
    var keys = [CONFIG_KEY, SYNC_CONFIG_KEY, PROVIDERS_KEY, ACTIVE_TARGET_KEY, SESSIONS_KEY, CURRENT_ID_KEY,
      LAST_MODIFIED_KEY, THEME_KEY, VIEW_KEY, CHAT_PARAMS_KEY, PROMPT_PRESETS_KEY,
      REGEX_RULES_KEY, WORLDBOOKS_KEY, VOCAB_RULES_KEY, QUICK_REPLIES_KEY,
      GLOBAL_TAVERN_VARS_KEY, AUTO_RETRY_KEY, IMAGE_GEN_CONFIG_KEY, CLOUD_HISTORY_CONFIG_KEY, CLOUD_MIRROR_KEY,
      STATE_STORAGE.conferences, STATE_STORAGE.globalNotes, STATE_STORAGE.workflows, STATE_STORAGE.workflowGlobalMounts];
    var storage = {};
    keys.forEach(function (key) { storage[key] = localStorage.getItem(key); });
    return { storage: storage, cache: new Map(storageCache), memory: JSON.parse(JSON.stringify({config: config,
      providers: providers, activeTarget: activeTarget, sessions: sessions, currentId: currentId,
      globalChatParams: globalChatParams, promptPresets: promptPresets, uiState: uiState,
      inputDraftDirty: inputDraftDirty})), input: els.input ? els.input.value : '' };
  }

  function restoreStorageSnapshot(snapshot) {
    var failures = [];
    // 先释放本轮写入的空间，再还原旧字符串，避免新旧包同时占用配额。
    Object.keys(snapshot.storage).forEach(function (key) {
      try { if (localStorage.getItem(key) !== snapshot.storage[key]) localStorage.removeItem(key); }
      catch (err) { failures.push(key); }
    });
    Object.keys(snapshot.storage).forEach(function (key) {
      try {
        var raw = snapshot.storage[key];
        if (raw !== null && localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
        if (localStorage.getItem(key) !== raw) throw new Error(key);
      } catch (err) { failures.push(key); }
    });
    storageCache = new Map(snapshot.cache);
    Object.keys(snapshot.storage).forEach(function (key) {
      var raw = snapshot.storage[key];
      if (raw === IDB_MARKER) raw = storageCache.get(key);
      if (raw != null) queueLargeStorageWrite(key, raw, false);
      else if (idbDatabase) {
        try { idbDatabase.transaction(IDB_TABLE, 'readwrite').objectStore(IDB_TABLE).delete(key); }
        catch (error) { failures.push(key); }
      }
    });
    var state = snapshot.memory;
    config = state.config; providers = state.providers; activeTarget = state.activeTarget;
    sessions = state.sessions; currentId = state.currentId; globalChatParams = state.globalChatParams;
    promptPresets = state.promptPresets; uiState = state.uiState; inputDraftDirty = state.inputDraftDirty;
    applyChatFontSize();
    applyToolbarOrder();
    sessions.forEach(function (s) { syncActiveSubMessages(s, false); });
    if (els.input) els.input.value = snapshot.input;
    if (failures.length) throw new Error('存储回滚未完成，请保留备份并停止操作：' + failures.join('、'));
  }

  function requireStorageWrite(result) {
    if (result !== true) throw new Error('存储写入失败');
  }

  function collectRestoreStats(data) {
    var stats = { sessionsCount: 0, subChatsCount: 0, messagesCount: 0, eventsCount: 0,
      presetsCount: Array.isArray(data.promptPresets) ? data.promptPresets.length : 0,
      worldbooksCount: Array.isArray(data.worldbooks) ? data.worldbooks.length : 0 };
    (data.sessions || []).forEach(function (session) {
      stats.sessionsCount++;
      var subs = Array.isArray(session.subChats) && session.subChats.length ? session.subChats : [];
      stats.subChatsCount += subs.length;
      // session.messages 是激活子对话的镜像，不能重复计数。
      (subs.length ? subs : [session]).forEach(function (sub) {
        stats.messagesCount += Array.isArray(sub.messages) ? sub.messages.length : 0;
        var events = sub.memoryData && sub.memoryData.eventEntries;
        if (!Array.isArray(events)) events = sub.memory && sub.memory.events;
        stats.eventsCount += Array.isArray(events) ? events.length : 0;
      });
    });
    return stats;
  }

  function formatRestoreStats(stats) {
    return stats.sessionsCount + ' 个会话（' + stats.subChatsCount + ' 个子对话 / ' +
      stats.messagesCount + ' 条消息）、' + stats.eventsCount + ' 条记忆档案、' +
      stats.presetsCount + ' 个预设、' + stats.worldbooksCount + ' 本世界书';
  }

  function reloadRestoredModules() {
    [window.MyChatWorldbook, window.MyChatVocab, window.MyChatQuickReplies, window.MyChatAutoRetry].forEach(function (module) {
      if (module && typeof module.reload === 'function') module.reload();
    });
    window.MyChatConference?.reloadFromStorage?.();
  }

  function applyCloudData(payload, options = {}) {
    var source = options.source === undefined ? 'cloud' : options.source;
    if (source !== 'local' && source !== 'cloud') throw new Error('恢复来源无效');
    if (!payload || !Array.isArray(payload.sessions)) throw new Error('恢复数据缺少会话数组');
    if (activeGenerationMap.size > 0 || pendingWorkflows.size) throw new Error('请等待回复结束');
    var snapshot = createStorageSnapshot();
    // 不修改调用方的备份对象；规范化与记忆迁移只作用于本轮恢复副本。
    payload = JSON.parse(JSON.stringify(payload));
    // 云恢复以远端草稿为准，取消旧草稿的延迟提交。
    if (inputDraftTimer) clearTimeout(inputDraftTimer);
    inputDraftTimer = null;
    inputDraftDirty = false;
    // 云端覆盖本地期间禁止刷新时间戳 / 触发自动上传，避免「刚拉取就回传」
    applyingCloudData = true;

    try {
      var mirror = Object.assign({}, payload);
      delete mirror.sessions;
      requireStorageWrite(writeStorageValue(CLOUD_MIRROR_KEY, mirror));
      // 全部基础配置必须先落盘并更新内存，然后才规范化会话。
      applyCloudExtras(payload, { source: source });
      // 统一走一次规范化：保证云端历史会话也补齐 params 等标准字段
      sessions = (payload.sessions || []).map(function (item) {
        var normalized = normalizeSession(item);
        if (!normalized) throw new Error('恢复数据含无效会话');
        return normalized;
      });

      // 固化云端恢复的会话参数：缺少 params 的会话继承当前全局默认并写回
      freezeMissingSessionParams(sessions);

      if (sessions.length === 0) {
        // 云端为空：保留一个可用的空会话，保证界面正常
        var fresh = {
          id: genId(),
          title: DEFAULT_TITLE,
          updatedAt: Date.now(),
          messages: [],
          inputDraft: '',
          params: getGlobalChatParams()
        };
        ensureSessionSubChats(fresh);
        sessions.push(fresh);
        currentId = fresh.id;
      } else {
        currentId = getSession(payload.currentId) ? payload.currentId : sessions[0].id;
      }

      var cloudStamp = payload.lastModified > 0 ? payload.lastModified : Date.now();
      requireStorageWrite(writeStorageValue(LAST_MODIFIED_KEY, String(cloudStamp)));
      requireStorageWrite(persistSessions());
      var memory = window.MemorySummaryModule || window.MemorySummary;
      if (memory) {
        if (typeof memory.migrateLegacyMemory === 'function') memory.migrateLegacyMemory({ persist: false });
        sessions.forEach(function (session) {
          (session.subChats && session.subChats.length ? session.subChats : [session]).forEach(function (sub) {
            memory.reconcileMemoryAfterFloorChange(session, sub.id, { persist: false });
          });
        });
        requireStorageWrite(persistSessions());
      }
    } catch (err) {
      try { restoreStorageSnapshot(snapshot); }
      catch (rollbackError) { throw new Error('存储写入失败；' + rollbackError.message); }
      try { reloadRestoredModules(); applyUiPrefs(); }
      catch (reloadError) { console.warn('回滚后模块刷新失败：', reloadError); }
      throw new Error('存储写入失败，已安全回滚至原状态，未造成数据损坏。原因：' + err.message);
    } finally {
      applyingCloudData = false;
    }

    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    restoreInputDraft();
    reloadRestoredModules();
    renderSessionList();
    renderMessages();
    // 云端主数据覆盖后同步刷新底部参数面板与按钮状态
    refreshQuickParamsPanel();
    refreshPresetButtonState();
    refreshTopPresetUI();
    if (subchatModalOpen) renderSubChatList();
    if (source === 'cloud') localStorage.setItem(LAST_SYNCED_CLOUD_STAMP_KEY, String(Number(payload.lastModified) || 0));
    return collectRestoreStats({ sessions: sessions, promptPresets: promptPresets, worldbooks: readStorageValue(WORLDBOOKS_KEY) });
  }

  /**
   * 把云端携带的扩展数据（渠道配置、当前模型、界面偏好、预留槽位）
   * 写回 localStorage 并立即刷新内存状态
   * 旧版云端数据没有这些字段时全部跳过，向下 100% 兼容
   */
  function applyCloudExtras(payload, options = {}) {
    if (!payload || typeof payload !== 'object') return;

    // 旧包缺字段不覆盖；显式空数组允许清空，错误类型触发完整事务回滚。
    if (Object.prototype.hasOwnProperty.call(payload, 'conferences')) {
      if (!Array.isArray(payload.conferences)) throw new Error('会议数据必须为数组');
      requireStorageWrite(writeStorageValue(STATE_STORAGE.conferences, payload.conferences));
    }
    ['workflows', 'workflowGlobalMounts'].forEach(function (field) {
      if (!Object.hasOwn(payload, field)) return;
      if (!Array.isArray(payload[field])) throw new Error('技能配置必须为数组');
      var workflows = window.MyChatWorkflows;
      var list = workflows ? (field === 'workflows' ? workflows.normalizeLibrary(payload[field]) : workflows.mountIds(payload[field])) : payload[field];
      requireStorageWrite(writeStorageValue(STATE_STORAGE[field], list));
    });
    if (Object.prototype.hasOwnProperty.call(payload, 'globalNotes')) {
      if (!Array.isArray(payload.globalNotes)) throw new Error('共享文档必须为数组');
      requireStorageWrite(writeStorageValue(STATE_STORAGE.globalNotes, payload.globalNotes));
    }
    if (payload.cloudHistoryConfig && typeof payload.cloudHistoryConfig === 'object') {
      requireStorageWrite(writeStorageValue(CLOUD_HISTORY_CONFIG_KEY, normalizeCloudHistoryConfig(payload.cloudHistoryConfig)));
    }
    if (payload.globalTavernVars && typeof payload.globalTavernVars === 'object' && !Array.isArray(payload.globalTavernVars)) {
      requireStorageWrite(writeStorageValue(GLOBAL_TAVERN_VARS_KEY, payload.globalTavernVars));
    }

    // 本地备份完整恢复连接字段；云端拉取保留目标设备连接字段。
    if (payload.config && typeof payload.config === 'object' && !Array.isArray(payload.config)) {
      var localConnection = getSyncConfig();
      var incomingConfig = stripLocalUiSettings(payload.config);
      config = Object.assign({}, incomingConfig, config, localConnection);
      Object.keys(incomingConfig).forEach(function (key) {
        if (options.source === 'local' || !Object.prototype.hasOwnProperty.call(localConnection, key)) config[key] = incomingConfig[key];
      });
      requireStorageWrite(persistConfig(true));
    }
    if (options.source === 'local' && payload.syncConfig && typeof payload.syncConfig === 'object') {
      Object.keys(getSyncConfig()).forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(payload.syncConfig, key)) config[key] = payload.syncConfig[key];
      });
      requireStorageWrite(persistConfig(true));
    }
    // 新版 settings 优先，兼容旧版 config；缺字段不覆盖已有偏好。
    var displaySettings = payload.settings && typeof payload.settings === 'object' ? payload.settings : payload.config;
    if (displaySettings && typeof displaySettings === 'object') {
      var fontSource = Object.assign({}, config, displaySettings);
      if (displaySettings.chatFontSizeDesktop == null && displaySettings.chatFontSize != null) {
        fontSource.chatFontSizeDesktop = displaySettings.chatFontSize;
      }
      normalizeDisplaySettings(config, fontSource);
      // 工具栏及侧栏偏好严格留在本机，忽略历史云包中的同名字段。
      requireStorageWrite(persistConfig(true));
      applyChatFontSize();
      applyToolbarOrder();
    }
    if (Array.isArray(payload.vocabRules)) {
      requireStorageWrite(writeStorageValue(VOCAB_RULES_KEY, payload.vocabRules));
    }
    if (payload.quickReplies && typeof payload.quickReplies === 'object') {
      requireStorageWrite(writeStorageValue(QUICK_REPLIES_KEY, payload.quickReplies));
    }
    if (payload.autoRetry && typeof payload.autoRetry === 'object') {
      requireStorageWrite(writeStorageValue(AUTO_RETRY_KEY, payload.autoRetry));
    }
    if (payload.imageGenConfig && typeof payload.imageGenConfig === 'object') {
      requireStorageWrite(writeStorageValue(IMAGE_GEN_CONFIG_KEY, payload.imageGenConfig));
      if (window.MyChatImageGenerator) window.MyChatImageGenerator.reload();
    }
    var hasProviders = Array.isArray(payload.providers);

    // 1. 渠道与模型列表（含 API Key / 别名 / 三档单价）
    if (hasProviders) {
      var list = [];
      payload.providers.forEach(function (item) {
        var normalized = normalizeProvider(item);
        if (normalized) list.push(normalized);
      });
      providers = mergeBuiltinProviders(list);
      requireStorageWrite(writeStorageValue(PROVIDERS_KEY, providers));
    }

    // 2. 当前选中的渠道与模型
    var target = payload.activeTarget;
    if (
      target &&
      typeof target === 'object' &&
      typeof target.providerId === 'string' &&
      typeof target.modelId === 'string'
    ) {
      activeTarget = { providerId: target.providerId, modelId: target.modelId };
      // 目标可能指向已不存在的渠道 / 模型，统一做一次有效性兜底
      ensureActiveTarget();
      requireStorageWrite(writeStorageValue(ACTIVE_TARGET_KEY, activeTarget));
    }

    // 3. 渠道与当前模型恢复后统一刷新内存状态与界面
    if (hasProviders) {
      renderQuickModelSelect();
      // 设置弹窗未打开时才重绘其内部列表，避免覆盖用户正在编辑的草稿
      if (!draftProviders) {
        renderProviderSelect();
        renderModelList();
      }
    }

    // 4. 界面偏好：深浅色主题与宽屏视图
    if (payload.theme === 'dark' || payload.theme === 'light') {
      requireStorageWrite(writeStorageValue(THEME_KEY, payload.theme));
    }
    if (payload.wideView === 'wide' || payload.wideView === 'bubble') {
      requireStorageWrite(writeStorageValue(VIEW_KEY, payload.wideView));
    }
    loadUiPrefs();
    applyUiPrefs();

    // 5. 全局默认对话参数与模块化系统提示词预设
    if (payload.chatParams !== null && payload.chatParams !== undefined) {
      requireStorageWrite(writeStorageValue(CHAT_PARAMS_KEY, payload.chatParams));
      // 同步刷新内存中的全局默认参数，保证新会话立即继承云端配置
      globalChatParams = cloneChatParams(payload.chatParams);
      // 同步刷新设置弹窗表单与底部「已定制」按钮状态
      if (els.cfgContextLimit) loadChatParamsForm();
      refreshQuickParamsPanel();
    }
    // 预设库：先同步内存镜像，后续界面渲染才能读到最新数据
    if (payload.promptPresets !== null && payload.promptPresets !== undefined) {
      promptPresets = normalizePromptPresets(payload.promptPresets);
      requireStorageWrite(writeStorageValue(PROMPT_PRESETS_KEY, promptPresets));
      refreshPresetButtonState();
    }
    // 正则规则库：缺失字段（旧版云端数据）时跳过，不会误清空本地规则
    if (payload.regexRules !== null && payload.regexRules !== undefined) {
      requireStorageWrite(writeStorageValue(REGEX_RULES_KEY, normalizeRegexRules(payload.regexRules)));
    }
    // 全局世界书库：缺失字段（旧版云端数据）时跳过，不会误清空本地世界书
    if (payload.worldbooks !== null && payload.worldbooks !== undefined) {
      requireStorageWrite(writeStorageValue(WORLDBOOKS_KEY, Array.isArray(payload.worldbooks) ? payload.worldbooks : []));
      // 通知世界书模块重新拉取数据并重绘界面（模块未加载时静默跳过）
      try {
        if (window.MyChatWorldbook && typeof window.MyChatWorldbook.reload === 'function') {
          window.MyChatWorldbook.reload();
        }
      } catch (wbErr) {
        console.warn('[世界书] 云端恢复后刷新模块失败：', wbErr);
      }
    }
  }

  /* ================= 主题偏好（统一气泡布局） ================= */

  var uiState = {
    dark: false
  };

  /**
   * 读取本地保存的主题 / 视图偏好；未保存时跟随系统深色设置
   */
  function loadUiPrefs() {
    var savedTheme = null;
    try {
      savedTheme = localStorage.getItem(THEME_KEY);
    } catch (err) {
      savedTheme = null;
    }

    if (savedTheme === 'dark' || savedTheme === 'light') {
      uiState.dark = savedTheme === 'dark';
    } else {
      // 首次使用：默认跟随系统深浅色设置
      uiState.dark =
        !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }

  }

  /**
   * 保存界面偏好
   */
  function persistUiPrefs() {
    try {
      localStorage.setItem(THEME_KEY, uiState.dark ? 'dark' : 'light');
    } catch (err) {
      console.warn('界面偏好保存失败：', err);
    }
  }

  /**
   * 把当前偏好应用到 DOM（body 类名 + 主题色 meta + 按钮文案）
   */
  function applyUiPrefs() {
    document.body.classList.toggle('dark-mode', uiState.dark);

    // 同步手机浏览器地址栏 / 状态栏主题色：两个 meta 统一改为当前实际底色，
    // 避免「系统浅色 + 应用暗黑」时地址栏仍然是白色
    var themeColor = uiState.dark ? '#131417' : '#f4f6f8';
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    Array.prototype.forEach.call(metas, function (meta) {
      meta.setAttribute('content', themeColor);
    });

    // 主题切换：浅色模式显示月亮图标，暗黑模式显示太阳图标（由 CSS 控制显隐）
    if (els.themeToggleBtn) {
      els.themeToggleBtn.classList.toggle('is-dark', !!uiState.dark);
      els.themeToggleBtn.title = uiState.dark
        ? '当前为暗黑模式，点击切换为浅色'
        : '当前为浅色模式，点击切换为暗黑';
    }

  }

  /**
   * 切换深浅色主题
   */
  function toggleTheme() {
    uiState.dark = !uiState.dark;
    applyUiPrefs();
    persistUiPrefs();
  }

  // === [ANCHOR: INIT_EVENTS] 全局事件绑定与初始化入口 ===
  // 划选复制仅补齐列表标记，不修改消息或原始 DOM。
  function handleChatSelectionCopy(e) {
    var selection = window.getSelection();
    if (!e.clipboardData || !selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    var range = selection.getRangeAt(0);
    function element(node) { return node.nodeType === 1 ? node : node.parentElement; }
    var start = element(range.startContainer), end = element(range.endContainer);
    if (!start || !end || start.closest('textarea,input') || end.closest('textarea,input')) return;
    var body = start.closest('.bubble .md-body');
    if (!body || !els.chatArea.contains(body) || !body.contains(end)) return;
    var code = start.closest('pre,code');
    if (code && code.contains(end)) return;
    var fragment = range.cloneContents();
    var items = Array.from(fragment.querySelectorAll('li'));
    if (!items.length) return;
    // 克隆片段可能丢失外层 ol；按原选区中的对应节点读取真实编号。
    var common = range.commonAncestorContainer;
    var originals = common.querySelectorAll ? Array.from(common.querySelectorAll('li')).filter(function (li) {
      return range.intersectsNode(li);
    }) : [];
    if (originals.length !== items.length) return;
    var metadata = new Map();
    function depth(li) {
      var count = 0;
      for (var parent = li.parentElement; parent && parent !== body; parent = parent.parentElement) {
        if (parent.tagName === 'OL' || parent.tagName === 'UL') count++;
      }
      return count;
    }
    var baseDepth = Math.min.apply(null, originals.map(depth));
    items.forEach(function (li, index) {
      var original = originals[index], list = original.parentElement, prefix = '- ';
      if (list.tagName === 'OL') {
        var siblings = Array.from(list.children).filter(function (child) { return child.tagName === 'LI'; });
        var number = list.hasAttribute('start') ? Number(list.getAttribute('start')) : 1;
        if (!Number.isFinite(number)) number = 1;
        prefix = (number + siblings.indexOf(original)) + '. ';
      }
      metadata.set(li, {prefix:prefix, indent:'  '.repeat(Math.max(0, depth(original) - baseDepth))});
    });
    function serialize(node) {
      if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
      if (node.nodeType !== 1 && node.nodeType !== 11) return '';
      var tag = node.tagName;
      if (tag === 'BR') return '\n';
      if (tag === 'PRE') return '\n' + node.textContent + '\n';
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT') return '';
      var text = Array.from(node.childNodes).map(serialize).join('');
      if (tag === 'LI') {
        var info = metadata.get(node);
        return '\n' + info.indent + info.prefix + text.trim() + '\n';
      }
      if (tag === 'OL' || tag === 'UL') return '\n' + text.replace(/^\n+|\n+$/g, '') + '\n';
      return /^(P|H[1-6]|DIV|BLOCKQUOTE)$/.test(tag) ? '\n' + text.trim() + '\n' : text;
    }
    var formattedText = serialize(fragment).replace(/ *\n[ \t]*\n/g, '\n').replace(/[^\S\n]+\n/g, '\n').trim();
    e.clipboardData.setData('text/plain', formattedText);
    e.preventDefault();
  }

  // 浮层历史仅记录开关变化，兼容宿主 show 类及模块 hidden 类。
  var isHandlingPopState = false;
  var isClosingOverlayFromUI = false;
  function initOverlayHistory() {
    var knownStates = new WeakMap();
    var openedOverlays = [];
    var historyActions = [];

    function isOpen(element) {
      if (!element.isConnected || element.hidden || element.classList.contains('hidden')) return false;
      if (element.matches('dialog')) return element.open;
      if (element.matches('.sidebar')) return isMobileView() && element.classList.contains('open');
      return getComputedStyle(element).display !== 'none' && getComputedStyle(element).visibility !== 'hidden';
    }

    // back 为异步操作，连续关闭及关闭后立即重开必须顺序清理。
    function flushHistoryActions() {
      if (isClosingOverlayFromUI) return;
      while (historyActions.length) {
        var action = historyActions.shift();
        if (action === 'open') {
          window.history.pushState({ mychatOverlay: true }, '');
        } else if (window.history.state && window.history.state.mychatOverlay) {
          isClosingOverlayFromUI = true;
          window.history.back();
          return;
        }
      }
    }

    function syncOverlays() {
      var elements = Array.from(document.querySelectorAll('.modal, .sidebar, dialog'));
      openedOverlays.forEach(function (element) {
        if (elements.indexOf(element) < 0) elements.push(element);
      });
      elements.forEach(function (element) {
        var wasOpen = knownStates.get(element) === true;
        var nowOpen = isOpen(element);
        knownStates.set(element, nowOpen);
        if (wasOpen === nowOpen) return;
        var index = openedOverlays.indexOf(element);
        if (index >= 0) openedOverlays.splice(index, 1);
        if (nowOpen) openedOverlays.push(element);
        if (!isHandlingPopState) historyActions.push(nowOpen ? 'open' : 'close');
      });
      flushHistoryActions();
    }

    var observer = new MutationObserver(function (records) {
      if (records.some(function (record) {
        return record.type === 'childList' || record.target.matches('.modal, .sidebar, dialog');
      })) syncOverlays();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'open'] });
    syncOverlays();

    window.addEventListener('popstate', function () {
      if (isClosingOverlayFromUI) {
        isClosingOverlayFromUI = false;
        flushHistoryActions();
        return;
      }
      isHandlingPopState = true;
      try {
        var modals = openedOverlays.filter(function (element) {
          return element.matches('.modal, dialog') && isOpen(element);
        });
        // 同层级按最近打开顺序，跨层级按实际 z-index 优先。
        modals.sort(function (a, b) {
          if (a.matches('dialog') !== b.matches('dialog')) return a.matches('dialog') ? 1 : -1;
          return (parseInt(getComputedStyle(a).zIndex, 10) || 0) - (parseInt(getComputedStyle(b).zIndex, 10) || 0);
        });
        var modal = modals[modals.length - 1];
        if (modal) {
          if (modal.matches('dialog')) modal.close();
          else if (modal === els.modal) closeSettings();
          else {
            var closeButton = modal.querySelector('.preset-close, [data-action="close"], button[aria-label="关闭"], button[id$="-close"], button[id$="-close-btn"], button[id$="-cancel"]');
            if (closeButton) closeButton.click();
            else {
              modal.classList.remove('show');
              modal.classList.add('hidden');
              modal.setAttribute('aria-hidden', 'true');
            }
          }
        } else if (els.sidebar && els.sidebar.classList.contains('open') && isMobileView()) {
          closeSidebar();
        }
        syncOverlays();
      } finally {
        // 等待 class 观察回调完成，避免把返回关闭误认成界面关闭。
        queueMicrotask(function () { isHandlingPopState = false; });
      }
    });
  }

  // 本机界面偏好不得通过配置、扩展镜像或历史备份进入同步载荷。
  function stripLocalUiSettings(source) {
    var result = Object.assign({}, source);
    Object.keys(result).forEach(function (key) {
      if (/toolbar.?order|toolbar.?compact|sidebar.*collapsed/i.test(key)) delete result[key];
    });
    return result;
  }
  // 工具栏只移动原节点，保留插件引用与所有点击监听。
  function normalizeToolbarOrder(order) {
    var result = {};
    Object.keys(toolbarDefaults).forEach(function (key) {
      var ids = order && Array.isArray(order[key]) ? order[key] : [];
      result[key] = ids.filter(function (id, index) {
        return toolbarDefaults[key].indexOf(id) !== -1 && ids.indexOf(id) === index;
      });
      toolbarDefaults[key].forEach(function (id) { if (result[key].indexOf(id) === -1) result[key].push(id); });
    });
    return result;
  }
  function toolbarItems(track) {
    return Array.from(track.children).filter(function (el) { return !!el.dataset.toolbarItem; });
  }
  function normalizeToolbarCompact(value) {
    var result = {};
    Object.keys(toolbarDefaults).forEach(function (key) {
      toolbarDefaults[key].forEach(function (id) {
        if (id !== 'search' && value && typeof value[id] === 'boolean') result[id] = value[id];
      });
    });
    return result;
  }
  function applyToolbarCompact() {
    var compact = normalizeToolbarCompact(toolbarCompact);
    document.querySelectorAll('[data-toolbar-item]').forEach(function (el) {
      el.classList.toggle('is-compact', compact[el.dataset.toolbarItem] === true);
    });
  }
  function toggleToolbarCompact(item) {
    var id = item.dataset.toolbarItem;
    if (id === 'search') return;
    var previous = toolbarCompact;
    var compact = normalizeToolbarCompact(previous);
    compact[id] = !item.classList.contains('is-compact');
    var keys = [TOOLBAR_COMPACT_KEY];
    var saved = keys.map(function (key) { return readStorageRaw(key); });
    toolbarCompact = compact;
    applyToolbarCompact();
    try {
      requireStorageWrite(writeStorageValue(TOOLBAR_COMPACT_KEY, compact));
    } catch (error) {
      toolbarCompact = previous;
      keys.forEach(function (key, index) {
        try {
          if (saved[index] == null) { localStorage.removeItem(key); storageCache.delete(key); }
          else { localStorage.setItem(key, saved[index]); storageCache.set(key, saved[index]); }
        } catch (rollbackError) { console.error('缩略回滚失败：', rollbackError); }
      });
      applyToolbarCompact();
      showToast('缩略保存失败');
    }
  }
  function applyToolbarOrder() {
    applyToolbarCompact();
    var orders = normalizeToolbarOrder(toolbarOrder);
    document.querySelectorAll('[data-toolbar-track]').forEach(function (track) {
      if (track.dataset.sorting === 'true') return;
      var nodes = toolbarItems(track);
      var sorted = (orders[track.dataset.toolbarTrack] || []).map(function (id) {
        return nodes.find(function (el) { return el.dataset.toolbarItem === id; });
      }).filter(Boolean);
      if (sorted.some(function (el, index) { return nodes[index] !== el; })) {
        sorted.forEach(function (el) { track.appendChild(el); });
      }
    });
  }
  function saveToolbarOrder(track) {
    var order = normalizeToolbarOrder(toolbarOrder);
    var ids = toolbarItems(track).map(function (el) { return el.dataset.toolbarItem; });
    // 尚未挂载的插件仍保留在顺序尾部，避免保存时丢失。
    order[track.dataset.toolbarTrack] = ids.concat(order[track.dataset.toolbarTrack].filter(function (id) { return ids.indexOf(id) === -1; }));
    var previous = toolbarOrder;
    var keys = [TOOLBAR_ORDER_KEY];
    var saved = keys.map(function (key) { return readStorageRaw(key); });
    toolbarOrder = order;
    try {
      requireStorageWrite(writeStorageValue(TOOLBAR_ORDER_KEY, order));
    } catch (error) {
      toolbarOrder = previous;
      keys.forEach(function (key, index) {
        try {
          if (saved[index] == null) { localStorage.removeItem(key); storageCache.delete(key); }
          else { localStorage.setItem(key, saved[index]); storageCache.set(key, saved[index]); }
        } catch (rollbackError) { console.error('排序回滚失败：', rollbackError); }
      });
      applyToolbarOrder();
      showToast('排序保存失败');
    }
  }
  // 浮层期间只禁止工具栏排序，不取消浮层内部的原生模块拖拽。
  function hasAnyOpenPopupOrModal() {
    return Array.from(document.querySelectorAll('.modal-overlay:not(.hidden), .modal:not(.hidden), dialog[open], #quick-params-panel:not(.hidden), #top-preset-dropdown:not(.hidden), #model-Select-dropdown:not(.hidden), #header-search-wrap.search-expanded, #pw-modal:not(.hidden), [data-toolbar-track] [aria-expanded="true"]')).some(function (node) {
      return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
    });
  }
  function cancelToolbarHolds() {
    document.querySelectorAll('[data-toolbar-track]').forEach(function (track) {
      if (track._resetToolbarDrag) track._resetToolbarDrag();
    });
  }
  function bindToolbarSort(track) {
    if (track.dataset.sortBound) return;
    track.dataset.sortBound = 'true';
    var active = null, pending = null, timer = null, blockClickUntil = 0, frame = 0, lastX = 0;
    var isLongPressReady = false, hasDraggedSort = false, lastTouchUntil = 0;
    function itemAt(target) {
      var item = target.closest('[data-toolbar-item]');
      return item && item.parentElement === track ? item : null;
    }
    function reorder(x) {
      var others = toolbarItems(track).filter(function (el) { return el !== active; });
      var before = others.find(function (el) { var r = el.getBoundingClientRect(); return x < r.left + r.width / 2; });
      if (before) { if (active.nextElementSibling !== before) track.insertBefore(active, before); }
      else if (toolbarItems(track).slice(-1)[0] !== active) track.appendChild(active);
    }
    function scrollDrag() {
      if (!active || !pending) return;
      var r = track.getBoundingClientRect();
      var delta = lastX < r.left + 30 ? -7 : lastX > r.right - 30 ? 7 : 0;
      if (delta) { track.scrollLeft += delta; reorder(lastX); }
      frame = requestAnimationFrame(scrollDrag);
    }
    function finish(save) {
      clearTimeout(timer); timer = null;
      cancelAnimationFrame(frame);
      var item = pending && pending.item;
      if (item) item.classList.remove('long-press-ready');
      if (isLongPressReady || active) blockClickUntil = Date.now() + 700;
      if (active) {
        active.classList.remove('dragging-sort');
        delete track.dataset.sorting;
        if (save) saveToolbarOrder(track);
        else applyToolbarOrder();
      } else if (save && item && isLongPressReady && !hasDraggedSort) {
        toggleToolbarCompact(item);
      }
      if (isLongPressReady || active) {
        isDraggingToolbar = true;
        setTimeout(function () { isDraggingToolbar = false; }, 700);
      }
      active = null; pending = null;
      isLongPressReady = false; hasDraggedSort = false;
    }
    track._resetToolbarDrag = function () { if (pending || active || timer) finish(false); };
    function begin(item, x, y, kind, id) {
      if (hasAnyOpenPopupOrModal()) { finish(false); return; }
      finish(false);
      pending = { item: item, x: x, y: y, kind: kind, id: id };
      timer = setTimeout(function () {
        if (hasAnyOpenPopupOrModal()) { finish(false); return; }
        if (!pending) return;
        isLongPressReady = true;
        pending.item.classList.add('long-press-ready');
        try { navigator.vibrate?.(25); } catch (error) { /* 部分浏览器禁止振动。 */ }
      }, 350);
    }
    function move(x, y, event) {
      if (hasAnyOpenPopupOrModal()) { finish(false); return; }
      if (!pending) return;
      if (!isLongPressReady) {
        if (Math.hypot(x - pending.x, y - pending.y) >= 8) finish(false);
        return;
      }
      if (event.cancelable) event.preventDefault();
      if (!hasDraggedSort && Math.abs(x - pending.x) >= 10) {
        hasDraggedSort = true; active = pending.item; isDraggingToolbar = true;
        track.dataset.sorting = 'true';
        active.classList.remove('long-press-ready');
        active.classList.add('dragging-sort');
        lastX = x; frame = requestAnimationFrame(scrollDrag);
      }
      if (hasDraggedSort) { lastX = x; reorder(x); }
    }
    function isControl(target) {
      return target.closest('input, textarea, select, [role="dialog"], .chat-search-dropdown, .quick-model-panel');
    }
    track.addEventListener('click', function (e) {
      if (isDraggingToolbar || Date.now() < blockClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
    track.addEventListener('dragstart', function onDragStart(e) {
      if (e.target.closest('.preset-module-item, .top-preset-module-item, [role="dialog"], dialog')) return;
      if (hasAnyOpenPopupOrModal()) { finish(false); e.preventDefault(); return; }
      var item = itemAt(e.target);
      // 实鼠标由同一长按分流接管，避免原生拖放抢走松手事件。
      if (pending || !item || isControl(e.target)) { e.preventDefault(); return; }
      active = item; track.dataset.sorting = 'true'; active.classList.add('dragging-sort');
      e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', item.dataset.toolbarItem);
    });
    track.addEventListener('dragover', function (e) {
      if (!active) return;
      e.preventDefault(); reorder(e.clientX);
      var r = track.getBoundingClientRect();
      if (e.clientX < r.left + 30) track.scrollLeft -= 12;
      if (e.clientX > r.right - 30) track.scrollLeft += 12;
    });
    track.addEventListener('drop', function (e) { if (active) { e.preventDefault(); finish(true); } });
    track.addEventListener('dragend', function () { if (active) finish(true); });
    track.addEventListener('touchstart', function (e) {
      lastTouchUntil = Date.now() + 1000;
      finish(false);
      var item = itemAt(e.target);
      if (!item || e.touches.length !== 1 || isControl(e.target)) return;
      var t = e.touches[0]; begin(item, t.clientX, t.clientY, 'touch', t.identifier);
    }, { passive: true });
    track.addEventListener('touchmove', function (e) {
      if (!pending || pending.kind !== 'touch') return;
      if (e.touches.length !== 1 || e.touches[0].identifier !== pending.id) { finish(false); return; }
      move(e.touches[0].clientX, e.touches[0].clientY, e);
    }, { passive: false });
    track.addEventListener('touchend', function (e) {
      if (isLongPressReady || hasDraggedSort) {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
      }
      lastTouchUntil = Date.now() + 1000; finish(true);
    }, { passive: false, capture: true });
    track.addEventListener('touchcancel', function () { finish(false); });
    track.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || Date.now() < lastTouchUntil) return;
      var item = itemAt(e.target);
      if (item && !isControl(e.target)) begin(item, e.clientX, e.clientY, 'mouse');
    });
    document.addEventListener('mousemove', function (e) {
      if (pending && pending.kind === 'mouse') move(e.clientX, e.clientY, e);
    });
    document.addEventListener('mouseup', function (e) {
      if (e.button === 0 && pending && pending.kind === 'mouse') finish(true);
    });
    window.addEventListener('blur', function () { finish(false); });
    track.addEventListener('contextmenu', function (e) {
      var item = itemAt(e.target);
      if (!item || isControl(e.target)) return;
      if (pending || active || Date.now() < lastTouchUntil || e.pointerType === 'touch') {
        e.preventDefault(); return;
      }
      if (item.dataset.toolbarItem === 'search') return;
      e.preventDefault(); toggleToolbarCompact(item);
    });
  }
  var toolbarSortingInitialized = false;
  function initToolbarSorting() {
    function discover() {
      var retry = document.querySelector('.auto-retry-toolbar');
      if (retry) {
        retry.dataset.toolbarTrack = 'aboveInput'; retry.classList.add('toolbar-track');
        [['.auto-retry-group', 'retry'], ['#image-gen-capsule', 'image-gen'], ['#msg-batch-toggle-btn', 'batch-msg']].forEach(function (pair) {
          var el = retry.querySelector(pair[0]); if (el) el.dataset.toolbarItem = pair[1];
        });
      }
      var token = document.getElementById('token-summary-wrap');
      if (token) token.dataset.toolbarItem = 'token-stat';
      document.querySelectorAll('[data-toolbar-track]').forEach(function (track) {
        toolbarItems(track).forEach(function (el) { el.draggable = true; });
        bindToolbarSort(track);
      });
      applyToolbarOrder();
    }
    discover();
    if (toolbarSortingInitialized) return;
    toolbarSortingInitialized = true;
    // 只观察宿主挂载区的子节点；排序无变化时不写 DOM，避免观察循环。
    var observer = new MutationObserver(discover);
    var composer = document.querySelector('.composer');
    if (composer) observer.observe(composer, { childList: true, subtree: true });
    // 同步捕获任意模块打开的浮层，及时撤销未到期的长按。
    new MutationObserver(function () {
      if (hasAnyOpenPopupOrModal()) cancelToolbarHolds();
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'aria-expanded'] });
    document.addEventListener('click', cancelToolbarHolds, true);
    window.addEventListener('DOMContentLoaded', discover, { once: true });
  }

  var deferredInstallPrompt = null;
  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault(); deferredInstallPrompt = event;
  });
  function updateFullscreenButton() {
    var button = document.getElementById('mobile-fullscreen-btn');
    if (!button) return;
    var standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    var fullscreen = !!document.fullscreenElement || window.matchMedia('(display-mode: fullscreen)').matches;
    button.hidden = !window.matchMedia('(max-width: 768px)').matches || (standalone && !document.fullscreenElement) || (fullscreen && !document.fullscreenElement);
    button.title = document.fullscreenElement ? '退出全屏' : '全屏模式';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(!!document.fullscreenElement));
  }
  function initMobileFullscreen() {
    var button = document.getElementById('mobile-fullscreen-btn');
    if (!button) return;
    async function installFallback() {
      if (deferredInstallPrompt) {
        var prompt = deferredInstallPrompt; deferredInstallPrompt = null;
        await prompt.prompt(); await prompt.userChoice;
      } else {
        // 单步安装指引，不在常驻界面堆砌说明。
        await window.showAppAlert('点击浏览器菜单 → 添加到主屏幕，从桌面图标打开即可永久隐藏上下地址栏');
      }
    }
    button.addEventListener('click', async function () {
      try {
        if (document.fullscreenElement && document.exitFullscreen) await document.exitFullscreen();
        else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
        else await installFallback();
      } catch (error) {
        showToast('全屏不可用');
        try { await installFallback(); } catch (installError) { showToast('安装未完成'); }
      }
      updateFullscreenButton();
    });
    document.addEventListener('fullscreenchange', updateFullscreenButton);
    window.addEventListener('appinstalled', function () { deferredInstallPrompt = null; updateFullscreenButton(); });
    ['(display-mode: standalone)', '(display-mode: fullscreen)'].forEach(function (query) {
      var media = window.matchMedia(query);
      if (media.addEventListener) media.addEventListener('change', updateFullscreenButton);
    });
    updateFullscreenButton();
  }

  ['desktop', 'mobile'].forEach(function (device) {
    var slider = document.getElementById('setting-chat-font-size-' + device);
    if (!slider) return;
    slider.addEventListener('input', function () {
      var key = device === 'desktop' ? 'chatFontSizeDesktop' : 'chatFontSizeMobile';
      settingsDraft[key] = normalizeChatFontSize(slider.value, device === 'desktop' ? 15 : 14);
      var label = document.getElementById(slider.id + '-val');
      if (label) label.textContent = settingsDraft[key] + 'px';
      applyChatFontSize(settingsDraft);
      autoGrowInput();
    });
  });
  var fontResizeTimer;
  window.addEventListener('resize', function () {
    clearTimeout(fontResizeTimer);
    fontResizeTimer = setTimeout(function () {
      applyChatFontSize(els.modal && els.modal.classList.contains('show') ? settingsDraft : config);
      updateFullscreenButton();
    }, 100);
  });

  // 模块稍后创建原自动重试工具栏，仅将消息多选入口接入同一行右端。
  var msgBatchToggle = document.getElementById('msg-batch-toggle-btn');
  var composer = document.querySelector('.composer');
  if (msgBatchToggle && composer) {
    var retryToolbarObserver = new MutationObserver(function () {
      var retryToolbar = composer.querySelector('.auto-retry-toolbar');
      if (!retryToolbar) return;
      retryToolbar.appendChild(msgBatchToggle);
      retryToolbarObserver.disconnect();
    });
    retryToolbarObserver.observe(composer, { childList: true });
  }
  var msgBatchBindings = {
    'msg-batch-toggle-btn': function () { setMsgBatchMode(!isMsgBatchMode); },
    'msg-batch-select-all': selectAllMsgBatch,
    'msg-batch-select-to-bottom': selectMsgBatchToBottom,
    'msg-batch-delete-btn': deleteSelectedMessages,
    'msg-batch-done-btn': function () { setMsgBatchMode(false); }
  };
  Object.keys(msgBatchBindings).forEach(function (id) {
    var button = document.getElementById(id);
    if (button) button.addEventListener('click', msgBatchBindings[id]);
  });
  if (els.chatArea) els.chatArea.addEventListener('click', handleMsgBatchClick, true);
  if (els.cfgSyncPlatform) els.cfgSyncPlatform.addEventListener('change', function () {
    updateSyncProviderFields();
    if (settingsDraft.sync) settingsDraft.sync.syncPlatform = els.cfgSyncPlatform.value;
  });
  if (document.getElementById('sync-s3-fields')) document.getElementById('sync-s3-fields').addEventListener('input', function () {
    if (!settingsDraft.sync) return;
    S3_CONFIG_FIELDS.forEach(function (key) { settingsDraft.sync[key] = document.getElementById(s3FieldId(key)).value.trim(); });
  });
  /* ================= 事件绑定 ================= */

  function bindEvents() {
    // 捕获阶段先同步滑块和百分比，后续委托读取同一份规范值。
    document.addEventListener('input', syncOpacityControl, true);
    document.addEventListener('change', syncOpacityControl, true);
    window.addEventListener('resize', positionQuickParamsPanel);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', positionQuickParamsPanel);
      window.visualViewport.addEventListener('scroll', positionQuickParamsPanel);
    }
    document.querySelector('label[for="sc-background-file"]').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); document.getElementById('sc-background-file').click(); }
    });
    // 密码框「小眼睛」：点击切换明文 / 密文（API Key 与云同步 Token）
    if (els.passwordToggles && els.passwordToggles.length) {
      Array.prototype.forEach.call(els.passwordToggles, function (btn) {
        btn.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          togglePasswordVisibility(btn);
        });
      });
    }

    // 顶部主题切换
    if (els.themeToggleBtn) {
      els.themeToggleBtn.addEventListener('click', toggleTheme);
    }
    // 发送按钮
    window.addEventListener('mychat-memory-task-changed', syncStreamingUiState);
    window.addEventListener('mychat-memory-task-aborted', function (event) {
      stopChannelGeneration(event.detail.sessionId, event.detail.subChatId);
    });
    if (els.sendBtn) {
      els.sendBtn.addEventListener('click', function () {
        if (updateSendButtonState()) {
          var session = getCurrentSession();
          if (session) stopChannelGeneration(session.id, getActiveSubChatId(session));
          return;
        }
        sendMessage();
      });
    }

    // 输入框：自动增高 + 回车发送
    if (els.input) {
      els.input.addEventListener('input', function (event) {
        autoGrowInput();
        saveInputDraft();
        if (!event.isComposing) window.MyChatWorkflows?.mentionInput(els.input);
      });

      els.input.addEventListener('keydown', function (e) {
        if (window.MyChatWorkflows?.mentionKey(e)) return;
        if (e.key !== 'Enter') return;
        // 中文输入法选词时的回车不触发发送
        if (e.isComposing || e.keyCode === 229) return;

        // 手机端（粗指针设备）回车保持换行行为
        var isTouchDevice =
          window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
        if (isTouchDevice) return;

        // Shift + Enter 换行
        if (e.shiftKey) return;

        e.preventDefault();
        sendMessage();
      });
    }

    // 消息区：四大操作（复制 / 修改 / 重新回复 / 删除）事件委托
    if (els.chatArea) {
      els.chatArea.addEventListener('click', handleMessageAction);
      els.chatArea.addEventListener('copy', handleChatSelectionCopy);
      // 触摸屏（无悬浮能力）：点击气泡切换操作栏显示
      els.chatArea.addEventListener('click', toggleActionsOnTouch);
      // 智能跟随滚动：监听用户滚动，判断是否需要暂停自动跟随
      els.chatArea.addEventListener('scroll', handleChatScroll, { passive: true });
      els.chatArea.addEventListener('wheel', function (e) {
        if (e.deltaY < 0) {
          userScrolledUp = true;
          els.chatArea._lastScrollTop = els.chatArea.scrollTop;
        }
      }, { passive: true });
      initResizeScrollAnchor();
    }

    // 底部快捷模型切换器：点击按钮展开 / 收起上弹面板
    if (els.quickModelBtn) {
      els.quickModelBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleQuickModelPanel();
      });
    }

    // 面板内点击：分组标题切换折叠，模型项则立即切换模型
    if (els.quickModelPanel) {
      els.quickModelPanel.addEventListener('click', function (e) {
        var target = e.target;

        var groupBtn = target.closest ? target.closest('[data-qm-group]') : null;
        if (groupBtn) {
          e.stopPropagation();
          toggleQuickGroup(groupBtn.getAttribute('data-qm-group'));
          return;
        }

        var itemBtn = target.closest ? target.closest('[data-qm-model]') : null;
        if (itemBtn) {
          e.stopPropagation();
          selectQuickModel(
            itemBtn.getAttribute('data-qm-provider'),
            itemBtn.getAttribute('data-qm-model')
          );
        }
      });
    }

    // 底部「参数」：展开 / 收起当前对话参数面板
    if (els.quickParamsBtn) {
      els.quickParamsBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleQuickParamsPanel();
      });
    }

    window.addEventListener('mychat-agent-todo-changed', function (e) {
      if (e.detail === window.MyChat.getActiveSubChatForAgent()) refreshMemoryContext();
    });
    // 面板内任意输入或开关变化：实时自动保存到当前会话
    if (els.quickParamsPanel) {
      ['input', 'change'].forEach(function (evtName) {
        els.quickParamsPanel.addEventListener(evtName, function (e) {
          if (!e.target || e.target === els.quickParamsPanel) return;
          if (e.target.id === 'qp-todo-enabled') {
            if (e.type === 'change') {
              var agent = window.MyChatAgent;
              var sub = window.MyChat.getActiveSubChatForAgent();
              if (!agent || !agent.setTodoEnabled(sub, e.target.checked)) {
                e.target.checked = !!(sub && sub.todoEnabled === true);
                showToast('待办设置保存失败');
              }
            }
            return;
          }
          // 开关只在 change 时提交，避免 input / change 重复持久化。
          if (e.target === els.qpAntiTruncate && e.type !== 'change') return;
          if (e.target === els.qpDynamicContext) {
            if (e.type === 'change') handleDynamicContextToggle(e.target).then(function () { handleQuickParamsInput(); });
            return;
          }
          handleQuickParamsInput(e);
        });
      });
      els.quickParamsPanel.addEventListener('click', function (e) {
        e.stopPropagation();
      });
    }

    if (els.qpResetBtn) {
      els.qpResetBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        resetQuickParams();
      });
    }

    // 设置弹窗内「默认对话参数」页签：仅保留「恢复全空默认」（只清表单，不写库）
    if (els.resetChatParamsBtn) {
      els.resetChatParamsBtn.addEventListener('click', resetChatParamsForm);
    }

    // 点击空白处收起各浮层（面板内部点击已阻止冒泡）
    document.addEventListener('click', function (e) {
      // 顶部 #0 一站式预设控制台：点击其外部才收起
      // 子弹窗（小模块编辑 / 合并预览）打开期间必须保持下拉展开
      var subModalOpen =
        (els.moduleEditModal && els.moduleEditModal.classList.contains('show')) ||
        (els.presetMergedModal && els.presetMergedModal.classList.contains('show')) ||
        !!document.querySelector('.app-dialog-overlay:not([hidden])');
      if (
        topPresetOpen &&
        els.topPresetWrap &&
        !subModalOpen &&
        // 关闭后 show 已移除，仍按事件来源豁免子弹窗的整条点击路径。
        !(els.moduleEditModal && (els.moduleEditModal.contains(e.target) ||
          (e.composedPath && e.composedPath().indexOf(els.moduleEditModal) >= 0))) &&
        !els.topPresetWrap.contains(e.target) &&
        !(e.composedPath && e.composedPath().indexOf(els.topPresetWrap) >= 0) &&
        !e.target.closest('.preset-picker-menu, .feature-help-overlay, .app-dialog-overlay') &&
        !(e.composedPath && e.composedPath().some(function (node) {
          return node.classList && (node.classList.contains('app-dialog-overlay') || node.classList.contains('preset-picker-menu'));
        }))
      ) {
        closeTopPresetDropdown();
      }

      // 输入区左侧自适应工具箱
      if (els.inputToolboxPanel && !els.inputToolboxPanel.hidden) {
        var inToolbox =
          (els.inputToolboxBtn && els.inputToolboxBtn.contains(e.target)) ||
          els.inputToolboxPanel.contains(e.target);
        if (!inToolbox) closeInputToolbox();
      }

      // 消息角落扩展菜单（点击菜单自身时不收起）
      if (!e.target.closest || !e.target.closest('.msg-corner')) closeAllCornerMenus();

      if (els.quickParams && els.quickParamsPanel && !els.quickParamsPanel.hidden) {
        if (!els.quickParams.contains(e.target)) closeQuickParamsPanel();
      }

      if (!els.quickModelPicker) return;
      if (els.quickModelPanel && els.quickModelPanel.hidden) return;
      if (els.quickModelPicker.contains(e.target)) return;
      closeQuickModelPanel();
    });

    // 参数输入与软键盘高度变化不收起面板；仅宽度变化时处理错位。
    var lastQuickPanelWinWidth = window.innerWidth;
    window.addEventListener('resize', function () {
      const widthChanged = Math.abs(window.innerWidth - lastQuickPanelWinWidth) >= 2;
      lastQuickPanelWinWidth = window.innerWidth;
      const quickParamsPanel = els.quickParamsPanel;
      const activeInQuickPanel = !!(quickParamsPanel && document.activeElement && quickParamsPanel.contains(document.activeElement));
      if (!activeInQuickPanel && widthChanged) closeQuickParamsPanel();
      closeQuickModelPanel();
    });
    if (els.chatArea) {
      els.chatArea.addEventListener('scroll', function () {
        if (window.isResizingWindow || (els.quickParamsPanel && document.activeElement &&
            els.quickParamsPanel.contains(document.activeElement))) return;
        closeQuickParamsPanel();
        closeQuickModelPanel();
      }, { passive: true });
    }

    // 设置弹窗：左侧选项卡切换（事件委托，后续新增选项卡无需改代码）
    if (els.settingsNav) {
      els.settingsNav.addEventListener('click', function (e) {
        var tab = e.target.closest ? e.target.closest('.settings-tab') : null;
        if (!tab) return;
        switchSettingsTab(tab.getAttribute('data-tab'));
      });
    }

    // 侧边栏：新建对话（主会话）
    if (els.newChatBtn) {
      els.newChatBtn.addEventListener('click', function () {
        var sourcePreset = getCurrentSessionPreset();
        createSession(true);
        // 仅用户新建路径继承带开场白的预设，启动补建与角色卡导入保持原行为。
        if (sourcePreset && typeof sourcePreset.firstMessage === 'string' && sourcePreset.firstMessage.trim()) {
          window.MyChat.setCurrentPreset(sourcePreset.id);
        }
        closeSidebar();
        if (els.input) els.input.focus();
      });
    }

    // 侧边栏：收藏夹折叠 / 切换 / 收藏 / 角色设置 / 删除（事件委托）
    if (els.sessionList) {
      els.sessionList.addEventListener('click', function (e) {
        if (sessionDragId || Date.now() < sessionDragClickUntil) { e.preventDefault(); return; }
        var batchButton = e.target.closest ? e.target.closest('[data-batch-action]') : null;
        if (batchButton && batchButton.closest('[data-batch-kind="sessions"]')) {
          e.stopPropagation();
          if (batchButton.dataset.batchAction === 'toggle') { els.sessionList.classList.toggle('batch-selecting'); if (!els.sessionList.classList.contains('batch-selecting')) selectedSessionIds.clear(); }
          else if (batchButton.dataset.batchAction === 'all') selectAllInSet(selectedSessionIds, sessions.map(function (s) { return s.id; }));
          else if (batchButton.dataset.batchAction === 'delete') { void deleteSelectedSessions(); return; }
          renderSessionList(); return;
        }
        var batchCheck = e.target.closest ? e.target.closest('[data-batch-select="session"]') : null;
        if (batchCheck) { e.stopPropagation(); var sid = batchCheck.closest('.session-item').getAttribute('data-id'); batchCheck.checked ? selectedSessionIds.add(sid) : selectedSessionIds.delete(sid); renderSessionList(); return; }
        // ① 分组标题：收藏夹折叠 / 展开（仅收藏夹分组可折叠）
        var groupHead = e.target.closest ? e.target.closest('.session-group-head') : null;
        if (groupHead && groupHead.getAttribute('data-role') === 'toggle-group') {
          pinnedCollapsed = !pinnedCollapsed;
          renderSessionList();
          return;
        }

        var item = e.target.closest ? e.target.closest('.session-item') : null;
        if (!item) return;

        var id = item.getAttribute('data-id');
        if (!id) return;

        // ② 收藏（置顶）切换
        var pinBtn = e.target.closest ? e.target.closest('[data-role="pin"]') : null;
        if (pinBtn) {
          e.stopPropagation();
          var pinSession = getSession(id);
          if (pinSession) {
            pinSession.pinned = pinSession.pinned !== true;
            pinSession.updatedAt = Date.now();
            persistSessions();
            flushSave();
            touchLastModified();
            scheduleCloudUpload();
            renderSessionList();
            showToast(pinSession.pinned ? '已加入收藏夹' : '已取消收藏');
          }
          return;
        }

        // ③ 角色与对话设置
        var charBtn = e.target.closest ? e.target.closest('[data-role="char"]') : null;
        if (charBtn) {
          e.stopPropagation();
          openSessionCharModal(id);
          return;
        }

        // ④ 删除会话
        var delBtn = e.target.closest ? e.target.closest('[data-role="delete"]') : null;
        if (delBtn) {
          e.stopPropagation();
          deleteSession(id);
          return;
        }

        selectSession(id);
      });
    }

    // 导入角色卡（PNG 内嵌卡 / JSON 卡）
    if (els.btnImportCharcard) {
      els.btnImportCharcard.addEventListener('click', importCharcardFlow);
    }

    // ===== 角色与对话设置弹窗 =====
    document.getElementById('sc-background-url').addEventListener('input', function () {
      backgroundDraftRevision++;
      backgroundUploadPending = false;
      backgroundImageDraft = this.value.trim();
      refreshBackgroundPreview();
    });
    document.getElementById('sc-background-clear').addEventListener('click', function () {
      backgroundDraftRevision++;
      backgroundUploadPending = false;
      backgroundImageDraft = '';
      document.getElementById('sc-background-url').value = '';
      document.getElementById('sc-background-file').value = '';
      refreshBackgroundPreview();
    });
    document.getElementById('sc-background-file').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      if (!file) return;
      var revision = ++backgroundDraftRevision;
      var owner = getSession(charModalSessionId);
      backgroundUploadPending = true;
      try {
        var data = await compressBackgroundFile(file);
        if (revision !== backgroundDraftRevision || getSession(charModalSessionId) !== owner) return;
        backgroundImageDraft = data;
        document.getElementById('sc-background-url').value = '';
        refreshBackgroundPreview();
      } catch (error) {
        if (revision === backgroundDraftRevision) showToast(error.message || '图片处理失败');
      } finally {
        if (revision === backgroundDraftRevision) { backgroundUploadPending = false; this.value = ''; }
      }
    });
    if (els.sessionCharClose) {
      els.sessionCharClose.addEventListener('click', closeSessionCharModal);
    }
    if (els.sessionCharCancel) {
      els.sessionCharCancel.addEventListener('click', closeSessionCharModal);
    }
    if (els.sessionCharSave) {
      els.sessionCharSave.addEventListener('click', saveSessionCharSettings);
    }
    // 头像本地图片：选中后立即压缩为 128x128 草稿并刷新预览（点保存才写入）
    if (els.scCharAvatarFile) {
      els.scCharAvatarFile.addEventListener('change', function () {
        var file = this.files && this.files[0];
        if (!file) return;
        compressAvatarFile(file, function (dataUrl) {
          if (!dataUrl) return;
          charAvatarDraft = dataUrl;
          if (els.scCharAvatarUrl) els.scCharAvatarUrl.value = '';
          refreshCharModalPreview();
        });
      });
    }
    if (els.scUserAvatarFile) {
      els.scUserAvatarFile.addEventListener('change', function () {
        var file = this.files && this.files[0];
        if (!file) return;
        compressAvatarFile(file, function (dataUrl) {
          if (!dataUrl) return;
          userAvatarDraft = dataUrl;
          if (els.scUserAvatarUrl) els.scUserAvatarUrl.value = '';
          refreshCharModalPreview();
        });
      });
    }
    if (els.scCharAvatarClear) {
      els.scCharAvatarClear.addEventListener('click', function () {
        charAvatarDraft = '';
        if (els.scCharAvatarUrl) els.scCharAvatarUrl.value = '';
        if (els.scCharAvatarFile) els.scCharAvatarFile.value = '';
        refreshCharModalPreview();
      });
    }
    if (els.scUserAvatarClear) {
      els.scUserAvatarClear.addEventListener('click', function () {
        userAvatarDraft = '';
        if (els.scUserAvatarUrl) els.scUserAvatarUrl.value = '';
        if (els.scUserAvatarFile) els.scUserAvatarFile.value = '';
        refreshCharModalPreview();
      });
    }
    // 头像 URL 输入：实时更新草稿与预览
    if (els.scCharAvatarUrl) {
      els.scCharAvatarUrl.addEventListener('input', function () {
        charAvatarDraft = this.value.trim();
        refreshCharModalPreview();
      });
    }
    if (els.scUserAvatarUrl) {
      els.scUserAvatarUrl.addEventListener('input', function () {
        userAvatarDraft = this.value.trim();
        refreshCharModalPreview();
      });
    }
    // 名称输入：实时刷新首字徽章
    if (els.scCharNameInput) {
      els.scCharNameInput.addEventListener('input', refreshCharModalPreview);
    }
    if (els.scUserNameInput) {
      els.scUserNameInput.addEventListener('input', refreshCharModalPreview);
    }
    // 将开场白重置到当前空对话 #1 楼
    if (els.scApplyFirstMessage) {
      els.scApplyFirstMessage.addEventListener('click', function () {
        var session = getSession(charModalSessionId) || getCurrentSession();
        if (!session) return;
        var text = els.scFirstMessageInput ? els.scFirstMessageInput.value.trim() : '';
        if (!text) {
          showToast('请先填写角色开场白');
          return;
        }
        if (!isSessionEmpty(session)) {
          showToast('当前对话已有用户发言，为避免误删记录不能覆盖 #1 楼');
          return;
        }
        if (applyFirstMessageToSession(session, text)) {
          persistSessions();
          syncActiveSubMessages(session);
          flushSave();
          touchLastModified();
          if (isCurrentSession(session, getActiveSubChatId(session))) renderMessages();
          renderSessionList();
          showToast('开场白已写入 #1 楼');
        }
      });
    }

    // ===== 世界书触发明细弹窗 =====
    if (els.wbDetailClose) {
      els.wbDetailClose.addEventListener('click', closeWbTriggeredDetail);
    }
    if (els.wbDetailDone) {
      els.wbDetailDone.addEventListener('click', closeWbTriggeredDetail);
    }
    // 世界书与记忆库胶囊复用明细弹窗。
    if (els.chatArea) {
      els.chatArea.addEventListener('click', function (e) {
        var badge = e.target.closest ? e.target.closest('.wb-trigger-badge') : null;
        if (!badge) return;
        e.stopPropagation();
        var idx = parseInt(badge.getAttribute('data-msg-index'), 10);
        if (isFinite(idx) && idx >= 0) openWbTriggeredDetail(idx, badge.classList.contains('mem-doc-badge'));
      });
    }
    // 明细列表：点击条目头展开 / 收起内容
    if (els.wbDetailList) {
      els.wbDetailList.addEventListener('click', function (e) {
        var head = e.target.closest ? e.target.closest('[data-role="toggle-detail"]') : null;
        if (!head) return;
        var card = head.closest('.wb-detail-item');
        if (!card) return;
        var isOpen = card.classList.toggle('is-open');
        head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      });
    }

    // ===== 预设小模块：角色作用方式切换时显示 / 隐藏预输入保留选项 =====
    if (els.moduleRoleSelect) {
      els.moduleRoleSelect.addEventListener('change', function () {
        syncPrefillOptionVisibility(this.value);
      });
    }

    // 手机端汉堡菜单：展开 / 收起抽屉
    if (els.menuBtn) {
      els.menuBtn.addEventListener('click', function () {
        if (!isMobileView()) {
          var collapsed = !els.sidebar.classList.contains('sidebar-collapsed');
          try { localStorage.setItem(DESKTOP_SIDEBAR_KEY, String(collapsed)); }
          catch (error) { showToast('侧栏状态保存失败'); return; }
          els.sidebar.classList.toggle('sidebar-collapsed', collapsed);
          syncSidebarToggle();
          return;
        }
        if (els.sidebar && els.sidebar.classList.contains('open')) {
          closeSidebar();
        } else {
          openSidebar();
        }
      });
    }

    // 点击遮罩层收起抽屉
    if (els.sidebarMask) {
      els.sidebarMask.addEventListener('click', closeSidebar);
    }

    // 窗口尺寸变化：回到宽屏时清除抽屉状态，避免出现半屏残留
    window.addEventListener('resize', function () {
      if (!isMobileView()) closeSidebar();
      syncSidebarToggle();
    });

    // 设置弹窗
    if (els.settingsBtn) {
      els.settingsBtn.addEventListener('click', openSettings);
    }
    if (els.saveBtn) {
      els.saveBtn.addEventListener('click', saveSettings);
    }
    if (els.cancelBtn) {
      els.cancelBtn.addEventListener('click', closeSettings);
    }

    // 渠道管理：切换 / 新增 / 删除
    if (els.providerSelect) {
      els.providerSelect.addEventListener('change', function () {
        selectProvider(els.providerSelect.value);
      });
    }
    if (els.addProviderBtn) {
      els.addProviderBtn.addEventListener('click', addProvider);
    }
    if (els.delProviderBtn) {
      els.delProviderBtn.addEventListener('click', deleteProvider);
    }
    if (els.testConnBtn) {
      els.testConnBtn.addEventListener('click', function () {
        testProviderConnection();
      });
    }

    // 手动添加模型
    if (els.addModelBtn) {
      els.addModelBtn.addEventListener('click', addModelManually);
    }
    if (els.newModelId) {
      els.newModelId.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        addModelManually();
      });
    }

    // 模型列表：点击 × 移除模型（事件委托）
    if (els.modelList) {
      els.modelList.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('.model-item-remove') : null;
        if (!btn) return;
        var modelId = btn.getAttribute('data-model-id');
        if (modelId) removeModelFromProvider(modelId);
      });
    }

    // 自动拉取：打开面板 / 搜索过滤 / 关闭 / 点击添加
    if (els.fetchModelsBtn) {
      els.fetchModelsBtn.addEventListener('click', function () {
        fetchProviderModels();
      });
    }
    if (els.fetchSearch) {
      els.fetchSearch.addEventListener('input', renderFetchedList);
    }
    if (els.fetchCloseBtn) {
      els.fetchCloseBtn.addEventListener('click', hideFetchPanel);
    }
    if (els.fetchList) {
      els.fetchList.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('.fetch-item') : null;
        if (!btn || btn.disabled) return;
        var modelId = btn.getAttribute('data-model-id');
        var fetchedModel = fetchedModels.find(function (model) { return model.id === modelId; });
        if (!fetchedModel) return;

        var provider = getEditingProvider();
        if (!provider) return;
        if (findProviderModel(provider, modelId)) return;

        provider.models.push({
          id: modelId,
          alias: '',
          inputPrice: '',
          cachePrice: '',
          outputPrice: '',
          visionSupport: fetchedModel.visionSupport
        });
        renderModelList();
        renderFetchedList();
        syncEditingProviderFields();
      });
    }

    // 渠道输入框改动时同步回草稿，避免直接切换渠道丢失输入
    [els.providerName, els.cfgBaseUrl, els.cfgApiKey].forEach(function (input) {
      if (!input) return;
      input.addEventListener('change', syncEditingProviderFields);
    });

    ['btn-cloud-upload', 'btn-cloud-pull'].forEach(function (id) {
      var button = document.getElementById(id);
      if (button) button.addEventListener('click', function () {
        manualCloudSync(id === 'btn-cloud-upload' ? 'push' : 'pull');
      });
    });
    initCloudHistoryUi();
    document.getElementById('cfg-cloud-history-pause-cleanup').addEventListener('change', function (event) {
      var previous = config.cloudHistoryPauseCleanup;
      config.cloudHistoryPauseCleanup = event.target.checked;
      if (!persistConfig(true)) {
        config.cloudHistoryPauseCleanup = previous;
        event.target.checked = previous === true;
        showToast('配置保存失败');
      }
    });
    document.getElementById('cfg-auto-sync').addEventListener('change', function (event) {
      config.autoSync = event.target.checked;
      window.MyChatCloudSync.cancelScheduledUpload();
      persistConfig(true);
    });

    // 顶部按钮打开云端面板，由用户明确选择推送或拉取。
    if (els.syncStatusBtn) {
      els.syncStatusBtn.addEventListener('click', function () {
        openSettings();
        var tab = document.querySelector('.settings-tab[data-tab="sync"], .settings-tab[data-pane="sync"]');
        if (tab) tab.click();
      });
    }

    // 全局 app-dialogs 守卫校验按下、松开、点击后，才允许遮罩关闭。
    if (els.modal) {
      els.modal.addEventListener('click', function (e) {
        if (e.target === els.modal) closeSettings();
      });
    }

    // Esc 关闭弹窗 / 侧边栏抽屉；Ctrl + S（Cmd + S）保存设置
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        if (els.modal && els.modal.classList.contains('show')) {
          e.preventDefault();
          saveSettings();
        }
        return;
      }
      if (e.key !== 'Escape') return;

      // 小模块编辑窗口优先关闭（内部修改一律不保存）
      if (els.moduleEditModal && els.moduleEditModal.classList.contains('show')) {
        closeModuleEditModal();
        return;
      }

      // 预设管理弹窗
      if (els.presetModal && els.presetModal.classList.contains('show')) {
        closePresetModal();
        return;
      }

      // 内部对话管理弹窗
      if (els.subchatModal && els.subchatModal.classList.contains('show')) {
        closeSubChatModal();
        return;
      }

      // 预设合并效果预览弹窗
      if (els.presetMergedModal && els.presetMergedModal.classList.contains('show')) {
        closeMergedPreview();
        return;
      }

      // 顶部 #0 一站式预设控制台下拉
      if (topPresetOpen) {
        closeTopPresetDropdown();
        return;
      }

      // 输入区左侧工具箱
      if (els.inputToolboxPanel && !els.inputToolboxPanel.hidden) {
        closeInputToolbox();
        return;
      }

      // 优先收起底部浮层（参数面板 / 模型面板）
      if (els.quickParamsPanel && !els.quickParamsPanel.hidden) {
        closeQuickParamsPanel();
        return;
      }

      if (els.quickModelPanel && !els.quickModelPanel.hidden) {
        closeQuickModelPanel();
        return;
      }

      if (els.modal && els.modal.classList.contains('show')) {
        closeSettings();
      } else if (els.sidebar && els.sidebar.classList.contains('open')) {
        closeSidebar();
      }
    });

    // 弹窗内输入框按 Enter 直接保存（下拉框不参与）
    [
      els.cfgBaseUrl,
      els.cfgApiKey,
      els.cfgSyncToken,
      els.cfgGistId
    ].forEach(function (input) {
      if (!input) return;
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveSettings();
        }
      });
    });

    // 关闭设置弹窗时，若同步配置被清空则同步刷新顶部按钮状态
    if (els.cancelBtn) {
      els.cancelBtn.addEventListener('click', function () {
        renderSyncStatus();
      });
    }

    // ===== 系统提示词预设：顶部入口 + 管理弹窗 + 小模块编辑窗口 =====
    if (els.presetBtn) {
      els.presetBtn.addEventListener('click', openPresetModal);
    }
    if (els.presetCloseBtn) {
      els.presetCloseBtn.addEventListener('click', closePresetModal);
    }
    if (els.presetSelect) {
      els.presetSelect.addEventListener('change', function () {
        handlePresetSelectChange(els.presetSelect.value);
      });
    }
    if (els.presetNewBtn) {
      els.presetNewBtn.addEventListener('click', createPresetFlow);
    }
    if (els.presetRenameBtn) {
      els.presetRenameBtn.addEventListener('click', renamePresetFlow);
    }
    if (els.presetDeleteBtn) {
      els.presetDeleteBtn.addEventListener('click', deletePresetFlow);
    }
    if (els.presetAddModuleBtn) {
      els.presetAddModuleBtn.addEventListener('click', function () {
        var preset = getCurrentSessionPreset();
        if (!preset) return;
        openModuleEditModal(preset.id, null);
      });
    }

    // 顶部右上角对话搜索：输入即搜、范围切换、结果跳转与高亮
    window.MyChatSearch.bindSearchEvents();

    // 拖拽排序：容器级 dragover 只绑定一次
    if (els.presetModuleList) {
      els.presetModuleList.addEventListener('click', function (e) {
        var action = e.target.closest ? e.target.closest('[data-batch-action]') : null;
        if (action && action.closest('[data-batch-kind="modules"]')) { handleModuleBatchAction(action.dataset.batchAction); return; }
        var check = e.target.closest ? e.target.closest('[data-batch-select="module"]') : null;
        if (check) { var id = check.closest('[data-module-id]').getAttribute('data-module-id'); check.checked ? selectedModuleIds.add(id) : selectedModuleIds.delete(id); renderPresetModules(); if (topPresetOpen) renderTopPresetModules(); }
      });
      els.presetModuleList.addEventListener('dragover', handleModuleDragOver);
    }

    // 小模块编辑窗口：仅「保存」写入大预设，取消 / 关闭 / 遮罩点击一律丢弃修改
    if (els.moduleSaveBtn) {
      els.moduleSaveBtn.addEventListener('click', saveModuleFromEditor);
    }
    if (els.moduleCancelBtn) {
      els.moduleCancelBtn.addEventListener('click', closeModuleEditModal);
    }
    if (els.moduleEditClose) {
      els.moduleEditClose.addEventListener('click', closeModuleEditModal);
    }
    if (els.moduleDeleteBtn) {
      els.moduleDeleteBtn.addEventListener('click', deleteModuleFromEditor);
    }

    // 预设弹窗与小模块弹窗：遮罩点击关闭（按下与松开都落在遮罩层才生效）
    [
      [els.presetModal, closePresetModal],
      [els.moduleEditModal, closeModuleEditModal],
      [els.subchatModal, closeSubChatModal],
      [els.presetMergedModal, closeMergedPreview],
      [els.wbDetailModal, closeWbTriggeredDetail],
      [els.sessionCharModal, closeSessionCharModal]
    ].forEach(function (pair) {
      var modalEl = pair[0];
      var closeFn = pair[1];
      if (!modalEl) return;

      modalEl.addEventListener('click', function (e) {
        if (modalEl === els.moduleEditModal) e.stopPropagation();
        if (e.target === modalEl) {
          if (modalEl === els.moduleEditModal) closeFn(e); else closeFn();
        }
      });
    });

    // ===== 顶部 #0 一站式预设控制台：常驻入口 + 下拉面板 =====
    if (els.topPresetTrigger) {
      els.topPresetTrigger.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleTopPresetDropdown();
      });
    }
    if (els.topPresetDropdown) {
      els.topPresetDropdown.addEventListener('click', function (e) {
        e.stopPropagation();
        var control = e.target.closest ? e.target.closest('[data-batch-action]') : null;
        if (control && control.closest('[data-batch-kind="modules"]')) { handleModuleBatchAction(control.dataset.batchAction); return; }
        var check = e.target.closest ? e.target.closest('[data-batch-select="module"]') : null;
        if (check) { var id = check.closest('[data-module-id]').getAttribute('data-module-id'); check.checked ? selectedModuleIds.add(id) : selectedModuleIds.delete(id); renderPresetModules(); renderTopPresetModules(); return; }
      });
    }
    if (els.topPresetSelect) {
      els.topPresetSelect.addEventListener('change', function () {
        handlePresetSelectChange(els.topPresetSelect.value);
      });
    }
    if (els.tpNewBtn) {
      els.tpNewBtn.addEventListener('click', createPresetFlow);
    }
    if (els.tpRenameBtn) {
      els.tpRenameBtn.addEventListener('click', renamePresetFlow);
    }
    if (els.tpDeleteBtn) {
      els.tpDeleteBtn.addEventListener('click', deletePresetFlow);
    }
    if (els.tpAddModuleBtn) {
      els.tpAddModuleBtn.addEventListener('click', function () {
        var preset = getCurrentSessionPreset();
        if (!preset) return;
        openModuleEditModal(preset.id, null);
      });
    }
    if (els.tpPreviewBtn) {
      els.tpPreviewBtn.addEventListener('click', openMergedPreview);
    }
    // 拖拽排序：顶部小模块列表容器级 dragover 只绑定一次
    if (els.tpModuleList) {
      els.tpModuleList.addEventListener('dragover', handleTopModuleDragOver);
    }

    // 合并效果预览：一键复制 / 关闭
    if (els.presetMergedCopy) {
      els.presetMergedCopy.addEventListener('click', function () {
        var text = els.presetMergedContent ? els.presetMergedContent.textContent : '';
        copyText(text, function (ok) {
          els.presetMergedCopy.textContent = ok ? '已复制' : '复制失败';
          setTimeout(function () {
            els.presetMergedCopy.textContent = '一键复制';
          }, 1500);
        });
      });
    }
    if (els.presetMergedClose) {
      els.presetMergedClose.addEventListener('click', closeMergedPreview);
    }
    if (els.presetMergedDone) {
      els.presetMergedDone.addEventListener('click', closeMergedPreview);
    }

    // 本地全量备份复用云同步的打包、规范化与恢复入口
    document.getElementById('btn-export-all-backup').addEventListener('click', function () {
      try {
        if (!flushSave()) throw new Error('存储写入失败，已取消导出');
        var backup = { _backupType: 'mychat_full_backup', version: 2, exportedAt: Date.now(), data: buildCloudPayload() };
        var now = new Date();
        var pad = function (n) { return String(n).padStart(2, '0'); };
        var stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes());
        var url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json;charset=utf-8' }));
        var link = document.createElement('a');
        link.href = url;
        link.download = 'mychat-backup-' + stamp + '.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      } catch (err) { void window.showAppAlert('导出失败：' + err.message); }
    });
    var backupInput = document.getElementById('input-import-all-backup');
    document.getElementById('btn-import-all-backup').addEventListener('click', function () { backupInput.click(); });
    backupInput.addEventListener('change', async function () {
      var file = backupInput.files[0];
      if (!file) return;
      try {
        if (document.getElementById('btn-send').disabled || document.getElementById('btn-send').textContent === '停止') throw new Error('请先停止正在生成的回复再恢复备份');
        var raw = JSON.parse(await file.text());
        var data = raw && raw._backupType === 'mychat_full_backup' ? raw.data : raw;
        if (!data || !Array.isArray(data.sessions)) throw new Error('备份格式无效：缺少会话数组');
        var parsed = parseCloudPayload(JSON.stringify(data));
        if (!parsed || parsed.sessions.length !== data.sessions.length) throw new Error('备份中含无效会话，已取消恢复');
        var beforeStats = collectRestoreStats(data);
        if (!await window.showAppConfirm('导入将覆盖本地数据。备份包含：' + formatRestoreStats(beforeStats) + '。继续？')) return;
        if (activeGenerationMap.size > 0) throw new Error('请等待回复结束');
        // applyCloudData 内部已经调用 applyCloudExtras，不重复恢复
        var afterStats = applyCloudData(parsed, { source: 'local' });
        if (window.MemorySummaryModule) window.MemorySummaryModule.refreshTokenMeter();
        var filteredCount = Math.max(0, beforeStats.messagesCount - afterStats.messagesCount);
        await window.showAppAlert('恢复成功：' + formatRestoreStats(afterStats) + '。\n导入前：' + formatRestoreStats(beforeStats) + (filteredCount ? '。\n已过滤 ' + filteredCount + ' 条非法空消息' : ''));
      } catch (err) { await window.showAppAlert('导入失败：' + err.message); }
      finally { backupInput.value = ''; }
    });

    // ===== 输入区左侧自适应工具箱 =====
    if (els.inputToolboxBtn) {
      els.inputToolboxBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleInputToolbox();
      });
    }
    if (els.inputToolboxPanel) {
      els.inputToolboxPanel.addEventListener('click', function (e) {
        e.stopPropagation();
        var item = e.target.closest ? e.target.closest('.toolbox-item') : null;
        if (!item) return;
        var tool = item.getAttribute('data-tool');
        closeInputToolbox();
        if (tool === 'subchats') openSubChatModal();
        if (tool === 'notes') window.MyChatNoteStore?.openModal();
      });
    }

    // ===== 内部对话管理弹窗 =====
    // 「+ 新建对话」统一收敛为容器级事件委托：
    // 1) 弹窗打开时列表由 renderSubChatList() 动态重绘，直接绑定按钮在重绘后会失效；
    // 2) 委托挂在弹窗容器上，只有一次监听，天然不会重复触发。
    if (els.subchatModal) {
      els.subchatModal.addEventListener('click', function (e) {
        var target = e.target;
        if (!target || !target.closest) return;
        var batchAction = target.closest('[data-batch-action]');
        if (batchAction && batchAction.closest('[data-batch-kind="subchats"]')) {
          e.preventDefault(); e.stopPropagation();
          var current = getCurrentSession();
          if (batchAction.dataset.batchAction === 'toggle') { els.subchatList.classList.toggle('batch-selecting'); if (!els.subchatList.classList.contains('batch-selecting')) selectedSubChatIds.clear(); }
          else if (batchAction.dataset.batchAction === 'all') selectAllInSet(selectedSubChatIds, current ? ensureSessionSubChats(current).map(function (s) { return s.id; }) : []);
          else if (batchAction.dataset.batchAction === 'delete') { void deleteSelectedSubChats(); return; }
          renderSubChatList(); return;
        }
        var batchCheck = target.closest('[data-batch-select="subchat"]');
        if (batchCheck) { e.stopPropagation(); var subId = batchCheck.closest('[data-sub-id]').getAttribute('data-sub-id'); batchCheck.checked ? selectedSubChatIds.add(subId) : selectedSubChatIds.delete(subId); renderSubChatList(); return; }
        if (target.closest('#subchat-new-btn')) {
          e.preventDefault();
          createSubChatFlow();
          return;
        }
        if (target.closest('#subchat-close')) {
          e.preventDefault();
          closeSubChatModal();
        }
      });
    }

    // 页面重新可见时保持滚动到底部，并顺带比对一次云端是否有新数据
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        captureInputDraft();
        flushSave();
        return;
      }
      scrollToBottom();

      requestForegroundCloudSync();
    });
    window.addEventListener('focus', requestForegroundCloudSync);
    window.addEventListener('pagehide', function () {
      captureInputDraft();
      flushSave();
    });
  }

  /* ================= 初始化 ================= */

  async function init() {
    // 跟随软键盘与可视视口，桌面端继续使用原有布局。
    function updateVisualViewport() {
      var viewport = window.visualViewport;
      document.documentElement.style.setProperty('--visual-height', (viewport ? viewport.height : window.innerHeight) + 'px');
      document.documentElement.style.setProperty('--app-vv-height', (viewport ? viewport.height : window.innerHeight) + 'px');
      document.documentElement.style.setProperty('--visual-top', (viewport ? viewport.offsetTop : 0) + 'px');
    }
    updateVisualViewport();
    window.addEventListener('resize', updateVisualViewport);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', updateVisualViewport);
      window.visualViewport.addEventListener('scroll', updateVisualViewport);
    }
    // Markdown 引擎：禁用 4 空格缩进代码块，避免正则产出的 HTML 被误当代码
    setupMarkdownEngine();
    // 酒馆兼容发送桥接器（状态栏按钮 directSend）
    window.MyChatHtmlSandbox.setupSillyTavernBridge();
    loadConfig();
    applyChatFontSize();
    initToolbarSorting();
    initMobileFullscreen();
    initOverlayHistory();
    // 全局默认对话参数：必须早于会话加载，新会话才能正确继承
    loadChatParams();
    // 渠道 / 模型：先迁移旧配置，再恢复上次选中的渠道与模型
    loadProviders();
    loadActiveTarget();
    loadSessions();
    // 模块化系统提示词预设库：早于首次渲染，保证顶部入口高亮状态正确
    loadPromptPresets();
    ensureLocalLastModified(); // 启动保护期间不补写全局时间戳

    // 主题 / 视图偏好：必须在首次渲染前应用，避免闪烁
    loadUiPrefs();
    applyUiPrefs();

    if (els.sidebar) els.sidebar.classList.toggle('sidebar-collapsed', localStorage.getItem(DESKTOP_SIDEBAR_KEY) === 'true');
    syncSidebarToggle();
    bindEvents();
    renderQuickModelSelect(); // 底部快捷选择器必须在首次渲染前就绪
    renderSessionList();
    renderMessages();
    refreshQuickParamsPanel(); // 首屏同步当前会话的参数按钮状态
    refreshPresetButtonState(); // 首屏同步顶部预设入口高亮状态
    refreshTopPresetUI(); // 首屏同步顶部 #0 一站式预设控制台的显示名与高亮
    restoreInputDraft();
    if (els.input) els.input.focus();

    // 本地迁移与巡检必须在启动锁内完成，不能抢在首次云端对表前刷新版本。
    if (window.MemorySummaryModule) window.MemorySummaryModule.migrateLegacyMemory();
    refreshMemoryContext();
    setSyncStatus('idle');

    // 每 30 秒刷新「已同步 (x 分钟前)」的相对时间
    setInterval(renderSyncStatus, 30 * 1000);

    // 初始化收尾：此后渠道 / 模型变更才允许刷新时间戳并触发自动上传
    isBooting = false;
    await syncWithCloud(true);
  }

  window.addEventListener('mychat-provider-defaults-ready', function () {
    if (isBooting) return; // 大容量历史预加载完成后由 loadProviders 合并，禁止抢先覆写。
    mergeBuiltinProviders(providers);
    persistProviders(true);
    renderQuickModelSelect();
  }, { once: true });
  var desktopHostOrigin = window.location.origin === 'http://127.0.0.1:19527';
  window.addEventListener('beforeunload', function (event) {
    if (desktopHostOrigin) {
      fetch('/__host_hide_window', { method: 'POST', keepalive: true }).catch(function () {});
      return;
    }
    if (pendingIdbWrites <= 0) return;
    event.preventDefault();
    event.returnValue = '';
  });
  window.MyChatStorageReady = preloadLargeStorage().then(async function () {
    await init();
  }).catch(function (error) {
    console.error('历史数据加载失败：', error);
    window.alert(error.message || '历史数据加载失败');
    throw error;
  });

  // 等所有模块的就绪回调完成后补绘首屏；动态加载时也走下一帧兜底。
  function scheduleReadyChatRender() {
    window.requestAnimationFrame(function () { MyChatBridge.refreshChatUI(); });
  }
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', scheduleReadyChatRender, { once: true });
  } else {
    scheduleReadyChatRender();
  }
})();
