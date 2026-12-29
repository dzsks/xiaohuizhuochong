import {splitReasoning} from './chat-history.js';
// Version authority: official 1.14.0–1.19.0 openai.js and the installed 1.17.0 source.
// Each request owns its AbortSignal. No global generation/stop events or setting edits.
const REPAIR_TEMPERATURE = 0.2;
export const CHAT_DEFAULTS = { mode: 'current', url: '', model: '', nickname: '', relationship: '恋人', maxTokens: 768, rememberKey: false, replyStyle: 'natural', memory: '' };

export function normalizeChatConfig(value = {}, defaults = {}) {
  const relationship = defaults.relationship || CHAT_DEFAULTS.relationship;
  return { ...CHAT_DEFAULTS, mode: value.mode === 'custom' ? 'custom' : 'current',
    url: String(value.url || '').trim().slice(0, 1000), model: String(value.model || '').trim().slice(0, 200),
    nickname: String(value.nickname || '').trim().slice(0, 40), relationship: String(value.relationship || relationship).trim().slice(0, 80),
    maxTokens: Math.min(4096, Math.max(128, Math.floor(Number(value.maxTokens) || 768))), rememberKey: value.rememberKey === true,
    replyStyle: ['natural', 'short', 'detailed'].includes(value.replyStyle) ? value.replyStyle : 'natural',
    memory: String(value.memory || '').trim().slice(0, 2000) };
}

export function apiBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('请填写完整的 API 地址，例如 https://你的接口/v1'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('API 地址需使用 http 或 https，密钥请填写在单独的密钥框里。');
  url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '').replace(/\/+$/, '');
  return url.href.replace(/\/$/, '');
}

// 表格数据可能本身包含 <think> 等字样。仅对 JSON 字符串值中的标签做等价转义，
// 避免分离思考内容时悄悄改变修改单的新值。JSON.parse 会还原原文。
function protectCellTags(text) {
  return text.replace(/[:,\[]\s*"(?:[^"\\\r\n]|\\.)*"/g, token =>
    token.replace(/<(?=\/?(?:think|thinking|analysis|reasoning)(?:\s|>))/gi, '\\u003c'));
}

export function responseMessage(data, { repair = false } = {}) {
  const split = (text, extra) => splitReasoning(repair ? protectCellTags(text) : text, extra);
  if (typeof data === 'string') return split(data);
  const message=data?.choices?.[0]?.message;
  const thoughts=[];
  const parts=value=>typeof value === 'string' ? value : Array.isArray(value) ? value.map(part=> {
    if (['thinking','reasoning','reasoning_text'].includes(part?.type) || part?.thought === true) {
      const text=part.thinking || part.text; if (typeof text === 'string') thoughts.push(text); return '';
    }
    return typeof part?.text === 'string' ? part.text : '';
  }).join('') : '';
  const metadata=message?.reasoning_content || message?.reasoning || data?.reasoning_content;
  if (typeof metadata === 'string') thoughts.push(metadata);
  const output=Array.isArray(data?.output) ? data.output : [];
  for (const part of output) if (part.type === 'reasoning') {
    const text=parts(part.summary || part.content); if(text)thoughts.push(text);
  }
  const content=parts(message?.content) || data?.choices?.[0]?.text || parts(data?.content)
    || parts(data?.candidates?.[0]?.content?.parts) || data?.results?.[0]?.text
    || output.filter(part=>part.type === 'message').map(part=>parts(part.content)).join('') || data?.response || '';
  return split(typeof content === 'string' ? content : '', thoughts.join('\n\n'));
}
export const responseText = data => responseMessage(data).content;

export function safeChatError(error, key = '') {
  let text = typeof error === 'string' ? error : error?.message || '连接没有成功，请检查 API 设置后重试。';
  if (key) text = text.split(key).join('［密钥已隐藏］');
  return String(text).slice(0, 350);
}

async function fetchHostJSON(host, context, url, body, signal) {
  signal?.throwIfAborted();
  if (typeof context.getRequestHeaders !== 'function') throw new Error('酒馆连接接口尚未就绪，请刷新后再试。');
  const response = await host.fetch(url, { method: 'POST', headers: context.getRequestHeaders(), body: JSON.stringify(body), signal, cache: 'no-store' });
  let data;
  try { data = await response.json(); } catch {
    signal?.throwIfAborted();
    throw new Error(`接口没有返回有效数据（${response.status}），请检查地址是否正确。`);
  }
  signal?.throwIfAborted();
  if (!response.ok || data?.error) {
    const detail = typeof data?.error === 'string' ? data.error : data?.error?.message;
    throw new Error(detail || `连接失败（${response.status}），请检查地址、模型、密钥或额度。`);
  }
  return data;
}

export function normalizeModelList(data) {
  const items = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : data?.models;
  if (!Array.isArray(items)) return [];
  return [...new Set(items.map(item => typeof item === 'string' ? item : item?.id || item?.name)
    .filter(id => typeof id === 'string' && id.trim() && id.length <= 200).map(id => id.trim()))]
    .sort((a, b) => a.localeCompare(b));
}

// Native status route verified in 1.14.0–1.19.0; this only reads model metadata.
export async function requestModelList(host, context, config, { signal, apiKey = '' } = {}) {
  if (config.mode !== 'custom') throw new Error('当前连接跟随酒馆的模型；如需单独选模型，请切换到“单独配置 API”。');
  const data = await fetchHostJSON(host, context, '/api/backends/chat-completions/status', {
    chat_completion_source: 'custom', custom_url: apiBase(config.url),
    custom_include_headers: JSON.stringify({ Authorization: apiKey ? `Bearer ${apiKey}` : '' }),
  }, signal);
  const models = normalizeModelList(data);
  if (!models.length) throw new Error('接口没有返回可选模型。它可能不提供模型列表，仍可手动填写模型名称。');
  return models;
}

export async function requestChat(host, context, config, messages, { signal, apiKey = '', loadModule, includeReasoning = false, repair = false, beforeSend } = {}) {
  signal?.throwIfAborted();
  if (context.eriiPreviewMode === 'live' && config.mode !== 'custom')
    throw new Error('独立预览页无法读取酒馆当前 API，请在连接设置中选择“单独配置 API”。安装到酒馆后可使用当前连接。');
  const load = loadModule || (path => import(new URL(path, host.document.baseURI).href));
  // 原生参数生成器可能等待工具和连接加载。真正交给网络前再确认检修数据没有切换。
  async function authorize() {
    signal?.throwIfAborted();
    if (repair && beforeSend && !await beforeSend()) throw new Error('检修来源或表格已变化，本次请求未发送。请重新检查。');
    signal?.throwIfAborted();
  }
  const fetchJSON = async (url, body) => {
    await authorize();
    return fetchHostJSON(host, context, url, body, signal);
  };
  // 酒馆原生请求构造器可能原地合并系统消息，只交给它本次的文字消息副本。
  messages = messages.map(message => ({ ...message }));
  let data;
  if (config.mode === 'custom') {
    if (!config.model) throw new Error('请先在连接设置里填写模型名称。');
    data = await fetchJSON('/api/backends/chat-completions/generate', {
      chat_completion_source: 'custom', custom_url: apiBase(config.url), model: config.model,
      // Always override the host's CUSTOM secret, including keyless local endpoints.
      custom_include_headers: JSON.stringify({ Authorization: apiKey ? `Bearer ${apiKey}` : '' }),
      messages, max_tokens: config.maxTokens, temperature: repair ? REPAIR_TEMPERATURE : 0.8, top_p: 1, stream: false,
    });
  } else if (!context.mainApi || context.mainApi === 'openai') {
    const native = await load('scripts/openai.js');
    signal?.throwIfAborted();
    const settings = context.chatCompletionSettings || native.oai_settings;
    if (!settings) throw new Error('请先在酒馆中配置一个聊天补全连接。');
    if (typeof native.createGenerationParameters === 'function') {
      const own = { ...settings, openai_max_tokens: config.maxTokens, stream_openai: false, n: 1,
        function_calling: false, enable_web_search: false, request_images: false };
      // 只调整本次参数副本。固定温度或不支持温度的模型仍由酒馆决定最终请求。
      if (repair && (own.temp_openai == null || own.temp_openai > REPAIR_TEMPERATURE)) own.temp_openai = REPAIR_TEMPERATURE;
      const model = native.getChatCompletionModel(own);
      const { generate_data } = await native.createGenerationParameters(own, model, 'quiet', messages);
      signal?.throwIfAborted();
      data = await fetchJSON('/api/backends/chat-completions/generate', generate_data);
    } else if (typeof native.sendOpenAIRequest === 'function') {
      // 1.14 predates the exported parameter builder; native quiet request has its own signal.
      await authorize();
      data = await native.sendOpenAIRequest('quiet', messages, signal);
    } else throw new Error('当前酒馆缺少聊天接口，可以使用单独配置 API。');
  } else if (context.mainApi === 'textgenerationwebui') {
    const [core, native] = await Promise.all([load('script.js'), load('scripts/textgen-settings.js')]);
    signal?.throwIfAborted();
    const prompt = core.createRawPrompt(messages, context.mainApi, false, false, '', '');
    const body = await native.getTextGenGenerationData(prompt, config.maxTokens, false, false, null, 'quiet');
    data = await fetchJSON(core.getGenerateUrl(context.mainApi), { ...body, stream: false });
  } else throw new Error(`当前连接类型 ${context.mainApi} 暂不支持独立聊天，请使用聊天补全、文本补全或单独配置 API。`);
  signal?.throwIfAborted();
  const result = responseMessage(data, { repair });
  if (repair) {
    const reason = String(data?.choices?.[0]?.finish_reason || data?.stop_reason || data?.candidates?.[0]?.finishReason || '').toLowerCase();
    if (['length', 'max_tokens', 'max_output_tokens', 'limit'].includes(reason) || result.content.length > 16000
        || data?.status === 'incomplete' || data?.incomplete_details || data?.output?.some?.(part => part?.status === 'incomplete'))
      throw new Error('检修回复过长或不完整，未生成修改单。请缩小检修范围或调整回复长度后重试。');
    if (['content_filter', 'safety', 'error', 'cancelled', 'tool_calls', 'function_call'].includes(reason)
        || data?.choices?.[0]?.message?.refusal || data?.choices?.[0]?.message?.tool_calls?.length
        || data?.choices?.[0]?.message?.function_call || ['failed', 'cancelled'].includes(data?.status)
        || (Array.isArray(data?.output) && data.output.some(part => part?.type === 'function_call'
          || (Array.isArray(part?.content) && part.content.some(item => item?.type === 'refusal')))))
      throw new Error('模型没有正常完成检修，未生成修改单。请检查模型与请求内容。');
  }
  if (!result.content && (repair || !(includeReasoning && result.reasoning))) throw new Error('接口没有返回正文，请提高回复长度后重试。');
  result.content=result.content.slice(0,16000);
  return includeReasoning ? result : result.content;
}
