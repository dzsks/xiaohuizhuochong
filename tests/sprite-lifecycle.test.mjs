import test from 'node:test';
import assert from 'node:assert/strict';
import { onActivate, onDisable, onEnable } from '../index.js';

test('early activation waits for the document body, shares one retry and cancels it on disable', t => {
  const pending = new Map();
  let next = 0;
  t.mock.method(globalThis, 'setTimeout', fn => { pending.set(++next, fn); return next; });
  t.mock.method(globalThis, 'clearTimeout', id => pending.delete(id));
  const context = { extensionSettings: {}, saveSettingsDebounced() {} };
  const original = globalThis.window;
  globalThis.window = {
    document: { body: null },
    SillyTavern: { getContext: () => context },
    removeEventListener() {},
  };
  try {
    onActivate();
    onEnable();
    assert.equal(pending.size, 1);
    const [id, start] = pending.entries().next().value;
    pending.delete(id);
    start();
    assert.equal(pending.size, 1);
    const retry = pending.values().next().value;
    onDisable();
    assert.equal(pending.size, 0);
    retry();
    assert.equal(pending.size, 0);
  } finally {
    onDisable();
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});
