// 先在独立 Image 上加载、解码，成功后才换掉正在显示的那一帧。
// 每次换姿势都会撤销旧请求和重试。临时断网、失效的自定义图都不会污染缓存。
const LOAD_TIMEOUT = 4500;
const MAX_DELAY = 30000;

export function createSpriteLoader(host, element, { onStatus = () => {} } = {}) {
  let urls = [], displayed = '', ready = false, stopped = false;
  let revision = 0, failures = 0, timer = null, cancelLoad = null;

  function status(value) {
    if (ready === value) return;
    ready = value;
    onStatus(value);
  }

  function cancel() {
    revision++;
    if (timer !== null) host.clearTimeout(timer);
    timer = null;
    cancelLoad?.();
  }

  // 给网络请求和 decode 共用一个期限。旧版浏览器没有 decode 时检查实际尺寸。
  function load(image, url) {
    return new Promise(resolve => {
      let finished = false, decoding = false;
      const timeout = host.setTimeout(() => finish(false), LOAD_TIMEOUT);
      function finish(ok) {
        if (finished) return;
        finished = true;
        host.clearTimeout(timeout);
        image.onload = image.onerror = null;
        cancelLoad = null;
        resolve(ok);
      }
      function loaded() {
        if (finished || decoding) return;
        decoding = true;
        if (typeof image.decode !== 'function') return finish(image.naturalWidth !== 0);
        Promise.resolve().then(() => image.decode()).then(() => finish(image.naturalWidth !== 0), () => finish(false));
      }
      cancelLoad = () => {
        finish(false);
        if (image !== element) image.removeAttribute?.('src');
      };
      image.onload = loaded;
      image.onerror = () => finish(false);
      try {
        image.src = url;
        if (image.complete && image.naturalWidth > 0) loaded();
      } catch { finish(false); }
    });
  }

  function retry(id) {
    if (stopped || id !== revision || !urls.length || displayed === urls[0]) return;
    const delay = displayed ? MAX_DELAY : Math.min(MAX_DELAY, 1000 * 2 ** Math.min(failures++, 5));
    timer = host.setTimeout(() => { timer = null; draw(id); }, delay);
  }

  function lostImage() {
    if (stopped || !displayed) return;
    const broken = displayed;
    displayed = '';
    cancel();
    const id = revision;
    element.removeAttribute('src');
    status(false);
    // 优先换用其他可用的图；不要对损坏的同一地址无间隔重复请求。
    if (id === revision) draw(id, broken);
  }

  async function draw(id, skip = '') {
    for (const url of urls) {
      if (url === skip) continue;
      if (displayed === url) break;
      const decoded = await load(new host.Image(), url);
      if (id !== revision) return;
      if (!decoded) continue;
      const shown = await load(element, url);
      if (id !== revision) return;
      if (!shown) {
        // WebView 可能在探测成功后回收图片，尝试恢复上一帧。
        const restored = displayed && await load(element, displayed);
        if (id !== revision) return;
        if (restored) element.onerror = lostImage;
        else {
          displayed = '';
          element.removeAttribute('src');
          status(false);
          if (id !== revision) return;
        }
        continue;
      }
      displayed = url;
      failures = 0;
      element.onerror = lostImage;
      status(true);
      break;
    }
    retry(id);
  }

  function show(candidates) {
    if (stopped) return;
    const next = [...new Set(candidates.filter(url => typeof url === 'string' && url.trim()))];
    if (urls.length === next.length && urls.every((url, i) => url === next[i])) return;
    cancel();
    // 上一次切图可能只完成了预加载，还没在屏幕上解码。
    if (element.getAttribute('src') !== displayed) {
      if (displayed) { element.onerror = lostImage; element.src = displayed; }
      else element.removeAttribute('src');
    }
    urls = next;
    failures = 0;
    draw(revision);
  }

  function reset() {
    if (stopped) return;
    cancel();
    urls = [];
    displayed = '';
    failures = 0;
    element.onerror = null;
    element.removeAttribute('src');
    status(false);
  }

  return { show, reset, destroy() { reset(); stopped = true; } };
}
