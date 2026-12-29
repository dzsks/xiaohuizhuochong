// 来源：奶龙 2.2.2（AlbusKen/shujuku @ 93dde3eb）的默认预设导出。
// templates/ 里保存了原版纪要和单表导入文件，测试会逐字段比对。
export const SUMMARY_TEMPLATE_NAME = '小绘·精简纪要（3轮）';

const SHEET_KEY = 'sheet_3NoMc1wI';

// 保留原版换行、标点、初始化触发、SQL 示例和 DDL，只替换轮数及纪要字数。
const NOTE = `轮次剧情日志，每轮交互结束后插入一条新记录（单次批量处理多轮对话时整合为一条）。

【列定义】（0 基列号）
- 列0: 编码索引 code_index（必填，唯一，AM0001 起四位递增，不可重号）
- 列1: 时间跨度 time_span（必填，格式 YYYY-MM-DD HH:MM ~ YYYY-MM-DD HH:MM）
- 列2: 概览 summary（必填，≤30字，一句话概括本轮核心事件）
- 列3: 纪要 chronicle_text（必填，240-480字）
- 列4: 重要对话 key_dialogue（可留空；单行无换行无半角双引号，格式「甲:台词 / 乙:台词」）

【纪要与对话规范】
- 纪要以第三方视角中立直白记录正文明确事实，去修辞、去对话、不评论不升华，结尾保持开放（禁止「故事仍在继续」「关系迈入新阶段」等封闭收束，禁止极端情绪渲染或单向压迫解读）。
- 重要对话仅摘录推动转折、揭示关键信息或构成约定的原文台词（通常 3 句、最多 5 句，总计 ≤150 字，排除寒暄感叹）。`;
const INSERT = `每轮交互结束后插入一条新记录（单次批量处理多轮时整合为一条）；code_index、time_span、summary、chronicle_text 必填，key_dialogue 无关键台词可留空。
SQL示例: INSERT INTO chronicle (code_index, time_span, summary, chronicle_text, key_dialogue) VALUES ('AM0002', '2026-03-15 09:00 ~ 2026-03-15 09:30', '茶馆会面确认失踪线索', '本轮客观纪要正文...', '林默:货单昨晚被人动过 / 主角:今晚去仓库核对');`;

const DDL = `CREATE TABLE chronicle ( -- 纪要表
  row_id INTEGER PRIMARY KEY, -- 行号
  code_index TEXT, -- 编码索引
  time_span TEXT, -- 时间跨度
  summary TEXT, -- 概览
  chronicle_text TEXT, -- 纪要
  key_dialogue TEXT -- 重要对话
);`;

// 奶龙导入时可能补列或调整配置，每次都创建全新的嵌套对象和数组。
export function createSummaryTemplate() {
  return {
    mate: {
      type: 'chatSheets',
      version: 1,
      updateConfigUiSentinel: -1,
      globalInjectionConfig: {
        readableEntryPlacement: { position: 'before_character_definition', depth: 2, order: 99981 },
        wrapperPlacement: { position: 'before_character_definition', depth: 2, order: 99980 },
      },
    },
    [SHEET_KEY]: {
      uid: SHEET_KEY,
      name: '纪要表',
      orderNo: 6,
      sourceData: {
        note: NOTE.replace('每轮交互', '每3轮交互').replace('240-480字', '600-800字'),
        initNode: '故事初始化时插入首条记录（AM0001），记录开局事件。',
        insertNode: INSERT.replace('每轮交互', '每3轮交互'),
        updateNode: '禁止。',
        deleteNode: '禁止。',
        ddl: DDL,
      },
      content: [['row_id', '编码索引', '时间跨度', '概览', '纪要', '重要对话']],
      // 仅指定更新频率。上下文深度、批量大小及跳层按原版继承奶龙配置。
      updateConfig: { uiSentinel: -1, contextDepth: -1, updateFrequency: 3, batchSize: -1, skipFloors: -1, groupId: -1 },
      exportConfig: {
        enabled: true,
        splitByRow: true,
        entryName: '纪要',
        entryType: 'keyword',
        keywords: '编码索引',
        preventRecursion: true,
        injectionTemplate: '<记忆回溯>\n$1\n</记忆回溯>',
        extraIndexEnabled: true,
        extraIndexEntryName: '纪要索引',
        extraIndexColumns: ['编码索引', '时间跨度', '概览'],
        extraIndexColumnModes: { 编码索引: 'both', 时间跨度: 'both', 概览: 'index_only' },
        extraIndexInjectionTemplate: '<已发生的事件概览>\n$1\n</已发生的事件概览>',
        sqlInjectionTemplate: '', // 导入后奶龙会补齐该字段，显式保留以便核对预设。
        entryPlacement: { position: 'at_depth_as_system', depth: 999, order: 10000 },
        extraIndexPlacement: { position: 'at_depth_as_system', depth: 1000, order: 10010 },
        fixedEntryPlacement: { position: 'at_depth_as_system', depth: 9999, order: 99987 },
        fixedIndexPlacement: { position: 'at_depth_as_system', depth: 9999, order: 99988 },
      },
    },
  };
}
