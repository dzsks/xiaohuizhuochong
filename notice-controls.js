// 按钮只绑定当前轮播页。点击时先重新采样，过期的动作不能转交给下一条通知。
export function createNoticeControls(container, { current, refresh, feedback }) {
  const doc = container.ownerDocument;
  let signature = '', shown = null, actions = [], pending = false, paused = null;
  let destroyed = false;
  const holds = new Set();
  function syncDisabled() {
    for (const node of container.children) node.disabled = pending || Boolean(shown?.actionBusy);
  }
  function resume() {
    paused?.resume?.();
    paused = null;
  }
  function hold(reason, active) {
    if (destroyed) return;
    if (active) holds.add(reason); else holds.delete(reason);
    if (!holds.size) resume();
    else if (shown && !paused && shown.pause?.()) paused = shown;
  }
  function render(slide, items) {
    if (destroyed) return;
    const key = JSON.stringify([slide?.key, Boolean(slide?.skip), Boolean(slide?.dismiss), items.map(a => [a.label, a.variant])]);
    if (signature === key && shown?.skip === slide?.skip && shown?.dismiss === slide?.dismiss
      && shown?.resume === slide?.resume && items.every((a, i) => a.run === actions[i]?.run)) {
      if (shown?.actionBusy !== slide?.actionBusy) { shown = slide; syncDisabled(); }
      return;
    }
    // 删除获得焦点的按钮时浏览器不一定发出 focusout，不能把旧按钮的暂停带到下一片。
    if (container.contains(doc.activeElement)) holds.delete('focus');
    if (paused && (!holds.size || paused.key !== slide?.key || paused.resume !== slide?.resume)) resume();
    signature = key;
    shown = slide;
    actions = items;
    container.replaceChildren();
    if (!slide) { holds.clear(); return; }
    function button(label, action, danger = false) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.className = 'erii-companion__message-action';
      if (danger) btn.dataset.danger = 'true';
      btn.disabled = pending || Boolean(slide.actionBusy);
      btn.addEventListener('click', async event => {
        event.stopPropagation();
        if (destroyed || pending || shown?.actionBusy) return;
        refresh();
        const fresh = current();
        if (destroyed || !btn.isConnected || fresh?.key !== slide.key || fresh.actionBusy) return;
        pending = true;
        syncDisabled();
        try { await action(); }
        catch (error) { if (!destroyed) feedback(error?.message || '通知已更新，请重新操作。'); }
        finally {
          pending = false;
          if (!destroyed) { refresh(); syncDisabled(); }
        }
      });
      container.append(btn);
    }
    for (const item of items) button(item.label, item.run, item.variant === 'danger');
    if (slide.dismiss) button('关闭提示', slide.dismiss);
    else if (slide.skip) button('下一条', slide.skip);
    if (holds.size && !paused && slide.pause?.()) paused = slide;
  }
  return { hold, render, destroy() { destroyed = true; resume(); holds.clear(); container.replaceChildren(); } };
}
