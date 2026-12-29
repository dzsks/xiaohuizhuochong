// 只通过奶龙的公开接口操作。异步读取、等待备份或确认时，聊天和隔离槽都可能切换。
import { digestTables, executionOrder, locateRow, clip, sheetsOf, recentFloors } from './repair.js';
import { openDatabasePage } from './database-shortcuts.js';

const NEEDED = ['exportTableAsJson', 'importTableAsJson', 'updateCell', 'updateRow', 'insertRow', 'deleteRow'];
const SWITCHED = '聊天、楼层、隔离槽或数据库已变化，请在当前数据上重新检修。';
const CHANGED = '表格在诊断或确认期间发生了变化，请重新检修。';
const ZERO = '零层分支仅支持只读诊断，普通表格接口无法安全写入该分支。';
const NOT_SYNCED = '当前聊天的存档与内存表格还没同步，已暂停检修。请等奶龙加载完成，核对聊天与隔离槽后重试。';
const NO_HISTORY = '奶龙暂时无法读出当前槽的存档。请核对聊天、隔离槽与表格加载状态后重试。';
const UNKNOWN = '暂时无法确认数据库模式或数据来源，请等聊天加载完成，或更新奶龙数据库再试。';
const done = text => ({ ok: true, text });
const failed = text => ({ ok: false, text });
const copy = data => JSON.parse(JSON.stringify(data || {}));

export function createRepairService(host, { backups, busy = () => false }) {
  const api = () => host.AutoCardUpdaterAPI;
  let revision = 0, writing = false;
  const confirmations = new WeakMap();
  const available = () => NEEDED.every(name => typeof api()?.[name] === 'function');
  function chatKey() {
    const ctx = host.SillyTavern?.getContext?.();
    return String(ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? '');
  }
  function source() {
    const ctx = api()?.getTableHistoryContext?.();
    if (!ctx || ctx.version !== 1 || ctx.chatId == null || ctx.chatId === '' || String(ctx.chatId) !== chatKey() || typeof ctx.isolationKey !== 'string') return '';
    return JSON.stringify([ctx.chatId, ctx.characterId, ctx.groupId, ctx.isolationKey]);
  }
  function frame(floors = 0) {
    const chat = host.SillyTavern?.getContext?.()?.chat || [];
    const evidence = floors > 0 ? recentFloors(chat, floors).map(floor => [floor, chat[floor.index]?.swipe_id ?? 0]) : [];
    return JSON.stringify([chat.length, chat.at(-1)?.swipe_id ?? 0, chat.at(-1)?.send_date ?? null,
      evidence.length ? digestTables(evidence) : '']);
  }
  function guard(c) {
    if (!c?.scope || !c.frame) return '缺少来源标记，旧版修改单仅供查看和下载备份，请重新检修。';
    if (c.database !== api() || c.revision !== revision || c.chatKey !== chatKey() || c.scope !== source() || c.frame !== frame(c.zero ? 0 : c.floors)) return SWITCHED;
    if (busy() || api().isTableFillInProgress?.()) return '数据库正在处理任务或等待填表，请稍后再试。';
    return '';
  }
  async function mode(db) {
    if (db.zeroLayer == null) return null;
    const r = await db.zeroLayer.getSnapshot?.({ version: 1 });
    if (r?.ok === false && r.error?.code === 'mode-disabled') return null;
    if (!r?.ok || !r.value?.snapshotToken) throw new Error(UNKNOWN);
    return r.value;
  }
  async function check(c) {
    const block = guard(c);
    if (block) return block;
    const current = await mode(c.database);
    return guard(c) || (current?.snapshotToken !== c.zero?.snapshotToken ? (current ? ZERO : SWITCHED) : '');
  }
  // 隔离槽刚切换时，getTableHistoryContext 先变化，exportTableAsJson 可能仍是上一槽。
  // 回放只核对各表的真实行、表头和名称。运行时可能补齐模板说明或提升 mate.version。
  function tableRows(data) {
    return Object.keys(data || {}).filter(key => key.startsWith('sheet_')).sort().map(key =>
      [key, data[key]?.name, data[key]?.content]);
  }
  async function synced(c) {
    const db = c.database;
    const initial = guard(c);
    if (initial) return initial;
    if (c.zero || typeof db.exportTableSnapshotsAtMessages !== 'function') return check(c);
    const index = (host.SillyTavern?.getContext?.()?.chat?.length ?? 0) - 1;
    if (index < 0) return NO_HISTORY;
    let replay;
    try { replay = await db.exportTableSnapshotsAtMessages([index]); }
    catch { return NO_HISTORY; }
    const blocked = await check(c) || guard(c);
    if (blocked) return blocked;
    const last = replay?.snapshots?.[0];
    if (!replay?.success || last?.messageIndex !== index || !last.data) return NO_HISTORY;
    const runtime = tableRows(db.exportTableAsJson());
    if (!runtime.length || JSON.stringify(runtime) !== JSON.stringify(tableRows(last.data))) return NOT_SYNCED;
    return '';
  }
  async function snapshot({ floors = 0, sheetKey = '' } = {}) {
    floors = Math.min(10, Math.max(0, Math.trunc(floors) || 0));
    if (!available()) throw new Error('未检测到奶龙数据库。');
    const c = { database: api(), chatKey: chatKey(), scope: source(), revision, frame: frame(), sheetKey, presets: [], current: '' };
    if (!c.scope) throw new Error(UNKNOWN);
    const blocked = guard(c);
    if (blocked) throw new Error(blocked);
    c.zero = await mode(c.database);
    const afterMode = guard(c);
    if (afterMode) throw new Error(afterMode);
    let all;
    c.floors = floors;
    if (c.zero) {
      const query = { version: 1, snapshotToken: c.zero.snapshotToken };
      const layer = c.database.zeroLayer;
      const table = await layer.readTable(query);
      if (!table?.ok || !table.value?.tableData || table.value.snapshotToken !== query.snapshotToken) throw new Error(UNKNOWN);
      all = copy(table.value.tableData);
      c.branchChat = [];
      if (floors > 0) {
        const page = await layer.readHistory({ ...query, direction: 'older', limit: Math.ceil(floors / 2) });
        if (!page?.ok || page.value?.snapshotToken !== query.snapshotToken) throw new Error(UNKNOWN);
        c.branchChat = page.value.items.filter(x => !x.diagnostic).flatMap(x => [{ mes: x.input, is_user: true }, { mes: x.body, is_user: false }]);
      }
      if (await check(c) || guard(c)) throw new Error(SWITCHED);
    } else {
      c.frame = frame(floors);
      const issue = await synced(c) || guard(c);
      if (issue) throw new Error(issue);
      all = copy(c.database.exportTableAsJson());
      try {
        c.presets = (c.database.getPlotPresetNames?.() || []).map(String);
        c.current = String(c.database.getCurrentPlotPreset?.() ?? '');
      } catch { c.presets = []; }
    }
    if (sheetKey && !sheetsOf(all).some(sheet => sheet.key === sheetKey)) throw new Error('所选表已失效，请重新选择。');
    if (sheetKey && sheetsOf(all).filter(s => s.name === all[sheetKey].name).length !== 1)
      throw new Error('所选表名称缺失或存在重名，请先在奶龙中核对表名。');
    c.data = sheetKey ? { [sheetKey]: all[sheetKey] } : all;
    c.digest = digestTables(all);
    c.historyKey = JSON.stringify([c.scope, c.zero?.sessionId, c.zero?.branchId, sheetKey, floors]);
    return c;
  }
  async function isCurrent(c) {
    try { return !(await synced(c)) && !guard(c) && (Boolean(c.zero) || c.digest === digestTables(c.database.exportTableAsJson())); }
    catch { return false; }
  }
  async function exclusive(run) {
    if (writing) return failed('已有一次检修操作正在进行，请等它结束。');
    writing = true;
    try { return await run(); }
    catch (error) { return failed(clip(error?.message || '检修失败，请核对当前表格。', 180)); }
    finally { writing = false; }
  }
  const capture = t => ({ database: api(), chatKey: t.chatKey, scope: t.scope, frame: t.frame, floors: t.floors, revision });
  async function backup(ticket, c, character, onBackup) {
    const block = await synced(c) || guard(c);
    if (block) throw new Error(block);
    const data = copy(c.database.exportTableAsJson());
    if (ticket.beforeDigest !== digestTables(data)) throw new Error(CHANGED);
    const id = await backups.put({ chatKey: c.chatKey, scope: c.scope, frame: c.frame, character, tables: JSON.stringify(data) });
    if (!id) throw new Error('备份失败，没有写入。');
    onBackup?.(id);
    return id;
  }
  async function applyOne(db, data, item) {
    const sheet = data[item.sheetKey];
    const matches = sheetsOf(data).filter(s => s.name === item.table);
    if (matches.length !== 1 || matches[0].key !== item.sheetKey || String(sheet.name) !== item.table) return failed('无法唯一定位表格。');
    if (data[item.sheetKey].content.length !== matches[0].rows.length + 1) return failed('表中有异常行，已跳过。');
    const headers = matches[0].headers;
    const changes = item.kind === 'cell' ? [item] : item.changes || item.values || [];
    if (changes.some(x => headers.indexOf(x.column) < 1 || headers.indexOf(x.column) !== headers.lastIndexOf(x.column))) return failed('表头发生变化或存在重名列。');
    const patch = Object.fromEntries(changes.map(x => [x.column, x.after]));
    let index = locateRow(data, item.sheetKey, item.rowId);
    if (item.kind === 'insert') {
      index = Number(await db.insertRow(item.table, patch));
      if (!(index > 0)) return failed('数据库没有接受这一行。');
    } else {
      if (index < 1) return failed('行号缺失或重复，无法定位。');
      if (item.kind === 'delete') {
        if (JSON.stringify([headers, sheet.content[index]]) !== item.beforeRow) return failed('这一行已经变化，没有删除。');
        if (!await db.deleteRow(item.table, index)) return failed('数据库拒绝了删除，请检查行锁。');
      } else {
        const moved = changes.find(x => String(sheet.content[index][headers.indexOf(x.column)] ?? '') !== x.before);
        if (moved) return failed(`「${moved.column}」的原值已经变化。`);
        // 奶龙会把纯数字列名当作列序号，必须传实际索引。
        const ok = item.kind === 'cell'
          ? await db.updateCell(item.table, index, headers.indexOf(item.column), item.after)
          : await db.updateRow(item.table, index, patch);
        if (!ok) return failed('数据库拒绝了写入，请检查列锁或行锁。');
      }
    }
    return { ok: true, index };
  }
  function verify(before, after, item, index) {
    // 在私有副本上重放唯一获准的变化。并发写入其他表时不把外部变化当作自己的结果。
    const rows = after?.[item.sheetKey]?.content;
    if (!Array.isArray(rows)) return false;
    const expected = before[item.sheetKey].content;
    if (item.kind === 'delete') expected.splice(index, 1);
    else {
      const changes = item.kind === 'cell' ? [item] : item.changes || item.values;
      if (item.kind === 'insert') {
        const id = rows[index]?.[0];
        if (id == null || locateRow(after, item.sheetKey, String(id)) !== index) return false;
        expected.splice(index, 0, [id, ...expected[0].slice(1).map(() => '')]);
      }
      if (!rows[index] || !expected[index]) return false;
      for (const x of changes) {
        const col = rows[0].findIndex(h => String(h) === x.column);
        if (col < 1 || String(rows[index][col] ?? '') !== x.after) return false;
        expected[index][col] = rows[index][col];
      }
    }
    return digestTables(before) === digestTables(after);
  }
  async function apply(ticket, { character = '', onBackup } = {}) {
    const items = executionOrder(ticket.items);
    if (!items.length) return failed('还没有勾选要修改的表格项。');
    const c = capture(ticket);
    const backupId = await backup(ticket, c, character, onBackup);
    const results = [];
    let blocked = '', digest = ticket.beforeDigest, uncertain = false;
    for (const item of items) {
      let outcome;
      try {
        blocked ||= await synced(c) || guard(c);
        const data = !blocked && copy(c.database.exportTableAsJson());
        if (!blocked && digestTables(data) !== digest) blocked = CHANGED;
        if (blocked) outcome = failed(blocked);
        else {
          uncertain = true;
          const result = await applyOne(c.database, data, item);
          blocked = await synced(c) || guard(c);
          if (blocked) outcome = failed(blocked);
          else {
            const after = c.database.exportTableAsJson();
            const next = digestTables(after);
            if (result.ok && verify(data, after, item, result.index)) {
              outcome = done('已写入并核对');
              digest = next;
              uncertain = false;
            } else if (!result.ok && next === digest) {
              outcome = result;
              uncertain = false;
            } else {
              blocked = '写入后的值与预期不符，已暂停。请打开表格核对或恢复备份。';
              outcome = failed(blocked);
            }
          }
        }
      } catch (error) { blocked = clip(error?.message || '写入异常，已暂停。', 140); outcome = failed(blocked); }
      results.push({ id: item.id, ...outcome });
    }
    const written = results.filter(result => result.ok).length;
    return { ok: written > 0 && !uncertain, interrupted: uncertain, results, backupId, digest: uncertain ? '' : digest, durable: backups.durable,
      text: `已核对 ${written}/${items.length} 处。${blocked || (written < items.length ? '请查看逐项结果。' : '')}` };
  }
  async function undo(ticket, { force = false } = {}) {
    const c = capture(ticket);
    let block = await check(c);
    if (block) return failed(block);
    const record = await backups.get(ticket.backupId);
    block = await synced(c) || guard(c);
    if (block) return failed(block);
    if (!record?.tables || record.scope !== c.scope || record.frame !== c.frame || record.chatKey !== c.chatKey ||
        digestTables(JSON.parse(record.tables)) !== ticket.beforeDigest) return failed('备份缺失或与修改单来源不符，没有恢复。');
    // 强制撤销只对用户看到警告时的那一份表格有效，跨刷新或再次改动后重新确认。
    const current = digestTables(c.database.exportTableAsJson());
    const approved = confirmations.get(ticket);
    confirmations.delete(ticket);
    if (current !== ticket.digest && (!force || approved?.backupId !== ticket.backupId || approved?.digest !== current || approved?.revision !== revision)) {
      confirmations.set(ticket, { backupId: ticket.backupId, digest: current, revision });
      return { ok: false, confirm: true, text: (force ? '确认期间数据又有变化，请再次核对。' : '结果未能核实或表格又有变化。') +
        '撤销会将当前整份表格恢复到写入前，之后的改动也会丢失。' };
    }
    const unknown = () => ({ ...failed('恢复结果尚未核实，请先在奶龙确认表格和聊天来源，备份仍可下载。'), interrupted: true });
    try {
      if (!await c.database.importTableAsJson(record.tables)) return unknown();
      block = await synced(c) || guard(c);
      if (block || digestTables(c.database.exportTableAsJson()) !== ticket.beforeDigest) return unknown();
    } catch { return unknown(); }
    return done('已恢复并核对写入前的表格。');
  }
  async function openNative(ticket, item, options = {}) {
    if (!['preset', 'refill'].includes(item?.kind) || item.problem || !ticket.items.includes(item)) return failed('建议已失效。');
    const c = capture(ticket);
    await backup(ticket, c, options.character, options.onBackup);
    const block = await synced(c) || guard(c);
    if (block) return failed(block);
    if (digestTables(c.database.exportTableAsJson()) !== ticket.beforeDigest) return failed(CHANGED);
    const preset = item.kind === 'preset';
    if (preset && (!c.database.getPlotPresetNames?.().includes(item.after) || String(c.database.getCurrentPlotPreset?.() ?? '') !== item.before))
      return failed('剧情预设已变化，请重新检修。');
    const result = await openDatabasePage(host, preset ? 'plot' : 'form-fill');
    if (!result.exact) return failed(result.reason || '请在奶龙中打开对应页面。');
    const target = host.document.getElementById(preset ? 'plot-preset-panel' : 'form-fill-manual-panel');
    target?.scrollIntoView?.({ block: 'start' });
    return done('表格已备份。请在奶龙页面核对并确认，桌宠没有执行切换或重填。');
  }
  return { available, snapshot, isCurrent,
    source() { try { return source(); } catch { return ''; } },
    invalidate: () => { revision++; },
    apply: (ticket, options) => exclusive(() => apply(ticket, options)),
    undo: (ticket, options) => exclusive(() => undo(ticket, options)),
    openNative: (ticket, item, options) => exclusive(() => openNative(ticket, item, options)),
    get writing() { return writing; },
    chatKey, backup: id => backups.get(id), get durable() { return backups.durable; } };
}
