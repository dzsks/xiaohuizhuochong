const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function normalizeSize(value) {
  const size=Number(value);
  return clamp(Math.round((Number.isFinite(size) && size>0 ? size : 88)/4)*4,56,112);
}

// 切后台、横竖屏切换、键盘动画期间，浏览器有时上报 0 / 1 像素，
// 还可能带着缩放前的偏移。别把这些中间状态当成最终停靠位置。
const usableExtent = value => Number.isFinite(value) && value >= 32;

export function readViewport(host, doc, previous) {
  const view = host.visualViewport;
  function axis(visible, offset, inner, client, lastSize, lastOffset) {
    if (!usableExtent(visible)) {
      if (usableExtent(inner)) return [inner, 0];
      const extent = doc.documentElement?.[client];
      if (usableExtent(extent)) return [extent, 0];
      if (usableExtent(lastSize)) return [lastSize, lastOffset ?? 0];
      return [128, 0]; // 首帧没有可用尺寸，先让最大尺寸的桌宠留在左上角附近。
    }
    const start = Number.isFinite(offset) ? Math.max(0, offset) : 0;
    // 横屏转回竖屏时，文档和 visualViewport 可能同时保留上一帧的宽度。
    if (usableExtent(inner) && visible > inner && !start) return [inner, 0];
    if (usableExtent(inner) && start + visible <= inner) return [visible, start];
    const extent = doc.documentElement?.[client];
    const end = Math.max(usableExtent(inner) ? inner : 0, usableExtent(extent) ? extent : 0);
    if (!end) return [visible, start];
    return [Math.min(visible, end), Math.min(start, Math.max(0, end - visible))];
  }
  const [width, left] = axis(view?.width, view?.offsetLeft, host.innerWidth, 'clientWidth', previous?.width, previous?.left);
  const [height, top] = axis(view?.height, view?.offsetTop, host.innerHeight, 'clientHeight', previous?.height, previous?.top);
  return { width, height, left, top };
}

// 某些 WebView 从后台回来不发 resize。只比对视口，变化时才重排。
export function viewportChanged(host, doc, bounds) {
  if (!bounds) return true;
  const { width, height, left, top } = readViewport(host, doc, bounds);
  return width !== bounds.width || height !== bounds.height || left !== bounds.left || top !== bounds.top;
}

// Positions are ratios within the usable viewport, so rotation/keyboard changes stay safe.
export function readBounds(host, doc, preferredSize, previous = null) {
  const { width, height, left, top } = readViewport(host, doc, previous);
  const size = Math.max(1,Math.min(normalizeSize(preferredSize),width-16,height-16));
  const send = doc.getElementById('send_form')?.getBoundingClientRect();
  const inputVisible = send && send.width > 0 && send.height > 0 && send.bottom > top && send.top < top + height;
  const bottom = inputVisible && send.bottom >= top + height - 4 ? Math.max(top + size + 16, send.top - 12) : top + height - 12;
  return { width, height, left, top, size, minX: left + 8, maxX: Math.max(left + 8, left + width - size - 8),
    minY: top + 8, maxY: Math.max(top + 8, bottom - size), input: inputVisible ? send : null };
}

export function constrain(point, bounds, snap = false) {
  let x = Number.isFinite(point?.x) ? clamp(point.x, bounds.minX, bounds.maxX) : bounds.minX;
  let y = Number.isFinite(point?.y) ? clamp(point.y, bounds.minY, bounds.maxY) : bounds.minY;
  if (snap) {
    if (x - bounds.minX < 22) x = bounds.minX;
    else if (bounds.maxX - x < 22) x = bounds.maxX;
  }
  const input = bounds.input;
  if (input && x + bounds.size > input.left && x < input.right && y + bounds.size > input.top - 8 && y < input.bottom) {
    y = clamp(input.top - bounds.size - 12, bounds.minY, bounds.maxY);
  }
  return { x, y };
}

export function fromRatio(saved, bounds, side = 'right') {
  const valid = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y);
  return constrain(valid ? {
    x: bounds.minX + clamp(saved.x, 0, 1) * (bounds.maxX - bounds.minX),
    y: bounds.minY + clamp(saved.y, 0, 1) * (bounds.maxY - bounds.minY),
  } : { x: side === 'left' ? bounds.minX + 4 : bounds.maxX - 4, y: bounds.maxY - 12 }, bounds);
}

export function toRatio(point, bounds) {
  return { x: clamp((point.x - bounds.minX) / Math.max(1, bounds.maxX - bounds.minX), 0, 1),
    y: clamp((point.y - bounds.minY) / Math.max(1, bounds.maxY - bounds.minY), 0, 1) };
}

// Only classifies a position. It never moves the pet or saves a new coordinate.
export function dockEdge(point, bounds) {
  if (!point || !bounds || bounds.size < 32) return null;
  const distances = [
    ['top', point.y - bounds.minY], ['bottom', bounds.maxY - point.y],
    ['left', point.x - bounds.minX], ['right', bounds.maxX - point.x],
  ].sort((a, b) => a[1] - b[1]);
  return distances[0][1] <= 16 ? distances[0][0] : null;
}
