(function () {
  'use strict';

  const host = window.MyChat;
  if (!host) return;
  const types = { ai_loop: 'AI 循环', context_inject: '上下文注入', note_write: '文档写入', main_ai_reply: '主 AI 回复', sub_workflow: '调用子技能' };
  const modes = { tool: '按需工具', fixed: '固定流水线' };
  const idPattern = /^[a-zA-Z0-9_-]{1,56}$/;
  const text = (value, limit = 24000) => typeof value === 'string' ? value.slice(0, limit) : '';
  const number = (value, min, max, fallback) => Number.isInteger(Number(value)) && Number(value) >= min && Number(value) <= max ? Number(value) : fallback;
  const mountIds = value => Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && idPattern.test(id)))].slice(0, 200) : [];
  const makeId = () => 'w_' + (window.crypto?.randomUUID?.() || Date.now().toString(36) + '_' + Math.random().toString(36).slice(2));
  const escapeXml = value => text(value).replace(/[&<>]/g, char => ({ '&': '&', '<': '<', '>': '>' })[char]);
  const stepName = step => step.label || types[step.type];

  function normalizeStep(step) {
    if (!step || !Object.hasOwn(types, step.type)) return null;
    const type = step.type;
    const note = () => ({ noteTitle: text(step.noteTitle, 200).trim(), scope: step.scope === 'global' ? 'global' : 'subchat' });
    if (type === 'ai_loop') return { type, label: text(step.label, 48), providerId: text(step.providerId, 128), modelId: text(step.modelId, 256),
      maxLoops: number(step.maxLoops, 1, 10, 1), notes: step.notes === true, template: text(step.template) };
    if (type === 'context_inject') return { type, source: step.source === 'note' ? 'note' : 'prev_output',
      tag: typeof step.tag === 'string' && /^[a-zA-Z_][\w.-]{0,47}$/.test(step.tag) ? step.tag : 'workflow_context', ...note() };
    if (type === 'note_write') return { type, ...note(), writeMode: step.writeMode === 'append' ? 'append' : 'replace', template: text(step.template) };
    if (type === 'main_ai_reply') return { type, template: text(step.template) };
    return { type, skillId: text(step.skillId, 56) };
  }

  function normalizeLibrary(value) {
    const ids = new Set(), titles = new Set(), library = [];
    if (!Array.isArray(value)) return library;
    for (const item of value.slice(0, 200)) {
      const title = text(item?.title, 80).trim();
      if (!item || typeof item.id !== 'string' || !idPattern.test(item.id) || ids.has(item.id) || !title || /[@\r\n]/.test(title) || titles.has(title)) continue;
      ids.add(item.id); titles.add(title);
      library.push({ id: item.id, title, description: text(item.description, 500), mode: item.mode === 'fixed' ? 'fixed' : 'tool',
        fixedTrigger: item.fixedTrigger === 'every_n_turns' ? 'every_n_turns' : 'every_turn', intervalTurns: number(item.intervalTurns, 1, 999, 5),
        steps: Array.isArray(item.steps) ? item.steps.slice(0, 40).map(normalizeStep).filter(Boolean) : [], updatedAt: Number(item.updatedAt) || 0 });
    }
    return library;
  }

  const listSkills = () => normalizeLibrary(host.getWorkflowData('workflows'));
  const getGlobalMounts = () => mountIds(host.getWorkflowData('workflowGlobalMounts'));
  const toolName = id => 'skill__' + id;

  function parseMentions(value, library = listSkills()) {
    const titles = [...library].sort((a, b) => b.title.length - a.title.length);
    const ids = new Set();
    for (const match of String(value || '').matchAll(/@/g)) {
      const pos = match.index;
      if (pos && /[a-zA-Z0-9_@]/.test(value[pos - 1])) continue;
      const skill = titles.find(item => value.startsWith(item.title, pos + 1) &&
        !/[\p{L}\p{N}_@]/u.test(value[pos + 1 + item.title.length] || ''));
      if (skill) ids.add(skill.id);
    }
    return [...ids];
  }

  function prepareTurn(sub, userInput, turnNumber) {
    const library = new Map(listSkills().map(skill => [skill.id, skill]));
    const forced = parseMentions(userInput, [...library.values()]);
    const all = new Set([...getGlobalMounts(), ...mountIds(sub?.workflowMounts), ...forced]);
    const fixed = [], tools = new Map();
    for (const id of all) {
      const skill = library.get(id);
      if (!skill) continue;
      if (skill.mode === 'tool') tools.set(toolName(id), skill);
      else if (forced.includes(id) || skill.fixedTrigger === 'every_turn' || turnNumber % skill.intervalTurns === 0) fixed.push(skill);
    }
    return { userInput, library, fixed, tools, priority: forced.map(toolName).filter(name => tools.has(name)) };
  }

  function getToolsSchema(turn) {
    return [...(turn?.tools || [])].map(([name, skill]) => ({ type: 'function', function: { name,
      description: [skill.title, skill.description].filter(Boolean).join('：'), parameters: { type: 'object', properties: {}, additionalProperties: false } } }));
  }

  function check(env) {
    if (env.signal?.aborted || env.valid?.() === false) throw new DOMException('技能运行已停止', 'AbortError');
  }

  function readNote(title, scope, env) {
    const note = window.MyChatNoteStore.readNote(title, scope, env.sub);
    return note?.content ?? null;
  }

  function renderTemplate(value, previous, env) {
    return text(value).replace(/\{\{(user_input|prev_output|note:[^{}\r\n]+)\}\}/g, (_, key) => {
      if (key === 'user_input') return env.turn.userInput;
      if (key === 'prev_output') return previous;
      const title = key.slice(5).trim();
      return title ? readNote(title, 'subchat', env) ?? readNote(title, 'global', env) ?? '' : '';
    }).slice(0, 32000);
  }

  const noteTools = [{ type: 'function', function: { name: 'read_note', description: '读取指定虚拟文档。', parameters: {
    type: 'object', properties: { title: { type: 'string' }, scope: { type: 'string', enum: ['subchat', 'global'] } }, required: ['title'], additionalProperties: false
  } } }];

  async function aiLoop(step, previous, env) {
    const messages = [{ role: 'user', content: renderTemplate(step.template, previous, env) || env.turn.userInput || '请处理当前任务。' }];
    for (let i = 0; i < step.maxLoops; i++) {
      check(env);
      const result = await env.ask(step, messages, step.notes && i + 1 < step.maxLoops ? noteTools : [], env.signal);
      check(env);
      const calls = result.tool_calls;
      if (!Array.isArray(calls) || !calls.length) return text(result.content, 32000);
      if (!step.notes || i + 1 >= step.maxLoops || calls.length > 8) throw new Error('文档工具已超限');
      messages.push({ role: 'assistant', content: result.content || null, tool_calls: calls });
      for (const call of calls) {
        const args = JSON.parse(call.function?.arguments || '{}');
        if (call.function?.name !== 'read_note' || !call.id || typeof args.title !== 'string' || !args.title.trim() ||
          ![undefined, 'subchat', 'global'].includes(args.scope)) throw new Error('文档工具参数无效');
        const content = readNote(args.title, args.scope || 'subchat', env);
        messages.push({ role: 'tool', tool_call_id: call.id, content: content === null ? '未找到文档' : text(content, 12000) });
      }
    }
    return previous;
  }

  async function runSkill(skill, env, state = { blocks: [], remaining: 200 }, depth = 1, ancestry = [], previous = '') {
    check(env);
    if (depth > 5 || ancestry.includes(skill.id)) throw new Error('技能嵌套超限或循环');
    for (const [index, step] of skill.steps.entries()) {
      check(env);
      if (--state.remaining < 0) throw new Error('技能总步数超限');
      env.progress?.(skill.title + ' · ' + (index + 1) + '/' + skill.steps.length + ' ' + stepName(step));
      switch (step.type) {
        case 'ai_loop': previous = await aiLoop(step, previous, env); break;
        case 'context_inject': {
          const source = step.source === 'note' ? readNote(step.noteTitle, step.scope, env) ?? '' : previous;
          const tag = step.tag;
          state.blocks.push('<' + tag + '>\n' + escapeXml(source) + '\n</' + tag + '>');
          break;
        }
        case 'note_write': {
          const content = renderTemplate(step.template, previous, env);
          window.MyChatNoteStore.writeNote(step.noteTitle, content, step.writeMode, undefined, step.scope, env.sub);
          previous = content;
          break;
        }
        case 'main_ai_reply':
          if (env.reply) previous = await env.reply(state.blocks, renderTemplate(step.template, previous, env));
          break;
        case 'sub_workflow': {
          const nested = env.turn.library.get(step.skillId);
          if (!nested) throw new Error('子技能不存在');
          previous = await runSkill(nested, env, state, depth + 1, [...ancestry, skill.id], previous);
          break;
        }
      }
    }
    return previous;
  }

  async function runTool(name, args, env) {
    const skill = env.turn.tools.get(name);
    if (!skill || !args || Array.isArray(args) || Object.keys(args).length) throw new Error('技能工具参数无效');
    const state = { blocks: [], remaining: 200 };
    const output = await runSkill(skill, { ...env, reply: null }, state);
    return { output, context: text(state.blocks.join('\n'), 32000) };
  }

  async function runFixedPipeline(turn, environment) {
    let response;
    const state = { blocks: [], remaining: 200 };
    const env = { ...environment, turn, reply: async (blocks, instruction) => {
      check(env);
      if (!response) {
        env.progress?.('主 AI 回复');
        response = await environment.reply(text(blocks.join('\n\n'), 48000), instruction);
        check(env);
        if (response.aborted || response.error) throw new Error(response.error || '回复已停止');
      }
      return response.content || '';
    } };
    let previous = '';
    for (const skill of turn.fixed) previous = await runSkill(skill, env, state, 1, [], previous);
    if (!response) await env.reply(state.blocks, '');
    return response;
  }

  const icons = { add: 'M12 5v14M5 12h14', edit: 'M4 20h4l12-12-4-4L4 16zM14 6l4 4',
    copy: 'M8 8h12v12H8zM16 4H4v12', remove: 'M5 5l14 14M19 5L5 19', save: 'M4 12l5 5 11-11',
    up: 'm5 15 7-7 7 7', down: 'm5 9 7 7 7-7', run: 'M12 3a9 9 0 1 0 9 9M12 3v9h9' };
  const icon = key => '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[key] + '"/></svg>';
  function element(tag, className, label) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (label !== undefined) el.textContent = label;
    return el;
  }
  function button(key, label, action) {
    const el = element('button', 'agent-console-icon wf-icon');
    el.type = 'button'; el.title = label; el.setAttribute('aria-label', label);
    el.innerHTML = icon(key); el.onclick = action;
    return el;
  }
  function badge(skill) { return element('span', 'wf-badge', modes[skill.mode]); }

  function mountSettings(editor, mounts, getSub) {
    let draft = null, original = null;
    const modal = editor.closest('dialog');
    const toast = message => host.showToast(message, modal);
    const save = list => {
      if (!host.saveWorkflowData('workflows', list)) { toast('技能保存失败'); return false; }
      return true;
    };
    const openDraft = (skill, from) => { draft = skill; original = from; renderEditor(); };
    const blank = () => ({ id: makeId(), title: '', description: '', mode: 'tool', fixedTrigger: 'every_turn', intervalTurns: 5, steps: [], updatedAt: 0 });
    function renderEditor() {
      editor.replaceChildren();
      const library = listSkills();
      if (!draft) {
        const head = element('div', 'wf-row');
        head.append(element('strong', '', '技能库'), button('add', '新建技能', () => openDraft(blank(), null)));
        editor.append(head);
        if (!library.length) editor.append(element('div', 'wf-badge', '暂无技能'));
        for (const skill of library) {
          const row = element('div', 'wf-row');
          row.append(element('span', 'wf-name', skill.title), badge(skill),
            button('edit', '编辑 ' + skill.title, () => openDraft(structuredClone(skill), JSON.stringify(skill))),
            button('copy', '复制 ' + skill.title, () => openDraft({ ...structuredClone(skill), id: makeId(), title: '' }, null)),
            button('remove', '删除 ' + skill.title, async () => {
              if (!await window.showAppConfirm('删除此技能？', { title: '删除技能' }) || !modal?.open) return;
              const current = listSkills();
              if (JSON.stringify(current.find(item => item.id === skill.id)) !== JSON.stringify(skill)) return toast('技能已变更');
              if (save(current.filter(item => item.id !== skill.id))) { renderEditor(); renderMounts(); }
            }));
          editor.append(row);
        }
        return;
      }
      const head = element('div', 'wf-row');
      head.append(element('strong', '', original ? '编辑技能' : '新建技能'), button('save', '保存技能', () => {
        const current = listSkills();
        if (original && JSON.stringify(current.find(item => item.id === draft.id)) !== original) return toast('技能已变更');
        const candidate = normalizeLibrary([{ ...draft, updatedAt: Date.now() }])[0];
        if (!candidate) return toast('请输入有效标题');
        if (current.some(item => item.id !== draft.id && item.title === candidate.title)) return toast('技能标题重复');
        if (!original && current.length >= 200) return toast('技能数量已满');
        if (candidate.steps.some(step => ((step.type === 'note_write' || step.type === 'context_inject' && step.source === 'note') && !step.noteTitle) ||
          (step.type === 'sub_workflow' && !current.some(item => item.id === step.skillId)))) return toast('请补全积木配置');
        if (save(original ? current.map(item => item.id === candidate.id ? candidate : item) : [...current, candidate])) {
          openDraft(null, null); renderMounts(); toast('技能已保存');
        }
      }), button('remove', '取消编辑', () => openDraft(null, null)));
      editor.append(head);
      function field(parent, label, item, key, spec, refresh = false) {
        const row = element('label', 'wf-field', label);
        const control = element(Array.isArray(spec) ? 'select' : spec === 'textarea' ? 'textarea' : 'input');
        if (Array.isArray(spec)) {
          for (const [value, title] of spec) {
            const option = element('option', '', title); option.value = value; control.append(option);
          }
          if (item[key] && !spec.some(([value]) => value === item[key])) {
            const option = element('option', '', '原配置不可用'); option.value = item[key]; control.append(option);
          }
        } else if (spec === 'textarea') { control.rows = 3; }
        else if (typeof spec === 'number') { control.type = 'number'; control.min = '1'; control.max = String(spec); }
        else { control.type = 'text'; control.maxLength = key === 'title' ? 80 : 500; }
        control.value = item[key] ?? '';
        const change = () => { item[key] = control.value; if (refresh) renderEditor(); };
        if (Array.isArray(spec)) control.onchange = change;
        else control.oninput = change;
        row.append(control); parent.append(row);
        return control;
      }
      field(editor, '技能标题', draft, 'title');
      field(editor, '技能简介', draft, 'description');
      field(editor, '运行模式', draft, 'mode', Object.entries(modes), true);
      if (draft.mode === 'fixed') {
        field(editor, '触发频率', draft, 'fixedTrigger', [['every_turn', '每轮'], ['every_n_turns', '每 N 轮']], true);
        if (draft.fixedTrigger === 'every_n_turns') field(editor, '间隔轮数', draft, 'intervalTurns', 999);
      }
      const modelKey = (providerId, modelId) => JSON.stringify([providerId, modelId]);
      const models = [['', '跟随主模型']];
      for (const provider of host.getProviders()) for (const model of provider.models || []) models.push([modelKey(provider.id, model.id), (provider.name || provider.id) + ' / ' + (model.name || model.id)]);
      for (const [i, step] of draft.steps.entries()) {
        const card = element('div', 'wf-card');
        const top = element('div', 'wf-row');
        const swap = offset => { [draft.steps[i], draft.steps[i + offset]] = [draft.steps[i + offset], draft.steps[i]]; renderEditor(); };
        const up = button('up', '上移积木', () => swap(-1)); up.disabled = i === 0;
        const down = button('down', '下移积木', () => swap(1)); down.disabled = i + 1 === draft.steps.length;
        top.append(element('strong', 'wf-name', (i + 1) + ' · ' + types[step.type]), up, down,
          button('remove', '删除积木', () => { draft.steps.splice(i, 1); renderEditor(); }));
        card.append(top);
        if (step.type === 'ai_loop') {
          field(card, '步骤标签', step, 'label');
          const picked = { model: step.providerId && step.modelId ? modelKey(step.providerId, step.modelId) : '' };
          const picker = field(card, '模型渠道', picked, 'model', models);
          picker.onchange = () => { [step.providerId, step.modelId] = picker.value ? JSON.parse(picker.value) : ['', '']; };
          field(card, '最大轮数', step, 'maxLoops', 10);
          const toggleRow = element('div', 'wf-row');
          const toggle = element('label', 'ui-switch ui-switch-sm');
          const checkBox = element('input'); checkBox.type = 'checkbox'; checkBox.checked = step.notes;
          checkBox.setAttribute('aria-label', '读取虚拟文档'); checkBox.onchange = () => { step.notes = checkBox.checked; };
          toggle.append(checkBox, element('span', 'ui-switch-track'));
          toggleRow.append(element('span', '', '读取虚拟文档'), toggle); card.append(toggleRow);
          field(card, '提示词模板', step, 'template', 'textarea');
        } else if (step.type === 'context_inject') {
          field(card, '注入来源', step, 'source', [['prev_output', '上一步输出'], ['note', '虚拟文档']], true);
          field(card, '包装标签', step, 'tag');
        } else if (step.type === 'note_write') {
          field(card, '写入方式', step, 'writeMode', [['replace', '替换'], ['append', '追加']]);
          field(card, '正文模板', step, 'template', 'textarea');
        } else if (step.type === 'main_ai_reply') field(card, '额外指令', step, 'template', 'textarea');
        else field(card, '目标技能', step, 'skillId', [['', '请选择'], ...library.filter(item => item.id !== draft.id).map(item => [item.id, item.title])]);
        if (step.type === 'note_write' || (step.type === 'context_inject' && step.source === 'note')) {
          field(card, '文档标题', step, 'noteTitle');
          field(card, '文档范围', step, 'scope', [['subchat', '当前对话'], ['global', '全局共享']]);
        }
        editor.append(card);
      }
      const footer = element('div', 'wf-row');
      const type = field(footer, '积木类型', { type: 'ai_loop' }, 'type', Object.entries(types));
      footer.append(button('add', '添加积木', () => {
        if (draft.steps.length >= 40) return toast('积木数量已满');
        draft.steps.push(normalizeStep({ type: type.value })); renderEditor();
      }));
      editor.append(footer);
    }

    function renderMounts() {
      const sub = getSub();
      const library = listSkills();
      mounts.replaceChildren();
      for (const isGlobal of [false, true]) {
        const section = element('section', 'wf-card');
        const head = element('div', 'wf-row');
        head.append(element('strong', 'wf-name', isGlobal ? '全局默认挂载' : '当前对话挂载'));
        section.append(head);
        const ids = isGlobal ? getGlobalMounts() : mountIds(sub?.workflowMounts);
        function set(id, checked) {
          if (!isGlobal && (!sub || host.getActiveSubChatForAgent() !== sub)) return toast('当前对话已切换');
          const latest = isGlobal ? getGlobalMounts() : mountIds(sub?.workflowMounts);
          const next = checked ? mountIds([...latest, id]) : latest.filter(value => value !== id);
          if (isGlobal) { if (!host.saveWorkflowData('workflowGlobalMounts', next)) toast('挂载保存失败'); }
          else {
            const old = sub.workflowMounts;
            sub.workflowMounts = next;
            if (!host.persistAgentSubChat(sub)) {
              if (old === undefined) delete sub.workflowMounts;
              else sub.workflowMounts = old;
              toast('挂载保存失败');
            }
          }
          renderMounts();
        }
        const picker = element('div', 'wf-mount-picker'); picker.hidden = true;
        const add = button('add', '挂载技能', () => { picker.hidden = !picker.hidden; if (!picker.hidden) picker.querySelector('input')?.focus(); });
        add.disabled = !isGlobal && !sub;
        head.append(add);
        if (!library.length) picker.append(element('div', '', '暂无可挂载技能'));
        for (const skill of library) {
          const choice = element('label', 'wf-row');
          const input = element('input'); input.type = 'checkbox'; input.checked = ids.includes(skill.id);
          input.onchange = () => set(skill.id, input.checked);
          choice.append(input, element('span', 'wf-name', skill.title), badge(skill)); picker.append(choice);
          if (ids.includes(skill.id)) {
            const row = element('div', 'wf-row');
            row.append(element('span', 'wf-name', skill.title), badge(skill), button('remove', '移除 ' + skill.title, () => set(skill.id, false)));
            section.append(row);
          }
        }
        section.append(picker); mounts.append(section);
      }
    }
    return { renderMounts, reset: () => { openDraft(null, null); renderMounts(); } };
  }

  const mention = { input: null, popup: null, matches: [], active: 0, start: 0, end: 0 };
  function closeMention() {
    if (mention.input) {
      mention.input.removeAttribute('aria-controls');
      mention.input.removeAttribute('aria-activedescendant');
    }
    mention.popup?.remove(); mention.popup = null; mention.matches = [];
  }
  function chooseMention(index) {
    const input = mention.input, skill = mention.matches[index];
    if (!input || !skill) return;
    input.setRangeText('@' + skill.title + ' ', mention.start, mention.end, 'end');
    closeMention(); input.focus(); input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function markMention() {
    const rows = [...mention.popup.children];
    rows.forEach((row, i) => row.setAttribute('aria-selected', String(i === mention.active)));
    const selected = rows[mention.active];
    mention.input.setAttribute('aria-activedescendant', selected.id);
    selected.scrollIntoView?.({ block: 'nearest' });
  }
  function mentionInput(input) {
    closeMention();
    if (input.selectionStart !== input.selectionEnd) return;
    const end = input.selectionStart;
    const start = input.value.lastIndexOf('@', end - 1);
    if (start < 0 || start >= end || (start && /[a-zA-Z0-9_@]/.test(input.value[start - 1]))) return;
    const query = input.value.slice(start + 1, end);
    if (/[@\r\n]/.test(query) || query.endsWith(' ')) return;
    const matches = listSkills().filter(skill => skill.title.toLowerCase().includes(query.toLowerCase()));
    if (!matches.length) return;
    const popup = element('div', 'wf-mention'); popup.id = 'wf-mention-options'; popup.setAttribute('role', 'listbox');
    popup.setAttribute('aria-label', '匹配技能');
    Object.assign(mention, { popup, input, matches, active: 0, start, end });
    matches.forEach((skill, index) => {
      const row = element('button', 'wf-row'); row.type = 'button'; row.tabIndex = -1;
      row.id = 'wf-mention-' + index; row.setAttribute('role', 'option');
      row.append(element('span', 'wf-name', skill.title), badge(skill));
      row.onmousedown = event => event.preventDefault(); row.onclick = () => chooseMention(index);
      popup.append(row);
    });
    document.body.append(popup);
    const rect = input.getBoundingClientRect();
    const view = window.visualViewport;
    const left = view?.offsetLeft || 0, width = view?.width || window.innerWidth, top = view?.offsetTop || 0;
    popup.style.left = Math.max(left + 12, Math.min(rect.left, left + width - popup.offsetWidth - 12)) + 'px';
    popup.style.bottom = Math.max(0, window.innerHeight - rect.top + 6) + 'px';
    popup.style.maxHeight = Math.max(0, Math.min(240, rect.top - top - 14)) + 'px';
    input.setAttribute('aria-controls', popup.id); markMention();
  }
  function mentionKey(event) {
    if (!mention.popup || event.isComposing || event.keyCode === 229 || event.shiftKey) return false;
    if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return false;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') closeMention();
    else if (event.key === 'Enter') chooseMention(mention.active);
    else {
      mention.active = (mention.active + mention.matches.length + (event.key === 'ArrowDown' ? 1 : -1)) % mention.matches.length;
      markMention();
    }
    return true;
  }
  document.addEventListener('pointerdown', event => {
    if (mention.popup && event.target !== mention.input && !mention.popup.contains(event.target)) closeMention();
  }, true);
  window.addEventListener('resize', closeMention);
  window.visualViewport?.addEventListener('resize', closeMention);
  window.addEventListener('mychat-session-selected', closeMention);

  function mountProgress(bubble, value) {
    if (!bubble) return;
    let status = bubble.querySelector(':scope > .wf-progress');
    if (!value) { status?.remove(); return; }
    if (!status) {
      status = element('div', 'wf-progress'); status.setAttribute('role', 'status');
      status.innerHTML = icon('run') + '<span></span>'; bubble.prepend(status);
    }
    status.lastElementChild.textContent = value;
  }

  window.MyChatWorkflows = Object.freeze({ listSkills, normalizeLibrary, mountIds, parseMentions, prepareTurn, getToolsSchema,
    runSkill, runTool, runFixedPipeline, mountSettings, mentionInput, mentionKey, closeMention, mountProgress });
})();
