import test from 'node:test';
import assert from 'node:assert/strict';
import { DATABASE_PAGES, openDatabasePage } from '../database-shortcuts.js';

function fixture({ confirm = async () => true } = {}) {
  const events = [];
  const shell = { isOpen: false };
  const editor = { isActive: false };
  const router = {
    activePageId: 'dashboard', visiblePages: [...DATABASE_PAGES, { id: 'advanced-tools' }],
    setActivePage(id) { events.push('route'); this.activePageId = id; },
  };
  const stores = new Map([
    ['acu-v2-root-shell', shell], ['acu-v2-visualizer', editor], ['acu-v2-router', router],
  ]);
  const app = {
    async closeApp() {
      events.push('guard');
      if (!await confirm()) return;
      editor.isActive = false;
      shell.isOpen = editor.wasShellOpen;
    },
  };
  const root = {
    __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } },
    _vnode: { component: { setupState: app } },
  };
  const host = {
    document: { getElementById: id => id === 'acu-app-v2' ? root : null },
    setTimeout,
    AutoCardUpdaterAPI: {
      openSettings() { events.push('open'); shell.isOpen = true; return true; },
      openVisualizer() {
        editor.wasShellOpen = shell.isOpen;
        editor.isActive = shell.isOpen = true;
        return true;
      },
    },
  };
  return { app, editor, events, host, router, shell, root, go: id => openDatabasePage(host, id) };
}

test('从桌宠直达表格后切换版面，原生关闭退出外层窗口时会重新打开', async () => {
  const { go, editor, events, shell, router } = fixture();
  assert.equal((await go('visualizer')).exact, true);
  assert.equal((await go('form-fill')).exact, true);
  assert.deepEqual(events, ['open', 'guard', 'open', 'route']);
  assert.equal(shell.isOpen, true);
  assert.equal(editor.isActive, false);
  assert.equal(router.activePageId, 'form-fill');
});

test('编辑器由数据库内部打开时，可切换到全部已显示的目标页', async () => {
  const { go, editor, router } = fixture();
  await go('api');
  for (const { id } of router.visiblePages.filter(page => page.id !== 'visualizer')) {
    await go('visualizer');
    assert.equal((await go(id)).exact, true);
    assert.equal(editor.isActive, false);
    assert.equal(router.activePageId, id);
  }
});

test('用户取消、保存失败或抛错时保留编辑器和草稿，不修改路由', async () => {
  for (const confirm of [async () => false, async () => { throw Error('保存失败'); }]) {
    const { go, editor, events, router } = fixture({ confirm });
    await go('visualizer');
    editor.dirty = true;
    assert.equal((await go('plot')).exact, false);
    assert.deepEqual(events, ['open', 'guard']);
    assert.equal(editor.isActive, true);
    assert.equal(editor.dirty, true);
    assert.equal(router.activePageId, 'dashboard');
  }
});

test('等候保存期间不重复弹窗，关闭完成后再跳转', async () => {
  let approve;
  const waiting = new Promise(resolve => { approve = resolve; });
  const { go, editor, events, router } = fixture({ confirm: () => waiting });
  await go('visualizer');
  const opening = go('plot');
  assert.equal((await go('data-mgmt')).exact, false);
  assert.equal(editor.isActive, true);
  assert.equal(router.activePageId, 'dashboard');
  approve(true);
  assert.equal((await opening).exact, true);
  assert.equal(events.filter(x => x === 'guard').length, 1);
  assert.equal(router.activePageId, 'plot');
});

test('不可见页面、保存中、编辑助手运行中或原生关闭入口缺失时，不强制关闭', async () => {
  const { app, editor, events, go } = fixture();
  await go('visualizer');
  assert.equal((await go('hidden')).exact, false);
  editor.isSaving = true;
  assert.equal((await go('api')).exact, false);
  editor.isSaving = false;
  editor.assistantIsRunning = true;
  assert.equal((await go('api')).exact, false);
  editor.assistantIsRunning = false;
  delete app.closeApp;
  assert.equal((await go('api')).exact, false);
  assert.equal(editor.isActive, true);
  assert.ok(events.every(e => e === 'open'));
});

test('路由被拒绝或表格没有实际打开时不报告精确跳转', async () => {
  const { go, host, router } = fixture();
  router.setActivePage = () => {};
  host.AutoCardUpdaterAPI.openVisualizer = () => true;
  assert.equal((await go('visualizer')).exact, false);
  assert.equal((await go('form-fill')).exact, false);
});

test('兼容只有 V2 入口或只有侧边栏的宿主', async () => {
  const { host, go, root } = fixture();
  host.AutoCardUpdaterV2API = { open: host.AutoCardUpdaterAPI.openSettings, openVisualizer: host.AutoCardUpdaterAPI.openVisualizer };
  delete host.AutoCardUpdaterAPI;
  assert.equal((await go('visualizer')).exact, true);
  assert.equal((await go('api')).exact, true);
  delete root.__vue_app__;
  const button = {
    dataset: { pageId: 'plot' },
    click() { this.selected = 'page'; },
    getAttribute() { return this.selected; },
  };
  root.querySelector = key => key === '.acu-v2-sidebar__item' ? button : null;
  root.querySelectorAll = () => [button];
  assert.equal((await go('plot')).exact, true);
  delete host.AutoCardUpdaterV2API;
  assert.equal((await go('api')).ok, false);
});

test('旧编辑器入口失效时改用 V2，编辑器未挂载时不会误报已打开', async () => {
  const { host, editor, root, go } = fixture();
  host.AutoCardUpdaterV2API = { openVisualizer: host.AutoCardUpdaterAPI.openVisualizer };
  host.AutoCardUpdaterAPI.openVisualizer = () => false;
  assert.equal((await go('visualizer')).exact, true);
  assert.equal(editor.isActive, true);
  delete root.__vue_app__;
  delete host.AutoCardUpdaterV2API;
  host.AutoCardUpdaterAPI.openVisualizer = () => true;
  assert.equal((await go('visualizer')).exact, false);
});

test('侧栏降级导航不触发已禁用的栏目', async () => {
  const { root, go } = fixture();
  delete root.__vue_app__;
  let clicked = false;
  const button = {
    dataset: { pageId: 'api' },
    getAttribute: name => name === 'aria-disabled' ? 'true' : null,
    click() { clicked = true; },
  };
  root.querySelector = () => button;
  root.querySelectorAll = () => [button];
  assert.equal((await go('api')).exact, false);
  assert.equal(clicked, false);
});
