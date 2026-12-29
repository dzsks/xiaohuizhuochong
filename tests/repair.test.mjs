import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepairService } from '../database-repair.js';
import { createBackupStore } from '../backup-store.js';
import {
  REPAIR_LIMITS, createTicket, describeTables, digestTables, executionOrder, parseProposal,
  pickable, repairMessages, reviewEntries, settleTicket,
} from '../repair.js';

const cell = { op: 'cell', table: '人物', row: 1, col: '1', value: '新值' };
const row = { 操作: '改整行', 表: '人物', 行: 2, 内容: { 状态: '醒来' } };
const proposal = entries => '<修改单>' + JSON.stringify(entries) + '</修改单>';
const tables = () => ({
  mate: { type: 'chatSheets', version: 1 },
  sheet_people: { name: '人物', content: [
    ['row_id', '姓名', '1', '状态'], ['a', '甲', '旧值', '出门'], ['b', '乙', '二', '睡觉'], ['c', '丙', '三', '等候'],
  ] },
  sheet_time: { name: '时间', content: [['row_id', '日期'], ['t', '初一']] },
});

// 模拟公开接口的实际读写语义。首行是表头，纯数字列名可能被接口解释为列下标。
function fixture() {
  const state = { data: tables(), queued: false, busy: false, writes: [], exports: 0 };
  const source = { version: 1, chatId: 'chat-a', characterId: 0, groupId: null, isolationKey: '' };
  const context = { chatId: source.chatId, chat: [{ mes: '正文', swipe_id: 0, send_date: '今天' }] };
  const content = name => Object.values(state.data).find(sheet => sheet.name === name).content;
  const api = {
    getTableHistoryContext: () => ({ ...source }),
    getPlotPresetNames: () => ['甲', '乙'],
    getCurrentPlotPreset: () => '甲',
    isTableFillInProgress: () => state.queued,
    zeroLayer: { getSnapshot: async () => ({ ok: false, error: { code: 'mode-disabled' } }) },
    exportTableAsJson() { state.exports++; return structuredClone(state.data); },
    async importTableAsJson(json) { state.writes.push('import'); state.data = JSON.parse(json); return true; },
    async updateCell(name, i, column, value) {
      state.writes.push(['cell', name, i, column, value]);
      const rows = content(name);
      rows[i][Number.isInteger(+column) ? +column : rows[0].indexOf(column)] = value;
      return true;
    },
    async updateRow(name, i, patch) {
      state.writes.push(['row', name, i, patch]);
      const rows = content(name);
      for (const [key, value] of Object.entries(patch)) rows[i][rows[0].indexOf(key)] = value;
      return true;
    },
    async deleteRow(name, i) { state.writes.push(['delete', name, i]); content(name).splice(i, 1); return true; },
    async insertRow(name, patch) {
      state.writes.push(['insert', name, patch]);
      const rows = content(name);
      return rows.push(['new', ...rows[0].slice(1).map(column => patch[column] ?? '')]) - 1;
    },
  };
  const host = { AutoCardUpdaterAPI: api, SillyTavern: { getContext: () => context } };
  const backups = createBackupStore(host);
  const service = createRepairService(host, { backups, busy: () => state.busy });
  async function selected(entries = [cell], options) {
    const { ticket } = createTicket(proposal(entries), await service.snapshot(options));
    for (const item of ticket.items) item.picked = true;
    return ticket;
  }
  return { state, source, context, host, api, backups, service, selected };
}

test('普通模式按实际列号改单元格，随后改行、删行、加行，整库备份可撤销', async () => {
  const { service, state, selected } = fixture();
  const ticket = await selected([
    { op: 'insert', table: '人物', data: { 姓名: '丁' } },
    { op: 'delete', table: '人物', row: 3 }, cell, row,
  ], { sheetKey: 'sheet_people' });
  let id;
  const result = await service.apply(ticket, { onBackup: key => { id = key; }, character: '小绘' });
  assert.ok(result.ok, result.text);
  assert.equal(result.backupId, id);
  assert.equal(result.results.filter(item => item.ok).length, 4);
  assert.deepEqual(state.writes, [
    ['cell', '人物', 1, 2, '新值'], ['row', '人物', 2, { 状态: '醒来' }],
    ['delete', '人物', 3], ['insert', '人物', { 姓名: '丁' }],
  ]);
  assert.deepEqual(state.data.sheet_people.content.slice(1), [
    ['a', '甲', '新值', '出门'], ['b', '乙', '二', '醒来'], ['new', '丁', '', ''],
  ]);
  const backup = await service.backup(id);
  assert.equal(backup.character, '小绘');
  assert.deepEqual(JSON.parse(backup.tables), tables());
  assert.equal(result.digest, digestTables(state.data));
  assert.ok((await service.undo({ ...ticket, ...result })).ok);
  assert.deepEqual(state.data, tables());
});

test('本地模型的纯 JSON、代码块和宽松标签需经人工勾选，普通文本与截断内容不可执行', async () => {
  const { service, state } = fixture();
  const snapshot = await service.snapshot();
  const json = JSON.stringify([cell]);
  for (const raw of [json, '```json\n' + json + '\n```', '{"changes":' + json + '}', '核对后< 修改单 >' + json + '< / 修改单 >']) {
    const { ticket } = createTicket(raw, snapshot);
    assert.equal(ticket.items.length, 1);
    assert.ok(pickable(ticket.items[0]));
    assert.deepEqual(executionOrder(ticket.items), []);
    assert.equal((await service.apply(ticket)).ok, false);
  }
  for (const raw of ['举例 ' + json, '[{"姓名":"甲"}]', '<修改单>[' + json, '<修改单>坏数据</修改单>'])
    assert.equal(createTicket(raw, snapshot).ticket, null);
  const many = parseProposal(proposal(Array(REPAIR_LIMITS.items + 1).fill(cell)));
  assert.equal(many.entries.length, REPAIR_LIMITS.items);
  assert.ok(many.note);
  assert.deepEqual(state.writes, []);
});

test('限定表范围且省略旧行后，禁止修改省略行、其他表及冲突项', async () => {
  const { service } = fixture();
  await assert.rejects(service.snapshot({ sheetKey: 'sheet_missing' }));
  const snap = await service.snapshot({ sheetKey: 'sheet_people' });
  assert.deepEqual(Object.keys(snap.data), ['sheet_people']);
  snap.omitted = describeTables(snap.data, 1).skipped;
  const { ticket } = createTicket(proposal([cell, { ...cell, table: '时间', col: '日期' }]), snap);
  assert.ok(ticket.items.every(item => item.problem && !pickable(item)));
  const entries = [cell, cell, { op: 'delete', row: 1, table: '人物' }, row, { ...cell, col: 'row_id' },
    { op: 'insert', table: '人物', data: { 姓名: '甲', '1': '旧值', 状态: '出门' } },
    { ...cell, value: null }, { ...cell, op: 'constructor' }, { ...cell, value: {} }];
  assert.deepEqual(reviewEntries(entries, snap.data).filter(pickable).map(i => i.kind), ['row']);
});

test('歧义表名、重名列、无效行和重复行编号均不可勾选', () => {
  for (const breakTable of [
    data => { data.sheet_time.name = '人物'; },
    data => { data.sheet_people.content[0][1] = '1'; },
    data => { data.sheet_people.content[1][0] = ''; },
    data => { data.sheet_people.content[2][0] = 'a'; },
    data => { data.sheet_people.content.splice(1, 0, null); },
  ]) {
    const data = tables();
    breakTable(data);
    const [item] = reviewEntries([cell], data);
    assert.ok(item.problem && !pickable(item), String(breakTable));
  }
});

test('剧情预设和重填只可前往奶龙确认，不能和表格写入一起执行', async () => {
  const { service, state, selected } = fixture();
  const ticket = await selected([{ op: 'preset', name: '乙' }, { op: 'refill' }]);
  assert.ok(ticket.items.every(item => !item.problem && !pickable(item)));
  assert.equal((await service.apply(ticket)).ok, false);
  assert.deepEqual(state.writes, []);
});

test('聊天、群组、角色、隔离槽、楼层、swipe 变化及排队状态都使诊断失效', async () => {
  for (const change of [
    f => { f.source.chatId = f.context.chatId = 'chat-b'; },
    f => { f.source.groupId = 'group-b'; },
    f => { f.source.characterId++; },
    f => { f.source.isolationKey = 'slot-b'; },
    f => { f.context.chat.push({ mes: '新楼层' }); },
    f => { f.context.chat[0].swipe_id++; },
    f => { f.context.chat[0].send_date = '明天'; },
    f => { f.state.busy = true; },
    f => { f.state.queued = true; },
    f => { f.state.data.sheet_people.content.splice(1, 0, null); },
    f => { f.state.data.sheet_time.content[1][1] = '初二'; },
  ]) {
    const f = fixture();
    const snap = await f.service.snapshot({ sheetKey: 'sheet_people' });
    assert.ok(await f.service.isCurrent(snap));
    const { ticket } = createTicket(proposal([cell]), snap);
    ticket.items[0].picked = true;
    change(f);
    assert.equal(await f.service.isCurrent(snap), false, String(change));
    assert.equal((await f.service.apply(ticket)).ok, false, String(change));
    assert.deepEqual(f.state.writes, []);
  }
});

test('等待备份时再次点击、切换来源、进入排队、改表都不得写入', async () => {
  for (const change of [
    f => { f.source.isolationKey = 'slot-b'; },
    f => { f.host.AutoCardUpdaterAPI = { ...f.api }; },
    f => f.service.invalidate(),
    f => { f.state.queued = true; },
    f => { f.state.data.sheet_time.content[1][1] = '初二'; },
    f => { f.api.zeroLayer.getSnapshot = async () => ({ ok: true, value: { snapshotToken: 'branch-b' } }); },
  ]) {
    const f = fixture();
    const ticket = await f.selected();
    const put = f.backups.put;
    f.backups.put = async record => {
      const id = await put(record);
      const again = await f.service.apply(ticket);
      assert.equal(again.ok, false);
      change(f);
      return id;
    };
    const result = await f.service.apply(ticket);
    assert.ok(result.backupId, result.text);
    assert.equal(result.ok, false, String(change));
    assert.deepEqual(f.state.writes, []);
  }
});

test('备份返回空编号或抛错时不调用任何写接口', async () => {
  const { service, selected, backups, state } = fixture();
  const ticket = await selected();
  for (const put of [async () => null, async () => { throw new Error('存储异常'); }]) {
    backups.put = put;
    const result = await service.apply(ticket);
    assert.equal(result.ok, false);
    assert.equal(result.backupId, undefined);
    assert.deepEqual(state.writes, []);
  }
});

test('第一次写入返回时聊天已切换，保留备份并中止后续操作', async () => {
  const { api, source, context, selected, service, state } = fixture();
  const ticket = await selected([cell, row]);
  const update = api.updateCell;
  api.updateCell = async (...args) => {
    const result = await update(...args);
    source.chatId = context.chatId = 'chat-b';
    return result;
  };
  const result = await service.apply(ticket);
  assert.equal(result.ok, false);
  assert.equal(result.interrupted, true);
  assert.deepEqual(state.writes, [['cell', '人物', 1, 2, '新值']]);
  assert.ok(result.results.every(r => !r.ok));
  const backup = await service.backup(result.backupId);
  assert.equal(backup.chatKey, 'chat-a');
  assert.deepEqual(JSON.parse(backup.tables), tables());
});

test('缺少来源标记、历史来源不可用、填表已排队或模式未知时不写入', async () => {
  const { api, state, service, selected } = fixture();
  const ticket = await selected();
  assert.equal((await service.apply({ ...ticket, scope: undefined })).ok, false);
  state.queued = true;
  await assert.rejects(service.snapshot());
  state.queued = false;
  api.zeroLayer.getSnapshot = async () => ({ ok: false, error: { code: 'busy' } });
  await assert.rejects(service.snapshot());
  assert.equal((await service.apply(ticket)).ok, false);
  delete api.zeroLayer;
  delete api.getTableHistoryContext;
  await assert.rejects(service.snapshot());
  assert.deepEqual(state.writes, []);
});

test('接口报告成功但读回不符时停下，不继续写入或重复应用', async () => {
  const { api, state, service, selected } = fixture();
  const ticket = await selected([cell, row]);
  api.updateCell = async () => true;
  const result = await service.apply(ticket);
  assert.equal(result.ok, false);
  assert.equal(result.interrupted, true);
  assert.ok(result.results.every(r => !r.ok));
  assert.equal(result.digest, '');
  assert.deepEqual(state.writes, []);
  for (const status of ['applying', 'undoing']) assert.equal(settleTicket({ ...ticket, state: status }).state, 'interrupted');
});

test('写入后有其他改动需二次确认，强制恢复仍会核对来源和备份', async () => {
  const { state, source, service, selected } = fixture();
  const ticket = await selected();
  const result = await service.apply(ticket);
  assert.ok(result.ok);
  const applied = { ...ticket, ...result };
  state.data.sheet_time.content[1][1] = '初二';
  assert.ok((await service.undo(applied)).confirm);
  source.isolationKey = 'slot-b';
  assert.equal((await service.undo(applied, { force: true })).ok, false);
  source.isolationKey = '';
  assert.equal((await service.undo({ ...applied, beforeDigest: 'mismatch' }, { force: true })).ok, false);
  assert.ok(!state.writes.includes('import'));
  assert.ok((await service.undo(applied, { force: true })).ok);
  assert.deepEqual(state.data, tables());
});

test('等待撤销备份读取时切换聊天，强制撤销也会中止', async () => {
  const { source, context, backups, state, service, selected } = fixture();
  const ticket = await selected();
  const applied = { ...ticket, ...await service.apply(ticket) };
  const get = backups.get;
  backups.get = async id => {
    const record = await get(id);
    source.chatId = context.chatId = 'chat-b';
    return record;
  };
  assert.equal((await service.undo(applied, { force: true })).ok, false);
  assert.ok(!state.writes.includes('import'));
});

test('零层诊断只读对应分支的表格和正文，不混入普通聊天，也不接受模型修改单', async () => {
  const { api, service, state } = fixture();
  const token = { snapshotToken: 'token-a', sessionId: 'session-a', branchId: 'branch-a' };
  const query = { version: 1, snapshotToken: token.snapshotToken };
  api.zeroLayer = {
    async getSnapshot() { return { ok: true, value: { ...token } }; },
    async readTable(input) {
      assert.deepEqual(input, query);
      return { ok: true, value: { ...token, tableData: tables() } };
    },
    async readHistory(input) {
      assert.deepEqual(input, { ...query, direction: 'older', limit: 2 });
      return { ok: true, value: { ...token, items: [
        { diagnostic: true, input: '诊断', body: '错误' }, { input: '问题', body: '回答' },
      ] } };
    },
  };
  const snapshot = await service.snapshot({ floors: 3 });
  assert.ok(await service.isCurrent(snapshot));
  assert.deepEqual(snapshot.branchChat, [{ mes: '问题', is_user: true }, { mes: '回答', is_user: false }]);
  assert.equal(createTicket(proposal([cell]), snapshot).ticket, null);
  const messages = repairMessages({}, {}, [{ role: 'user', content: '检查表格' }], {
    name: '小绘', material: { tables: '分支表', audit: '检查结果', readOnly: true },
  });
  assert.match(messages[0].content, /只读/);
  assert.match(messages[0].content, /检查结果/);
  assert.equal(messages.at(-1).content, '检查表格');
  token.snapshotToken = 'token-b';
  assert.equal(await service.isCurrent(snapshot), false);
  api.zeroLayer.readTable = async () => ({ ok: true, value: { ...query, tableData: tables() } });
  await assert.rejects(service.snapshot());
  assert.equal(state.exports, 0);
  assert.deepEqual(state.writes, []);
});

test('更早的正文或 swipe 变化使基于这些楼层的建议失效，不把正文写入修改单', async () => {
  for (const field of ['swipe_id', 'mes']) {
    const f = fixture();
    f.context.chat.unshift({ mes: '需要对照的片段', swipe_id: 1 });
    const snapshot = await f.service.snapshot({ floors: 2 });
    const ticket = await f.selected([cell], { floors: 2 });
    assert.ok(!JSON.stringify(ticket).includes('需要对照的片段'));
    f.context.chat[0][field] = field === 'mes' ? '改过' : 2;
    assert.equal(await f.service.isCurrent(snapshot), false);
    assert.equal((await f.service.apply(ticket)).ok, false);
    assert.deepEqual(f.state.writes, []);
  }
});

test('并发修改别的表时停止，恢复前识别配置变化，恢复结果未知时保留备份', async () => {
  const f = fixture();
  const update = f.api.updateCell;
  f.api.updateCell = async (...args) => {
    f.state.data.sheet_time.content[1][1] = '初九';
    return update(...args);
  };
  const ticket = await f.selected([cell, row]);
  const result = await f.service.apply(ticket);
  assert.ok(result.interrupted && result.backupId && !result.digest);
  assert.equal(f.state.writes.length, 1);
  const g = fixture();
  const clean = await g.selected();
  const receipt = { ...clean, ...await g.service.apply(clean) };
  g.state.data.sheet_time.sourceData = {note:'新的表格说明'};
  assert.ok((await g.service.undo(receipt)).confirm);
  g.api.importTableAsJson = async () => false;
  assert.ok((await g.service.undo(receipt, { force: true })).interrupted);
  assert.ok((await g.service.backup(receipt.backupId)).tables);
});

function replayFrom(api, read) {
  api.exportTableSnapshotsAtMessages = async ([messageIndex]) => ({
    success: true, snapshots: [{ messageIndex, data: structuredClone(read()) }],
  });
}

test('当前槽的存档与内存行不一致时，检修、发送和写入全部暂停', async () => {
  const { api, state, service, selected } = fixture();
  const saved = tables();
  replayFrom(api, () => saved);
  saved.mate.version++;
  saved.sheet_people.sourceData = { note: '原生恢复时可能更新模板说明' };
  const snapshot = await service.snapshot();
  const ticket = await selected();
  assert.ok(await service.isCurrent(snapshot));
  for (const [field, bad] of [['name', '另一个表'], ['content', [['row_id', '名字']]]]) {
    const original = saved.sheet_people[field];
    saved.sheet_people[field] = bad;
    await assert.rejects(service.snapshot(), /同步/);
    saved.sheet_people[field] = original;
  }
  saved.sheet_time.content[1][0] = '同名表另一条记录';
  assert.equal(await service.isCurrent(snapshot), false);
  assert.match((await service.apply(ticket)).text, /同步/);
  assert.deepEqual(state.writes, []);
});

test('支持回放却缺失、报错或回了错误楼层时，不降级到旧版直接写入', async () => {
  const { api, state, service } = fixture();
  for (const replay of [() => { throw Error('未加载'); }, () => null,
    () => ({ success: true, snapshots: [{ messageIndex: 1, data: state.data }] })]) {
    api.exportTableSnapshotsAtMessages = replay;
    await assert.rejects(service.snapshot(), /存档/);
  }
  assert.deepEqual(state.writes, []);
});

test('备份后换槽或首项写入后存档未同步，不再写下一项，也不能强制撤销到错误槽', async () => {
  for (const afterWrite of [false, true]) {
    const { api, state, selected, service } = fixture();
    const saved = tables();
    replayFrom(api, () => saved);
    const ticket = await selected([cell, row]);
    let backup;
    const result = await service.apply(ticket, { onBackup: id => {
      assert.ok(service.writing);
      backup = id;
      if (!afterWrite) saved.sheet_time.content[1][1] = '别的隔离槽';
    } });
    assert.equal(result.ok, false);
    assert.equal(result.interrupted, afterWrite);
    assert.match(result.text, /同步/);
    assert.ok(await service.backup(backup));
    assert.equal(service.writing, false);
    assert.match((await service.undo({ ...ticket, ...result }, { force: true })).text, /同步/);
    assert.equal(state.writes.length, afterWrite ? 1 : 0);
  }
});

test('强制恢复确认只对应当时看到的表格，不能跨变化、刷新或来源失效复用', async () => {
  const { state, service, selected } = fixture();
  const ticket = await selected();
  Object.assign(ticket, await service.apply(ticket));
  state.data.sheet_time.content[1][1] = '第一次改动';
  assert.ok((await service.undo(ticket, { force: true })).confirm);
  state.data.sheet_time.content[1][1] = '第二次改动';
  assert.ok((await service.undo(ticket, { force: true })).confirm);
  assert.ok((await service.undo(structuredClone(ticket), { force: true })).confirm);
  service.invalidate();
  assert.ok((await service.undo(ticket, { force: true })).confirm);
  assert.equal(state.writes.length, 1);
  assert.ok((await service.undo(ticket, { force: true })).ok);
  assert.deepEqual(state.data, tables());
});

test('WebView 拒绝访问 indexedDB 属性时桌宠仍可启动，备份仅留本次会话', async () => {
  const backups = createBackupStore({ get indexedDB() { throw new DOMException('拒绝访问', 'SecurityError'); } });
  assert.equal(backups.durable, false);
  const id = await backups.put({ tables: '仅内存' });
  assert.equal((await backups.get(id)).tables, '仅内存');
  assert.equal(await backups.get('不存在'), null);
  backups.close();
});
