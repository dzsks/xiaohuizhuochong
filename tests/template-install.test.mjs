import test from 'node:test';
import assert from 'node:assert/strict';
import { installSummaryTemplate } from '../template-install.js';
import { createSummaryTemplate, SUMMARY_TEMPLATE_NAME as base } from '../summary-template.js';

function fixture() {
  const calls = [], presets = new Map();
  const state = {
    chat: [], chatId: null, slot: '', busy: false, data: {}, local: null,
    global: { mate: { type: 'chatSheets' }, sheet_old: { name: '原表' } },
  };
  const api = {
    getTableHistoryContext: () => state.chatId == null ? null : {
      version: 1, chatId: state.chatId, isolationKey: state.slot, characterId: 0,
    },
    isTableFillInProgress: () => state.busy,
    getTemplatePresetNames: () => [...presets.keys()],
    getTableTemplate({ scope, presetName }) {
      if (scope === 'chat') return structuredClone(state.local || state.global);
      return structuredClone(presetName ? presets.get(presetName) ?? null : state.global);
    },
    exportTableAsJson: () => state.data,
    async importTemplateFromData(data, opts) {
      calls.push(['import', opts]);
      presets.set(opts.presetName, structuredClone(data));
      return { success: true, scope: opts.scope, presetName: opts.presetName };
    },
    async switchTemplatePreset(name, opts) {
      calls.push(['switch', name, opts]);
      state.global = structuredClone(presets.get(name));
      return { success: true, scope: opts.scope };
    },
  };
  const host = { AutoCardUpdaterAPI: api, SillyTavern: { getContext: () => state } };
  return { state, api, host, calls, presets,
    openChat() { state.chatId = 'a'; state.chat = [{ mes: '开场' }]; },
    install: options => installSummaryTemplate(host, options) };
}

test('首页一键导入只写入全局预设，使用无损参数并回读默认模板', async () => {
  const { state, calls, presets, install } = fixture();
  const result = await install();
  assert(result.ok && result.saved);
  assert.deepEqual(calls, [
    ['import', { scope: 'global', presetName: base, dataMode: 'seed', conflictPolicy: 'keep-current' }],
    ['switch', base, { scope: 'global', destructiveChangeConfirmed: false }],
  ]);
  assert.deepEqual(state.global, createSummaryTemplate());
  assert.deepEqual(presets.get(base), state.global);
  assert.deepEqual(state.chat, []);
});

test('同名自定义模板原样保留；重复导入复用先前副本，即使删除了较小编号', async () => {
  const { calls, presets, install } = fixture();
  const custom = createSummaryTemplate();
  custom.sheet_3NoMc1wI.sourceData.note = '我的要求';
  presets.set(base, custom);
  presets.set(base + '（2）', {});
  const name = base + '（3）';
  assert.equal((await install()).name, name);
  assert.equal(presets.get(base).sheet_3NoMc1wI.sourceData.note, '我的要求');
  assert.deepEqual(presets.get(base + '（2）'), {});
  presets.delete(base + '（2）');
  assert.equal((await install()).name, name);
  assert.equal(calls.filter(call => call[0] === 'import').length, 1);
});

test('已有表格或存档的跟随全局聊天只入库，切到空白聊天重试时不用重新导入', async () => {
  for (const setup of [
    s => { s.data = { sheet_old: { content: [['id'], ['1']] } }; },
    s => { s.chat[0].TavernDB_ACU_IsolatedData = { '': { storageFrame: {} } }; },
    s => { s.chat[0].TavernDB_ACU_IndependentData = {}; },
    s => { s.chat[0].TavernDB_ACU_ModifiedKeys = ['sheet_old']; },
  ]) {
    const { openChat, state, calls, install } = fixture();
    openChat();
    setup(state);
    const old = structuredClone(state);
    const first = await install();
    assert(!first.ok && first.saved);
    assert.match(first.message, /空白聊天/);
    assert.deepEqual(state, old);
    assert.equal(calls.length, 1);
    state.chatId = 'new';
    state.chat = [{ mes: '新聊天' }];
    state.data = {};
    assert((await install()).ok);
    assert.deepEqual(calls.map(x => x[0]), ['import', 'switch']);
  }
});

test('独立聊天模板保持原样，零层、加载阶段和队列中不切换', async () => {
  const { openChat, state, api, calls, install } = fixture();
  openChat();
  state.local = { mate: { type: 'chatSheets' }, sheet_other: { name: '独立模板' } };
  state.data = { sheet_other: { content: [['列'], ['旧数据']] } };
  const before = structuredClone(state.local);
  state.busy = true;
  assert(!(await install()).ok);
  state.busy = false;
  assert(!(await install({ busy: () => true })).ok);
  assert.equal(calls.length, 0);
  for (const reply of [{ ok: true }, { ok: false, error: { code: 'loading' } }]) {
    api.zeroLayer = { getSnapshot: () => reply };
    assert(!(await install()).ok);
  }
  assert.equal(calls.length, 1);
  api.zeroLayer = { getSnapshot: () => ({ ok: false, error: { code: 'mode-disabled' } }) };
  assert.match((await install()).message, /空白聊天/);
  assert.deepEqual(state.data.sheet_other.content, [['列'], ['旧数据']]);
  state.data = {};
  const result = await install();
  assert(result.ok);
  assert.match(result.message, /独立模板/);
  assert.deepEqual(state.local, before);
});

test('切换未保存或运行时未就绪不会误报成功，重试复用同一模板', async () => {
  const { api, calls, install } = fixture();
  const switchOriginal = api.switchTemplatePreset;
  api.switchTemplatePreset = async (...args) => ({
    ...await switchOriginal(...args), postCommitWarning: '全局模板选择未保存',
  });
  const first = await install();
  assert(!first.ok && first.saved);
  assert.match(first.message, /全局模板选择未保存/);
  api.switchTemplatePreset = () => ({ success: true, runtimeReady: false });
  assert(!(await install()).ok);
  api.switchTemplatePreset = switchOriginal;
  assert((await install()).ok);
  assert.equal(calls.filter(x => x[0] === 'import').length, 1);
});

test('缺失接口、导入失败和读回不一致均不切换，也不把口头成功当作保存', async () => {
  for (const change of [
    f => { delete f.api.getTemplatePresetNames; },
    f => { f.api.importTemplateFromData = () => ({ success: false, message: '失败' }); },
    f => { f.api.importTemplateFromData = () => ({ success: true }); },
    f => { f.api.getTemplatePresetNames = () => null; },
    f => { f.api.getTemplatePresetNames = () => []; f.presets.set(base, {}); },
  ]) {
    const f = fixture();
    change(f);
    const r = await f.install();
    assert(!r.ok && !r.saved);
    assert(!f.calls.some(call => call[0] === 'switch'));
  }
  const f = fixture();
  f.api.switchTemplatePreset = () => ({ success: true });
  const result = await f.install();
  assert(!result.ok && result.saved);
  assert.match(result.message, /读回/);
});

test('并发点击、切换聊天、换槽、热重载、全局模板变化和新增任务会中止后续切换', async () => {
  for (const change of [
    f => { f.state.slot = 'other'; },
    f => { f.state.chat = [...f.state.chat]; },
    f => { f.state.chatId = 'new'; },
    f => { f.host.AutoCardUpdaterAPI = { ...f.api }; },
    f => { f.state.global.sheet_old.name = '手工调整'; },
    f => { f.state.busy = true; },
  ]) {
    const f = fixture();
    f.openChat();
    const request = f.install();
    const other = f.install();
    change(f);
    assert(!(await other).ok);
    assert(!(await request).ok);
    assert.deepEqual(f.calls.map(x => x[0]), ['import']);
  }
});

test('酒馆首页仅有系统欢迎消息时允许导入，奶龙拒绝切换时保留预设并提示换空白聊天', async () => {
  const { openChat, state, api, calls, install } = fixture();
  state.chat.push({ is_system: true, is_user: false, mes: 'Welcome' });
  const original = api.switchTemplatePreset;
  api.switchTemplatePreset = () => ({ success: false, error: '当前聊天元数据尚未就绪' });
  const partial = await install();
  assert(!partial.ok && partial.saved);
  assert.match(partial.message, /欢迎页.*空白角色聊天/);
  api.switchTemplatePreset = original;
  openChat();
  assert((await install()).ok);
  assert.deepEqual(calls.map(call => call[0]), ['import', 'switch']);
  const active = fixture();
  active.state.chatId = '';
  active.state.chat = [{ is_user: false, mes: '角色开场' }];
  assert(!(await active.install()).ok);
  assert.deepEqual(active.calls, []);
});

test('补过标签、重排了表键的聊天依旧保护已有数据，不调用带迁移副作用的聊天模板读取', async () => {
  const { openChat, state, api, calls, install } = fixture();
  openChat();
  state.data = { sheet_rekeyed: { content: [['row_id', '正文', '标签'], ['1', '旧内容', '标签']] } };
  const read = api.getTableTemplate;
  api.getTableTemplate = opts => {
    assert.equal(opts.scope, 'global');
    return read(opts);
  };
  const result = await install();
  assert(!result.ok && result.saved);
  assert.match(result.message, /保留已有表格/);
  assert.deepEqual(calls.map(call => call[0]), ['import']);
});

test('开场已创建旧模板时，按用户选择同步空表，兼容重排后的表号并核对实际运行时', async () => {
  const f = fixture();
  f.openChat();
  f.state.local = structuredClone(f.state.global);
  f.state.data = { sheet_old: { name: '原表', content: [['row_id', '状态']] } };
  const original = f.api.importTemplateFromData;
  f.api.importTemplateFromData = async (template, options) => {
    if (options.scope !== 'chat') return original(template, options);
    f.calls.push(['local', options]);
    const { mate, sheet_3NoMc1wI: sheet } = template;
    sheet.content[0].push('召回标签');
    sheet.uid = 'sheet_ji_yao_biao';
    f.state.data = f.state.local = { mate, [sheet.uid]: sheet };
    return { scope: 'chat', success: true, runtimeReady: true };
  };
  assert.ok((await f.install()).ok);
  assert.equal(f.state.local.sheet_old.name, '原表');
  const first = await f.install({ applyHere: true });
  assert.ok(first.ok, first.message);
  assert.match(first.message, /仅有纪要表/);
  assert.ok((await f.install({ applyHere: true })).ok);
  assert.equal(f.calls.filter(x => x[0] === 'local').length, 1);
  assert.equal(f.state.data.sheet_ji_yao_biao.updateConfig.updateFrequency, 3);
});

test('全局切换后出现新数据、排队或进入零层时，不再应用当前聊天模板', async () => {
  for (const intervene of [
    f => { f.state.data = { sheet_old: { content: [['id'], ['1']] } }; },
    f => { f.state.busy = true; },
    f => { f.api.zeroLayer = { getSnapshot: () => ({ ok: true }) }; },
  ]) {
    const f = fixture();
    f.openChat();
    const original = f.api.switchTemplatePreset;
    f.api.switchTemplatePreset = async (...args) => {
      const result = await original(...args); intervene(f); return result;
    };
    const result = await f.install({ applyHere: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /设为当前配置的全局默认.*未能确认/);
    assert.deepEqual(f.calls.map(call => call[0]), ['import', 'switch']);
  }
});

test('只改了默认、当前空表仍未更新时不误报当前聊天生效', async () => {
  const f = fixture();
  f.openChat();
  const original = f.api.importTemplateFromData;
  f.api.importTemplateFromData = (data, options) => options.scope === 'chat'
    ? { success: true, scope: 'chat', runtimeReady: true } : original(data, options);
  const result = await f.install({ applyHere: true });
  assert(!result.ok && result.saved);
  assert.match(result.message, /读回不一致/);
});

test('只有聊天 ID、完全没有消息时仅设置全局默认，内存仍有数据则等待加载', async () => {
  const f = fixture();
  f.state.chatId = 'new';
  f.api.zeroLayer = { getSnapshot: () => ({ ok: false, error: { code: 'loading' } }) };
  f.state.data = { sheet_old: { content: [['id'], ['1']] } };
  assert.equal((await f.install({ applyHere: true })).ok, false);
  f.state.data = {};
  assert.ok((await f.install({ applyHere: true })).ok);
  assert.deepEqual(f.calls.map(call => call[0]), ['import', 'switch']);
});

test('当前空表首句相同但字数或新增触发仍是旧版时，同步完整的新版提示词', async () => {
  for (const field of ['note', 'insertNode', 'initNode']) {
    const f = fixture();
    f.openChat();
    const old = createSummaryTemplate();
    const rules = old.sheet_3NoMc1wI.sourceData;
    rules[field] = field === 'note' ? rules.note.replace('600-800字', '240-480字') : '自定义旧提示';
    f.state.local = f.state.data = old;
    const original = f.api.importTemplateFromData;
    let refreshed = false;
    f.api.importTemplateFromData = async (data, opts) => {
      if (opts.scope !== 'chat') return original(data, opts);
      refreshed = true;
      f.state.local = f.state.data = data;
      return { success: true, scope: 'chat', runtimeReady: true };
    };
    const result = await f.install({ applyHere: true });
    assert.ok(result.ok, result.message);
    assert.ok(refreshed);
    assert.deepEqual(f.state.local, createSummaryTemplate());
  }
});
