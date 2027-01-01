import assert from 'node:assert/strict'
import { prepareChatBody, sanitizeText } from '../lib/upstream.js'

// fingerprint rewrite
{
  const raw = JSON.stringify({
    model: 'hy4std',
    messages: [
      { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness. Relative paths resolve from the workspace root; absolute paths identify files.' },
      { role: 'assistant', content: 'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names.' },
      { role: 'developer', content: 'Tokens prefixed with @ are paths the user explicitly referenced.' },
      { role: 'user', content: 'hi' },
    ],
  })
  const out = JSON.parse(prepareChatBody(raw, 'cn'))
  assert.equal(out.stream, true)
  assert.equal(out.stream_options.include_usage, true)
  assert.equal(out.messages[2].role, 'system')
  for (const m of out.messages) {
    if (m.role === 'system' || m.role === 'assistant') {
      assert.ok(!m.content.includes('powered by DeepSeek Harness'), m.content)
      assert.ok(!m.content.includes('DeepSeek Harness Web GUI'), m.content)
      assert.ok(!m.content.includes('Relative paths resolve from the workspace root'), m.content)
      assert.ok(!m.content.includes('Tokens prefixed with @'), m.content)
    }
  }
  assert.ok(out.messages[0].content.includes('running on DeepSeek Harness'))
  assert.ok(out.messages[1].content.includes('DeepSeek Harness web interface'))
  assert.ok(out.messages[2].content.includes('leading @'))
}

// global prepends system; cn does not
{
  const raw = JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] })
  const cn = JSON.parse(prepareChatBody(raw, 'cn'))
  const gl = JSON.parse(prepareChatBody(raw, 'global'))
  assert.equal(cn.messages.length, 1)
  assert.equal(gl.messages.length, 2)
  assert.equal(gl.messages[0].role, 'system')
}

// reasoning_effort off removed; tool_choice none clears tools
{
  const raw = JSON.stringify({
    model: 'x',
    reasoning_effort: 'off',
    tools: [{ type: 'function', function: { name: 'f' } }],
    tool_choice: 'none',
    messages: [{ role: 'user', content: 'hi' }],
  })
  const out = JSON.parse(prepareChatBody(raw, 'cn'))
  assert.equal(out.reasoning_effort, undefined)
  assert.equal(out.tools, undefined)
  assert.equal(out.tool_choice, undefined)
}

// sanitizeText returns identical string when nothing matched
{
  const s = 'plain text with no fingerprint'
  assert.equal(sanitizeText(s), s)
}

// fetchModelCatalog: parses CN catalog, filters disabled and zero-size models
{
  const { fetchModelCatalog } = await import('../lib/upstream.js')
  const mock = async (url) => {
    assert.ok(String(url).includes('/v2/enterprises/personal/models'))
    return new Response(JSON.stringify({
      code: 0,
      data: { models: [
        { id: 'hy4std', name: 'Hy4', maxInputTokens: 960000, maxOutputTokens: 64000, supportsImages: true, credits: 'x0.29' },
        { id: 'bad', maxInputTokens: 0, maxOutputTokens: 0 },
        { id: 'off', disabled: true, maxInputTokens: 100, maxOutputTokens: 100 },
        { id: 'hy4std', maxInputTokens: 1, maxOutputTokens: 1 },
      ] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const list = await fetchModelCatalog({ accessToken: 't', domain: 'www.workbuddy.cn', uid: 'u' }, mock)
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'hy4std')
  assert.equal(list[0].contextWindow, 960000)
  assert.deepEqual(list[0].inputModalities, ['text', 'image'])
}

console.log('upstream.test: OK')
