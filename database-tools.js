// 使用数据库自己的动作菜单。追平预览、确认、召回记录和配置脱敏均由数据库处理。
import { findComponent } from './database-observer.js';
import { readViewport } from './position.js';

const sessions = new WeakMap();
const failed = reason => ({ ok: false, reason });

function measure(host, anchor) {
  const box = anchor?.getBoundingClientRect?.();
  const x = box?.left ?? box?.x, y = box?.top ?? box?.y;
  if ([x, y, box?.width, box?.height].every(Number.isFinite) && box.width > 0 && box.height > 0)
    return { x, y, width: box.width, height: box.height };
  // 桌宠隐藏时，小本子仍能从设置打开。
  const { left, top, width, height } = readViewport(host, host.document);
  return { x: left + width / 2, y: top + height / 2, width: 1, height: 1 };
}

function place(session) {
  const { host, state, anchor } = session;
  const box = measure(host, anchor);
  const previous = session.placed;
  // 原桌宠也可能响应视口变化上报新坐标，退出时要还给它最新的一份。
  if (state.petRect !== previous) session.original = state.petRect;
  else if (previous && Object.keys(box).every(key => previous[key] === box[key])) return;
  state.petRect = box;
  session.placed = state.petRect; // Vue 会把新对象转成代理。
}

function release(session, close = false) {
  const { host, state } = session;
  if (sessions.get(host) !== session) return;
  sessions.delete(host);
  if (session.timer != null) host.clearInterval(session.timer);
  try { session.unwatch?.(); } catch { /* 数据库可能已卸载 */ }
  host.document.body?.removeAttribute('data-erii-native-menu');
  try {
    if (close && state.menuOpen) state.closeMenu(false);
  } catch { /* 已销毁的菜单仍需还原原桌宠锚点 */ }
  finally {
    if (state.petRect === session.placed) state.petRect = session.original;
  }
}

export function closeNativeMenu(host) {
  const session = sessions.get(host);
  if (session) release(session, true);
}

export async function openNativeMenu(host, anchor) {
  const doc = host.document;
  const root = doc.getElementById('acu-app-v2');
  const layer = root && findComponent(root._vnode, 'DeskPetLayer');
  const state = layer?.setupState;
  // 热重载可能复用根节点并换掉它的 Vue 组件。
  const attached = () => root === doc.getElementById('acu-app-v2') && layer === findComponent(root._vnode, 'DeskPetLayer');
  const previous = sessions.get(host);
  if (previous) {
    if (previous.state === state && previous.opening) return previous.opening;
    if (previous.state === state && state.menuOpen && state.menu) return { ok: true };
    release(previous, true);
  }
  if (!root) return failed('请先启用龙血玄黄·数据库，等它加载完成后再打开。');
  if (typeof state?.requestMenu !== 'function' || typeof state.closeMenu !== 'function'
    || typeof state.menuOpen !== 'boolean' || !('petRect' in state))
    return failed('当前数据库没有可用的桌宠动作菜单，请更新数据库后刷新酒馆。');
  // 原桌宠独立打开的菜单由它自己管理。
  if (state.menuOpen) return state.menu ? { ok: true } : failed('数据库菜单尚未就绪，请稍后再试。');
  const session = { host, state, anchor, original: state.petRect };
  sessions.set(host, session);
  session.opening = mountMenu(session, layer, attached);
  try { return await session.opening; }
  finally { session.opening = null; }
}

async function mountMenu(session, layer, attached) {
  const { host, state } = session;
  const doc = host.document;
  try {
    // 即使数据库关闭了原桌宠，也只临时提供菜单锚点，不写它的位置或开关。
    place(session);
    doc.body.setAttribute('data-erii-native-menu', '');
    await state.requestMenu('pointer');
    if (sessions.get(host) !== session) return failed('动作菜单已经关闭。');
    if (!state.menuOpen || !state.menu || !attached()) {
      release(session, true);
      return failed('数据库菜单尚未就绪，请稍后再试。');
    }
    session.unwatch = layer.proxy?.$watch?.(() => state.menuOpen, open => {
      if (!open) release(session);
    });
    // 原桌宠以外的拖动、缩放或重载不会触发菜单自身的观察器。仅在显示期间跟踪。
    session.timer = host.setInterval(() => {
      if (!state.menuOpen || !state.menu || !attached()) release(session, true);
      else place(session);
    }, 150);
    return { ok: true };
  } catch {
    release(session, true);
    return failed('数据库暂时无法打开动作菜单，请检查数据库是否已启用。');
  }
}
