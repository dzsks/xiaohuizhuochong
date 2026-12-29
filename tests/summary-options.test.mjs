import test from 'node:test';
import assert from 'node:assert/strict';
import { configureSummaryUpdates, summaryOptions } from '../summary-options.js';

function settings() {
  const calls = [];
  const config = { autoUpdateTokenThreshold: 500, autoUpdateFrequency: 7, updateBatchSize: 4 };
  const flags = { autoUpdateEnabled: false, silentModeEnabled: true };
  const api = {
    getUpdateConfigParams: () => ({ ...config }),
    setUpdateConfigParams(patch) { calls.push(patch); Object.assign(config, patch); return true; },
    features: {
      getAll: () => ({ ...flags }),
      set(key, value) { calls.push(key); flags[key] = value; return { ...flags }; },
    },
  };
  return { api, calls, config, flags };
}

test('导入预览只读，用户保留原有设置时提示影响，不改全局配置', () => {
  const { api, calls } = settings();
  const shown = summaryOptions(api);
  assert.deepEqual(shown, { minLength: 500, auto: false });
  const status = configureSummaryUpdates(api, shown, { short: false, auto: false });
  assert.match(status, /500/);
  assert.match(status, /关闭/);
  assert.deepEqual(calls, []);
});

test('只写用户选中的设置，对已有频率、批大小和静默开关无影响', () => {
  const { api, calls, config, flags } = settings();
  const shown = summaryOptions(api);
  configureSummaryUpdates(api, shown, { short: true });
  assert.deepEqual(calls, [{ autoUpdateTokenThreshold: 0 }]);
  assert.equal(flags.autoUpdateEnabled, false);
  configureSummaryUpdates(api, shown, { short: true, auto: true });
  assert.deepEqual(calls, [{ autoUpdateTokenThreshold: 0 }, 'autoUpdateEnabled']);
  assert.deepEqual(flags, { autoUpdateEnabled: true, silentModeEnabled: true });
  assert.deepEqual(config, { autoUpdateTokenThreshold: 0, autoUpdateFrequency: 7, updateBatchSize: 4 });
});

test('确认前设置被其他页面改过、接口失败或缺失时，以读回结果提示', () => {
  const { api, calls, config } = settings();
  const shown = summaryOptions(api);
  const selected = { short: true, auto: true };
  config.autoUpdateTokenThreshold = 222;
  api.features.set = () => { throw Error('只读'); };
  assert.match(configureSummaryUpdates(api, shown, selected), /关闭.*222/);
  assert.deepEqual(calls, []);
  config.autoUpdateTokenThreshold = 500;
  api.setUpdateConfigParams = () => true;
  assert.match(configureSummaryUpdates(api, shown, selected), /关闭.*500/);
  assert.match(configureSummaryUpdates({}, shown, selected), /核对/);
});
