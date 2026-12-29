import { PROTOCOL } from './model.js';

const clean = value => typeof value === 'string' ? value.slice(0, 600) : '';
const tone = value => ['info', 'success', 'warning', 'error'].includes(value) ? value : 'info';

// 读取现有渲染树。观察期间不触发动作，也不修改数据库状态。
export function findComponent(root, name) {
  const queue = [root];
  const seen = new Set();
  let remaining = 1200;
  while (queue.length && remaining-- > 0) {
    const node = queue.shift();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    const component = node.component;
    if (component?.isUnmounted || node.isUnmounted) continue;
    if ((component?.type?.__name || node.type?.__name) === name) return component || node;
    if (component?.subTree) queue.push(component.subTree);
    if (Array.isArray(node.children)) queue.push(...node.children);
    if (Array.isArray(node.dynamicChildren)) queue.push(...node.dynamicChildren);
    if (node.ssContent) queue.push(node.ssContent);
  }
  return null;
}

// Vue 的 setupState 可能直接保存值，也可能保存尚未解包的 ref。
const unref = item => item && typeof item === 'object' && 'value' in item ? item.value : item;
// 奶龙每次更新进度都会重建任务动作。用任务和排队通知首次出现时的来源判断归属，
// 不能让换聊天后的新回调或下一轮轮播把旧任务变成当前任务。只为仍在队列中的 ID 保留来源。
const origins = new WeakMap();
function trackSources(host, api, layer, tasks, notices, slide, task) {
  if (!layer) return () => true;
  const previous = origins.get(layer);
  const next = new Map();
  origins.set(layer, next);
  if (!tasks?.length && !notices?.length && !task && !slide?.notice) return () => true;
  const source = { api, scope: scopeOf(host, api) };
  const remember = (type, item) => {
    if (!item?.id) return;
    const key = type + item.id;
    next.set(key, previous?.get(key) || source);
  };
  if (Array.isArray(tasks)) for (const item of tasks) remember('task:', item);
  if (Array.isArray(notices)) for (const item of notices) remember('notice:', item);
  remember('task:', task);
  remember('notice:', slide?.notice);
  return (type, item) => {
    const owner = next.get(type + item?.id);
    return !owner || (owner.api === api && owner.scope === source.scope);
  };
}

function readFrame(doc, host) {
  const api = host?.AutoCardUpdaterAPI;
  const root = doc.getElementById('acu-app-v2');
  const layer = root?._vnode && findComponent(root._vnode, 'DeskPetLayer');
  const pet = layer?.subTree && findComponent(layer.subTree, 'DeskPet');
  const bubble = layer?.subTree && findComponent(layer.subTree, 'NoticeBubble');
  const props = bubble?.props;
  const { hubState, activity, carousel } = layer?.setupState || {};
  const connected = Boolean(props && 'slide' in props && 'task' in props);
  let silent = unref(hubState?.silent);
  if (typeof silent !== 'boolean') {
    try { silent = api?.features?.getAll?.()?.silentModeEnabled; } catch { /* 旧版可能没有该开关 */ }
  }
  let queued = false;
  try { queued = api?.isTableFillInProgress?.() === true; } catch { /* 界面仍可用，写入前由检修服务再次核对 */ }
  const busy = unref(activity?.busy) ?? pet?.props?.busy;
  const live = unref(activity?.tasks);
  // 原桌宠关掉后，任务仍在 activity 中。轮播切页时要等 Vue 的 props 追上最新任务，不能向旧按钮转发点击。
  const slide = props?.slide;
  const latest = unref(carousel?.slide);
  const belongs = trackSources(host, api, layer, live, unref(hubState?.snapshot)?.notices, latest ?? slide, props?.task);
  const synced = latest === undefined || latest === slide;
  const visible = connected && !silent && synced && belongs('notice:', slide?.notice);
  const current = visible && ((!slide && latest === undefined) || slide?.type === 'task') ? props.task : null;
  const task = current && belongs('task:', current) && !(current.busy && busy === false)
    && (!slide?.taskId || slide.taskId === current.id)
    && (!Array.isArray(live) || live.some(item => item.id === current.id && item.busy === current.busy
      && item.action?.run === current.action?.run)) ? current : null;
  const showRealWork = props?.showRealWork ?? unref(hubState?.showRealWork);
  const pose = unref(pet?.setupState?.pose);
  const motion = unref(pet?.setupState?.motion) ?? pet?.props?.appearance?.motion;
  return {
    api, bubble, carousel, connected, silent: silent === true, task,
    actionBusy: Boolean(running.has(doc) || props?.actionBusy || unref(carousel?.actionBusy)),
    slide: visible && (slide?.type !== 'task' || task) ? slide : null,
    showRealWork: typeof showRealWork === 'boolean' ? showRealWork : undefined,
    nativePose: typeof pose === 'string' && /^[a-z-]{1,32}$/.test(pose) ? pose : '',
    nativeFlipped: unref(pet?.setupState?.flipped) === true, nativeMotion: motion?.enabled !== false,
    notice: visible && slide?.type === 'notice' ? slide.notice : null,
    source: connected ? 'database-view' : root ? 'unsupported-view' : 'waiting',
    busy: queued || busy === true || task?.busy === true || (Array.isArray(live) && live.some(item => item.busy)),
    activityKnown: queued || typeof busy === 'boolean' || Array.isArray(live) || task?.busy === true,
    live: connected && !silent && Array.isArray(live) ? live.filter(item => belongs('task:', item)) : null,
  };
}

function scopeOf(host, api) {
  try {
    const context = api?.getTableHistoryContext?.();
    const st = context ? null : host?.SillyTavern?.getContext?.();
    return JSON.stringify([context?.chatId ?? st?.getCurrentChatId?.() ?? st?.chatId,
      context?.characterId, context?.groupId, context?.isolationKey]);
  } catch { return null; }
}

// 仅在用户点击后调用原生动作。轮播切换、重载、换聊天、换隔离槽后，旧按钮不能操作新内容。
const bindings = new WeakMap();
const running = new WeakSet();
function bindAction(doc, host, frame, action, index = -1) {
  if (typeof action?.run !== 'function') return null;
  const isTask = index < 0;
  const id = isTask ? frame.task.id : frame.notice.id;
  const handler = action.run;
  const label = clean(action.label) || (isTask ? '停止' : '操作');
  const variant = action.variant === 'danger' ? 'danger' : 'default';
  const previous = bindings.get(action);
  const { api, bubble, slide, carousel } = frame;
  const busy = isTask && frame.task.busy;
  if (previous && previous.api === api && previous.bubble === bubble && previous.id === id && previous.index === index
    && previous.slide === slide && previous.carousel === carousel && previous.busy === busy && previous.handler === handler && previous.button.label === label && previous.button.variant === variant) return previous.button;
  const scope = scopeOf(host, api);
  const button = { label, variant, async run() {
    const next = readFrame(doc, host);
    const item = isTask ? next.task : next.notice;
    const latest = isTask ? item?.action : item?.actions?.[index];
    if (next.api !== api || next.bubble !== bubble || next.carousel !== carousel || next.slide !== slide
      || item?.id !== id || latest !== action || latest.run !== handler
      || scope === null || scopeOf(host, api) !== scope || (isTask && item.busy !== busy)) {
      throw new Error('数据库提示或聊天已切换，请查看最新提示。');
    }
    if (next.actionBusy) throw new Error('数据库正在处理上一项操作。');
    running.add(doc);
    try {
      if (isTask && typeof next.carousel?.runTaskAction === 'function') await next.carousel.runTaskAction();
      else if (!isTask && typeof next.carousel?.runNoticeAction === 'function') await next.carousel.runNoticeAction(latest);
      else await latest.run();
    } finally { running.delete(doc); }
  } };
  bindings.set(action, { api, bubble, carousel, slide, busy, id, index, handler, button });
  return button;
}

// 每片只绑定一次。关闭和动作都要核对当前片，避免用户点到上一片时误关下一片。
const slideBindings = new WeakMap();
function bindSlide(doc, host, frame) {
  const { api, bubble, carousel, slide, task, notice, actionBusy } = frame;
  if (!slide || !['notice', 'task', 'joke'].includes(slide.type)) return null;
  const id = clean(task?.id || notice?.id);
  const key = clean(slide.key) || id;
  const dismissible = task?.dismissible === true;
  const word = clean(slide.word);
  const real = frame.showRealWork || (notice || task)?.kind === 'error';
  const heading = clean(unref(bubble.setupState?.heading) ?? slide.heading ?? (real ? notice?.title || task?.feature : ''));
  const text = clean(unref(bubble.setupState?.bodyText) ?? slide.text
    ?? (real ? notice?.text || task?.detail : word ? `正在${word}…` : ''));
  const previous = slideBindings.get(slide);
  if (previous && previous.api === api && previous.bubble === bubble && previous.carousel === carousel
    && previous.key === key && previous.id === id && previous.dismissible === dismissible) {
    const last = previous.result;
    if (last.heading !== heading || last.text !== text || last.word !== word || last.actionBusy !== actionBusy)
      previous.result = { ...last, heading, text, word, actionBusy };
    return previous.result;
  }
  const scope = dismissible ? scopeOf(host, api) : null;
  let paused = false;
  function control(name) {
    if (typeof carousel?.[name] !== 'function') return null;
    return () => {
      try {
        // Vue 重绘时任务按钮可能短暂失去同步。只要原生轮播仍是我们暂停的那一片，就要归还计时器。
        if (name === 'resume') {
          const active = unref(carousel.slide);
          if (!paused || (active === undefined ? bubble.props.slide : active) !== slide) return false;
          paused = false;
          carousel.resume();
          return true;
        }
        const next = readFrame(doc, host);
        if (next.api !== api || next.bubble !== bubble || next.carousel !== carousel || next.slide !== slide) return false;
        if (name === 'dismissTask' && (!next.task?.dismissible || next.task.id !== id
          || scope === null || scopeOf(host, api) !== scope)) return false;
        if (name !== 'pause' && next.actionBusy) return false;
        carousel[name]();
        paused = name === 'pause';
        return true;
      } catch { return false; }
    };
  }
  const result = {
    key, type: slide.type, id, heading, text, word, actionBusy,
    pause: typeof carousel?.resume === 'function' ? control('pause') : null, resume: control('resume'),
    skip: slide.type !== 'task' ? control('skip') : null,
    dismiss: dismissible ? control('dismissTask') : null,
  };
  slideBindings.set(slide, { api, bubble, carousel, key, id, dismissible, result });
  return result;
}

function diagnostic(item, bubble) {
  const state = item.kind === 'error' ? bubble?.setupState : null;
  const hint = unref(state?.errorHint);
  const code = clean(unref(state?.errorCodeLabel)) || clean(item.code) || clean(hint?.code);
  return { code, hint: hint ? { summary: clean(hint.summary),
    steps: Array.isArray(hint.steps) ? hint.steps.map(clean).filter(Boolean) : [] } : null };
}

function taskSummary(item, bubble) {
  return { id: clean(item.id), feature: clean(item.feature), detail: typeof item.detail === 'string' ? item.detail : '',
    kind: tone(item.kind), busy: item.busy === true, dismissible: item.dismissible === true,
    ...diagnostic(item, bubble), action: null };
}

export function readDatabaseView(doc, host = doc.defaultView) {
  const frame = readFrame(doc, host);
  const { connected, source, busy, activityKnown, silent, live, bubble, task: current, notice: incoming } = frame;
  const task = current && typeof current.id === 'string' ? {
    ...taskSummary(current, bubble), action: bindAction(doc, host, frame, current.action),
  } : null;
  // 并行任务可以立即列在小本子里。只有轮播当前片有操作和对应的原生错误提示。
  const liveTasks = live?.filter(item => typeof item.id === 'string').slice(-20)
    .map(item => item.id === task?.id ? task : taskSummary(item));
  if (task && liveTasks && !liveTasks.includes(task)) liveTasks.splice(19, 1, task);
  const notice = incoming && typeof incoming.id === 'string' ? {
    id: clean(incoming.id), title: clean(incoming.title), text: clean(incoming.text),
    kind: tone(incoming.kind), createdAt: Number(incoming.createdAt) || 0, ...diagnostic(incoming, bubble),
    actions: Array.isArray(incoming.actions)
      ? incoming.actions.map((action, index) => bindAction(doc, host, frame, action, index)).filter(Boolean) : [],
  } : null;
  return { connected, source, busy, activityKnown, silent, liveTasks, task, notice,
    slide: bindSlide(doc, host, frame), showRealWork: frame.showRealWork,
    nativePose: frame.nativePose, nativeFlipped: frame.nativeFlipped, nativeMotion: frame.nativeMotion };
}

// 奶蛋只使用内存中的图片。新版公开接口只给出自定义地址，null 表示继续使用内置图。
const imageCache = new WeakMap();
const usable = url => typeof url === 'string' && /^(data:image\/|blob:|https?:\/\/|\/(?!\/))/i.test(url);
function mergeImages(...tables) {
  const images = Object.create(null);
  for (const table of tables) {
    if (!table || typeof table !== 'object') continue;
    for (const [key, url] of Object.entries(table)) if (usable(url)) images[key] = url;
  }
  return images;
}

function stableImages(previous, next) {
  const keys = Object.keys(next);
  return previous && Object.keys(previous).length === keys.length && keys.every(key => next[key] === previous[key]) ? previous : next;
}

export function readDeskPetImages(doc, host = doc.defaultView, { builtinOnly = false, force = false } = {}) {
  try {
    const api = host?.AutoCardUpdaterAPI;
    const tree = doc.getElementById('acu-app-v2')?._vnode;
    const layer = tree && findComponent(tree, 'DeskPetLayer');
    if (!layer && !api?.deskPet) return null;
    const pet = layer?.subTree && findComponent(layer.subTree, 'DeskPet');
    const state = pet?.setupState;
    const hub = layer?.setupState?.hubState;
    const version = unref(hub?.snapshot)?.settingsVersion ?? pet?.props?.settingsVersion;
    const appearance = unref(hub?.petAppearance) ?? pet?.props?.appearance;
    let cache = imageCache.get(doc);
    if (!cache || cache.api !== api || (!api && cache.layer !== layer)) {
      cache = { api, layer };
      imageCache.set(doc, cache);
    }
    if (state?.POSE_IMAGES || state?.BUILTIN_IMAGES) {
      const builtin = mergeImages(state.POSE_IMAGES, state.PEEK_IMAGES, state.BUILTIN_IMAGES);
      if (!builtin.peek && !appearance?.images?.peek && usable(unref(state.peekSrc))) builtin.peek = unref(state.peekSrc);
      cache.builtin = stableImages(cache.builtin, builtin);
    }
    if (builtinOnly) return cache.builtin?.idle ? cache.builtin : null;
    if (force || cache.version !== version || cache.appearance !== appearance || !cache.checked
        || (version == null && Date.now() - cache.checked >= 2000)) {
      cache.checked = Date.now();
      cache.version = version;
      cache.appearance = appearance;
      try { cache.overrides = api?.deskPet?.getAppearance?.()?.images; }
      catch { cache.overrides = undefined; }
    }
    const images = mergeImages(cache.builtin, appearance?.images, cache.overrides);
    const peek = unref(state?.peekSrc);
    // 当前可能切到了犯困或稀有探头；普通探头仍优先使用公开接口里的自选图。
    if (usable(peek) && (!images.peek || peek !== cache.builtin?.peek)) images.peek = peek;
    if (!images.idle) return null;
    cache.images = stableImages(cache.images, images);
    return cache.images;
  } catch { return null; }
}

export function createDatabaseObserver(host, { now = () => Date.now(), interval = 250 } = {}) {
  const subscribers = new Set();
  let snapshot = { protocol: PROTOCOL, connected: false, source: 'waiting', busy: false, activityKnown: false, activeTaskId: '', tasks: [], notices: [], silent: false, version: 0 };
  let signature = '';
  let destroyed = false;
  const observed = new Map();
  function sample() {
    if (destroyed) return;
    let view;
    try { view = readDatabaseView(host.document, host); }
    catch { view = { connected: false, source: 'unsupported-view', busy: false, activityKnown: false }; }
    // 旧版没有完整任务列表时保留最近见到的只读记录。
    if (view.liveTasks || !view.connected || !view.busy || view.silent) observed.clear();
    if (!view.liveTasks && view.task) {
      observed.delete(view.task.id);
      observed.set(view.task.id, { task: view.task, seenAt: now() });
    }
    for (const [id, record] of observed) if (now() - record.seenAt > 15000) observed.delete(id);
    const tasks = view.liveTasks ?? [...observed.values()].slice(-20)
      .map(({ task }) => task.id === view.task?.id ? task : { ...task, action: null });
    const next = { protocol: PROTOCOL, connected: view.connected, source: view.source,
      busy: view.busy, activityKnown: view.activityKnown, tasks,
      slide: view.slide ?? null, showRealWork: view.showRealWork,
      nativePose: view.nativePose || '', nativeMotion: view.nativeMotion !== false, nativeFlipped: view.nativeFlipped === true,
      activeTaskId: view.busy && view.task?.busy ? view.task.id : '',
      notices: view.notice ? [view.notice] : [], silent: Boolean(view.silent) };
    const key = JSON.stringify(next);
    // JSON omits functions. A new native stop handler must still reach the UI.
    const actionChanged = tasks.some((task, index) => task.action?.run !== snapshot.tasks[index]?.action?.run)
      || view.notice?.actions.some((action, index) => action.run !== snapshot.notices[0]?.actions[index]?.run);
    if (key === signature && !actionChanged && next.slide === snapshot.slide) return;
    if (next.slide?.resume !== snapshot.slide?.resume) snapshot.slide?.resume?.();
    signature = key;
    snapshot = { ...next, version: snapshot.version + 1 };
    for (const listener of subscribers) {
      try { listener(snapshot); } catch { /* isolate the companion UI */ }
    }
  }
  sample();
  const timer = host.setInterval(sample, interval);
  return {
    getSnapshot: () => snapshot,
    refresh() { sample(); return snapshot; },
    subscribe(listener) {
      if (typeof listener !== 'function' || destroyed) return () => {};
      subscribers.add(listener);
      try { listener(snapshot); } catch { /* isolate the companion UI */ }
      return () => subscribers.delete(listener);
    },
    destroy() { snapshot.slide?.resume?.(); destroyed = true; host.clearInterval(timer); subscribers.clear(); observed.clear(); },
  };
}

