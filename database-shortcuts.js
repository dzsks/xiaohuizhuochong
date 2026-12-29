// 一键打开数据库的某个版面。打开数据库走它公开的 AutoCardUpdaterAPI；
// 跳到指定版面要调用它界面里的切页动作（等同于点它的侧边栏），只换页面，不读写表格、不碰任务。
// 找不到切页动作时退回点侧边栏，再不行就只打开数据库。
export const DATABASE_PAGES = Object.freeze([
  { id: 'dashboard', label: '仪表盘', icon: 'gauge' },
  { id: 'form-fill', label: '填表工作台', icon: 'table' },
  { id: 'plot', label: '剧情推进', icon: 'compass' },
  { id: 'data-mgmt', label: '数据管理', icon: 'archive' },
  { id: 'api', label: 'API', icon: 'plug' },
  { id: 'visualizer', label: '看表格', icon: 'grid' },
]);
const TITLES = { dashboard: '仪表盘', 'form-fill': '填表工作台', plot: '剧情推进', 'data-mgmt': '数据管理', api: 'API', 'advanced-tools': '高级工具' };

// 报错时“去看看”该去哪：接口类问题去 API 版面，其余去高级工具（运行日志）。
export function pageForNotice(text) {
  return /API|api|密钥|key|401|403|429|额度|余额|模型|超时|timeout|网络|连接|代理/.test(String(text || '')) ? 'api' : 'advanced-tools';
}

function readView(doc) {
  const root = doc.getElementById('acu-app-v2');
  const stores = root?.__vue_app__?.config?.globalProperties?.$pinia?._s;
  const app = root?._vnode?.component?.setupState;
  const router = stores?.get?.('acu-v2-router') || app?.router;
  const editor = stores?.get?.('acu-v2-visualizer') || app?.visualizer;
  const shell = stores?.get?.('acu-v2-root-shell') || app?.rootShell;
  return {
    root, app, editor, shell,
    router: typeof router?.setActivePage === 'function' ? router : null,
    editing: editor?.isActive ?? Boolean(root?.querySelector?.('.acu-visualizer-surface')),
  };
}

function clickMenuItem(host, doc) {
  const item = doc.getElementById('acu-v2-menu-item') || doc.getElementById('shujuku_v120-menu-item')
    || [...(doc.querySelectorAll?.('#extensionsMenu .list-group-item') || [])].find(node => node.querySelector('.fa-database') && /数据库/.test(node.textContent || ''));
  if (!item || !(item instanceof host.HTMLElement)) return false;
  item.click();
  return true;
}

const wait = (host, ms) => new Promise(resolve => host.setTimeout(resolve, ms));

async function openApp(host, doc) {
  for (const [api, method] of [[host.AutoCardUpdaterAPI, 'openSettings'], [host.AutoCardUpdaterV2API, 'open']]) {
    if (typeof api?.[method] !== 'function') continue;
    try { if (await api[method]() !== false) return true; } catch { /* 继续尝试其他入口 */ }
  }
  return clickMenuItem(host, doc);
}

const inProgress = new WeakSet();
const inexact = reason => ({ ok: true, exact: false, reason });
const missing = () => ({ ok: false, exact: false, reason: '未找到数据库入口，请先启用数据库。' });
const hidden = (view, id) => Array.isArray(view.router?.visiblePages) && !view.router.visiblePages.some(page => page.id === id);

// 编辑器由独立的状态控制。只改路由时，背后的页会切换，前面的编辑器仍然挡着。
// 必须经过数据库自己的关闭流程，等待用户选择保存、丢弃或取消。直接 closeSurface() 会清空草稿。
async function leaveEditor(host, view) {
  if (view.editor?.isSaving || view.editor?.assistantIsRunning)
    return inexact('表格编辑器还在处理任务，请等它完成后再切换。');
  if (view.editor?.isActive !== true || typeof view.app?.closeApp !== 'function')
    return inexact('请先在数据库里关闭表格编辑器，再打开目标版面。');
  try {
    await view.app.closeApp();
  } catch {
    return inexact('表格编辑器未能正常关闭，请在数据库里检查草稿。');
  }
  const current = readView(host.document);
  if (current.root !== view.root || current.editor !== view.editor)
    return inexact('数据库已重新加载，请重新选择版面。');
  if (current.editing) return inexact('已保留表格编辑器，未切换版面。');
  // 从桌宠直接进入编辑器时，原生关闭动作会连同外层面板一起关闭。
  if (current.shell?.isOpen !== true && !(await openApp(host, host.document))) return missing();
  return null;
}

async function navigate(host, pageId) {
  const doc = host.document;
  const api = host.AutoCardUpdaterAPI;
  if (pageId === 'visualizer') {
    // 同时安装了两套入口时，旧入口可能仍然存在但无法打开新版编辑器。
    for (const target of new Set([api, host.AutoCardUpdaterV2API])) {
      if (typeof target?.openVisualizer !== 'function') continue;
      try {
        if (await target.openVisualizer() === false) continue;
        const view = readView(doc);
        if (view.editing && view.shell?.isOpen !== false) return { ok: true, exact: true };
      } catch { /* 尝试下一个原生入口 */ }
    }
    return await openApp(host, doc) ? inexact('未能进入表格编辑器，已打开数据库。') : missing();
  }
  if (!(await openApp(host, doc))) return missing();
  let view = readView(doc);
  // 菜单入口可能延迟挂载 Vue 根节点。
  for (let attempt = 0; attempt < 20 && !view.router && !view.editing; attempt++) {
    if (view.root?.querySelector?.('.acu-v2-sidebar__item')) break;
    await wait(host, 50);
    view = readView(doc);
  }
  const title = TITLES[pageId];
  if (hidden(view, pageId)) return inexact(`「${title || pageId}」在当前数据库的功能档位里没有显示，已打开数据库。`);
  if (view.editing) {
    const blocked = await leaveEditor(host, view);
    if (blocked) return blocked;
    view = readView(doc);
  }
  if (view.editing || view.shell?.isOpen === false || hidden(view, pageId))
    return inexact('当前数据库界面已变化，请重新选择版面。');
  if (view.router) {
    await view.router.setActivePage(pageId);
    const current = readView(doc);
    if (!current.editing && current.shell?.isOpen !== false && current.router?.activePageId === pageId)
      return { ok: true, exact: true };
  } else {
    const buttons = view.root?.querySelectorAll?.('.acu-v2-sidebar__item, nav button, [role="tab"], nav a') || [];
    const button = [...buttons].find(node => node.dataset?.pageId === pageId || (title && node.textContent?.trim() === title));
    if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
      button.click();
      await wait(host, 0);
      const current = readView(doc);
      const selected = button.getAttribute('aria-current') === 'page' || button.getAttribute('aria-selected') === 'true';
      if (current.root === view.root && !current.editing && current.shell?.isOpen !== false && (selected || current.router?.activePageId === pageId))
        return { ok: true, exact: true };
    }
  }
  return inexact('已打开数据库，但没能自动跳到对应版面。');
}

// 返回 { ok, exact, reason }。等待保存提示时，第二次点击不能再打开一份确认框。
export async function openDatabasePage(host, pageId = 'dashboard') {
  const doc = host.document;
  if (inProgress.has(doc)) return inexact('正在切换数据库版面，请先处理当前提示。');
  inProgress.add(doc);
  try { return await navigate(host, pageId); }
  catch { return { ok: false, exact: false, reason: '数据库界面暂时不可用，请稍后重试。' }; }
  finally { inProgress.delete(doc); }
}
