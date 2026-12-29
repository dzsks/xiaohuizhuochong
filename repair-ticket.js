// 修改单卡片：只按单子的状态把它画出来。勾选、应用、撤销都用 data-action 交给聊天窗处理。
import { pickable } from './repair.js';

const STAMPS = { open: '待你确认', applying: '写入中…', applied: '已写入', dismissed: '没有采用', undoing: '撤销中…', undone: '已撤销', interrupted: '结果未知' };

function where(item) {
  if (item.kind === 'preset') return ['剧情推进', '当前聊天的预设'];
  if (item.kind === 'refill') return ['数据库', '重新填一次表'];
  if (item.kind === 'unknown') return [item.label || '未知操作', ''];
  const place = item.kind === 'insert' ? '新增一行' : item.kind === 'delete' ? `删除第 ${item.row ?? '?'} 行`
    : [item.row ? `第 ${item.row} 行` : '', item.kind === 'cell' ? item.column : item.changes?.length ? `改 ${item.changes.length} 列` : ''].filter(Boolean).join(' · ');
  return [item.table || '（没写表名）', place];
}

const scoped = ticket => Boolean(ticket.scope && ticket.frame && ticket.beforeDigest);

function displayValue(value, clearing = false) {
  if (value == null || value === '') return clearing ? '（清空）' : '（空）';
  const text = String(value);
  return text.trim() ? text : `（仅含空白字符 ${JSON.stringify(text)}）`;
}

function deletedRow(beforeRow) {
  try {
    const [headers, cells] = JSON.parse(beforeRow);
    if (Array.isArray(headers) && Array.isArray(cells)) {
      return Array.from({ length: Math.max(headers.length, cells.length) }, (_, i) =>
        `${headers[i] || (i ? '第 ' + i + ' 列' : 'row_id')}  ${displayValue(cells[i])}`).join('\n');
    }
  } catch { /* 旧修改单可能只留有原始文本。 */ }
  return String(beforeRow);
}

export function ticketCounts(ticket) {
  const valid = ticket.items.filter(pickable);
  return { valid: valid.length, picked: valid.filter(item => item.picked).length };
}

// 勾选时只改按钮文字，不重画整段记录，键盘焦点留在勾选框上。
export function syncTicketActions(card, ticket, { dbBusy = false, pending = false } = {}) {
  const { valid, picked } = ticketCounts(ticket);
  const enabled = ticket.state === 'open' && scoped(ticket) && !pending;
  const apply = card.querySelector('[data-action="ticket-apply"]');
  const all = card.querySelector('[data-action="ticket-all"]');
  if (apply) { apply.textContent = `应用所选（${picked} 处）`; apply.disabled = !enabled || !picked || dbBusy; }
  if (all) { all.textContent = valid && picked === valid ? '全不选' : '全选'; all.disabled = !enabled || !valid; }
  for (const button of card.querySelectorAll('[data-action="ticket-native"]')) button.disabled = !enabled || dbBusy;
}

export function renderTicket(doc, ticket, { index, dbBusy = false, pending = false, durable = true }) {
  const node = (tag, text, className) => {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (className) element.className = className;
    return element;
  };
  const action = (text, name, className) => {
    const control = node('button', text, className); control.type = 'button';
    control.dataset.action = name; control.dataset.index = String(index);
    return control;
  };
  // 移动端无法悬停查看 title，直接显示完整差异。
  const value = (tag, text) => node(tag, displayValue(text, tag === 'ins'));
  const arrow = () => node('span', '→', 'erii-repair__arrow');
  const busy = pending || ['applying', 'undoing'].includes(ticket.state);
  const trusted = scoped(ticket);
  const appendDownloads = parent => {
    if (ticket.backupId) {
      const save = action('下载写入前备份', 'ticket-download'); save.disabled = busy; parent.append(save);
    }
    if (ticket.nativeBackupId) {
      const save = action('下载跳转前备份', 'ticket-native-download'); save.disabled = busy; parent.append(save);
    }
  };
  const card = node('div', undefined, 'erii-repair__ticket');
  card.dataset.state = ticket.state;
  const head = node('div', undefined, 'erii-repair__head');
  head.append(node('strong', `修改单 · ${ticket.items.length} 项`), node('small', trusted ? '写入或跳转前会备份当前表格' : '旧版修改单'));
  card.append(node('span', !trusted && ticket.state === 'open' ? '仅供查看' : STAMPS[ticket.state] || '', 'erii-repair__stamp'), head);
  if (!trusted) card.append(node('p', '缺少聊天、楼层或表格来源信息，无法安全应用或撤销。请重新检修。', 'erii-repair__hint'));
  if (ticket.nativeBackupId || ticket.items.some(item => ['refill', 'preset'].includes(item.kind)))
    card.append(node('p', '重填和切换预设需要在奶龙中单独确认。表格备份无法恢复全部楼层历史、LLM 预设或召回模式。', 'erii-repair__hint'));
  if ((ticket.backupId || ticket.nativeBackupId) && (ticket.durable === false || !durable))
    card.append(node('p', '备份仅在当前页面有效，请在刷新或关闭前下载。', 'erii-repair__hint'));
  const results = new Map((ticket.results || []).map(result => [result.id, result]));
  for (const item of ticket.items) {
    const native = item.kind === 'refill' || item.kind === 'preset';
    const row = node(native ? 'div' : 'label', undefined, 'erii-repair__item');
    row.dataset.kind = item.kind;
    if (item.problem) row.dataset.problem = 'true';
    const [table, place] = where(item);
    const title = node('span', `${table} `, 'erii-repair__where');
    if (place) title.append(node('em', `· ${place}`));
    if (native) {
      row.append(node('span', '↗', 'erii-repair__arrow'));
    } else {
      const box = node('input'); box.type = 'checkbox';
      box.dataset.action = 'ticket-pick'; box.dataset.index = String(index); box.dataset.item = item.id;
      box.checked = Boolean(item.picked) && pickable(item);
      box.disabled = !trusted || ticket.state !== 'open' || !pickable(item) || busy;
      box.setAttribute('aria-label', `${table} ${place}`.trim());
      row.append(box);
    }
    row.append(title);
    const diff = node('span', undefined, 'erii-repair__diff');
    // 核对没通过的条目没有可信的新旧值，只显示原因。
    if (item.kind === 'cell' ? item.after !== undefined : item.kind === 'preset' && Boolean(item.after))
      diff.append(value('del', item.kind === 'preset' ? item.before || '跟随全局设置' : item.before), arrow(), value('ins', item.after));
    else if (item.kind === 'row') for (const change of item.changes || []) {
      const line = node('span', undefined, 'erii-repair__change');
      line.append(node('b', change.column), value('del', change.before), arrow(), value('ins', change.after));
      diff.append(line);
    }
    else if (item.kind === 'insert') for (const entry of item.values || []) {
      const line = node('span', undefined, 'erii-repair__change');
      line.append(node('b', entry.column), node('ins', displayValue(entry.after)));
      diff.append(line);
    }
    else if (item.kind === 'delete') diff.append(value('del', item.preview || `第 ${item.row} 行`));
    else if (item.kind === 'refill') diff.append(node('span', '请核对重填范围。确认后会调用奶龙配置的填表 API，可能产生费用。'));
    if (diff.childNodes.length) row.append(diff);
    if (item.reason) row.append(node('span', item.reason, 'erii-repair__why'));
    if (item.problem) row.append(node('span', item.problem, 'erii-repair__problem'));
    const result = results.get(item.id);
    if (result) { const line = node('span', `${result.ok ? '✓' : '✗'} ${result.text}`, 'erii-repair__result'); line.dataset.ok = String(result.ok); row.append(line); }
    if (native && trusted && ticket.state === 'open' && !item.problem) {
      const actions = node('div', undefined, 'erii-repair__actions');
      actions.style.gridColumn = '2';
      const button = action(item.kind === 'preset' ? '去奶龙核对预设' : '去奶龙核对重填范围', 'ticket-native');
      button.dataset.item = item.id;
      actions.append(button);
      row.append(actions);
    }
    card.append(row);
    // 展开详情时不能连带勾选删除。完整原值还保留了摘要省略的空列、0 和 false。
    if (item.kind === 'delete' && item.beforeRow) {
      const details = node('details', undefined, 'erii-repair__hint');
      const original = node('div', deletedRow(item.beforeRow));
      original.style.whiteSpace = 'pre-wrap';
      original.style.overflowWrap = 'anywhere';
      details.append(node('summary', `查看第 ${item.row} 行完整原值`), original);
      card.append(details);
    }
  }
  if (ticket.state === 'open') {
    const actions = node('div', undefined, 'erii-repair__actions');
    if (ticket.items.some(pickable))
      actions.append(action('全选', 'ticket-all'), action('应用所选（0 处）', 'ticket-apply', 'erii-chat__send'));
    const dismiss = action('不采用', 'ticket-dismiss'); dismiss.disabled = busy;
    actions.append(dismiss);
    appendDownloads(actions);
    card.append(actions);
    syncTicketActions(card, ticket, { dbBusy, pending: busy });
    if (dbBusy && trusted) card.append(node('p', '数据库正在处理任务，等它忙完再操作。', 'erii-repair__hint'));
    if (ticket.note) card.append(node('p', ticket.note, 'erii-repair__hint'));
    return card;
  }
  const receipt = node('div', undefined, 'erii-repair__receipt');
  receipt.dataset.state = ticket.state;
  const text = {
    applied: `${ticket.note || '已写入。'}${ticket.backupId ? '写入前已备份。' : ''}`,
    undone: ticket.note || '已撤销。', dismissed: '已关闭这张修改单。',
    interrupted: ticket.note || '写入或撤销结果尚未核实，请先在奶龙中核对当前表格。',
    applying: '正在按顺序写入…', undoing: '正在恢复备份…',
  }[ticket.state] || '';
  receipt.append(node('span', text));
  const canUndo = ticket.backupId && ['applied', 'interrupted'].includes(ticket.state);
  if (canUndo && !(trusted && ticket.undoConfirm)) {
    const undo = action('撤销', 'ticket-undo'); undo.disabled = !trusted || busy || dbBusy; receipt.append(undo);
  }
  appendDownloads(receipt);
  card.append(receipt);
  if (canUndo && trusted && ticket.undoConfirm) {
    const confirm = node('div', undefined, 'erii-repair__confirm');
    const force = action('仍要撤销', 'ticket-undo-force'); force.disabled = busy || dbBusy;
    const keep = action('先不撤销', 'ticket-keep'); keep.disabled = busy;
    confirm.append(node('span', ticket.undoConfirm), force, keep);
    card.append(confirm);
  }
  if (dbBusy && trusted && canUndo)
    card.append(node('p', '数据库正在处理任务，等它忙完再撤销。', 'erii-repair__hint'));
  return card;
}
