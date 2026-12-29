import test from 'node:test';
import assert from 'node:assert/strict';
import { constrain, dockEdge, fromRatio, readBounds, toRatio, viewportChanged } from '../position.js';

const doc = { getElementById: () => null };
const host = { innerWidth: 360, innerHeight: 640 };
const saved = { x: 1, y: 1 };

test('hidden tabs never leave a 1px pet or reuse stale visual viewport offsets', () => {
  const zero = { innerWidth: 0, innerHeight: 0, visualViewport: { width: 0, height: 1, offsetTop: 666, offsetLeft: 640 } };
  const first = readBounds(zero, doc, 112);
  assert.equal(first.size, 112);
  assert.ok(viewportChanged(host, doc, first));
  const usable = readBounds(host, doc, 88);
  assert.deepEqual(readBounds(zero, doc, 88, usable), usable);
  assert.equal(viewportChanged(zero, doc, usable), false);
  const withDocument = { ...doc, documentElement: { clientWidth: 360, clientHeight: 640 } };
  assert.deepEqual(readBounds(zero, withDocument, 88), usable);
  assert.deepEqual(readBounds({ ...host, visualViewport: zero.visualViewport }, doc, 88), usable);
});

test('stale offsets after unzoom stay in the layout viewport and real pinch offsets are preserved', () => {
  const stale = { ...host, visualViewport: { width: 360, height: 640, offsetTop: 680, offsetLeft: 400 } };
  assert.deepEqual(readBounds(stale, doc, 88), readBounds(host, doc, 88));
  const rotating = { ...host, visualViewport: { width: 640, height: 360 } };
  assert.equal(readBounds(rotating, doc, 88).width, host.innerWidth);
  const zoom = { ...host, visualViewport: { width: 180, height: 320, offsetTop: 140, offsetLeft: 72 } };
  const bounds = readBounds(zoom, doc, 88);
  assert.equal(viewportChanged(zoom, doc, bounds), false);
  assert.equal(viewportChanged(host, doc, bounds), true);
  assert.equal(viewportChanged({ ...zoom, visualViewport: { ...zoom.visualViewport, offsetTop: 145 } }, doc, bounds), true);
  assert.deepEqual(fromRatio(saved, bounds), { x: 156, y: 360 });
  assert.deepEqual(toRatio(fromRatio(saved, bounds), bounds), saved);
});

test('keyboard, compact viewports, and interrupted drag leave the portrait accessible', () => {
  const keyboard = { ...host, visualViewport: { width: 360, height: 250, offsetTop: 80 } };
  const withForm = { getElementById: () => ({ getBoundingClientRect: () =>
    ({ left: 0, right: 360, width: 360, height: 62, top: 268, bottom: 330 }) }) };
  const bounds = readBounds(keyboard, withForm, 88);
  const point = fromRatio(saved, bounds);
  assert.equal(point.y + bounds.size, 256);
  assert.deepEqual(constrain({ x: NaN, y: Infinity }, bounds), { x: 8, y: 88 });
  assert.equal(dockEdge(point, bounds), 'bottom');
  const small = readBounds({ ...host, visualViewport: { width: 40, height: 36 } }, doc, 88);
  assert.equal(dockEdge(fromRatio(saved, small), small), null);
});

test('stale document and visual widths after rotation cannot strand the pet in landscape', () => {
  const layout = { ...doc, documentElement: { clientWidth: 640, clientHeight: 360 } };
  const rotating = { ...host, visualViewport: { width: 640, height: 360, offsetLeft: 0 } };
  const bounds = readBounds(rotating, layout, 112);
  assert.ok(fromRatio(saved, bounds).x + bounds.size <= host.innerWidth);
  assert.ok(viewportChanged(host, layout, bounds));
});
