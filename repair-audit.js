import { sheetsOf } from './repair.js';

// 仅返回结构和行号，不复述单元格内容。表名、列名压成短标签以便在对话中展示。
const label = text => {
  const clean = text.replace(/[<>「」\s]+/g, ' ').trim();
  return `「${clean.length > 36 ? clean.slice(0, 35) + '…' : clean || '未命名'}」`;
};

export function auditTables(data) {
  const keys = Object.keys(data || {}).filter(key => key.startsWith('sheet_'));
  if (!keys.length) return '本地检查未找到表格。请确认聊天和数据库已加载。';
  const sheets = sheetsOf(data);
  const readable = new Set(sheets.map(sheet => sheet.key));
  const names = new Map();
  const issues = [], hints = [];
  let rows = 0, problems = 0, notes = 0;
  function report(message, hint = false) {
    if (hint) notes++;
    else problems++;
    const target = hint ? hints : issues;
    if (target.length < 60) target.push(message);
  }

  for (const key of keys) {
    const name = String(data[key]?.name ?? '').trim();
    if (!name) report(`${label(key)}缺少表名`);
    else if (names.has(name)) report(`表名${label(name)}重复，涉及${label(names.get(name))}和${label(key)}`);
    else names.set(name, key);
    if (!readable.has(key)) report(`${label(name || key)}缺少有效表头`);
  }

  for (const { key, name, headers } of sheets) {
    const table = label(name);
    const columns = new Set();
    if (headers[0] !== 'row_id') report(`${table}首列应为 row_id`);
    if (headers.length === 1) report(`${table}只有编号列，缺少数据列`);
    headers.forEach((header, i) => {
      const column = header.trim();
      if (!column) report(`${table}第 ${i + 1} 列缺少列名`);
      else if (columns.has(column)) report(`${table}列名${label(column)}重复`);
      else columns.add(column);
    });

    // sheetsOf 会过滤异常行。按原始下标检查，后续行号才不会因前面的坏行偏移。
    // 仅提示小绘精简模板的字数偏差。原生可能重排表键或追加召回标签。
    const { content, sourceData } = data[key];
    const summary = name === '纪要表' && typeof sourceData?.note === 'string'
      && ((sourceData.note.includes('每3轮交互结束后插入一条新记录') && sourceData.note.includes('chronicle_text（必填，600-800字）'))
        || (sourceData.note.includes('每 3 轮合写一条纪要。') && sourceData.note.includes('600～800 字')))
      ? headers.indexOf('纪要') : -1;
    let outside = 0, last = '';
    if (content.length === 1) report(`${table}是空表`, true);
    const ids = new Map(), bodies = new Map();
    for (let i = 1; i < content.length; i++) {
      const row = content[i];
      const where = `${table}第 ${i} 行`;
      if (!Array.isArray(row)) { report(`${where}格式异常，无法读取`); continue; }
      rows++;
      const id = ['string', 'number'].includes(typeof row[0]) ? String(row[0]).trim() : '';
      if (!id) report(`${where}缺少有效 row_id`);
      else if (ids.has(id)) report(`${where}与第 ${ids.get(id)} 行的 row_id 重复`);
      else ids.set(id, i);
      if (row.length !== headers.length) {
        report(`${where}有 ${row.length} 列，表头有 ${headers.length} 列`);
        continue;
      }
      if (row.some(value => value != null && typeof value === 'object')) {
        report(`${where}含有格式异常的单元格`);
        continue;
      }
      if (row.length < 2) continue;
      if (summary > 0) {
        const length = Array.from(String(row[summary] ?? '').replace(/\s/g, '')).length;
        if (length < 600 || length > 800) { outside++; last = `${where}正文 ${length} 字`; }
      }
      const body = JSON.stringify(row.slice(1));
      if (bodies.has(body)) report(`${where}与第 ${bodies.get(body)} 行除编号外内容相同，仅供核对`, true);
      else bodies.set(body, i);
    }
    if (outside) report(`${last}${outside > 1 ? `，共 ${outside} 条超出 600～800 字范围` : '，不在 600～800 字范围内'}，仅提醒`, true);
  }
  const summary = problems ? `发现 ${problems} 处结构问题` : '未发现结构问题';
  const lines = [`本地检查了 ${keys.length} 张表、${rows} 行数据，${summary}${notes ? `，另有 ${notes} 条提示` : ''}。`];
  for (const item of [...issues, ...hints]) {
    if (lines.join('\n').length + item.length > 1160) break;
    lines.push(`• ${item}。`);
  }
  const omitted = problems + notes - lines.length + 1;
  if (omitted) lines.push(`其余 ${omitted} 项已省略，以上优先展示结构问题。`);
  return lines.join('\n');
}
