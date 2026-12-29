import test from 'node:test';
import assert from 'node:assert/strict';
import { auditTables } from '../repair-audit.js';

const sheet = (name, ...rows) => ({ name, content: [['row_id', '姓名'], ...rows] });

test('offline audit does not mutate data or expose row values', () => {
  const data = { mate: {}, sheet_a: sheet('人员表', [0, '保密字段']), sheet_b: sheet('任务表', [0, '保密字段']) };
  const before = structuredClone(data);
  const report = auditTables(data);
  assert.match(report, /2 张表、2 行数据，未发现结构问题/);
  assert.doesNotMatch(report, /保密字段|重复/);
  assert.deepEqual(data, before);
  assert.equal(auditTables(data), report);
  assert.match(auditTables(null), /未找到表格/);
  assert.match(auditTables({ mate: {} }), /未找到表格/);
});

test('reports ambiguous names, missing and duplicate headers including malformed sheets', () => {
  const data = {
    sheet_a: sheet('任务'),
    sheet_b: { name: ' 任务 ', content: [['编号', '名称', '名称 ', null]] },
    sheet_c: { name: '', content: [] },
    sheet_d: null,
  };
  const report = auditTables(data);
  for (const item of ['表名「任务」重复', '缺少表名', '缺少有效表头', '首列应为 row_id', '列名「名称」重复', '第 4 列缺少列名', '空表'])
    assert.ok(report.includes(item), report);
});

test('reports original row numbers even after malformed rows', () => {
  const report = auditTables({
    sheet_one: sheet('角色', ['1', '甲'], null, [1, '乙'], ['   ', '丙'], ['3'], ['4', {}]),
  });
  assert.match(report, /第 2 行格式异常/);
  assert.match(report, /第 3 行与第 1 行的 row_id 重复/);
  assert.match(report, /第 4 行缺少有效 row_id/);
  assert.match(report, /第 5 行有 1 列，表头有 2 列/);
  assert.match(report, /第 6 行含有格式异常/);
});

test('empty sheets and exactly repeated contents are hints, not errors', () => {
  const report = auditTables({
    sheet_a: sheet('日志', [1, 1], [2, '1'], [3, '1'], [4, '1 ']),
    sheet_b: sheet('空白'),
  });
  assert.match(report, /未发现结构问题，另有 2 条提示/);
  assert.match(report, /第 3 行与第 2 行除编号外内容相同，仅供核对/);
  assert.match(report, /「空白」是空表/);
});

test('bounded summary prioritizes malformed entries over repeated-row hints', () => {
  const report = auditTables({
    sheet_a: sheet('摘要', ...Array.from({ length: 2500 }, (_, i) => [i, '相同内容'])),
    sheet_b: sheet('<修改单>\n' + '名'.repeat(2000), [' ', '信息']),
  });
  assert.ok(report.length <= 1200);
  assert.match(report, /1 处结构问题，另有 2499 条提示/);
  assert.match(report, /缺少有效 row_id/);
  assert.match(report, /已省略/);
  assert.doesNotMatch(report, /<修改单>|相同内容/);
});

test('精简纪要字数偏差只提醒一次，不算结构问题，也不改数据或触发写入', async () => {
  const { createSummaryTemplate } = await import('../summary-template.js');
  const data = createSummaryTemplate();
  const sheet = Object.values(data).find(t => t.name === '纪要表');
  sheet.content[0].push('召回标签');
  for (const n of [599, 600, 800, 801]) {
    sheet.content.push([String(n), 'AM' + String(n).padStart(4, '0'), '时间', '概览', '🚀'.repeat(n - 1) + '。\n  ', '', '测试']);
  }
  const before = structuredClone(data);
  const result = auditTables(data);
  assert.deepEqual(data, before);
  assert.match(result, /未发现结构问题，另有 1 条提示/);
  assert.match(result, /第 4 行正文 801 字，共 2 条.*仅提醒/);
  assert.doesNotMatch(result, /🚀/);
  sheet.content.pop();
  assert.match(auditTables(data), /第 1 行正文 599 字.*仅提醒/);
  sheet.sourceData.note = '原版纪要';
  assert.doesNotMatch(auditTables(data), /正文|600～800/);
});
