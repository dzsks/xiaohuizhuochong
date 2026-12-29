import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatConfig, requestChat } from '../chat-transport.js';

const messages = Object.freeze([
  Object.freeze({ role: 'system', content: '检查表格。' }),
  Object.freeze({ role: 'user', content: '帮我核对时间。' }),
]);
const custom = Object.freeze(normalizeChatConfig({
  mode: 'custom', model: 'local-model', url: 'http://127.0.0.1:1234/v1/chat/completions', maxTokens: 512,
}));
const current = Object.freeze(normalizeChatConfig({ maxTokens: 320 }));
const answer = { choices: [{ message: { content: '核对完成。', reasoning_content: '接口返回的思考' } }] };
const route = '/api/backends/chat-completions/generate';

function fixture(reply = answer) {
  const requests = [];
  const context = {
    mainApi: 'openai',
    chat: Object.freeze([Object.freeze({ mes: '酒馆中的正文不应随请求发出。' })]),
    chatCompletionSettings: Object.freeze({ temp_openai: 1.1, stream_openai: true, openai_max_tokens: 2048 }),
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'host-only' }),
  };
  // 模拟酒馆后端，不直接请求本地或外部模型。
  const host = {
    async fetch(url, init) {
      requests.push({ url, ...init, body: JSON.parse(init.body) });
      return { ok: true, json: async () => reply };
    },
  };
  const ask = (config, options = {}) => requestChat(host, context, config, messages, { repair: true, ...options });
  return { host, context, requests, ask };
}

test('本地 OpenAI 兼容模型只走酒馆代理，显式覆盖密钥，并保持用户回复上限', async () => {
  const { ask, requests } = fixture();
  const { signal } = new AbortController();
  for (const apiKey of ['', 'local-key']) {
    assert.deepEqual(await ask(custom, { signal, apiKey, includeReasoning: true }), {
      content: '核对完成。', reasoning: '接口返回的思考',
    });
    const sent = requests.at(-1);
    assert.equal(sent.url, route);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.signal, signal);
    assert.deepEqual(sent.headers, { 'X-CSRF-Token': 'host-only' });
    assert.deepEqual(sent.body, {
      chat_completion_source: 'custom', custom_url: 'http://127.0.0.1:1234/v1', model: 'local-model',
      custom_include_headers: JSON.stringify({ Authorization: apiKey ? 'Bearer local-key' : '' }),
      messages, max_tokens: 512, temperature: 0.2, top_p: 1, stream: false,
    });
  }
  assert.equal(await ask(custom, { repair: false }), '核对完成。');
  assert.equal(requests.at(-1).body.temperature, 0.8);
});

test('当前连接仅使用检修请求的设置副本，酒馆原参数与对话保持不变', async () => {
  const { context, ask, requests } = fixture();
  const loadModule = path => {
    assert.equal(path, 'scripts/openai.js');
    return {
      getChatCompletionModel: () => 'native-model',
      createGenerationParameters(own, model, type, input) {
        assert.equal(type, 'quiet');
        assert.equal(own.function_calling, false);
        assert.equal(own.enable_web_search, false);
        assert.equal(own.request_images, false);
        input[0].content += '（酒馆加工）';
        input.push({ role: 'assistant', content: '前缀' });
        return { generate_data: { model, messages: input, temperature: own.temp_openai,
          max_tokens: own.openai_max_tokens, stream: own.stream_openai } };
      },
    };
  };
  for (const [repair, expected] of [[true, 0.2], [false, 1.1]]) {
    assert.equal(await ask(current, { repair, loadModule }), '核对完成。');
    const { url, body } = requests.at(-1);
    assert.equal(url, route);
    assert.equal(body.temperature, expected);
    assert.equal(body.max_tokens, 320);
    assert.equal(body.model, 'native-model');
    assert.equal(body.stream, false);
    assert.equal(body.messages.length, 3);
    assert.equal(messages[0].content, '检查表格。');
    assert.equal(context.chat.length, 1);
    assert.equal(context.chatCompletionSettings.openai_max_tokens, 2048);
  }
  context.chatCompletionSettings = { temp_openai: 0 };
  await ask(current, { loadModule });
  assert.equal(requests.at(-1).body.temperature, 0);
});

test('原生生成器舍弃温度时不强行写回', async () => {
  const { ask, requests } = fixture();
  await ask(current, { loadModule: () => ({
    getChatCompletionModel: () => 'fixed-temp',
    createGenerationParameters: (_, model) => ({ generate_data: { model } }),
  }) });
  assert.deepEqual(requests[0].body, { model: 'fixed-temp' });
});

test('旧版酒馆沿用 quiet 与本次信号，不修改设置', async () => {
  const { ask, requests } = fixture();
  const { signal } = new AbortController();
  const result = await ask(current, { signal, loadModule: () => ({
    sendOpenAIRequest(type, input, ownSignal) {
      assert.equal(type, 'quiet');
      assert.equal(ownSignal, signal);
      input.shift();
      return answer;
    },
  }) });
  assert.equal(result, '核对完成。');
  assert.equal(requests.length, 0);
  assert.equal(messages.length, 2);
});

test('文本补全保持后端参数并仅为本次请求关闭流式输出', async () => {
  const { context, ask, requests } = fixture();
  context.mainApi = 'textgenerationwebui';
  const body = Object.freeze({ stream: true, temperature: 0.7 });
  await ask(current, { loadModule: path => path === 'script.js' ? {
    createRawPrompt: input => input.pop().content,
    getGenerateUrl: () => '/api/backends/text-completions/generate',
  } : {
    getTextGenGenerationData(prompt, tokens) {
      assert.equal(prompt, messages[1].content);
      assert.equal(tokens, 320);
      return body;
    },
  } });
  assert.equal(requests[0].url, '/api/backends/text-completions/generate');
  assert.deepEqual(requests[0].body, { stream: false, temperature: 0.7 });
});

test('取消后不再启动原生请求，也不将读取响应时的取消伪装成数据格式错误', async () => {
  const { host, requests, ask } = fixture();
  const first = new AbortController();
  await assert.rejects(ask(current, { signal: first.signal, loadModule() {
    first.abort();
    return { sendOpenAIRequest: () => assert.fail('已取消') };
  } }), { name: 'AbortError' });
  await assert.rejects(ask(custom, { signal: first.signal }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
  const second = new AbortController();
  host.fetch = async () => ({ ok: true, json() { second.abort(); throw second.signal.reason; } });
  await assert.rejects(ask(custom, { signal: second.signal }), { name: 'AbortError' });
});

test('检修拒绝纯思考和被截断的修改单，普通聊天保留思考显示', async () => {
  const thoughts = { choices: [{ message: { reasoning_content: '推理' } }] };
  const { ask } = fixture(thoughts);
  await assert.rejects(ask(custom, { includeReasoning: true }), /没有返回正文/);
  assert.deepEqual(await ask(custom, { repair: false, includeReasoning: true }), { content: '', reasoning: '推理' });
  for (const reply of [
    { choices: [{ finish_reason: 'length', message: { content: '<修改单>[' } }] },
    { content: [{ text: '内容' }], stop_reason: 'max_tokens' },
    { candidates: [{ finishReason: 'MAX_TOKENS' }] },
    { choices: [{ message: { content: '字'.repeat(16001) } }] },
  ]) await assert.rejects(fixture(reply).ask(custom), /未生成修改单/);
});

test('等原生参数构造结束后重新检查来源，切换或取消时绝不发出检修正文', async () => {
  const { ask, requests } = fixture();
  let ready = false;
  const loadModule = () => ({
    getChatCompletionModel: () => 'test',
    async createGenerationParameters() { await Promise.resolve(); ready = true; return { generate_data: {} }; },
  });
  await assert.rejects(ask(current, { loadModule, beforeSend: () => !ready }), /未发送/);
  await assert.rejects(ask(custom, { beforeSend: () => false }), /未发送/);
  const c = new AbortController();
  await assert.rejects(ask(custom, { signal: c.signal, beforeSend: async () => { c.abort(); return true; } }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
});

test('检修不接受带拒答、工具调用或未完成标记的部分回复', async () => {
  for (const reply of [
    { ...answer, status: 'incomplete' }, { ...answer, status: 'cancelled' },
    { ...answer, incomplete_details: { reason: 'max_output_tokens' } },
    { ...answer, output: [{ status: 'incomplete' }] },
    { ...answer, output: [{ type: 'message', content: [{ type: 'refusal' }] }] },
    { choices: [{ message: { content: '部分回复', tool_calls: [{}] } }] },
    { choices: [{ message: { content: '部分回复', refusal: '不能继续' } }] },
    { choices: [{ text: '部分回复', finish_reason: 'content_filter' }] },
  ]) await assert.rejects(fixture(reply).ask(custom), /未生成修改单/);
});

test('检修保留单元格内容里的思考标签，仍分离正文前的推理', async () => {
  const value = '甲"<think>待办</think>乙\\<analysis>原文</analysis>';
  const text = '<think>推理</think>' + JSON.stringify([{ value }]);
  for (const data of [text, { choices: [{ message: { content: text } }] }]) {
    const reply = await fixture(data).ask(custom, { includeReasoning: true });
    assert.equal(reply.reasoning, '推理');
    assert.equal(JSON.parse(reply.content)[0].value, value);
  }
});
