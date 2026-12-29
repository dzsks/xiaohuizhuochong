import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpriteLoader } from '../sprite-loader.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const tasks = new Map(), attempted = [], changes = [];
  const failures = new Set(), hung = new Set(), decoding = new Map(), elementErrors = new Set();
  let serial = 0;
  class Image {
    removeAttribute() { this.url = ''; }
    getAttribute() { return this.url || null; }
    get src() { return this.url || ''; }
    set src(url) {
      if (this !== element) attempted.push(url);
      this.url = url;
      this.complete = false;
      if (hung.has(url)) return;
      queueMicrotask(() => {
        if (this.url !== url) return;
        this.complete = true;
        this.naturalWidth = failures.has(url) || this === element && elementErrors.has(url) ? 0 : 256;
        if (this.naturalWidth) this.onload?.();
        else this.onerror?.();
      });
    }
    decode() { return decoding.get(this.url) || Promise.resolve(); }
  }
  const host = {
    Image,
    setTimeout(fn, time) { tasks.set(++serial, { fn, time }); return serial; },
    clearTimeout(id) { tasks.delete(id); },
  };
  const element = new Image();
  const loader = createSpriteLoader(host, element, { onStatus: value => changes.push(value) });
  async function tick() {
    assert.equal(tasks.size, 1);
    const [id, { fn, time }] = tasks.entries().next().value;
    tasks.delete(id);
    fn(); await settle();
    return time;
  }
  return { loader, element, attempts: attempted, changes, tasks, failures, hung, decoding, elementErrors, tick };
}

test('deduplicate, use fallback after failure, and recover preferred image without flickering', async () => {
  const { loader, element, changes, attempts, failures, tick, tasks } = setup();
  failures.add('custom');
  loader.show(['custom', null, 'custom', 'base', '']);
  loader.show(['custom', 'base']);
  await settle();
  assert.deepEqual(attempts, ['custom', 'base']);
  assert.equal(element.src, 'base');
  failures.clear();
  assert.equal(await tick(), 30000);
  loader.show(['custom', 'base']);
  assert.equal(element.src, 'custom');
  assert.deepEqual(changes, [true]);
  assert.equal(tasks.size, 0);
});

test('last good frame survives hung load, late decode and element error during a new pose', async () => {
  const { loader, element, changes, hung, decoding, elementErrors, tick } = setup();
  loader.show(['idle']);
  await settle();
  hung.add('offline');
  let finishDecode;
  decoding.set('old', new Promise(resolve => { finishDecode = resolve; }));
  loader.show(['offline', 'old']);
  await tick();
  assert.equal(element.src, 'idle');
  elementErrors.add('bad');
  loader.show(['bad', 'idle']);
  await settle();
  assert.equal(element.src, 'idle');
  loader.show(['new']);
  await settle();
  finishDecode();
  await settle();
  assert.equal(element.src, 'new');
  assert.deepEqual(changes, [true]);
});

test('timeouts cover decode and retries back off even when show is called repeatedly', async () => {
  const { loader, element, tasks, attempts, failures, decoding, tick } = setup();
  decoding.set('stuck', new Promise(() => {}));
  failures.add('idle');
  loader.show(['stuck', 'idle']);
  await settle();
  assert.equal(await tick(), 4500);
  assert.deepEqual(attempts, ['stuck', 'idle']);
  decoding.clear();
  failures.add('stuck');
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000]) {
    loader.show(['stuck', 'idle']);
    assert.equal(await tick(), delay);
  }
  failures.clear();
  assert.equal(await tick(), 30000);
  assert.equal(element.src, 'stuck');
  assert.equal(tasks.size, 0);
});

test('reclaim lost visible image and cancel retries on reset or destroy', async () => {
  const { loader, element, changes, hung, tasks } = setup();
  loader.show(['skin', 'normal']);
  await settle();
  element.onerror();
  await settle();
  assert.equal(element.src, 'normal');
  assert.deepEqual(changes, [true, false, true]);
  loader.reset();
  assert.equal(element.src, '');
  assert.equal(tasks.size, 0);
  assert.deepEqual(changes, [true, false, true, false]);
  hung.add('slow');
  loader.show(['slow']);
  loader.destroy();
  loader.show(['late']);
  await settle();
  assert.equal(tasks.size, 0);
  assert.equal(element.src, '');
});

test('switching to a character with no image never restores the previous character', async () => {
  const { loader, element, changes, decoding, tasks } = setup();
  let finish;
  decoding.set('previous', new Promise(resolve => { finish = resolve; }));
  loader.show(['previous']);
  await settle();
  loader.reset();
  loader.show([undefined, null, '']);
  finish();
  await settle();
  assert.equal(element.src, '');
  assert.deepEqual(changes, []);
  assert.equal(tasks.size, 0);
});

test('same pose recovers a missing src or an unloaded frame without an error event', async () => {
  const { loader, element, changes, attempts, tasks } = setup();
  loader.show(['idle']);
  await settle();
  element.removeAttribute('src');
  loader.show(['idle']);
  await settle();
  assert.equal(element.src, 'idle');
  element.naturalWidth = 0;
  element.complete = false;
  loader.recover();
  await settle();
  loader.recover();
  assert.deepEqual(changes, [true, false, true, false, true]);
  assert.deepEqual(attempts, ['idle', 'idle', 'idle']);
  assert.equal(tasks.size, 0);
});

test('coming online resumes failed loads but preserves in-flight decodes and healthy images', async () => {
  const { loader, failures, attempts, decoding, element, tasks } = setup();
  failures.add('offline');
  loader.show(['offline']);
  await settle();
  assert.equal(tasks.size, 1);
  loader.recover();
  assert.deepEqual(attempts, ['offline']);
  failures.clear();
  let done;
  decoding.set('offline', new Promise(resolve => { done = resolve; }));
  loader.recover(true);
  await settle();
  loader.recover(true);
  done();
  await settle();
  loader.recover(true);
  assert.equal(element.src, 'offline');
  assert.deepEqual(attempts, ['offline', 'offline']);
  assert.equal(tasks.size, 0);
});

test('a rejected decode or removal during the visible decode falls back without reporting a broken frame', async () => {
  const { loader, attempts, decoding, element, changes } = setup();
  decoding.set('bad', { then: (_, reject) => reject(new Error('bad decode')) });
  let done;
  const waiting = new Promise(resolve => { done = resolve; });
  element.decode = () => element.src === 'gone' ? waiting : Promise.resolve();
  loader.show(['bad', 'gone', 'idle']);
  await settle();
  assert.equal(element.src, 'gone');
  element.removeAttribute('src');
  done();
  await settle();
  assert.deepEqual(attempts, ['bad', 'gone', 'idle']);
  assert.equal(element.src, 'idle');
  assert.deepEqual(changes, [true]);
  loader.destroy();
});
