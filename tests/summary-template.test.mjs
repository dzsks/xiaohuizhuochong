import test from 'node:test';
import assert from 'node:assert/strict';
import { createSummaryTemplate, SUMMARY_TEMPLATE_NAME } from '../summary-template.js';

const key = 'sheet_3NoMc1wI';
const headers = ['row_id', '编码索引', '时间跨度', '概览', '纪要', '重要对话'];

test('精简模板仅含奶龙 2.2.2 默认纪要表及元数据，无初始剧情或种子行', () => {
  const template = createSummaryTemplate();
  assert.equal(SUMMARY_TEMPLATE_NAME, '小绘·精简纪要（3轮）');
  assert.deepEqual(Object.keys(template).sort(), ['mate', key]);
  assert.equal(template.mate.type, 'chatSheets');
  assert.equal(template.mate.version, 1);
  const sheet = template[key];
  assert.equal(sheet.uid, key);
  assert.equal(sheet.name, '纪要表');
  assert.equal(sheet.orderNo, 0);
  assert.deepEqual(sheet.content, [headers]);
  assert.equal(sheet.seedRows, undefined);
  const ddl = sheet.sourceData.ddl;
  assert.match(ddl, /^CREATE TABLE chronicle \(/);
  const columns = [...ddl.matchAll(/^\s*(\w+) (INTEGER PRIMARY KEY|TEXT),? -- (.+)$/gm)];
  assert.deepEqual(columns.map(match => match[1]),
    ['row_id', 'code_index', 'time_span', 'summary', 'chronicle_text', 'key_dialogue']);
  assert.deepEqual(columns.slice(1).map(match => match[3]), headers.slice(1));
  assert.deepEqual(JSON.parse(JSON.stringify(template)), template);
});

test('单表调度以 3 条有效 AI 回复为一批，首批与后续纪要均要求 600～800 字', () => {
  const template = createSummaryTemplate();
  const { sourceData, updateConfig } = template[key];
  assert.equal(template.mate.updateConfigUiSentinel, -1);
  assert.deepEqual(updateConfig,
    { uiSentinel: -1, contextDepth: 3, updateFrequency: 3, batchSize: 3, skipFloors: 0, groupId: -1 });
  for (const rule of [sourceData.note, sourceData.initNode, sourceData.insertNode]) {
    assert.match(rule, /3 轮/);
    assert.match(rule, /600～800 字/);
    assert.doesNotMatch(rule, /每轮交互|240|480/);
  }
  assert.match(sourceData.note, /仅计算本列/);
  assert.match(sourceData.note, /AM0001/);
  assert.match(sourceData.note, /不超过 30 字/);
  assert.match(sourceData.note, /不超过 150 字/);
  assert.equal(sourceData.updateNode, '禁止。');
  assert.equal(sourceData.deleteNode, '禁止。');
});

test('保留默认按行导出、编码回溯、概览索引和世界书放置规则', () => {
  const template = createSummaryTemplate();
  const config = template[key].exportConfig;
  assert.ok(config.enabled && config.splitByRow && config.preventRecursion && config.extraIndexEnabled);
  assert.equal(config.entryName, '纪要');
  assert.equal(config.entryType, 'keyword');
  assert.equal(config.keywords, '编码索引');
  assert.equal(config.extraIndexEntryName, '纪要索引');
  assert.deepEqual(config.extraIndexColumns, headers.slice(1, 4));
  assert.deepEqual(config.extraIndexColumnModes, { 编码索引: 'both', 时间跨度: 'both', 概览: 'index_only' });
  assert.equal(config.injectionTemplate, '<记忆回溯>\n$1\n</记忆回溯>');
  assert.equal(config.extraIndexInjectionTemplate, '<已发生的事件概览>\n$1\n</已发生的事件概览>');
  assert.equal(config.sqlInjectionTemplate, '');
  assert.deepEqual(['entryPlacement', 'extraIndexPlacement', 'fixedEntryPlacement', 'fixedIndexPlacement']
    .map(name => [config[name].position, config[name].depth, config[name].order]), [
    ['at_depth_as_system', 999, 10000], ['at_depth_as_system', 1000, 10010],
    ['at_depth_as_system', 9999, 99987], ['at_depth_as_system', 9999, 99988],
  ]);
  const { readableEntryPlacement, wrapperPlacement } = template.mate.globalInjectionConfig;
  assert.deepEqual(readableEntryPlacement, { position: 'before_character_definition', depth: 2, order: 99981 });
  assert.deepEqual(wrapperPlacement, { position: 'before_character_definition', depth: 2, order: 99980 });
});

test('原生导入时修改嵌套字段或补列，不影响已有副本和下一次生成', () => {
  const first = createSummaryTemplate();
  const other = createSummaryTemplate();
  const original = structuredClone(first);
  first.mate.globalInjectionConfig.wrapperPlacement.order = 0;
  first[key].content[0].push('召回标签');
  first[key].sourceData.note = '改写';
  first[key].updateConfig.updateFrequency = 5;
  first[key].exportConfig.extraIndexColumns.pop();
  first[key].exportConfig.extraIndexColumnModes.概览 = 'both';
  first[key].exportConfig.entryPlacement.depth = 0;
  assert.deepEqual(other, original);
  assert.deepEqual(createSummaryTemplate(), original);
});
