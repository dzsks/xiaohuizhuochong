import test from 'node:test';
import { describeTables } from '../repair.js';
import { readFileSync } from 'node:fs';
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
  assert.equal(sheet.orderNo, 6);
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

const exported = file => JSON.parse(readFileSync(new URL(`../templates/${file}.json`, import.meta.url), 'utf8'));

test('除两处轮数、一处正文字数、更新频率外，逐字段保留原版导出内容', () => {
  const original = exported('chronicle-default-2.2.2');
  const template = createSummaryTemplate();
  const sheet = template[key];
  assert.equal(sheet.updateConfig.updateFrequency, 3);
  assert.match(sheet.sourceData.note, /每3轮交互结束后/);
  assert.match(sheet.sourceData.note, /chronicle_text（必填，600-800字）/);
  assert.match(sheet.sourceData.insertNode, /^每3轮交互结束后/);
  assert.match(sheet.sourceData.insertNode, /SQL示例: INSERT INTO chronicle/);
  assert.equal(sheet.sourceData.initNode, '故事初始化时插入首条记录（AM0001），记录开局事件。');
  assert.deepEqual(template, exported('chronicle-3-rounds'));
  sheet.sourceData.note = sheet.sourceData.note.replace('每3轮交互', '每轮交互').replace('600-800字', '240-480字');
  sheet.sourceData.insertNode = sheet.sourceData.insertNode.replace('每3轮交互', '每轮交互');
  sheet.updateConfig.updateFrequency = -1;
  assert.deepEqual(template, original);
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

test('单表检修完整保留默认纪要规则，避免在字数和对话规范前截断', () => {
  const data = createSummaryTemplate();
  const { text } = describeTables(data);
  assert.ok(text.includes(data[key].sourceData.note));
  assert.match(text, /600-800字/);
  assert.match(text, /排除寒暄感叹/);
});
