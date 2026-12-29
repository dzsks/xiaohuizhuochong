// 对照 AlbusKen/shujuku v2.2.2 内置默认模板的纪要表。保留原表标识、DDL 和世界书配置。
export const SUMMARY_TEMPLATE_NAME = '小绘·精简纪要（3轮）';

const SHEET_KEY = 'sheet_3NoMc1wI';

const NOTE = `每 3 轮合写一条纪要。只计算「纪要」正文，写 600～800 字，标点计入，空白不计。以奶龙判定可填表的 AI 回复计轮，按事件先后记录，不重复已收录的内容。

【列定义】业务列从 0 起算，row_id 由数据库维护。
- 列0 编码索引 code_index 必填且唯一，从 AM0001 起按四位数字递增。
- 列1 时间跨度 time_span 必填，格式为 YYYY-MM-DD HH:MM ~ YYYY-MM-DD HH:MM，覆盖本批事件的起止时间。
- 列2 概览 summary 必填，用一句话概括核心事件，不超过 30 字。
- 列3 纪要 chronicle_text 必填，仅计算本列，概览和重要对话另计。
- 列4 重要对话 key_dialogue 可留空。只摘录推动转折、揭示关键信息或形成约定的原话，通常 3 句，最多 5 句，共不超过 150 字。按「甲:台词 / 乙:台词」写成一行，不使用半角双引号。

【纪要规范】
以第三方视角中立直述正文明确的事实，交代人物、地点、行动、因果、结果和未决事项。去掉修辞与直接引语，不评论、不升华，不臆测动机或夸大情绪。保持开放结尾，不为凑字数虚构情节。提交前核对编码、时间与纪要字数。`;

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
      orderNo: 0,
      sourceData: {
        note: NOTE,
        initNode: '首次填表用 AM0001 记录首批 3 轮的开局事件，合写一条 600～800 字的纪要。',
        insertNode: '每 3 轮合并插入一条新记录。沿用上一条编码递增，纪要正文写 600～800 字。code_index、time_span、summary、chronicle_text 必填，key_dialogue 无关键台词可留空。',
        updateNode: '禁止。',
        deleteNode: '禁止。',
        ddl: DDL,
      },
      content: [['row_id', '编码索引', '时间跨度', '概览', '纪要', '重要对话']],
      // 显式设置单表的频率、批量和跳层，避免沿用其他表的全局节奏。
      updateConfig: { uiSentinel: -1, contextDepth: 3, updateFrequency: 3, batchSize: 3, skipFloors: 0, groupId: -1 },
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
