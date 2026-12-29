import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTicket, ticketCounts, syncTicketActions } from '../repair-ticket.js';

// 修改单只依赖文本、子元素和 data-action，不引入浏览器运行时依赖。
class Element {
  constructor(tag) {
    this.tag = tag;
    this.childNodes = [];
    this.style = {};
    this.dataset = {};
    this.text = '';
  }
  setAttribute(name, value) { this[name] = value; }
  set textContent(text) { this.text = text; }
  get textContent() { return this.text + this.childNodes.map(node => node.textContent).join(''); }
  append(...nodes) { this.childNodes.push(...nodes); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  querySelectorAll(selector) {
    return this.childNodes.flatMap(node => [
      ...(selector === node.tag || selector === `[data-action="${node.dataset.action}"]` ? [node] : []),
      ...node.querySelectorAll(selector),
    ]);
  }
}

const doc = { createElement: tag => new Element(tag) };
const render = (ticket, options) => renderTicket(doc, ticket, { index: 4, ...options });
const control = (card, id) => card.querySelector(`[data-action="ticket-${id}"]`);
const ticket = {
  state: 'open', scope: 'chat', frame: 'last', beforeDigest: '1:123',
  items: [
    { kind: 'cell', id: 'i1', after: '新', before: '旧', picked: true },
    { kind: 'refill', id: 'i2', picked: true },
    { kind: 'preset', id: 'i3', after: '新预设', picked: true },
    { kind: 'preset', id: 'i4', after: '无效', problem: '没有这个预设' },
  ],
};

test('重填和切预设只提供单独的原生入口，不能混进应用所选', () => {
  const card = render(ticket);
  const native = card.querySelectorAll('[data-action="ticket-native"]');
  assert.deepEqual(native.map(b => [b.dataset.index, b.dataset.item, b.disabled]), [['4', 'i2', false], ['4', 'i3', false]]);
  assert.deepEqual(ticketCounts(ticket), { valid: 1, picked: 1 });
  assert.equal(card.querySelectorAll('input').length, 1);
  assert.match(card.textContent, /无法恢复全部楼层历史、LLM 预设或召回模式/);
  for (const flags of [{ pending: true }, { dbBusy: true }]) {
    syncTicketActions(card, ticket, flags);
    assert.ok(native.every(button => button.disabled));
    assert.ok(control(card, 'apply').disabled);
  }
  assert.equal(control(render({ ...ticket, state: 'applied' }), 'native'), undefined);
  assert.equal(control(render({ ...ticket, items: ticket.items.slice(1) }), 'apply'), undefined);
});

test('缺少来源的旧单禁用写入、跳转与撤销，保留两个备份入口', () => {
  for (const missing of ['scope', 'frame', 'beforeDigest']) {
    const old = { ...ticket, [missing]: '', backupId: 'tables', nativeBackupId: 'native' };
    const card = render(old);
    for (const id of ['all', 'pick', 'apply']) assert.ok(control(card, id).disabled);
    assert.equal(control(card, 'native'), undefined);
    const closed = render({ ...old, state: 'interrupted', undoConfirm: '是否继续？' });
    assert.ok(control(closed, 'undo').disabled);
    assert.equal(control(closed, 'undo-force'), undefined);
    for (const view of [card, closed]) {
      assert.equal(control(view, 'download').disabled, false);
      assert.equal(control(view, 'native-download').disabled, false);
    }
  }
});

test('中断后保留实际说明、撤销确认与下载，忙碌时禁止恢复', () => {
  const state = { ...ticket, state: 'interrupted', note: '未收到写入回执', backupId: 'backup', durable: false };
  const card = render(state);
  assert.match(card.textContent, /未收到写入回执/);
  assert.match(card.textContent, /刷新或关闭前下载/);
  assert.equal(control(card, 'undo').disabled, false);
  assert.equal(control(card, 'download').disabled, false);
  const confirm = render({ ...state, undoConfirm: '确认恢复？' }, { dbBusy: true });
  assert.equal(control(confirm, 'undo-force').disabled, true);
  assert.equal(control(confirm, 'download').disabled, false);
});

test('长内容和空值可直接阅读，展开删行原值不会勾选删除', () => {
  const long = '文字'.repeat(480) + '<末尾>';
  const card = render({ ...ticket, items: [
    { id: 'i1', kind: 'cell', before: long, after: '' },
    { id: 'i2', kind: 'row', changes: [{ column: '正文', before: '', after: long }] },
    { id: 'i3', kind: 'delete', row: 3, preview: '文字…',
      beforeRow: JSON.stringify([['row_id', '正文', '数量', '标记'], ['id3', long, 0, false]]) },
  ] });
  assert.equal(card.querySelector('del').textContent, long);
  assert.equal(card.querySelector('ins').textContent, '（清空）');
  assert.equal(card.querySelectorAll('del')[1].textContent, '（空）');
  assert.equal(card.querySelectorAll('ins')[1].textContent, long);
  const details = card.querySelector('details');
  assert.ok(details.textContent.includes(long));
  assert.match(details.textContent, /数量\s+0\s+标记\s+false/);
  assert.ok(card.querySelectorAll('label').every(label => !label.querySelector('details')));
});
