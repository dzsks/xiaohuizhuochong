// 这两项是奶龙全局设置，不属于单表模板。只有用户在导入确认框选中的项目才可写。
export function summaryOptions(api) {
  let minLength, auto;
  try { minLength = api?.getUpdateConfigParams?.()?.autoUpdateTokenThreshold; } catch { /* 旧版数据库 */ }
  try { auto = api?.features?.getAll?.()?.autoUpdateEnabled; } catch { /* 旧版数据库 */ }
  return {
    minLength: Number.isInteger(minLength) && minLength >= 0 ? minLength : null,
    auto: typeof auto === 'boolean' ? auto : null,
  };
}

export function configureSummaryUpdates(api, shown, choices) {
  const current = summaryOptions(api);
  if (choices.short && shown.minLength > 0 && shown.minLength === current.minLength) {
    try { api.setUpdateConfigParams({ autoUpdateTokenThreshold: 0 }); } catch { /* 按下面的回读结果提示 */ }
  }
  if (choices.auto && shown.auto === false && current.auto === false) {
    try { api.features.set('autoUpdateEnabled', true); } catch { /* 按下面的回读结果提示 */ }
  }
  const after = summaryOptions(api);
  const notes = [];
  if (after.auto === false) notes.push('自动填表仍关闭，请在奶龙里开启。');
  if (after.minLength > 0) notes.push(`全局回复阈值仍为 ${after.minLength}，遇到短回复可能推迟更新。`);
  if (after.auto === null || after.minLength === null) notes.push('请在奶龙里核对自动填表和回复阈值。');
  if (after.minLength === 0 && choices.short && shown.minLength > 0) notes.push('全局回复阈值已为 0。');
  if (after.auto === true && choices.auto && shown.auto === false) notes.push('自动填表已开启。');
  return notes.join('');
}
