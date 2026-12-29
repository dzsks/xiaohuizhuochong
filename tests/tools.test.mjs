import test from 'node:test';
import assert from 'node:assert/strict';
import { closeNativeMenu, openNativeMenu } from '../database-tools.js';

function fixture(enabled = true) {
  const markers = new Set();
  let tick, changed;
  const events = [];
  const original = enabled ? { x: 40, y: 50, width: 44, height: 44 } : null;
  const state = {
    hubState: Object.freeze({ petEnabled: Object.freeze({ value: enabled }) }),
    petRect: original, menu: null, menuOpen: false,
    requestMenu(source) {
      events.push(source);
      this.menuOpen = true;
      this.menu = {};
    },
    closeMenu(focus) {
      events.push(focus ? 'focus' : 'close');
      this.menu = null;
      this.menuOpen = false;
      changed?.(false);
    },
  };
  const layer = {
    type: { __name: 'DeskPetLayer' }, setupState: state,
    proxy: { $watch(get, notify) {
      assert.equal(get(), true);
      changed = notify;
      return () => { changed = null; };
    } },
  };
  const root = { _vnode: { component: layer } };
  const host = {
    document: {
      getElementById: id => id === 'acu-app-v2' ? root : null,
      body: {
        setAttribute: name => markers.add(name),
        removeAttribute: name => markers.delete(name),
      },
    },
    visualViewport: { width: 480, height: 640, offsetLeft: 5, offsetTop: 30 },
    setInterval(fn) { assert.ok(!tick); tick = fn; return 1; },
    clearInterval(id) { assert.equal(id, 1); tick = null; },
  };
  const box = { left: 160, top: 180, width: 90, height: 100 };
  const anchor = { getBoundingClientRect: () => box };
  function checkClosed(expected = original) {
    assert.ok(!tick && !changed);
    assert.equal(markers.size, 0);
    assert.equal(state.petRect, expected);
    assert.equal(state.menuOpen, false);
    assert.equal(state.hubState.petEnabled.value, enabled);
  }
  return { host, layer, state, markers, events, box, tick: () => tick(),
    open: () => openNativeMenu(host, anchor), close: () => closeNativeMenu(host), checkClosed };
}

test('调用原生菜单，重入不重复打开，原生关闭时还原位置并停止跟踪', async () => {
  const { open, close, state, markers, events, checkClosed } = fixture();
  assert.deepEqual(await open(), { ok: true });
  assert.deepEqual(await open(), { ok: true });
  assert.deepEqual(events, ['pointer']);
  assert.deepEqual(state.petRect, { x: 160, y: 180, width: 90, height: 100 });
  assert.ok(markers.has('data-erii-native-menu'));
  state.closeMenu();
  close();
  assert.deepEqual(events, ['pointer', 'close']);
  checkClosed();
});

test('原桌宠关闭时只借用临时坐标，锚点隐藏时退至可视区中央', async () => {
  const { open, close, state, box, tick, checkClosed } = fixture(false);
  box.width = 0;
  assert.equal((await open()).ok, true);
  assert.deepEqual(state.petRect, { x: 245, y: 350, width: 1, height: 1 });
  assert.equal(state.hubState.petEnabled.value, false);
  box.width = 90;
  tick();
  assert.equal(state.petRect.x, 160);
  close();
  checkClosed();
});

test('跟随小绘拖动，退出时保留原桌宠最后一次上报的位置', async () => {
  const { open, close, box, state, tick, checkClosed } = fixture();
  const resized = { x: 12, y: 45, width: 76, height: 76 };
  await open();
  state.petRect = resized;
  box.left = 220;
  tick();
  assert.equal(state.petRect.x, 220);
  close();
  checkClosed(resized);
  await open();
  const latest = { ...resized, x: 0 };
  state.petRect = latest;
  close();
  checkClosed(latest);
});

test('原桌宠自行打开的菜单不接管，卸载也不干预', async () => {
  const { state, open, close, markers, events } = fixture();
  state.requestMenu('keyboard');
  const before = state.petRect;
  assert.equal((await open()).ok, true);
  close();
  assert.deepEqual(events, ['keyboard']);
  assert.equal(state.petRect, before);
  assert.equal(state.menuOpen, true);
  assert.equal(markers.size, 0);
});

test('宿主缺失、菜单接口缺失、打开失败或组件尚未挂载时给出原因并还原现场', async () => {
  for (const prepare of [
    ({ host }) => { host.document.getElementById = () => null; },
    ({ state }) => { delete state.requestMenu; },
    ({ state }) => { state.requestMenu = () => { throw Error('未加载'); }; },
    ({ state }) => { state.requestMenu = () => { state.menuOpen = true; }; },
  ]) {
    const f = fixture();
    prepare(f);
    const outcome = await f.open();
    assert.equal(outcome.ok, false);
    assert.ok(outcome.reason);
    f.checkClosed();
  }
});

test('尚在打开时卸载，或打开后数据库重载，均清理菜单与回调', async () => {
  const { open, close, tick, host, checkClosed } = fixture();
  const pending = open();
  close();
  assert.equal((await pending).ok, false);
  checkClosed();
  assert.equal((await open()).ok, true);
  host.document.getElementById = () => null;
  tick();
  checkClosed();
});

test('切回前台遇到临时视口时，隐藏桌宠菜单使用有效窗口中心', async () => {
  const { host, open, close, state, box, checkClosed } = fixture(false);
  host.innerWidth = 400;
  host.innerHeight = 680;
  host.visualViewport = { width: 0, height: 1, offsetLeft: 500, offsetTop: 700 };
  box.width = 0;
  assert((await open()).ok);
  assert.deepEqual(state.petRect, { x: 200, y: 340, width: 1, height: 1 });
  close();
  checkClosed();
});

test('根节点复用、菜单被移除或原关闭函数已失效时可以回收临时坐标和定时器', async () => {
  for (const replace of [
    ({ host }) => { host.document.getElementById('acu-app-v2')._vnode = {}; },
    ({ state }) => { state.menu = null; },
    ({ layer, state }) => {
      layer.isUnmounted = true;
      state.closeMenu = () => { state.menuOpen = false; throw Error('已卸载'); };
    },
  ]) {
    const f = fixture();
    assert((await f.open()).ok);
    replace(f);
    f.tick();
    f.checkClosed();
  }
});

test('等待 Vue 挂载时连续打开菜单，只请求一次且共享结果', async () => {
  const { state, events, open, close, checkClosed } = fixture();
  state.requestMenu = async source => {
    events.push(source);
    state.menuOpen = true;
    await Promise.resolve();
    state.menu = {};
  };
  const results = await Promise.all([open(), open()]);
  assert(results.every(result => result.ok));
  assert.deepEqual(events, ['pointer']);
  close();
  checkClosed();
});
