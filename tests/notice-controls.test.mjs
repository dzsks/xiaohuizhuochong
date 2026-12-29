import test from 'node:test';
import assert from 'node:assert/strict';
import { createNoticeControls } from '../notice-controls.js';

function fixture() {
  const calls = [];
  const doc = { activeElement: null, createElement() {
    return { dataset: {}, addEventListener(name, cb) { this[name] = () => cb({ stopPropagation() {} }); } };
  } };
  const container = {
    children: [], ownerDocument: doc,
    contains(node) { return this.children.includes(node); },
    replaceChildren() { for (const el of this.children) el.isConnected = false; this.children = []; },
    append(node) { this.children.push(node); node.isConnected = true; },
  };
  let active;
  const controls = createNoticeControls(container, {
    current: () => active, refresh() {}, feedback: message => calls.push(message),
  });
  function render(key, actionBusy = false, items = []) {
    if (active?.key !== key) active = { key, skip: () => calls.push('skip:' + key),
      pause: () => calls.push('pause:' + key), resume: () => calls.push('resume:' + key) };
    active = { ...active, actionBusy };
    controls.render(active, items);
  }
  return { calls, controls, doc, container, render };
}

test('删除聚焦的旧按钮不会让下一片永久暂停，鼠标停留仍能暂停', () => {
  const { calls, controls, doc, container, render } = fixture();
  render('a');
  doc.activeElement = container.children[0];
  controls.hold('focus', true);
  render('b');
  assert.deepEqual(calls, ['pause:a', 'resume:a']);
  controls.hold('hover', true);
  render('c');
  controls.hold('hover', false);
  assert.deepEqual(calls.slice(2), ['pause:b', 'resume:b', 'pause:c', 'resume:c']);
  controls.destroy();
});

test('动作忙时禁用按钮，结束后原位恢复，卸载后丢弃未完成回调', async () => {
  const { calls, controls, container, render } = fixture();
  let fail;
  const actions = [{ label: '重试', run: () => new Promise((resolve, reject) => { fail = reject; }) }];
  render('a', true, actions);
  const [retry, skip] = container.children;
  assert(retry.disabled && skip.disabled);
  await skip.click();
  assert.deepEqual(calls, []);
  render('a', false, actions);
  assert.equal(container.children[0], retry);
  assert(!retry.disabled && !skip.disabled);
  const pending = retry.click();
  assert(retry.disabled && skip.disabled);
  controls.destroy();
  fail(Error('晚到的回调'));
  await pending;
  assert.deepEqual(calls, []);
  assert.deepEqual(container.children, []);
});
