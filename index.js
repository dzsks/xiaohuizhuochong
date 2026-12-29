import { CompanionModel } from './model.js';
import { createDatabaseObserver, readDeskPetImages, readDatabaseView } from './database-observer.js';
import { createNoticeControls } from './notice-controls.js';
import { createSpriteLoader } from './sprite-loader.js';
import { openNativeMenu, closeNativeMenu } from './database-tools.js';
import { auditTables } from './repair-audit.js';
import { readBounds, viewportChanged, fromRatio, toRatio, constrain, dockEdge, normalizeSize } from './position.js';
import { createMotion } from './motion.js';
import { StoryCarousel } from './stories.js';
import { createChatWorkspace } from './chat-workspace.js';
import { LifeModel } from './life-model.js';
import { createLifeWindow } from './life-window.js';
import { createMallWindow } from './mall-window.js';
import { CHARACTERS, CHARACTER_IDS, DEFAULT_CHARACTER, resolveCharacter, imageUrls, assetUrl, themeOf, usesDatabaseArt, poseLabel } from './characters.js';
import { SkinModel } from './skin-model.js';
import { CareModel, MOOD_NAMES, dayKey } from './care-model.js';
import { createLinePicker, taskKind, timeOfDay } from './lines.js';
import { createNotebook } from './notebook.js';
import { installSummaryTemplate } from './template-install.js';
import { summaryOptions, configureSummaryUpdates } from './summary-options.js';
import { createPetHouse } from './pet-house.js';
import { createEffects, resolveTier } from './effects.js';
import { openDatabasePage, pageForNotice } from './database-shortcuts.js';
import { createSheet } from './sheet.js';
import { icon } from './icons.js';
import { createBackupStore } from './backup-store.js';
import { createRepairService } from './database-repair.js';
import { createTicket, describeErrors, describeFloors, describeTables, recentFloors, repairMessages, sheetsOf, REPAIR_LIMITS } from './repair.js';
import { WATCH, clampEvery, createFloorCounter, decideWatch, shouldAsk, watchMessages } from './watch.js';

const ID = 'erii-database-pet';
const VERSION = '1.2.0';
const defaults = { enabled: true, idleActions: true, edgePeeks: true, healingStories: true, hideOriginal: true, taskDetails: null, size: 88, side: 'right', position: null,
  character: DEFAULT_CHARACTER, taskTalk: true, needs: true, effects: 'auto', watch: false, watchEvery: WATCH.every, repairFloors: 3 };
const CHAT_CONNECTION = ['mode', 'url', 'model', 'maxTokens', 'rememberKey', 'replyStyle', 'nickname'];
let active = null;
let bootTimer = null;
let stopped = true;

const el = (doc, tag, text, className) => {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};

export function createCompanion(host, context) {
  const doc = host.document;
  const store = context.extensionSettings;
  const firstCareRun = !store[ID]?.care;
  const settings = { ...defaults, ...(store[ID] || {}) };
  settings.size = normalizeSize(settings.size);
  settings.side = settings.side === 'left' ? 'left' : 'right';
  if (!CHARACTER_IDS.includes(settings.character)) settings.character = DEFAULT_CHARACTER;
  if (!['auto', 'off', 'simple', 'fancy'].includes(settings.effects)) settings.effects = 'auto';
  if (!settings.chats || typeof settings.chats !== 'object') settings.chats = {};
  settings.watch = settings.watch === true;
  settings.watchEvery = clampEvery(settings.watchEvery);
  const floorSetting = Number(settings.repairFloors);
  settings.repairFloors = Number.isFinite(floorSetting) ? Math.min(REPAIR_LIMITS.floors, Math.max(0, Math.round(floorSetting))) : 3;
  if (!settings.watchState || typeof settings.watchState !== 'object') settings.watchState = {};
  let character = resolveCharacter(settings.character);
  let databaseArt = null;
  let artCheckedAt = 0;
  // 换装：买过的皮肤和正在穿的皮肤按角色存在 settings.skins；钱从生活手帐的钱包里扣。
  const skinModel = new SkinModel(settings.skins, { persist: value => { settings.skins = value; persistStore(); } });
  const skinOf = id => skinModel.equipped(id);
  let images = imageUrls(character, null, skinOf(character.id));
  const model = new CompanionModel();
  const storyteller = new StoryCarousel();
  const picker = createLinePicker();
  const persistStore = () => { store[ID] = { ...(store[ID] || {}), ...settings }; context.saveSettingsDebounced?.(); };
  const care = new CareModel(settings.care, { persist: value => { settings.care = value; persistStore(); }, needsEnabled: () => settings.needs !== false });
  let chat = null;
  let life = null;
  let house = null;
  let mall = null;
  const lifeModel = new LifeModel(settings.life, {persist:value => { settings.life = value; persistStore(); },onMeal:done=>{
    const result=care.feed(done.who,done.item.id);
    if(done.who===character.id){say('care.mealDone',4600);if(result.tierUp)celebrate(result.tierUp);}
  }});
  if (firstCareRun) {
    // 老用户升级：按已有的聊天、打工、吃饭记录给小绘折算初始亲密度，最多到「熟悉」档。
    const history = Array.isArray(settings.chat?.history) ? settings.chat.history : [];
    const stamps = [...history.map(item => Date.parse(item?.at)), ...lifeModel.state.journal.map(item => item.at)].filter(Number.isFinite);
    care.seed('erii', { chats: history.filter(item => item?.role === 'assistant').length, jobs: lifeModel.state.jobs, meals: lifeModel.state.meals,
      earliest: stamps.length ? Math.min(...stamps) : 0 });
  }
  const subscriptions = [];
  const timers = new Set();
  const fxTier = () => resolveTier(settings.effects, host);
  const effects = createEffects(host, { tier: fxTier });
  // 检修：写入前的备份存在浏览器本地；写入只走数据库公开接口。旁观陪聊：只数开启后新出现的楼层。
  const backups = createBackupStore(host);
  let installingTemplate = false;
  const nativeBusy = () => {
    try { return readDatabaseView(doc, host).busy || Boolean(model.snapshot.busy); }
    catch { return Boolean(model.snapshot.busy); }
  };
  const databaseBusy = () => installingTemplate || nativeBusy();
  const repairService = createRepairService(host, { backups, busy: databaseBusy });
  const floorCounter = createFloorCounter();
  let watchDue = 0;
  let watchWait = 0;
  let watchRunning = false;
  let watchEpoch = 0;
  let lastCommentAt = 0;
  let unbindChatEvents = null;
  let dataSource = null;
  let unsubscribe = null;
  let lastPose = '';
  let destroyed = false;
  let hasDecodedPose = false;
  let terminalUntil = 0;
  let previousHistory = 0;
  const noticeSources = new WeakMap();
  let settingsMount = null;
  let settingsParts = [];
  let settingsControls = null;
  let point = null;
  let dragging = null;
  let dragFrame = null;
  let layoutFrame = null;
  let bounds = null;
  let inputElement = null;
  let geometryDirty = true;
  let holdTimer = null;
  let mobileBookTimer = null;
  let longPressed = false;
  let mobileBookOpened = false;
  let suppressClick = false;
  let hoverUntil = 0;
  let landingUntil = 0;
  let taskStopBusy = false;
  let stopFeedback = null;
  let speech = null;
  let taskTalk = { key: '', text: '', at: 0, kind: 'other' };
  let lastNoticeId = '';
  let lastTaskKind = 'other';
  let taskSeenAt = 0;
  let worriedUntil = 0;
  let switching = false;
  let bornAt = Date.now();
  let nextChatter = Date.now() + 240000 + Math.random() * 120000;
  let connectionNote = null;
  const readyNotified = new Set();
  const root = el(doc, 'div', undefined, 'erii-companion');
  root.id = `${ID}-root`;
  root.dataset.version = VERSION;
  root.dataset.pose = 'idle';
  root.style.transition = 'none';
  // Panels are siblings: a transformed ancestor would change their fixed coordinates.
  const overlay = el(doc, 'div', undefined, 'erii-companion erii-companion--ui');
  overlay.id = `${ID}-ui`;
  const portrait = el(doc, 'button', undefined, 'erii-companion__portrait');
  portrait.type = 'button';
  portrait.setAttribute('aria-expanded', 'false');
  const sway = el(doc, 'span', undefined, 'erii-companion__sway');
  const edgeFrame = el(doc, 'span', undefined, 'erii-companion__edge-frame');
  const breath = el(doc, 'span', undefined, 'erii-companion__breath');
  const stage = el(doc, 'span', undefined, 'erii-companion__stage');
  const sprite = el(doc, 'img', undefined, 'erii-companion__sprite');
  sprite.alt = ''; sprite.draggable = false; sprite.dataset.visible = 'true';
  const fallback = el(doc, 'span', character.name, 'erii-companion__fallback');
  stage.append(sprite, fallback);
  breath.append(stage); sway.append(breath); edgeFrame.append(sway); portrait.append(edgeFrame);
  const motion = createMotion(stage, host);
  const loader = createSpriteLoader(host, sprite, { onStatus(ready) {
    hasDecodedPose = ready;
    fallback.hidden = ready;
    if (!destroyed && !ready) doc.body?.removeAttribute('data-erii-replace-database-pet');
  } });
  let shownArt = null;
  function showPose(pose) {
    const builtin = usesDatabaseArt(character) ? readDeskPetImages(doc, host, { builtinOnly: true }) : null;
    const native = pose.startsWith('native-') ? pose.slice(7) : '';
    loader.show([native ? databaseArt?.[native] : images[pose],
      native ? builtin?.[native] : assetUrl(character, pose, builtin), images.idle, assetUrl(character, 'idle', builtin)]);
    root.dataset.pose = native ? 'idle' : pose;
    root.dataset.edge = pose.startsWith('edge-') ? pose.slice(5) : '';
    motion.play(root.dataset.pose);
  }
  const message = el(doc, 'div', undefined, 'erii-companion__message');
  message.hidden = true;
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const messageName = el(doc, 'span', '', 'erii-bubble__name');
  const messageLine = el(doc, 'p', '', 'erii-bubble__line');
  const messageText = el(doc, 'span', undefined, 'erii-companion__message-text');
  const messageActions = el(doc, 'div', undefined, 'erii-bubble__actions');
  const messageStop = el(doc, 'button', '停止', 'erii-companion__message-action');
  messageStop.type = 'button';
  messageStop.hidden = true;
  messageStop.setAttribute('aria-label', '停止数据库任务');
  const messageLook = el(doc, 'button', undefined, 'erii-companion__message-action erii-bubble__look');
  messageLook.type = 'button'; messageLook.hidden = true;
  messageLook.append(icon(doc, 'look'), el(doc, 'span', '去看看'));
  const messageReply = el(doc, 'button', undefined, 'erii-companion__message-action erii-bubble__reply');
  messageReply.type = 'button'; messageReply.hidden = true;
  const messageReplyText = el(doc, 'span', '回她');
  messageReply.append(icon(doc, 'chat'), messageReplyText);
  const extraActions = el(doc, 'div', undefined, 'erii-bubble__extra');
  const controls = createNoticeControls(extraActions, {
    current: () => model.snapshot.slide,
    refresh: () => dataSource?.refresh(),
    feedback: text => { connectionNote = { text, until: Date.now() + 8000 }; if (!destroyed) setNotebook(true); },
  });
  messageActions.append(messageStop, extraActions, messageLook, messageReply);
  message.append(messageName, messageLine, messageText, messageActions);
  function previewSummary() {
    const api = host.AutoCardUpdaterAPI;
    return { api, scope: repairService.source(), chat: repairService.chatKey(), ...summaryOptions(api),
      hasMessages: Boolean(host.SillyTavern?.getContext?.()?.chat?.length) };
  }
  async function installSummary(shown, choices) {
    const sameContext = () => !destroyed && shown.api === host.AutoCardUpdaterAPI
      && shown.scope === repairService.source() && shown.chat === repairService.chatKey();
    const busy = () => !sameContext() || switching || repairService.writing || chat?.busy || nativeBusy();
    if (installingTemplate || busy()) return { ok: false, message: '当前任务未结束或聊天已切换，请稍后重新确认导入。' };
    installingTemplate = true;
    repairService.invalidate();
    try {
      const result = await installSummaryTemplate(host, { busy, applyHere: choices.here });
      if (!result.ok) return result;
      if (!sameContext()) return { ok: false, message: '已切换页面或聊天，请核对模板。未更改自动填表和回复阈值。' };
      const note = configureSummaryUpdates(shown.api, shown, choices);
      return { ...result, message: [result.message, result.warning, note].filter(Boolean).join(' ') };
    } finally {
      installingTemplate = false;
      repairService.invalidate();
      if (!destroyed) update();
    }
  }
  const notebook = createNotebook(doc, { id: ID, actions: {
    previewSummary, installSummary, layout: () => { if (!destroyed) scheduleLayout(); },
    close: () => setNotebook(false), native: showNativeMenu, diagnose: () => { chat?.open(); chat?.setMode('repair'); }, shortcut: page => openPage(page), leisure: pose => { if (model.leisure(pose)) { setNotebook(false); update(); } },
    gift: () => giveGift(), clean: () => cleanCharacter(character.id), story: () => tellStory(),
    chat: () => chat?.open(), life: () => life?.open(), house: () => house?.open(), mall: () => mall?.open(),
  } });
  const notebookRoot = notebook.root;
  portrait.setAttribute('aria-controls', notebookRoot.id);
  const notebookSheet = createSheet(host, notebookRoot, { grip: notebook.grip, drag: [notebook.head], onDismiss: () => setNotebook(false) });
  const lifeBubble = el(doc, 'div', undefined, 'erii-companion__life-bubble');
  lifeBubble.hidden = true;
  const lifeText = el(doc, 'span', undefined, 'erii-companion__life-text');
  const lifeClaim = el(doc, 'button', '领工资', 'erii-companion__life-claim'); lifeClaim.type = 'button';
  lifeClaim.setAttribute('aria-label', '领取工资（桌宠气泡）'); lifeBubble.append(lifeText, lifeClaim);
  const storyBubble = el(doc, 'section', undefined, 'erii-companion__story');
  storyBubble.hidden = true;
  const storyHeading = el(doc, 'div', undefined, 'erii-companion__story-heading');
  const storyTitle = el(doc, 'strong');
  const storyClose = el(doc, 'button', '×', 'erii-companion__story-close');
  storyClose.type = 'button'; storyClose.setAttribute('aria-label', '收起小故事');
  storyHeading.append(storyTitle, storyClose);
  const storyText = el(doc, 'p');
  // Update only when a new story starts, rather than announcing every sample.
  storyText.setAttribute('aria-live', 'polite');
  const storyNext = el(doc, 'button', '换一篇', 'erii-companion__story-next');
  storyNext.type = 'button';
  const storyFoot = el(doc, 'div', undefined, 'erii-companion__story-foot');
  storyFoot.append(el(doc, 'span', '每 30 秒换一篇'), storyNext);
  storyBubble.append(storyHeading, storyText, storyFoot);
  root.append(portrait);
  overlay.append(message, notebookRoot, storyBubble, lifeBubble);
  doc.body.append(root, overlay);

  function listen(target, name, handler, options) {
    target.addEventListener(name, handler, options);
    subscriptions.push(() => target.removeEventListener(name, handler, options));
  }
  function save() {
    persistStore();
    position();
    settingsControls?.sync();
  }
  function rememberPosition() {
    settings.position = toRatio(point, bounds);
    save();
  }
  const nameOf = item => care.state(item.id).nickname || item.name;
  function watchOf(id) {
    const state = settings.watchState[id] && typeof settings.watchState[id] === 'object' ? settings.watchState[id] : (settings.watchState[id] = {});
    state.unanswered = Math.max(0, Number(state.unanswered) || 0); state.askedAt = Number(state.askedAt) || 0;
    return state;
  }
  // 回她的评论、摸摸、送礼都算“理她了”，委屈就消了。
  function answered(id = character.id) {
    const state = watchOf(id);
    if (!state.unanswered) return;
    state.unanswered = 0; persistStore(); settingsControls?.sync();
  }
  const moodExtra = id => ({ worriedUntil: id === character.id ? worriedUntil : 0, unanswered: watchOf(id).unanswered });
  function userName() {
    const saved = character.id === DEFAULT_CHARACTER ? settings.chat : settings.chats[character.id];
    const name = String(saved?.nickname || host.SillyTavern?.getContext?.()?.name1 || context.name1 || '').trim();
    return /^(user|you)$/i.test(name) ? '' : name.slice(0, 40);
  }
  function line(path) {
    const view = care.view(character.id, moodExtra(character.id));
    return picker.pick(character, path, { tier: view.tier, mood: view.mood, me: nameOf(character), user: userName() });
  }
  function speak(text, ms = 4200, force = false) {
    if (!text || settings.enabled === false) return;
    if (!force && (storyteller.current || dragging?.moved)) return;
    speech = { text, until: Date.now() + ms };
    update();
  }
  const say = (path, ms, force) => speak(line(path), ms, force);
  function petCenter() {
    const rect = root.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height * .35 };
  }
  const theme = () => themeOf(character, skinOf(character.id));
  function sparkle(kind, count) {
    const { x, y } = petCenter();
    const palette = theme();
    effects.burst(kind || palette.particle, x, y, palette.colors, count);
  }
  function celebrate(tier) {
    if (!tier) return;
    speak(character.lines.care.tierUp[tier] || '', 5600, true);
    effects.shower('confetti', [...theme().colors, '#e8c66a']);
    house?.render();
  }
  function readArt(force = false) {
    if (!force && Date.now() - artCheckedAt < 2000) return databaseArt;
    artCheckedAt = Date.now();
    databaseArt = readDeskPetImages(doc, host, { force });
    return databaseArt;
  }
  function artFor(item) {
    if (item.id === character.id) return images;
    return imageUrls(item, usesDatabaseArt(item) ? readArt() : null, skinOf(item.id));
  }
  // 换装后清掉旧图缓存，再准备常用图；当前姿势会换成新图。
  function refreshArt() {
    images = imageUrls(character, usesDatabaseArt(character) ? readArt(true) : null, skinOf(character.id));
    lastPose = '';
    shownArt = databaseArt;
    applyCharacterTexts();
    update();
  }
  function setNotebook(open) {
    if (open) { chat?.close(); life?.close(); house?.close(); mall?.close(false); storyteller.dismiss(); }
    if (!open) notebook.cancelPreview();
    notebookRoot.hidden = !open;
    if (open) overlay.hidden = false;
    portrait.setAttribute('aria-expanded', String(open));
    if (open) { renderNotebook(); notebookSheet.layout(); notebook.close.focus({ preventScroll: true }); }
    else (settings.enabled === false ? settingsMount?.querySelector('button[aria-controls]') : portrait)?.focus({ preventScroll: true });
    position();
  }
  async function showNativeMenu() {
    setNotebook(false);
    const result = await openNativeMenu(host, portrait);
    if (destroyed) { closeNativeMenu(host); return; }
    if (!result.ok) {
      connectionNote = { text: result.reason || '奶龙工具还未就绪，请等数据库加载完成。', until: Date.now() + 8000 };
      setNotebook(true);
    }
  }
  async function openPage(page) {
    setNotebook(false);
    const result = await openDatabasePage(host, page);
    if (destroyed) return;
    if (!result.ok) { connectionNote = { text: result.reason, until: Date.now() + 8000 }; setNotebook(true); return; }
    if (result.reason) speak(result.reason, 5000, true);
  }
  function accept(snapshot) {
    if (!model.ingest(snapshot)) return;
    if (model.history.length && model.history[0]?.id !== previousHistory) {
      previousHistory = model.history[0].id;
      noticeSources.set(model.history[0], repairService.source());
      // 出错时多留一会儿，给用户点“去看看”的时间。
      terminalUntil = Date.now() + (['error', 'warning'].includes(model.history[0].kind) ? 9000 : 4500);
    }
    update();
  }
  function connect() {
    if (dataSource) return;
    dataSource = createDatabaseObserver(host);
    unsubscribe = dataSource.subscribe(accept);
  }
  function connectionText(snapshot) {
    if (connectionNote?.until > Date.now()) return connectionNote.text;
    return !hasDecodedPose ? '正在恢复角色图片，仍可使用桌宠功能。请检查素材和数据库是否已加载。' :
      snapshot.connected ? snapshot.busy ? '数据库正在处理任务' : snapshot.activityKnown === false ? '已连接数据库 · 等待任务通知' : '已连接数据库 · 现在空闲' :
      root.dataset.source === 'unsupported-view' ? '当前数据库界面版本暂不兼容，请反馈版本' : '等待原数据库加载；保持原数据库脚本启用即可';
  }
  function renderNotebook() {
    if (notebookRoot.hidden) return;
    const snapshot = model.snapshot;
    const view = care.view(character.id, moodExtra(character.id));
    notebook.render({
      title: care.state(character.id).nickname ? `${care.state(character.id).nickname}的小本子` : character.notebookTitle,
      care: { ...view, honor: character.titles[view.tier], moodName: MOOD_NAMES[view.mood] },
      needsEnabled: settings.needs !== false, connection: connectionText(snapshot), connected: snapshot.connected,
      repairBusy: repairService.writing || chat?.busy,
      tasks: snapshot.tasks, history: model.history, busy: snapshot.busy, enabled: settings.enabled !== false,
    });
    scheduleLayout();
  }
  function applyPoint(next) {
    point = next;
    const dpr = host.devicePixelRatio || 1;
    const x = Math.round(point.x * dpr) / dpr;
    const y = Math.round(point.y * dpr) / dpr;
    root.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }
  function scheduleLayout(refreshGeometry = false) {
    geometryDirty ||= refreshGeometry;
    if (destroyed || layoutFrame !== null) return;
    layoutFrame = host.requestAnimationFrame(() => {
      layoutFrame = null;
      if (geometryDirty) position();
      else if (!dragging?.moved) placePanels();
    });
  }
  function watchInput() {
    const next = doc.getElementById('send_form');
    if (next === inputElement) return;
    if (inputElement) geometryObserver?.unobserve(inputElement);
    inputElement = next;
    if (inputElement) geometryObserver?.observe(inputElement);
    scheduleLayout(true);
  }
  const geometryObserver = typeof host.ResizeObserver === 'function'
    ? new host.ResizeObserver(() => scheduleLayout(true)) : null;
  const panelObserver = typeof host.ResizeObserver === 'function'
    ? new host.ResizeObserver(() => scheduleLayout()) : null;
  panelObserver?.observe(notebookRoot); panelObserver?.observe(message); panelObserver?.observe(storyBubble); panelObserver?.observe(lifeBubble);
  function position() {
    if (destroyed) return;
    bounds = readBounds(host, doc, settings.size, bounds);
    geometryDirty = false;
    const { width, height, size } = bounds;
    applyPoint(dragging?.moved ? constrain(dragging.pending, bounds) : fromRatio(settings.position, bounds, settings.side));
    root.style.setProperty('--erii-size', `${size}px`);
    overlay.style.setProperty('--erii-page-width', `${Math.max(160, Math.min(330, width - 24))}px`);
    overlay.style.setProperty('--erii-page-height', `${Math.max(120, Math.min(460, height - 32))}px`);
    if (!dragging?.moved) placePanels();
    update();
  }
  function placePanels() {
    if (destroyed || !bounds || !point || dragging?.moved) return;
    const { width, height, size, left: offsetLeft, top: offsetTop } = bounds;
    const { x, y } = point;
    root.dataset.side = x < offsetLeft + width / 2 ? 'left' : 'right';
    function placePanel(panel, cap) {
      panel.style.maxHeight = `${Math.min(cap, height - 24)}px`;
      const pw = panel.offsetWidth;
      let ph = panel.offsetHeight;
      const above = y - offsetTop - 12, below = offsetTop + height - y - size - 12;
      let px = x + size / 2 - pw / 2, py;
      if (above >= ph + 10) py = y - ph - 10;
      else if (below >= ph + 10) py = y + size + 10;
      else if (x - offsetLeft - 12 >= pw + 10) { px = x - pw - 10; py = y + size / 2 - ph / 2; }
      else if (offsetLeft + width - x - size - 12 >= pw + 10) { px = x + size + 10; py = y + size / 2 - ph / 2; }
      else {
        // In narrow views scroll the notebook instead of placing it over her face.
        const upwards = above >= below;
        panel.style.maxHeight = `${Math.max(48, (upwards ? above : below) - 10)}px`;
        ph = panel.offsetHeight;
        py = upwards ? y - ph - 10 : y + size + 10;
      }
      const left = Math.min(Math.max(offsetLeft + 12, px), offsetLeft + width - pw - 12);
      const top = Math.min(Math.max(offsetTop + 12, py), offsetTop + height - ph - 12);
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      // 气泡尾巴指向桌宠。
      panel.style.setProperty('--tail-x', `${Math.min(pw - 18, Math.max(18, x + size / 2 - left))}px`);
      panel.dataset.place = top + ph <= y + 4 ? 'above' : top >= y + size - 4 ? 'below' : 'side';
    }
    if (!notebookRoot.hidden) { if (notebookSheet.isSheet()) notebookSheet.layout(); else placePanel(notebookRoot, 460); }
    if (!message.hidden) placePanel(message, 150);
    if (!storyBubble.hidden) placePanel(storyBubble, 300);
    if (!lifeBubble.hidden) placePanel(lifeBubble, 130);
  }
  function storyBlocked() {
    return settings.enabled === false || doc.hidden || model.snapshot.silent || model.snapshot.busy
      || Date.now() < terminalUntil || !model.canInteract() || !notebookRoot.hidden || chat?.visible || life?.visible || house?.visible || mall?.visible
      || Boolean(lifeModel.activity(character.id)) || Boolean(dragging);
  }
  function tellStory() {
    // Close the notebook first, so the bubble has room to sit beside her.
    if (!model.canInteract() || model.snapshot.silent || settings.enabled === false) return;
    setNotebook(false);
    if (storyBlocked()) return;
    speech = null;
    storyteller.show(); update();
  }
  function currentTask() {
    // Cached carousel observations are notebook records, never stop targets.
    return model.snapshot.tasks.find(task => task.id === model.snapshot.activeTaskId && task.busy) || null;
  }
  // 任务台词：接到任务说一句，处理中约每 15 秒换一句，完成、出错、被停止各说一句。
  function followTask(snapshot, activeTask, now) {
    const newest = model.history[0];
    if (newest && newest.id !== lastNoticeId) {
      const fresh = Boolean(lastNoticeId) || now - bornAt > 3000;
      lastNoticeId = newest.id;
      if (fresh && Date.now() < terminalUntil) {
        if (newest.kind === 'success' && now - taskSeenAt < 60000) {
          const result = care.taskDone(character.id);
          taskTalk = { key: `notice:${newest.id}`, text: settings.taskTalk ? line(`task.success.${lastTaskKind}`) : '', at: now, kind: lastTaskKind };
          if (result.tierUp) celebrate(result.tierUp);
        } else if (newest.kind === 'error' || newest.kind === 'warning') {
          worriedUntil = now + 300000;
          taskTalk = { key: `notice:${newest.id}`, text: settings.taskTalk ? line('task.error.any') : '', at: now, kind: lastTaskKind };
        }
      }
    }
    if (!snapshot.busy) return;
    taskSeenAt = now;
    const key = activeTask ? `task:${activeTask.id}` : 'task:busy';
    if (taskTalk.key !== key) {
      lastTaskKind = taskKind(activeTask?.feature);
      taskTalk = { key, text: settings.taskTalk ? line(`task.received.${lastTaskKind}`) : '', at: now, kind: lastTaskKind, phase: 'received' };
    } else if (settings.taskTalk && now - taskTalk.at > (taskTalk.phase === 'received' ? 6000 : 15000)) {
      taskTalk = { ...taskTalk, text: line(`task.working.${taskTalk.kind}`), at: now, phase: 'working' };
    }
  }
  function statusOf(id) {
    const view = lifeModel.view(id);
    const doing = view.ready ? '下班了，等你领工资' : view.active?.kind === 'job' ? `在${view.item.name}打工` : view.active ? `在吃${view.item.name}` : '';
    if (id === character.id) return doing ? `陪伴中 · ${doing}` : '正在陪你';
    return doing || '在家休息';
  }
  function lifeFocus() {
    const own = lifeModel.view(character.id);
    if (own.active) return own;
    for (const id of CHARACTER_IDS) {
      if (id === character.id) continue;
      const view = lifeModel.view(id);
      if (view.ready) return view;
    }
    return null;
  }
  function greetIfDue(now) {
    if (switching || settings.enabled === false || doc.hidden || now - bornAt < 1500 || !model.canInteract()
      || model.snapshot.busy || care.state(character.id).lastSeen === dayKey(now)) return;
    const result = care.greet(character.id);
    if (!result) return;
    say(result.first ? 'greet.first' : result.back ? 'greet.back' : `greet.${timeOfDay(new Date(now))}`, 5600, true);
    sparkle(null, 10);
    if (result.tierUp) host.setTimeout(() => celebrate(result.tierUp), 1800);
  }
  function recentErrors() {
    const scope = repairService.source();
    if (!scope) return [];
    return model.history.filter(item => noticeSources.get(item) === scope && ['error', 'warning'].includes(item.kind)).slice(0, REPAIR_LIMITS.errors);
  }
  // 聊天窗检修模式用的桥：读资料、出修改单、写入和撤销都在这里转给 database-repair.js。
  function repairBridge(who) {
    return {
      available: () => repairService.available(),
      source: repairService.source,
      busy: databaseBusy,
      get durable() { return backups.durable; },
      scope() {
        const available = repairService.available();
        let tables = [];
        try { if (available) tables = sheetsOf(host.AutoCardUpdaterAPI.exportTableAsJson()).map(({ key, name }) => ({ key, name })); }
        catch { /* 即将加载 */ }
        return { available, source: repairService.source(), tables, floors: settings.repairFloors, errors: recentErrors().length };
      },
      setFloors(count) { settings.repairFloors = Math.min(REPAIR_LIMITS.floors, Math.max(0, Math.round(Number(count) || 0))); save(); },
      async capture(sheetKey, expected) {
        const snapshot = await repairService.snapshot({ floors: expected.floors, sheetKey });
        if (snapshot.scope !== expected.source || (sheetKey && snapshot.data[sheetKey]?.name !== expected.name))
          throw new Error('检修来源或表名已变化，请重新选择范围。');
        return snapshot;
      },
      audit: snapshot => auditTables(snapshot.data),
      isCurrent: snapshot => repairService.isCurrent(snapshot),
      messages(config, ctx, list, snapshot) {
        const description = describeTables(snapshot.data);
        snapshot.omitted = description.skipped;
        snapshot.truncated = description.truncated;
        const relevant = list.filter(item => item.repairKey === snapshot.historyKey);
        return repairMessages(config, ctx, relevant, { name: who.name, material: {
          tables: description.text, errors: snapshot.zero ? '' : describeErrors(recentErrors()),
          audit: auditTables(snapshot.data), readOnly: Boolean(snapshot.zero),
          floors: describeFloors(recentFloors(snapshot.branchChat ?? ctx.chat, snapshot.floors)), presets: snapshot.presets, current: snapshot.current } });
      },
      openNative: (ticket, item, options) => repairService.openNative(ticket, item, { ...options, character: who.id }),
      review: (text, snapshot) => createTicket(text, snapshot),
      apply: (ticket, options) => repairService.apply(ticket, { ...options, character: who.id }),
      undo: (ticket, force) => repairService.undo(ticket, { force }),
      backup: id => backups.get(id),
    };
  }
  // ---- 旁观陪聊：楼层事件只用来数数；评论在 update 里按时机决定 ----
  function chatKeyOf(ctx) {
    try { return String(ctx?.getCurrentChatId?.() ?? ctx?.chatId ?? ''); } catch { return ''; }
  }
  function observeChat(kind) {
    const ctx = host.SillyTavern?.getContext?.();
    if (!ctx) return;
    floorCounter.observe(chatKeyOf(ctx), ctx.chat);
    if (kind === 'changed') { notebook.cancelPreview(); repairService.invalidate(); chat?.contextChanged(); cancelWatch(); }
    // 只在角色回复写完后考虑评论，用户刚发出消息时正文还不完整。
    if (kind === 'received' && settings.watch && floorCounter.pending >= settings.watchEvery) watchDue ||= Date.now() + WATCH.settle;
  }
  function cancelWatch() {
    watchEpoch++; watchDue = 0; watchWait = 0;
    chat?.cancelComment();
    if (speech?.watch) speech = null;
  }
  function bindChatEvents() {
    if (unbindChatEvents) return;
    const ctx = host.SillyTavern?.getContext?.();
    const source = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types;
    if (typeof source?.on !== 'function' || !types) return;
    const pairs = [[types.MESSAGE_SENT, () => observeChat('sent')], [types.MESSAGE_RECEIVED, () => observeChat('received')],
      [types.MESSAGE_DELETED, () => observeChat('deleted')], [types.CHAT_CHANGED, () => observeChat('changed')]].filter(([type]) => type);
    for (const [type, handler] of pairs) source.on(type, handler);
    unbindChatEvents = () => { for (const [type, handler] of pairs) source.removeListener?.(type, handler); };
    observeChat('bind');
  }
  function watchTick(now) {
    const decision = decideWatch({ enabled: settings.watch && settings.enabled !== false, due: watchDue, now,
      pending: floorCounter.pending, every: settings.watchEvery, lastAt: lastCommentAt, waitStart: watchWait, running: watchRunning,
      busy: Boolean(model.snapshot.busy) || Boolean(chat?.busy) || switching });
    watchWait = decision.waitStart;
    if (decision.action === 'skip') watchDue = 0;
    else if (decision.action === 'fire') { watchDue = 0; runWatch(); }
  }
  async function runWatch() {
    const ctx = host.SillyTavern?.getContext?.();
    const who = character;
    const current = chat;
    if (!ctx || !current) return;
    const epoch = watchEpoch, key = chatKeyOf(ctx);
    const valid = () => !destroyed && settings.watch && settings.enabled !== false && epoch === watchEpoch
      && current === chat && who.id === character.id && key === chatKeyOf(host.SillyTavern?.getContext?.());
    const count = Math.min(floorCounter.take(), WATCH.floors);
    const floors = recentFloors(ctx.chat, count);
    if (!floors.length) return;
    const state = watchOf(who.id);
    const startedAt = Date.now();
    const ask = shouldAsk(state, startedAt);
    watchRunning = true;
    let result;
    try {
      result = await current.comment((config, context) => watchMessages(config, context, floors,
        { persona: { prompt: who.persona, relationship: who.relationship }, name: who.name, unanswered: state.unanswered, ask }), valid);
    } catch (error) { result = { ok: false, reason: String(error?.message || error) }; }
    finally { watchRunning = false; }
    if (!valid()) return;
    if (result.reason === 'busy') { floorCounter.restore(count); watchDue = Date.now() + 5000; return; }
    if (result.reason === 'closed') return;
    lastCommentAt = Date.now();
    if (!result.ok) { state.error = String(result.reason || '').slice(0, 160); state.errorAt = lastCommentAt; persistStore(); settingsControls?.sync(); return; }
    state.unanswered += 1; state.lastAt = lastCommentAt; state.error = '';
    if (ask) state.askedAt = startedAt;
    persistStore(); settingsControls?.sync();
    if (who.id === character.id && !switching && settings.enabled !== false) {
      storyteller.dismiss();
      speech = { text: result.text, until: Date.now() + 9000, reply: true, watch: true, conversationId:result.conversationId };
      update();
    }
  }
  function update() {
    if (destroyed || !doc.body) return;
    if (settings.enabled === false && dragging) cancelDrag();
    if (usesDatabaseArt(character)) {
      const art = readArt();
      // 数据库重挂时保留上次成功的画面，素材重新出现时自动切换。
      if (art && shownArt !== art) {
        shownArt = art;
        images = imageUrls(character, art, skinOf(character.id));
        lastPose = '';
        notebook.setCharacter(character, images.idle);
      }
    }
    root.hidden = settings.enabled === false;
    root.dataset.source = dataSource?.getSnapshot().source || 'waiting';
    root.dataset.fx = fxTier(); overlay.dataset.fx = root.dataset.fx;
    overlay.hidden = root.hidden && notebookRoot.hidden;
    const snapshot = model.snapshot;
    const now = Date.now();
    lifeModel.tick();
    const activity = lifeModel.view(character.id);
    for (const id of CHARACTER_IDS) {
      const view = id === character.id ? activity : lifeModel.view(id);
      const key = view.active?.uid;
      if (view.ready && key && !readyNotified.has(key)) {
        readyNotified.add(key);
        if (id === character.id) say('care.workDone', 5200);
      }
    }
    const localPose = model.pose();
    const canPeek = settings.enabled && settings.edgePeeks && !dragging
      && notebookRoot.hidden && !chat?.busy && !activity.active && !life?.visible && !mall?.visible && localPose === 'idle' && !snapshot.busy && !doc.hidden;
    const edge = canPeek ? dockEdge(point, bounds) : null;
    const edgePose = edge && `edge-${edge}`;
    let pose = dragging?.moved ? 'lifted' : edgePose ? edgePose
      : now < landingUntil ? 'land' : chat?.busy && localPose === 'idle' && model.canInteract() ? 'writing'
      : localPose !== 'idle' ? localPose : activity.active && !snapshot.busy && !snapshot.silent
        ? activity.ready ? 'complete' : activity.item.image : localPose;
    if (pose === 'idle' && settings.idleActions && usesDatabaseArt(character) && snapshot.nativeMotion !== false
        && databaseArt?.[snapshot.nativePose] && snapshot.nativePose !== 'idle') pose = `native-${snapshot.nativePose}`;
    root.dataset.flipped = String(usesDatabaseArt(character) && !edgePose && Boolean(snapshot.nativeFlipped));
    if (pose !== lastPose) {
      lastPose = pose;
      showPose(pose);
      portrait.title = `${poseLabel(character, pose.startsWith('native-') ? 'idle' : pose)} · 轻点互动 · 拖动移动 · 右键看小本子`;
    }
    root.dataset.interaction = model.lastInteraction;
    const replace = settings.enabled !== false && settings.hideOriginal && snapshot.connected && hasDecodedPose && sprite.isConnected && root.isConnected && overlay.isConnected;
    if (doc.body.hasAttribute('data-erii-replace-database-pet') !== Boolean(replace))
      doc.body.toggleAttribute('data-erii-replace-database-pet', Boolean(replace));
    const activeTask = currentTask();
    followTask(snapshot, activeTask, now);
    greetIfDue(now);
    watchTick(now);
    const slide = snapshot.slide;
    const task = slide?.type === 'task' ? snapshot.tasks.find(t => t.id === slide.id) : activeTask;
    const notice = slide?.type === 'notice' ? snapshot.notices.find(n => n.id === slide.id) : snapshot.notices[0];
    const joke = slide?.type === 'joke';
    const record = notice || task;
    const failureNotice = ['error', 'warning'].includes(record?.kind);
    const feedback = stopFeedback?.until > now && snapshot.busy
      && (!snapshot.activeTaskId || stopFeedback.taskId === snapshot.activeTaskId) ? stopFeedback : null;
    const showDetails = settings.taskDetails ?? snapshot.showRealWork ?? false;
    const progress = (failureNotice || showDetails) && task
      ? [task.feature || '数据库任务', task.detail].filter(Boolean).join('\n')
      : (settings.taskDetails === null && slide?.text) || (task?.busy ? `正在${task.feature || '处理任务'}…` : task?.feature || '数据库正在处理任务，等待进度同步…');
    const detail = [record?.code, record?.hint?.summary, ...(record?.hint?.steps || [])].filter(Boolean);
    const statusText = feedback?.text || (joke ? [slide.heading, slide.text || slide.word].filter(Boolean).join('\n')
      : [...new Set([notice ? (showDetails || !slide?.text || failureNotice ? notice.text : slide.text) : progress, ...detail].filter(Boolean))].join('\n'));
    const showTask = snapshot.connected && !snapshot.silent && Boolean(record || snapshot.busy || joke);
    const hasTaskMessage = Boolean(activeTask && !notice && !joke);
    if (speech && speech.until <= now) speech = null;
    const showSpeech = Boolean(speech) && !showTask && !snapshot.silent;
    const wasHidden = message.hidden;
    message.hidden = Boolean(dragging?.moved) || notebookRoot.hidden === false || !settings.enabled || (!showTask && !showSpeech);
    let changed = wasHidden !== message.hidden;
    const extra = notice?.actions || (!hasTaskMessage && task?.action ? [task.action] : []);
    controls.render(!message.hidden && showTask ? slide : null, extra);
    if (!message.hidden) {
      const status = showTask ? statusText : '';
      const said = showTask ? (taskTalk.text && (hasTaskMessage || taskTalk.key === `notice:${notice?.id}`) ? taskTalk.text : '') : speech.text;
      message.dataset.kind = showTask ? feedback?.kind || record?.kind || 'info' : 'speech';
      message.dataset.tone = showTask ? 'task' : 'speech';
      if (messageName.textContent !== nameOf(character)) messageName.textContent = nameOf(character);
      if (messageLine.textContent !== said) { messageLine.textContent = said; changed = true; }
      messageLine.hidden = !said;
      if (messageText.textContent !== status) { messageText.textContent = status; changed = true; }
      messageText.hidden = !status;
      const canStop = Boolean(showTask && hasTaskMessage && activeTask?.action?.run);
      messageStop.hidden = !canStop;
      messageStop.dataset.taskId = activeTask?.id || '';
      messageStop.disabled = taskStopBusy || Boolean(slide?.actionBusy);
      messageStop.textContent = taskStopBusy ? '停止中…' : (activeTask?.action?.label || '停止');
      messageLook.hidden = !(showTask && failureNotice && !feedback);
      messageLook.dataset.page = failureNotice ? pageForNotice(statusText) : '';
      messageReply.hidden = !(showSpeech && speech?.reply);
      messageReplyText.textContent = `回${character.pronoun}`;
      messageActions.hidden = messageStop.hidden && messageLook.hidden && messageReply.hidden && !extraActions.childElementCount;
    }
    const panelTask = showTask && !joke ? {
      text: statusText, id: activeTask?.id, kind: feedback?.kind || record?.kind || '',
      canStop: Boolean(hasTaskMessage && activeTask?.action?.run), pending: taskStopBusy || Boolean(slide?.actionBusy),
    } : null;
    chat?.setTask(panelTask); life?.setTask(panelTask); mall?.setTask(panelTask); life?.render(); mall?.render();
    const hadLifeBubble = !lifeBubble.hidden;
    const focus = lifeFocus();
    lifeBubble.hidden = !settings.enabled || snapshot.silent || !message.hidden || Boolean(dragging)
      || !notebookRoot.hidden || chat?.visible || life?.visible || house?.visible || mall?.visible || !focus;
    if (!lifeBubble.hidden) {
      const seconds = Math.ceil(focus.remaining / 1000);
      const who = nameOf(resolveCharacter(focus.who));
      const text = focus.ready ? `${focus.who === character.id ? '下班啦' : `${who}下班了`}，${focus.item.reward} 金币等你来领。`
        : focus.active?.kind === 'job' ? `${who}在${focus.item.name}帮忙 · ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')} 后下班`
        : `${who}在吃${focus.item.name} · 还有 ${seconds} 秒`;
      if (lifeText.textContent !== text) {lifeText.textContent = text; changed = true;}
      lifeClaim.hidden = !focus.ready; lifeClaim.dataset.who = focus.who;
    }
    changed ||= hadLifeBubble !== !lifeBubble.hidden;
    renderNotebook();
    if (now > nextChatter) {
      nextChatter = now + 240000 + Math.random() * 120000;
      if (settings.idleActions && message.hidden && !storyteller.current && !storyBlocked()) say(`mood.${care.mood(character.id, moodExtra(character.id))}`, 4800);
    }
    const beforeStory = storyBubble.hidden;
    storyteller.tick({ blocked: storyBlocked(), automatic: settings.healingStories === true && localPose === 'idle' });
    const story = storyteller.current;
    storyBubble.hidden = !story;
    if (story && storyTitle.textContent !== story.title) {
      storyTitle.textContent = story.title; storyText.textContent = story.text;
      storyBubble.scrollTop = 0; changed = true;
    }
    changed ||= beforeStory !== storyBubble.hidden;
    if (changed && !dragging?.moved) scheduleLayout();
  }
  function applyCharacterTexts() {
    fallback.textContent = character.name;
    root.dataset.character = character.id; overlay.dataset.character = character.id;
    root.dataset.skin = skinModel.equippedId(character.id); overlay.dataset.skin = root.dataset.skin;
    portrait.setAttribute('aria-label', `${character.fullName}：单击、连点或长按互动；手机长按打开小本子，电脑右键查看任务`);
    portrait.title = '轻点互动 · 连点有不同反应 · 手机长按打开小本子 · 拖动移动 · 电脑右键看小本子';
    lifeBubble.setAttribute('aria-label', `${character.name}的生活进度`);
    storyBubble.setAttribute('aria-label', `${character.name}的治愈小故事`);
    notebook.setCharacter(character, images.idle);
    settingsControls?.sync();
  }
  function chatSaved(id) {
    if (id === DEFAULT_CHARACTER) return settings.chat || {};
    if (!settings.chats[id]) {
      // 第一次和新角色聊天：沿用小绘的连接设置，不用重填接口；聊天记录和人设各自独立。
      const base = settings.chat || {};
      settings.chats[id] = { ...Object.fromEntries(CHAT_CONNECTION.filter(key => key in base).map(key => [key, base[key]])), relationship: resolveCharacter(id).relationship, history: [] };
    }
    return settings.chats[id];
  }
  function makeChat() {
    const id = character.id;
    return createChatWorkspace(host, {
      character, avatarUrl: () => images.idle, welcomeUrl: () => images.reading || images.idle,
      getContext: () => host.SillyTavern?.getContext?.() || context,
      saved: chatSaved(id),
      persist: value => { if (id === DEFAULT_CHARACTER) settings.chat = value; else settings.chats[id] = value; persistStore(); },
      onOpen: () => { life?.close(); house?.close(); mall?.close(false); setNotebook(false); storyteller.dismiss(); },
      onState: () => { if (point) update(); },
      onReply: () => { const result = care.chatRound(id); if (model.canInteract()) model.leisure('wave'); if (result.tierUp) celebrate(result.tierUp); },
      onStopTask: stopDatabaseTask,
      onOpenDatabase: () => openPage('form-fill'),
      returnFocus: () => (settings.enabled === false ? settingsMount?.querySelector('button[aria-controls]') : portrait)?.focus({ preventScroll: true }),
      repair: repairBridge(character),
      onUserMessage: () => answered(id),
      onRepairDone: kind => { if (id !== character.id) return; say(`repair.${kind}`, 4600, true); if (kind === 'applied') sparkle(null, 12); },
    });
  }
  function switchCharacter(id) {
    const next = resolveCharacter(id);
    if (switching || next.id === character.id) return false;
    if (installingTemplate) { speak('正在导入模板，请稍后再换桌宠。', 4000, true); return false; }
    if (repairService.writing) { speak('检修正在保存，请稍后再换桌宠。', 4000, true); return false; }
    if (usesDatabaseArt(next) && !readArt(true)) return false;
    switching = true;
    say('switchOut', 900, true);
    model.interruptLocal(); model.leisure('wave'); update();
    const delay = fxTier() === 'off' ? 0 : 650;
    const timer = host.setTimeout(() => {
      timers.delete(timer);
      if (destroyed) return;
      if (repairService.writing) { switching = false; return; }
      const chatWasOpen = chat?.visible;
      const seenToday = care.state(next.id).lastSeen === dayKey(Date.now());
      character = next; settings.character = next.id;
      images = imageUrls(character, usesDatabaseArt(character) ? readArt(true) : null, skinOf(character.id));
      shownArt = databaseArt; lastPose = ''; speech = null; loader.reset();
      applyCharacterTexts();
      chat?.destroy(); chat = makeChat(); if (chatWasOpen) chat.open();
      life?.setCharacter(character.id);
      landingUntil = Date.now() + 1100; switching = false;
      // 今天见过就说一句“我来了”；没见过的话，下面的 update 会改成当天第一次见面的问候。
      if (seenToday) speech = { text: line('switchIn'), until: Date.now() + 3600 };
      save();
      sparkle(null, 18);
      house?.render();
      update();
    }, delay);
    timers.add(timer);
    return true;
  }
  function giveGift() {
    if (!model.gift()) return;
    answered();
    const result = care.gift(character.id);
    say(result.capped ? 'care.giftLimit' : 'care.gift', 4200, true);
    sparkle('hearts', 12);
    if (result.tierUp) celebrate(result.tierUp);
    setNotebook(false); update();
  }
  function cleanCharacter(id) {
    if (settings.needs === false) return null;
    const result = care.clean(id);
    if (id === character.id) {
      say(result.tooSoon ? 'care.cleanSoon' : 'care.clean', 4200, true);
      if (!result.tooSoon) sparkle('bubbles', 16);
      if (result.tierUp) celebrate(result.tierUp);
    }
    update();
    return result;
  }
  function mountSettings() {
    if (settingsMount) {
      if (settingsParts.some(part => part.parentNode !== settingsMount)) settingsMount.replaceChildren(...settingsParts);
      if (settingsMount.isConnected) return;
      const container = doc.getElementById('extensions_settings2') || doc.getElementById('extensions_settings');
      if (container) {
        const clone = doc.getElementById(settingsMount.id);
        if (clone?.classList.contains('erii-companion-settings')) clone.replaceWith(settingsMount);
        else container.append(settingsMount);
      }
      return;
    }
    const target = doc.getElementById('extensions_settings2') || doc.getElementById('extensions_settings');
    if (!target) return;
    settingsMount = el(doc, 'details', undefined, 'erii-companion-settings');
    settingsMount.id = `${ID}-settings`;
    const summary = el(doc, 'summary', '');
    settingsMount.append(summary);
    const roster = el(doc, 'div', undefined, 'pet-settings__roster');
    roster.setAttribute('role', 'group'); roster.setAttribute('aria-label', '当前桌宠');
    const rosterButtons = CHARACTER_IDS.map(id => {
      const item = CHARACTERS[id];
      const control = el(doc, 'button', undefined, 'pet-settings__pick'); control.type = 'button'; control.dataset.id = id; control.dataset.character = id;
      control.append(el(doc, 'span', item.fullName));
      roster.append(control);
      listen(control, 'click', () => {
        if (id !== character.id && !switchCharacter(id) && usesDatabaseArt(item)) house?.open(id);
      });
      return control;
    });
    const houseSetting = el(doc, 'button', '桌宠小屋', 'pet-settings__house'); houseSetting.type = 'button';
    houseSetting.setAttribute('aria-controls', `${ID}-house`); roster.append(houseSetting);
    listen(houseSetting, 'click', () => house?.open());
    const mallSetting = el(doc, 'button', '商场 · 买衣服', 'pet-settings__mall'); mallSetting.type = 'button';
    mallSetting.setAttribute('aria-controls', `${ID}-mall`); mallSetting.setAttribute('aria-label','打开商场');
    roster.append(mallSetting); listen(mallSetting,'click',()=>mall?.open());
    settingsMount.append(roster);
    const fields = [];
    const group = title => { const box = el(doc, 'fieldset', undefined, 'pet-settings__group'); box.append(el(doc, 'legend', title)); settingsMount.append(box); return box; };
    const toggle = (box, key, label, after) => {
      const row = el(doc, 'label');
      const input = el(doc, 'input');
      input.type = 'checkbox';
      input.checked = settings[key] === true;
      row.append(input, el(doc, 'span', label));
      box.append(row);
      listen(input, 'change', () => { settings[key] = input.checked; after?.(); save(); });
      fields.push([key, input]);
    };
    const display = group('桌宠');
    toggle(display, 'enabled', '显示桌宠', () => { if (!settings.enabled) cancelWatch(); });
    toggle(display, 'idleActions', '空闲时做小动作、偶尔说说话');
    toggle(display, 'edgePeeks', '拖到边缘后探头');
    toggle(display, 'healingStories', '空闲时讲治愈小故事');
    const sizeRow = el(doc, 'div', undefined, 'pet-settings__range');
    const sizeLabel = el(doc, 'label', '桌宠大小');
    const range = el(doc, 'input');
    range.type = 'range'; range.min = '56'; range.max = '112'; range.step = '4'; range.value = String(settings.size);
    range.id=`${ID}-size`;range.setAttribute('aria-label','桌宠大小');sizeLabel.htmlFor=range.id;
    const sizeValue=el(doc,'output',`${settings.size} px`,'pet-settings__size-value');sizeValue.htmlFor=range.id;
    const resetSize=el(doc,'button','恢复默认大小');resetSize.type='button';
    sizeRow.append(sizeLabel,sizeValue,range,resetSize);
    display.append(sizeRow);
    function resizePet(value) {
      settings.size=normalizeSize(value);range.value=String(settings.size);
      sizeValue.textContent=`${settings.size} px`;range.setAttribute('aria-valuetext',`${settings.size} 像素`);
      // 连续拖动只在下一帧重排一次；保存仍使用酒馆自己的合并保存接口。
      scheduleLayout(true);persistStore();
    }
    listen(range,'input',()=>resizePet(range.value));listen(range,'change',()=>resizePet(range.value));
    listen(resetSize,'click',()=>resizePet(defaults.size));
    const database = group('数据库');
    toggle(database, 'hideOriginal', '隐藏数据库原桌宠和原气泡');
    toggle(database, 'taskTalk', '任务时说话');
    const taskRow = el(doc, 'label', undefined, 'pet-settings__select');
    const taskMode = el(doc, 'select'); taskMode.setAttribute('aria-label', '任务内容显示');
    for (const [value, caption] of [['auto', '跟随奶龙'], ['brief', '简略版'], ['full', '完整版（真实工作内容）']]) {
      const option = el(doc, 'option', caption); option.value = value; taskMode.append(option);
    }
    taskMode.value = settings.taskDetails == null ? 'auto' : settings.taskDetails ? 'full' : 'brief';
    taskRow.append(el(doc, 'span', '任务内容显示'), taskMode); database.append(taskRow);
    listen(taskMode, 'change', () => { settings.taskDetails = taskMode.value === 'auto' ? null : taskMode.value === 'full'; save(); });
    const nurture = group('养成与外观');
    toggle(nurture, 'needs', '需求值（饱腹、清洁会随时间下降，没有惩罚）', () => care.setNeedsEnabled(settings.needs));
    const fxRow = el(doc, 'label', undefined, 'pet-settings__select');
    const fxMode = el(doc, 'select'); fxMode.setAttribute('aria-label', '特效');
    for (const [value, caption] of [['auto', '自动（电脑华丽、手机简约）'], ['fancy', '华丽'], ['simple', '简约'], ['off', '关闭']]) {
      const option = el(doc, 'option', caption); option.value = value; fxMode.append(option);
    }
    fxMode.value = settings.effects;
    fxRow.append(el(doc, 'span', '特效'), fxMode); nurture.append(fxRow);
    listen(fxMode, 'change', () => { settings.effects = fxMode.value; save(); house?.refreshEffects(); });
    const companion = group('陪聊与检修');
    // 开启时重新起算：只评论开启之后新出现的楼层。
    toggle(companion, 'watch', '旁观陪聊：隔几层看看正文，说说感想', () => { cancelWatch(); observeChat('toggle'); floorCounter.reset(); });
    const select = (box, label, options, value, change) => {
      const row = el(doc, 'label', undefined, 'pet-settings__select');
      const control = el(doc, 'select'); control.setAttribute('aria-label', label);
      for (const [optionValue, caption] of options) { const option = el(doc, 'option', caption); option.value = String(optionValue); control.append(option); }
      control.value = String(value);
      row.append(el(doc, 'span', label), control); box.append(row);
      listen(control, 'change', () => { change(control.value); save(); });
      return control;
    };
    const everySelect = select(companion, '评论频率', Array.from({ length: WATCH.max }, (_, i) => [i + 1, `每 ${i + 1} 层`]), settings.watchEvery,
      value => { settings.watchEvery = clampEvery(value); });
    const floorsSelect = select(companion, '检修时附上的正文', Array.from({ length: REPAIR_LIMITS.floors + 1 }, (_, i) => [i, i ? `最近 ${i} 层` : '不附正文']), settings.repairFloors,
      value => { settings.repairFloors = Math.min(REPAIR_LIMITS.floors, Math.max(0, Number(value) || 0)); });
    const companionNote = el(doc, 'p', '', 'pet-settings__note');
    const watchStatus = el(doc, 'p', '', 'pet-settings__note');
    companion.append(companionNote, watchStatus);
    const buttons = el(doc, 'div', undefined, 'pet-settings__buttons');
    const resetSetting = el(doc, 'button', '重置桌宠位置'); resetSetting.type = 'button';
    listen(resetSetting, 'click', resetPosition);
    const recover = el(doc, 'button', '找回桌宠'); recover.type = 'button';
    listen(recover, 'click', () => {
      settings.enabled = true; loader.reset(); resetPosition(); resume();
    });
    const openBook = el(doc, 'button', '查看任务小本子'); openBook.type = 'button';
    openBook.setAttribute('aria-controls', notebookRoot.id);
    listen(openBook, 'click', () => setNotebook(true));
    const chatSetting = el(doc, 'button', '和小绘聊天'); chatSetting.type = 'button';
    chatSetting.setAttribute('aria-controls', `${ID}-chat`); listen(chatSetting, 'click', () => chat?.open());
    const lifeSetting = el(doc, 'button', '生活手帐'); lifeSetting.type = 'button';
    lifeSetting.setAttribute('aria-controls', `${ID}-life`); listen(lifeSetting, 'click', () => life?.open());
    buttons.append(recover, resetSetting, openBook, chatSetting, lifeSetting);
    settingsMount.append(buttons);
    const hint = el(doc, 'p', '');
    settingsMount.append(hint);
    settingsControls = { sync() {
      for (const [key, input] of fields) input.checked = settings[key] === true;
      range.value = String(settings.size);sizeValue.textContent=`${settings.size} px`;range.setAttribute('aria-valuetext',`${settings.size} 像素`);
      taskMode.value = settings.taskDetails == null ? 'auto' : settings.taskDetails ? 'full' : 'brief'; fxMode.value = settings.effects;
      everySelect.value = String(settings.watchEvery); floorsSelect.value = String(settings.repairFloors);
      companionNote.textContent = `旁观陪聊和检修都会把正文（检修还会带上表格）发给${character.name}聊天用的接口（聊天窗“连接设置”里那个），会产生调用费用。旁观陪聊默认关闭；检修写入前都会先问你。`;
      const watchState = watchOf(character.id);
      watchStatus.textContent = !settings.watch ? '' : watchState.error && watchState.errorAt >= (watchState.lastAt || 0) ? `上次评论没成功：${watchState.error}`
        : watchState.lastAt ? `上次评论：${new Date(watchState.lastAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}${watchState.unanswered ? ` · 已经 ${watchState.unanswered} 条没回了` : ''}` : '开启后，从新出现的楼层开始数。';
      summary.textContent = `${character.fullName} · 数据库桌宠`;
      chatSetting.textContent = `和${character.name}聊天`;
      hint.textContent = `轻点或连点${character.name}可互动；普通长按让${character.pronoun}放松，手机长按约 1.4 秒打开小本子。电脑可右键打开，或使用这里的按钮。`;
      for (const control of rosterButtons) control.setAttribute('aria-pressed', String(control.dataset.id === character.id));
    } };
    settingsControls.sync();
    settingsParts = Array.from(settingsMount.children);
    target.append(settingsMount);
  }

  function resetPosition() { cancelDrag(); model.interruptLocal(); settings.position = null; landingUntil = 0; save(); }
  function clearHold() {
    if (holdTimer !== null) host.clearTimeout(holdTimer);
    if (mobileBookTimer !== null) host.clearTimeout(mobileBookTimer);
    holdTimer = null; mobileBookTimer = null;
  }
  async function stopDatabaseTask(displayedId) {
    if (taskStopBusy || model.snapshot.slide?.actionBusy) return;
    const displayedAction = currentTask()?.action?.run;
    dataSource?.refresh();
    const task = currentTask();
    if (!task?.action?.run || task.id !== displayedId || task.action.run !== displayedAction || model.snapshot.slide?.actionBusy) {
      stopFeedback = { taskId: task?.id || '', text: '任务提示已更新，请确认后再停止。', kind: 'warning', until: Date.now() + 8000 };
      update(); return;
    }
    taskStopBusy = true; stopFeedback = null; update();
    try { await task.action.run(); if (settings.taskTalk) taskTalk = { key: `stopped:${task.id}`, text: line('task.stopped.any'), at: Date.now(), kind: lastTaskKind }; }
    catch { stopFeedback = { taskId: task.id, text: '停止任务失败，请重试或打开数据库面板。', kind: 'error', until: Date.now() + 8000 }; }
    finally { taskStopBusy = false; dataSource?.refresh(); update(); }
  }
  listen(messageStop, 'click', event => {
    event.stopPropagation();
    if (!message.hidden && !messageStop.hidden) stopDatabaseTask(messageStop.dataset.taskId);
  });
  listen(messageLook, 'click', event => {
    event.stopPropagation();
    if (messageLook.dataset.page) openPage(messageLook.dataset.page);
  });
  listen(messageReply, 'click', event => {
    event.stopPropagation();
    const conversationId=speech?.conversationId;
    speech = null; chat?.open({ reply: true,conversationId }); update();
  });
  // The hot path writes only the pet transform and sway. No panel rendering or layout reads.
  function flushDrag() {
    dragFrame = null;
    if (!dragging?.moved || destroyed) return;
    applyPoint(constrain(dragging.pending, bounds));
    root.style.setProperty('--erii-tilt', `${dragging.tilt || 0}deg`);
  }
  function cancelDrag() {
    clearHold();
    model.endComfort();
    if (dragFrame !== null) host.cancelAnimationFrame(dragFrame);
    dragFrame = null;
    const pointerId = dragging?.id;
    dragging = null;
    longPressed = false; mobileBookOpened = false;
    root.dataset.dragging = 'false'; root.style.setProperty('--erii-tilt', '0deg');
    try { if (pointerId !== undefined && portrait.hasPointerCapture(pointerId)) portrait.releasePointerCapture(pointerId); } catch { /* capture already released */ }
  }
  function finishDrag(event, cancelled = false) {
    if (!dragging) return;
    if (event && event.pointerId !== dragging.id) return;
    const moved = dragging.moved;
    if (cancelled) {
      suppressClick = Boolean(moved || longPressed);
      model.endComfort();
      cancelDrag(); update(); position();
      return;
    }
    if (moved) {
      // Pointer-up can arrive before the scheduled frame. Never drop its final coordinate.
      if (event && !cancelled) dragging.pending = {
        x: dragging.origin.x + event.clientX - dragging.startX,
        y: dragging.origin.y + event.clientY - dragging.startY,
      };
      if (dragFrame !== null) host.cancelAnimationFrame(dragFrame);
      flushDrag();
      const finalPoint = constrain(point, bounds, true);
      settings.position = toRatio(finalPoint, bounds);
      suppressClick = true;
      landingUntil = Date.now() + 1100;
    }
    const held = longPressed;
    cancelDrag();
    if (moved) { save(); if (Math.random() < .5) say('touch.land', 2400); }
    else if (held) { model.endComfort(); suppressClick = true; update(); }
    else { suppressClick = true; interactTap(); }
  }
  let lastTapLine = 0;
  function interactTap() {
    if (settings.enabled === false || destroyed) return;
    landingUntil = 0; storyteller.dismiss();
    const resting = lastPose === 'rest';
    const action = model.tap();
    if (action) {
      answered();
      const result = care.touch(character.id);
      const now = Date.now();
      const path = resting ? 'touch.wake' : { greet: 'touch.tap', duck: 'touch.double', bashful: 'touch.bashful', playful: 'touch.playful' }[action];
      if (path && (action !== 'greet' || resting || (now - lastTapLine > 6000 && Math.random() < .45))) { lastTapLine = now; say(path, 2600); }
      if (action === 'playful') sparkle(null, 10);
      if (result.tierUp) celebrate(result.tierUp);
    }
    update();
  }
  listen(portrait, 'pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || dragging) return;
    position(); suppressClick = false; longPressed = false; mobileBookOpened = false;
    const rendered = root.getBoundingClientRect();
    point = constrain({ x: rendered.x, y: rendered.y }, bounds);
    dragging = { id: event.pointerId, startX: event.clientX, startY: event.clientY, origin: { ...point }, pending: { ...point }, moved: false, lastX: event.clientX, tilt: 0 };
    storyteller.dismiss(); update();
    try { portrait.setPointerCapture(event.pointerId); } catch { /* keyboard/synthetic test may have no live pointer */ }
    holdTimer = host.setTimeout(() => {
      holdTimer = null;
      if (!dragging || dragging.moved) return;
      longPressed = true; suppressClick = true; landingUntil = 0;
      if (model.startComfort()) say('touch.comfort', 3200, true);
      update();
    }, 550);
    if (event.pointerType === 'touch') {
      mobileBookTimer = host.setTimeout(() => {
        mobileBookTimer = null;
        if (!dragging || dragging.moved) return;
        mobileBookOpened = true; longPressed = true; suppressClick = true;
        model.endComfort(); speech = null; setNotebook(true); update();
      }, 1400);
    }
  });
  listen(portrait, 'pointermove', event => {
    if (event.pointerId !== dragging?.id) return;
    const dx = event.clientX - dragging.startX, dy = event.clientY - dragging.startY;
    if (!dragging.moved && Math.hypot(dx, dy) < (event.pointerType === 'touch' ? 8 : 6)) return;
    if (!dragging.moved) {
      dragging.moved = true; clearHold(); model.interruptLocal();
      notebook.cancelPreview(); notebookRoot.hidden = true; portrait.setAttribute('aria-expanded', 'false');
      root.dataset.dragging = 'true';
      update();
    }
    event.preventDefault();
    dragging.pending = { x: dragging.origin.x + dx, y: dragging.origin.y + dy };
    dragging.tilt = Math.max(-8, Math.min(8, (event.clientX - dragging.lastX) * .3));
    dragging.lastX = event.clientX;
    if (dragFrame === null) dragFrame = host.requestAnimationFrame(flushDrag);
  });
  listen(portrait, 'pointerup', event => finishDrag(event));
  listen(portrait, 'pointercancel', event => finishDrag(event, true));
  listen(portrait, 'lostpointercapture', event => finishDrag(event, true));
  listen(host, 'blur', () => finishDrag(null, true));
  listen(portrait, 'pointerenter', event => {
    if (event.pointerType === 'mouse' && !dragging && model.pose() === 'idle' && Date.now() > hoverUntil
      && !(settings.edgePeeks && dockEdge(point, bounds))) {
      hoverUntil = Date.now() + 12000; model.leisure('peek'); update();
    }
  });
  listen(portrait, 'click', event => {
    if (suppressClick && event.detail !== 0) { suppressClick = false; event.preventDefault(); return; }
    suppressClick = false; interactTap();
  });
  listen(portrait, 'contextmenu', event => {
    event.preventDefault();
    if (dragging?.moved || longPressed || event.pointerType === 'touch') return;
    if (event.shiftKey) { showNativeMenu(); return; }
    setNotebook(notebookRoot.hidden);
  });
  listen(portrait, 'keydown', event => {
    if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); setNotebook(true); return; }
    if (event.key === 'Home') { event.preventDefault(); resetPosition(); return; }
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!delta) return;
    event.preventDefault(); position();
    model.interruptLocal(); landingUntil = 0;
    const step = event.shiftKey ? 28 : 10;
    point = constrain({ x: point.x + delta[0] * step, y: point.y + delta[1] * step }, bounds);
    rememberPosition();
  });
  listen(storyClose, 'click', () => { storyteller.dismiss(); update(); portrait.focus({ preventScroll: true }); });
  listen(storyNext, 'click', () => {
    if (storyBlocked()) return;
    storyteller.show(); update();
    if (storyBubble.matches(':hover')) storyteller.pause('hover');
    if (storyBubble.contains(doc.activeElement)) storyteller.pause('focus');
  });
  listen(storyBubble, 'pointerenter', () => storyteller.pause('hover'));
  listen(storyBubble, 'pointerleave', () => storyteller.resume('hover'));
  listen(storyBubble, 'focusin', () => storyteller.pause('focus'));
  listen(storyBubble, 'focusout', event => {
    if (!storyBubble.contains(event.relatedTarget)) storyteller.resume('focus');
  });
  // On a phone, touching the text freezes expiry until it is deliberately closed.
  listen(storyBubble, 'pointerdown', event => { if (event.pointerType === 'touch') storyteller.pause('touch'); });
  listen(message, 'pointerenter', () => controls.hold('hover', true));
  listen(message, 'pointerleave', () => controls.hold('hover', false));
  listen(message, 'focusin', () => controls.hold('focus', true));
  listen(message, 'focusout', event => { if (!message.contains(event.relatedTarget)) controls.hold('focus', false); });
  listen(message, 'click', event => {
    if (event.target.closest?.('button') || message.dataset.tone !== 'speech') return;
    speech = null; update();
  });
  listen(doc, 'keydown', event => {
    if (event.key !== 'Escape') return;
    if (mall?.visible) { mall.close(); return; }
    if (house?.visible) { house.close(); return; }
    if (life?.visible) { life.close(); return; }
    if (chat?.visible) { chat.close(); return; }
    if (dragging) finishDrag(null, true);
    if (!notebookRoot.hidden) setNotebook(false);
    if (!storyBubble.hidden) { storyteller.dismiss(); update(); }
  });
  listen(host, 'resize', () => scheduleLayout(true));
  if (host.visualViewport) {
    listen(host.visualViewport, 'resize', () => scheduleLayout(true));
    listen(host.visualViewport, 'scroll', () => scheduleLayout(true));
  }
  const frame = host.setInterval(() => { if (!doc.hidden) update(); }, 250);
  timers.add(frame);
  // 宿主有时只重写容器的内容。保留绑定过事件和动画的原节点，避免出现不可点击的副本。
  const parts = [[root, portrait], [portrait, edgeFrame], [edgeFrame, sway], [sway, breath],
    [breath, stage], [stage, sprite, fallback], [overlay, message, notebookRoot, storyBubble, lifeBubble]];
  function restoreNodes() {
    if (!doc.body || destroyed) return false;
    let changed = false;
    for (const node of [root, overlay]) {
      if (node.parentNode === doc.body) continue;
      const clone = doc.getElementById(node.id);
      if (clone && clone !== node && clone.classList.contains('erii-companion')) clone.remove();
      doc.body.append(node);
      changed = true;
    }
    for (const [container, ...children] of parts) {
      if (children.every(child => child.parentNode === container)) continue;
      container.replaceChildren(...children);
      changed = true;
    }
    return changed;
  }
  function resume() {
    if (destroyed || doc.hidden || !doc.body) return;
    restoreNodes();
    if (layoutFrame !== null) host.cancelAnimationFrame(layoutFrame);
    layoutFrame = null;
    if (dragging) cancelDrag();
    if (usesDatabaseArt(character)) readArt(true);
    lastPose = '';
    mountSettings(); watchInput(); position(); dataSource?.refresh(); update();
    loader.recover(true);
  }
  listen(host, 'pageshow', resume);
  listen(host, 'online', () => loader.recover(true));
  listen(host, 'focus', resume);
  listen(doc, 'visibilitychange', resume);
  const detection = host.setInterval(() => {
    if (destroyed || !doc.body) return;
    if (restoreNodes()) resume();
    else if (!doc.hidden) loader.recover();
    if (!doc.hidden && viewportChanged(host, doc, bounds)) scheduleLayout(true);
    connect(); mountSettings(); watchInput(); bindChatEvents();
  }, 1500);
  timers.add(detection);
  function scheduleLeisure() {
    const timer = host.setTimeout(() => {
      timers.delete(timer);
      if (destroyed) return;
      if (!doc.hidden && settings.enabled && settings.idleActions && !dragging && notebookRoot.hidden && !chat?.visible && !life?.visible && !house?.visible && !mall?.visible
        && !lifeModel.activity(character.id) && !storyteller.current && model.pose() === 'idle' && !root.dataset.edge) {
        if (Math.random() < 0.28) { model.tap(); }
        else {
          const choices = ['tea', 'reading', 'origami', 'duck', 'stretch', 'rest', 'peek', 'wave'];
          model.leisure(choices[Math.floor(Math.random() * choices.length)]);
        }
        update();
      }
      scheduleLeisure();
    }, 12000 + Math.random() * 8000);
    timers.add(timer);
  }
  const returnToPet = () => (settings.enabled === false ? settingsMount?.querySelector('button[aria-controls]') : portrait)?.focus({preventScroll:true});
  chat = makeChat();
  // 换装桥：买皮肤的钱从生活手帐的钱包里扣，并记进小账本；皮肤目录和拥有状态都在 skinModel。
  const skinBridge = {
    list: (who, options) => skinModel.list(who, options),
    unlock: (who,id,phrase) => skinModel.unlock(who,id,phrase),
    equippedId: who => skinModel.equippedId(who),
    buy: (who, id) => skinModel.buy(who, id, (price, skin) => skin.currency === 'tickets'
      ? lifeModel.spendTickets(price, `花 ${price} 张花票买了皮肤「${skin.name}」。`, who)
      : lifeModel.spend(price, `花 ${price} 金币买了皮肤「${skin.name}」。`, who)),
    equip: (who, id) => skinModel.equip(who, id),
  };
  function skinChanged(who, detail) {
    const mine = who === character.id;
    if (mine && detail.action === 'equipped') refreshArt();
    if (mine && detail.action !== 'unlocked') { say(detail.action === 'bought' ? 'care.skinBought' : 'care.skinEquipped', 4200, true); if (detail.action === 'equipped') sparkle(null, 14); }
    house?.render();
  }
  life = createLifeWindow(host, {
    model:lifeModel, skins:skinBridge, characters:CHARACTER_IDS.map(id => CHARACTERS[id]), currentId:() => character.id,
    art:(item, pose) => artFor(item)[pose] || null, nameOf,
    skinArt:(item, skin, pose) => assetUrl(item, pose, usesDatabaseArt(item) ? readArt() : null, skin),
    onOpen:() => {chat?.close(); house?.close(); mall?.close(false); setNotebook(false); storyteller.dismiss();},
    onOpenMall:id => mall?.open(id),
    onChange:() => {if (point) update();},
    onEvent:(type, who, detail) => {
      const mine = who === character.id;
      if (type === 'job' && mine) say('care.workStart', 3600, true);
      if (type === 'food' && mine) say(`care.eat.${detail.id}`, 3600, true);
      if (type === 'wage') { const result = care.wage(who, detail.id); if (mine) { say('care.wage', 4200, true); if (result.tierUp) celebrate(result.tierUp); } }
      if (type === 'welfare') say('care.welfare', 4200, true);
      if (type === 'wage' || type === 'welfare') { const rect = life.coinAnchor(); effects.burst('coins', rect.x, rect.y, ['#f2c14e', '#e0a526', '#ffe08a'], 12); }
      if (type === 'skin') skinChanged(who,detail);
    },
    blocked:() => model.snapshot.busy || chat?.busy,
    onStopTask:stopDatabaseTask,
    onOpenDatabase:() => openPage('form-fill'),
    returnFocus:returnToPet,
  });
  mall = createMallWindow(host, {
    model:lifeModel, skins:skinBridge, character:CHARACTERS.erii, characters:CHARACTER_IDS.map(id=>CHARACTERS[id]),currentId:()=>character.id, nameOf,
    skinArt:(item,skin,pose)=>assetUrl(item,pose,null,skin),
    onOpen:()=>{chat?.close(); life?.close(); house?.close(); setNotebook(false); storyteller.dismiss();},
    onClose:()=>{if(point)update();}, onChange:()=>{if(point)update();},
    onEvent:(_type,who,detail)=>skinChanged(who,detail),
    onWardrobe:id=>life.open(id,'skins'), onWork:id=>life.open(id,'jobs'),
    onStopTask:stopDatabaseTask, onOpenDatabase:()=>openPage('form-fill'), returnFocus:returnToPet,
  });
  house = createPetHouse(host, {
    characters: CHARACTER_IDS.map(id => CHARACTERS[id]), currentId: () => character.id, care,
    portraits: item => { const art = artFor(item); return art.idle ? { idle: art.idle, wave: art.wave || art.idle } : null; },
    available: item => usesDatabaseArt(item) && !readArt() ? { ok: false, reason: '奶蛋的图来自正在运行的数据库。请启用龙血玄黄·数据库，并打开它自带的桌宠。' } : { ok: true },
    moodExtra, nameOf, statusOf, fxTier, themeOf: item => themeOf(item, skinOf(item.id)),
    actions: {
      switchTo: id => switchCharacter(id),
      feed: id => { house.close(); life.open(id); },
      wardrobe: id => { house.close(); life.open(id, 'skins'); },
      clean: id => cleanCharacter(id),
      nickname: (id, value) => {
        const changed = care.setNickname(id, value);
        if (changed && id === character.id) { applyCharacterTexts(); if (value.trim()) say('care.nickname', 4200, true); }
        return changed;
      },
      needsEnabled: () => settings.needs !== false,
      onOpen: () => { chat?.close(); life?.close(); mall?.close(false); setNotebook(false); storyteller.dismiss(); },
      onClose: () => update(),
    },
    returnFocus: returnToPet,
  });
  listen(lifeClaim, 'click', () => {
    const who = lifeClaim.dataset.who || character.id;
    const job = lifeModel.claim(who);
    if (!job) return;
    const result = care.wage(who, job.id);
    if (who === character.id) say('care.wage', 4200, true);
    if (result.tierUp && who === character.id) celebrate(result.tierUp);
    const rect = lifeBubble.getBoundingClientRect();
    effects.burst('coins', rect.left + rect.width / 2, rect.top, ['#f2c14e', '#e0a526', '#ffe08a'], 12);
    update();
  });
  applyCharacterTexts();
  connect(); mountSettings(); watchInput(); bindChatEvents(); position(); scheduleLeisure();
  // Establish the saved location before enabling movement easing (no fly-in from 0,0).
  root.getBoundingClientRect();
  root.style.transition = '';
  return {
    model,
    get chat() { return chat; },
    life,
    mall,
    lifeModel,
    skins: skinModel,
    care,
    house,
    get character() { return character.id; },
    switchCharacter,
    refresh: update,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      repairService.invalidate();
      chat?.destroy();
      life.destroy();
      mall.destroy();
      house.destroy();
      notebookSheet.destroy();
      effects.destroy();
      storyteller.dismiss();
      controls.destroy(); closeNativeMenu(host); loader.destroy(); cancelDrag(); motion.destroy();
      if (layoutFrame !== null) host.cancelAnimationFrame(layoutFrame);
      geometryObserver?.disconnect(); panelObserver?.disconnect();
      unsubscribe?.();
      dataSource?.destroy();
      unbindChatEvents?.(); backups.close();
      for (const remove of subscriptions) remove();
      for (const timer of timers) { host.clearInterval(timer); host.clearTimeout(timer); }
      timers.clear();
      notebook.destroy(); root.remove(); overlay.remove(); settingsMount?.remove();
      doc.body?.removeAttribute('data-erii-replace-database-pet');
    },
  };
}

function bootstrap(attempt = 0) {
  bootTimer = null;
  if (stopped || active) return;
  let context;
  try { context = window.SillyTavern?.getContext?.(); } catch { /* host starting */ }
  if (window.document?.body && context?.extensionSettings && typeof context.saveSettingsDebounced === 'function') {
    active = createCompanion(window, context);
    window.addEventListener('pagehide', onPageHide);
  } else bootTimer = setTimeout(() => bootstrap(attempt + 1), attempt < 100 ? 200 : 2000);
}
export function onActivate() { stopped = false; if (!active && bootTimer === null) bootTimer = setTimeout(() => bootstrap(), 0); }
export function onEnable() { onActivate(); }
function onPageHide(event) { if (!event.persisted) onDisable(); }
export function onDisable() {
  stopped = true;
  clearTimeout(bootTimer); bootTimer = null;
  active?.destroy(); active = null;
  window.removeEventListener('pagehide', onPageHide);
}
export function onClean() { onDisable(); }

// 1.14–1.16 load the entry module without an activate hook. Newer hosts also
// invoke onActivate; its guards keep both routes on the same single instance.
if (typeof window !== 'undefined' && window.document) onActivate();
