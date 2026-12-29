import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabaseObserver, readDatabaseView, readDeskPetImages } from '../database-observer.js';
import { CompanionModel } from '../model.js';

function fixture() {
  const pet = {
    type: { __name: 'DeskPet' }, props: { busy: false, settingsVersion: 1 },
    setupState: { POSE_IMAGES: { idle: '/idle.png', working: '/work.png' }, PEEK_IMAGES: { peek: '/peek.png' }, peekSrc: '/peek.png' },
  };
  const bubble = {
    type: { __name: 'NoticeBubble' }, props: { slide: null, task: null }, setupState: {},
  };
  const activity = { busy: { value: false }, tasks: { value: [] } };
  const hubState = { silent: { value: false } };
  const carousel = {};
  const layer = { type: { __name: 'DeskPetLayer' }, setupState: { activity, hubState, carousel },
    subTree: { children: [{ component: pet }, { component: bubble }] } };
  const root = { _vnode: { component: layer } };
  const scope = { chatId: 'chat', characterId: 1, isolationKey: 'a' };
  const api = { getTableHistoryContext: () => ({ ...scope }) };
  const doc = { getElementById: () => root };
  const host = { document: doc, AutoCardUpdaterAPI: api, setInterval() {}, clearInterval() {} };
  doc.defaultView = host;
  return { host, doc, api, root, layer, activity, hubState, carousel, bubble, pet, scope };
}

test('填表排队、原桌宠关闭和静默时仍能识别忙碌，不虚构停止目标', () => {
  const { host, api, root, layer, hubState, activity, bubble } = fixture();
  const observer = createDatabaseObserver(host);
  api.isTableFillInProgress = () => true;
  assert.equal(observer.refresh().busy, true);
  assert.equal(observer.getSnapshot().activeTaskId, '');
  root._vnode = null;
  assert.equal(observer.refresh().connected, false);
  assert.equal(observer.getSnapshot().busy, true);
  root._vnode = { component: layer };
  api.isTableFillInProgress = () => false;
  layer.subTree.children.shift();
  const task = { id: 't', busy: true, action: { label: '停止', run() {} } };
  bubble.props.task = task;
  activity.tasks.value = [task];
  activity.busy.value = true;
  assert.equal(observer.refresh().activeTaskId, 't');
  hubState.silent.value = true;
  const muted = observer.refresh();
  assert.equal(muted.silent, true);
  assert.equal(muted.busy, true);
  assert.deepEqual(muted.tasks, []);
  assert.equal(muted.activeTaskId, '');
  observer.destroy();
});

test('停止只操作当前任务，换回调、轮播切换和退出任务使旧按钮失效', async () => {
  const { host, bubble, carousel, activity } = fixture();
  const observer = createDatabaseObserver(host);
  let calls = 0;
  const task = { id: 'work', feature: '填表', detail: '测试'.repeat(600), busy: true, action: { run: () => calls++ } };
  activity.busy.value = true;
  activity.tasks.value = [task];
  bubble.props.task = task;
  bubble.props.slide = { type: 'task', taskId: task.id, key: 'slide-1' };
  const first = observer.refresh();
  assert.equal(first.tasks[0].detail, task.detail);
  assert.equal(first, observer.refresh());
  task.action.run = () => { calls += 2; };
  const second = observer.refresh();
  assert.notEqual(first, second);
  await assert.rejects(first.tasks[0].action.run(), /切换/);
  await second.tasks[0].action.run();
  assert.equal(calls, 2);
  carousel.slide = { value: { type: 'notice', key: 'next' } };
  await assert.rejects(second.tasks[0].action.run(), /切换/);
  assert.equal(observer.refresh().activeTaskId, '');
  assert.equal(observer.getSnapshot().tasks[0].action, null);
  activity.tasks.value = [];
  assert.equal(observer.refresh().tasks.length, 0);
  assert.equal(calls, 2);
  observer.destroy();
});

test('保留原生错误提示和操作，仅把文本写进历史，阻止重复执行、换槽及旧通知的点击', async () => {
  const { host, bubble, carousel, scope } = fixture();
  let count = 0;
  let finish;
  const action = { label: '重试', variant: 'danger', run: () => { count++; return new Promise(resolve => { finish = resolve; }); } };
  const notice = { id: 'notice', text: '填表失败', kind: 'error', code: 'FILL_ERROR', actions: [action] };
  bubble.props.slide = { type: 'notice', key: notice.id, notice };
  bubble.setupState.errorHint = { value: { summary: '额度不足', steps: ['检查账户', '重试'] } };
  bubble.setupState.errorCodeLabel = 'FILL_ERROR · HTTP 429';
  let nativeCalls = 0;
  carousel.runNoticeAction = async selected => { nativeCalls++; await selected.run(); };
  const observer = createDatabaseObserver(host);
  const model = new CompanionModel();
  observer.subscribe(snapshot => model.ingest(snapshot));
  assert.equal(model.history[0].code, 'FILL_ERROR · HTTP 429');
  assert.deepEqual(model.history[0].hint, bubble.setupState.errorHint.value);
  assert.equal('actions' in model.history[0], false);
  const retry = model.snapshot.notices[0].actions[0];
  assert.equal(retry.variant, 'danger');
  const running = retry.run();
  await assert.rejects(retry.run(), /正在处理/);
  finish();
  await running;
  scope.isolationKey = 'b';
  await assert.rejects(retry.run(), /切换/);
  scope.isolationKey = 'a';
  notice.actions = [{ ...action, run: () => count++ }];
  observer.refresh();
  await assert.rejects(retry.run(), /切换/);
  const next = model.snapshot.notices[0].actions[0];
  await next.run();
  bubble.props.slide = null;
  await assert.rejects(next.run(), /切换/);
  assert.equal(nativeCalls, 2);
  assert.equal(count, 2);
  assert.equal(model.history.length, 1);
  observer.destroy();
});

test('原版 Vue 没有 activity 和公开外观接口时仍可同步，接口错误不影响观察', () => {
  const { doc, api, layer, pet, bubble } = fixture();
  layer.setupState = {};
  api.features = { getAll: () => ({ silentModeEnabled: true }) };
  api.isTableFillInProgress = () => { throw new Error('unavailable'); };
  pet.props.busy = true;
  bubble.props.task = { id: 'old', busy: true };
  assert.equal(readDatabaseView(doc).busy, true);
  assert.equal(readDatabaseView(doc).silent, true);
  api.features = null;
  assert.equal(readDatabaseView(doc).task.id, 'old');
  assert.equal(readDeskPetImages(doc).idle, '/idle.png');
});

test('读取奶蛋自选图、保留内置图、响应设置版本以及关闭和重挂载', () => {
  const { doc, host, api, layer, pet } = fixture();
  let calls = 0;
  let custom = { idle: '/custom.png', working: null, peek: '/custom-peek.png' };
  api.deskPet = { getAppearance() { calls++; return { images: custom }; } };
  const images = readDeskPetImages(doc);
  assert.equal(images.idle, '/custom.png');
  assert.equal(images.working, '/work.png');
  assert.equal(images.peek, '/custom-peek.png');
  assert.equal(readDeskPetImages(doc), images);
  assert.equal(readDeskPetImages(doc, host, { builtinOnly: true }).idle, '/idle.png');
  assert.equal(calls, 1);
  pet.setupState.peekSrc = '/sleepy.png';
  assert.equal(readDeskPetImages(doc).peek, '/sleepy.png');
  custom = { idle: null, working: 'javascript:bad' };
  pet.props.settingsVersion++;
  assert.equal(readDeskPetImages(doc).idle, '/idle.png');
  assert.equal(readDeskPetImages(doc).working, '/work.png');
  assert.equal(calls, 2);
  const child = layer.subTree.children.shift();
  assert.equal(readDeskPetImages(doc).idle, '/idle.png');
  layer.subTree.children.unshift(child);
  pet.props.appearance = { images: { idle: '/vue.png' } };
  api.deskPet.getAppearance = () => { throw new Error('settings pending'); };
  assert.equal(readDeskPetImages(doc).idle, '/vue.png');
});

test('仅有公开图片配置时可用自定义待机图，没有图片时返回空值', () => {
  const { doc, api, root } = fixture();
  root._vnode = null;
  assert.equal(readDeskPetImages(doc), null);
  api.deskPet = { getAppearance: () => ({ images: { idle: '/ok.png' } }) };
  assert.equal(readDeskPetImages(doc).idle, '/ok.png');
});

test('同步原生轮播、状态词、冷笑话及暂停控制，换片后旧控件失效，退出时恢复计时', () => {
  const { host, carousel, bubble, hubState } = fixture();
  const calls = [];
  carousel.pause = () => calls.push('暂停');
  carousel.resume = () => calls.push('恢复');
  carousel.skip = () => calls.push('跳过');
  bubble.props.showRealWork = false;
  const notice = { id: 'n', title: '结果', text: '原始内容' };
  const slide = { key: 'n', type: 'notice', word: '盖戳', notice };
  carousel.slide = { value: slide };
  bubble.props.slide = slide;
  const observer = createDatabaseObserver(host);
  const model = new CompanionModel();
  observer.subscribe(snapshot => model.ingest(snapshot));
  const first = model.snapshot.slide;
  assert.equal(model.snapshot.showRealWork, false);
  assert.equal(first.id, notice.id);
  assert.equal(first.text, '正在盖戳…');
  assert.equal(first.heading, '');
  assert.equal(first.dismiss, null);
  assert(first.pause());
  assert(first.resume());
  assert(first.skip());
  assert.equal(observer.getSnapshot(), observer.refresh());
  bubble.props.showRealWork = true;
  observer.refresh();
  assert.equal(model.snapshot.slide.heading, '结果');
  assert.equal(model.snapshot.slide.text, '原始内容');
  const joke = { key: 'joke-1', type: 'joke', heading: '小剧场', text: '自定义笑话' };
  carousel.slide.value = joke;
  assert.equal(first.skip(), false);
  assert.equal(observer.refresh().slide, null);
  bubble.props.slide = joke;
  observer.refresh();
  const next = model.snapshot.slide;
  assert.equal(next.heading, joke.heading);
  assert.equal(next.text, joke.text);
  assert.equal(model.history.length, 1);
  hubState.silent.value = true;
  assert.equal(next.skip(), false);
  assert.equal(observer.refresh().slide, null);
  hubState.silent.value = false;
  observer.refresh();
  assert(model.snapshot.slide.pause());
  observer.destroy();
  assert.deepEqual(calls, ['暂停', '恢复', '跳过', '暂停', '恢复']);
});

test('非忙碌任务可以操作与关闭，切换隔离槽或任务状态后旧控件失效', async () => {
  const { host, activity, bubble, carousel, scope } = fixture();
  const calls = [];
  const task = { id: 'retry', kind: 'error', feature: '导入', detail: '失败', busy: false, dismissible: true,
    action: { label: '再试一次', run: () => calls.push('原始动作') } };
  activity.tasks.value = [task];
  bubble.props.task = task;
  bubble.props.showRealWork = false;
  bubble.props.slide = { type: 'task', key: 'retry-1', taskId: 'retry', word: '发呆' };
  carousel.dismissTask = () => calls.push('关闭');
  carousel.runTaskAction = () => calls.push('转发重试');
  const observer = createDatabaseObserver(host);
  const model = new CompanionModel();
  observer.subscribe(snapshot => model.ingest(snapshot));
  const { slide, tasks } = model.snapshot;
  assert.equal(model.snapshot.busy, false);
  assert.equal(model.snapshot.activeTaskId, '');
  assert.equal(slide.id, task.id);
  assert.equal(slide.text, task.detail);
  assert.equal(slide.skip, null);
  await tasks[0].action.run();
  assert(slide.dismiss());
  scope.isolationKey = 'b';
  assert.equal(slide.dismiss(), false);
  await assert.rejects(tasks[0].action.run(), /切换/);
  scope.isolationKey = 'a';
  task.busy = true;
  task.dismissible = false;
  activity.busy.value = true;
  assert.equal(observer.refresh().slide.dismiss, null);
  assert.equal(slide.dismiss(), false);
  await assert.rejects(tasks[0].action.run(), /切换/);
  assert.deepEqual(calls, ['转发重试', '关闭']);
  observer.destroy();
});

test('只透传奶蛋的动作名、动画和朝向开关，图片不进入高频快照', () => {
  const { host, pet, layer } = fixture();
  pet.setupState.pose = { value: 'walk-b' };
  pet.setupState.flipped = true;
  pet.setupState.motion = { value: { enabled: true } };
  const observer = createDatabaseObserver(host);
  const model = new CompanionModel();
  observer.subscribe(snapshot => model.ingest(snapshot));
  assert.equal(model.snapshot.nativePose, 'walk-b');
  assert.equal(model.snapshot.nativeFlipped, true);
  assert.equal(model.snapshot.nativeMotion, true);
  assert(!JSON.stringify(observer.getSnapshot()).includes('/idle.png'));
  pet.setupState.motion.value.enabled = false;
  pet.setupState.pose.value = 'snore';
  observer.refresh();
  assert.equal(model.snapshot.nativeMotion, false);
  assert.equal(model.snapshot.nativePose, 'snore');
  layer.subTree.children.shift();
  assert.equal(observer.refresh().nativePose, '');
  assert.equal(model.snapshot.nativeFlipped, false);
  observer.destroy();
});

test('暂停期间任务重绘会恢复原片计时，已换片时不会干扰新片', () => {
  const { host, activity, bubble, carousel } = fixture();
  const slide = { key: 'work-1', type: 'task', taskId: 'work' };
  const task = { id: 'work', busy: true };
  bubble.props.slide = slide;
  bubble.props.task = task;
  activity.tasks.value = [task];
  activity.busy.value = true;
  carousel.slide = { value: slide };
  let resumed = 0;
  carousel.pause = () => {};
  carousel.resume = () => { resumed++; };
  const observer = createDatabaseObserver(host);
  assert(observer.refresh().slide.pause());
  activity.tasks.value = [{ ...task, action: { run() {} } }];
  assert.equal(observer.refresh().slide, null);
  assert.equal(resumed, 1);
  bubble.props.task = activity.tasks.value[0];
  const prior = observer.refresh().slide;
  assert(prior.pause());
  carousel.slide.value = { key: 'work-2', type: 'task', taskId: 'work' };
  bubble.props.slide = carousel.slide.value;
  observer.refresh();
  assert.equal(prior.resume(), false);
  assert.equal(resumed, 1);
  observer.destroy();
});
