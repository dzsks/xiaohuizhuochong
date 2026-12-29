import { createSummaryTemplate, SUMMARY_TEMPLATE_NAME } from './summary-template.js';

const installing = new WeakSet();
const required = ['getTemplatePresetNames', 'getTableTemplate', 'importTemplateFromData', 'switchTemplatePreset',
  'getTableHistoryContext', 'exportTableAsJson', 'isTableFillInProgress'];
const changed = '聊天、隔离槽或数据库已变化，请核对当前默认模板后重试。';
const waiting = '数据库正在处理任务或等待填表，请稍后重试。';
const retryOutside = '为保留已有表格，请打开没有表格数据的空白聊天，再点一次导入。';

// 对照整个模板内容，不能只比表名或表头。保留用户修改过的同名模板。
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}

function selectPreset(api, template) {
  const names = api.getTemplatePresetNames();
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) throw Error('无法读取奶龙模板列表，请稍后重试。');
  const base = SUMMARY_TEMPLATE_NAME;
  const read = presetName => api.getTableTemplate({ scope: 'global', presetName });
  for (const name of names) {
    if (name !== base && !(name.startsWith(base) && /^（\d+）$/.test(name.slice(base.length)))) continue;
    if (same(read(name), template)) return { name, exists: true };
  }
  const reserved = new Set(names);
  let name = base;
  for (let i = 2; reserved.has(name); i++) name = base + '（' + i + '）';
  // 奶龙按名称直接覆盖，名称列表和单项读取不一致时不能写。
  if (read(name) != null) throw Error('模板列表和实际内容不一致，请待奶龙加载完成后重试。');
  return { name, exists: false };
}

function context(host, api) {
  const st = host.SillyTavern?.getContext?.();
  const chat = st?.chat;
  const id = st?.getCurrentChatId?.() ?? st?.chatId;
  const source = api.getTableHistoryContext();
  if (!Array.isArray(chat)) throw Error('酒馆还没准备好，请稍后重试。');
  // 酒馆首页有时把欢迎信息放进 chat，但没有聊天 ID。不能把正在加载的真实对话当成首页。
  const home = !source && (id == null || id === '') && chat.every(item => item?.is_system === true && !item.is_user);
  if (!home && (!source || source.version !== 1 || typeof source.isolationKey !== 'string'
    || source.chatId == null || source.chatId === '' || String(source.chatId) !== String(id)))
    throw Error('奶龙与酒馆的聊天状态尚未同步，请稍后重试。');
  return { chat, home, first: chat[0], slot: source?.isolationKey ?? '',
    key: JSON.stringify([id, source?.characterId, source?.groupId, source?.isolationKey, chat.length]) };
}

// 2.2.2 切换全局预设时，跟随全局的当前聊天会参与模板协调。即使禁止删除，
// 原生仍可能隐藏缺少的表。检查内存与存档，避免把尚未载入的旧表误判为空白。
// 不用模板内容差异推测聊天是否独立。原生补标签、重排表键也可能造成差异。
function protectChat(api, current) {
  if (current.home && !current.chat.length) return;
  const data = api.exportTableAsJson();
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('暂时读不到现有表格，请稍后重试。');
  const populated = Object.entries(data).some(([key, sheet]) => key.startsWith('sheet_')
    && (!Array.isArray(sheet?.content) || sheet.content.length > 1 || sheet.seedRows?.length));
  const stored = current.chat.some(item => (current.home ? item?.TavernDB_ACU_IsolatedData : item?.TavernDB_ACU_IsolatedData?.[current.slot])
    || item?.TavernDB_ACU_IndependentData || item?.TavernDB_ACU_Data || item?.TavernDB_ACU_SummaryData
    || item?.TavernDB_ACU_ModifiedKeys?.length || item?.TavernDB_ACU_UpdateGroupKeys?.length);
  if (populated || stored) throw Error(retryOutside);
}

// 奶龙会重排表键、重写 uid 和自动追加召回标签。按实际列与单表调度核对。
function summaryInUse(data, template) {
  const sheets = Object.keys(data || {}).filter(key => key.startsWith('sheet_'));
  if (sheets.length !== 1) return false;
  const sheet = data[sheets[0]];
  const expected = Object.values(template).find(item => item.name === '纪要表');
  return sheet?.name === expected.name && sheet.sourceData?.note?.includes(expected.sourceData.note.split('\n')[0])
    && sheet.sourceData.note.includes('chronicle_text（必填，600-800字）')
    && sheet.sourceData.insertNode === expected.sourceData.insertNode
    && sheet.sourceData.initNode === expected.sourceData.initNode
    && expected.content[0].every((column, i) => sheet.content?.[0]?.[i] === column)
    && ['updateFrequency', 'batchSize', 'contextDepth', 'skipFloors'].every(key =>
      sheet.updateConfig?.[key] === expected.updateConfig[key]);
}

function verify(result, fallback, scope = 'global') {
  if (result?.success !== true || result.saved === false || (result.scope && result.scope !== scope))
    throw Error(result?.error || result?.message || fallback);
}

// saved 只表示预设已入库并读回。ok 还要求全局选择成功，且没有原生保存或运行时警告。
export async function installSummaryTemplate(host, { busy = () => false, applyHere = false } = {}) {
  const api = host.AutoCardUpdaterAPI;
  let name = SUMMARY_TEMPLATE_NAME, saved = false;
  const fail = message => ({ ok: false, name, saved, message: (saved ? `预设「${name}」已入库。` : '') + message });
  if (!required.every(method => typeof api?.[method] === 'function')) return fail('请先启用支持模板导入和切换的奶龙数据库 2.2.2。');
  if (installing.has(host)) return fail('正在导入模板，请等待本次操作完成。');
  installing.add(host);
  try {
    const start = context(host, api);
    function guard(checkBusy = true) {
      if (host.AutoCardUpdaterAPI !== api) throw Error(changed);
      const current = context(host, api);
      if (current.key !== start.key || current.first !== start.first || current.chat !== start.chat) throw Error(changed);
      if (checkBusy && (busy() || api.isTableFillInProgress())) throw Error(waiting);
    }
    guard();
    const template = createSummaryTemplate();
    const global = api.getTableTemplate({ scope: 'global' });
    if (!global?.mate) throw Error('无法读取当前全局模板，请等待奶龙加载完成后重试。');
    const selection = selectPreset(api, template);
    name = selection.name;
    if (!selection.exists) {
      const result = await api.importTemplateFromData(template, {
        scope: 'global', presetName: name, dataMode: 'seed', conflictPolicy: 'keep-current',
      });
      verify(result, '预设导入失败，请稍后重试。');
      if (result.presetName && result.presetName !== name) throw Error('奶龙返回了不同的预设名，请核对模板列表。');
    }
    const readPreset = () => api.getTableTemplate({ scope: 'global', presetName: name });
    if (!same(readPreset(), template)) throw Error('无法核实已导入的预设，未切换默认模板。请核对模板列表后重试。');
    saved = true;
    guard();
    async function checkMode() {
      // 零条消息时原生分支接口始终返回 loading，此时只处理全局默认，不注入聊天。
      if (start.home || !start.chat.length || !api.zeroLayer?.getSnapshot) return;
      const zero = await api.zeroLayer.getSnapshot({ version: 1 });
      guard();
      if (zero?.ok || zero?.error?.code !== 'mode-disabled') throw Error('零层分支或加载中的聊天暂不切换模板。' + retryOutside);
    }
    await checkMode();
    guard();
    if (!same(readPreset(), template) || !same(api.getTableTemplate({ scope: 'global' }), global))
      throw Error('模板在导入期间已变化，未切换全局默认。请核对后重试。');
    protectChat(api, start);
    const result = await api.switchTemplatePreset(name, { scope: 'global', destructiveChangeConfirmed: false });
    guard(false);
    if (start.home && start.chat.length && !result?.success)
      throw Error('奶龙未在欢迎页切换默认模板，请打开空白角色聊天后再点一次导入。');
    verify(result, '奶龙未能切换全局默认，请稍后重试。');
    const warning = result.postCommitWarning || result.warning;
    if (warning || result.runtimeReady === false)
      throw Error((warning || '奶龙运行时未刷新。') + '请核对默认模板，待奶龙就绪后重试。');
    if (!same(api.getTableTemplate({ scope: 'global' }), template))
      throw Error('全局默认模板读回不一致，请在奶龙中核对后重试。');
    const message = `已将「${name}」设为当前配置的全局默认。`;
    if (!applyHere || start.home || !start.chat.length) return { ok: true, name, saved, message: message
      + '新聊天和跟随全局的聊天使用此模板，独立模板保持原样。' };
    // 开场白可能已经按旧默认模板创建了聊天快照。只在用户明确选中且仍没有数据时同步。
    try {
      guard();
      await checkMode();
      guard();
      protectChat(api, start);
      if (!same(api.getTableTemplate({ scope: 'global' }), template)) throw Error(changed);
      const ready = () => summaryInUse(api.exportTableAsJson(), template)
        && summaryInUse(api.getTableTemplate({ scope: 'chat' }), template);
      if (!ready()) {
        // 直接使用经过核对的内容，避免同名的聊天级预设遮蔽全局预设。
        protectChat(api, start);
        guard();
        const local = await api.importTemplateFromData(createSummaryTemplate(), {
          scope: 'chat', presetName: name, dataMode: 'seed', conflictPolicy: 'keep-current',
        });
        guard(false);
        verify(local, '本聊天模板未生效。', 'chat');
        if (local.runtimeReady === false || local.postCommitWarning || local.warning)
          throw Error(local.postCommitWarning || local.warning || '本聊天表格尚未加载。');
        if (!ready()) throw Error('当前聊天表格读回不一致，请在奶龙中核对。');
      }
      return { ok: true, name, saved, message: message + '当前聊天也已核对，仅有纪要表。' };
    } catch (error) {
      return { ok: false, name, saved, message: message + '当前聊天未能确认切换。' + (error?.message || '请核对表格。') };
    }
  } catch (error) {
    return fail(error?.message || '未能核实模板安装，请在奶龙中核对后重试。');
  } finally { installing.delete(host); }
}
